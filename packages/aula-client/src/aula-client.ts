/**
 * AulaClient — typed wrapper around `https://www.aula.dk/api/v{N}/`.
 *
 * Two upstream-issue bake-ins live here:
 *   - **API version probing (#246, #248, log in #311)**: the version constant
 *     drifts. We probe v{start..end} on first use and cache the answer. An
 *     `onApiVersionChanged` callback fires when the active version changes
 *     mid-session (e.g. server returns 410 and we bump).
 *   - **CSRF token from cookie (`Csrfp-Token`)**: lifted from the cookie jar
 *     and sent as `csrfp-token` header on POSTs.
 *   - **Profile context before POSTs and GETs**: Aula answers 403 (envelope
 *     code 10 / subCode 23) on every POST method, and on GETs such as the
 *     messaging ones, until `profiles.getProfileContext` has run on the
 *     session — that call selects the acting profile server-side. The CSRF
 *     cookie alone does not satisfy it, so `postJson` and `getJsonRaw`
 *     establish the context once per client before their first call.
 */

import {
  AulaCookieJar,
  AulaHttpClient,
  type AulaResponse,
  type AulaTokens,
  type Logger,
  silentLogger,
} from '@aula-mcp/aula-auth';
import type {
  AulaEnvelope,
  AulaNotification,
  CalendarEvent,
  ContactEntry,
  ContactGroupBlock,
  ContactListFilter,
  DailyOverviewEntry,
  GetCalendarEventsArgs,
  GetPostsArgs,
  GetPresenceTemplatesArgs,
  MailBoxOwnerRef,
  MessageThread,
  PostsData,
  PresenceTemplatesData,
  ProfileContextData,
  ProfilesByLoginData,
  RecipientSearchResult,
  ThreadMessage,
  ThreadMessagesData,
  ThreadReadFilter,
  ThreadsData,
  ThreadsPage,
  UpdatePresenceTemplateArgs,
} from './aula-types.ts';
import {
  isKnownNotification,
  PRESENCE_ACTIVITY_TYPE,
  type PresenceStatusCode,
} from './aula-types.ts';
import {
  AulaApiError,
  AulaApiVersionError,
  AulaClientError,
  AulaStepUpRequiredError,
} from './errors.ts';
import { postWebUrl, threadWebUrl } from './web-urls.ts';

export interface AulaClientOptions {
  /** Tokens issued by AulaLoginClient. The access token is added as a query
   *  parameter (Aula's API quirk — they don't accept Bearer headers). */
  tokens: AulaTokens;
  http?: AulaHttpClient;
  logger?: Logger;
  /** Default v24 (current since 2026-09); the probe will bump if needed. */
  initialApiVersion?: number;
  /** Inclusive bound for probing. Default 50. */
  maxApiVersion?: number;
  /** Override the API host. */
  apiBaseHost?: string;
  /** Notified when the probe lands on a different version than expected. */
  onApiVersionChanged?: (from: number, to: number) => void;
}

const DEFAULT_API_BASE_HOST = 'https://www.aula.dk';

/** One entry of `consents.getConsentResponses`; only the identity part is read. */
interface ConsentEntry {
  institutionProfile?: {
    id?: number;
    /** `guardian` | `child`. */
    role?: string;
  };
}

/** GET methods that Aula refuses (HTTP 403) until the profile context is set
 *  — see ensureProfileContext. Measured for messaging.*; posts.* and
 *  notifications.* as reported in upstream #109. */
const NEEDS_PROFILE_CONTEXT = /^(messaging|posts|notifications)\./;

export class AulaClient {
  readonly http: AulaHttpClient;
  private readonly logger: Logger;
  private tokens: AulaTokens;
  private apiVersion: number;
  private readonly maxApiVersion: number;
  private readonly apiBaseHost: string;
  private readonly onVersionChanged?: (from: number, to: number) => void;
  private versionVerified = false;
  /** In-flight version probe, shared so concurrent callers issue one probe. */
  private versionPromise: Promise<number> | undefined;
  /** Resolves once profiles.getProfileContext has run on this session. Aula
   *  refuses POST methods with 403 (code 10 / subCode 23) before that. Held
   *  as a promise so concurrent POSTs share one bootstrap instead of racing. */
  private profileContextPromise: Promise<void> | undefined;

  constructor(options: AulaClientOptions) {
    this.tokens = options.tokens;
    this.logger = options.logger ?? silentLogger;
    this.http = options.http ?? new AulaHttpClient({ logger: this.logger });
    this.apiVersion = options.initialApiVersion ?? 24;
    this.maxApiVersion = options.maxApiVersion ?? 50;
    this.apiBaseHost = options.apiBaseHost ?? DEFAULT_API_BASE_HOST;
    if (options.onApiVersionChanged) this.onVersionChanged = options.onApiVersionChanged;
  }

  /** Update tokens after a refresh. */
  setTokens(tokens: AulaTokens): void {
    this.tokens = tokens;
  }

  /** Currently-active API version. Useful for diagnostics. */
  get currentApiVersion(): number {
    return this.apiVersion;
  }

  // --- Probing --------------------------------------------------------------

  /**
   * Probe the API to find a working version. Lazily called by every API
   * method on first invocation, but exposed publicly so callers can do it
   * eagerly (e.g. before a batch of requests).
   */
  async ensureApiVersion(): Promise<number> {
    if (this.versionVerified) return this.apiVersion;
    // Concurrent callers must share one probe; otherwise each runs the whole
    // v22..vN walk and they interleave against the same cookie jar.
    this.versionPromise ??= this.probeApiVersion().finally(() => {
      this.versionPromise = undefined;
    });
    return this.versionPromise;
  }

  private async probeApiVersion(): Promise<number> {
    const tried: number[] = [];
    for (let v = this.apiVersion; v <= this.maxApiVersion; v++) {
      tried.push(v);
      const url = this.apiUrl(v, { method: 'profiles.getProfilesByLogin' });
      const res = await this.http.request(url, { method: 'GET' });
      // 200 → working; 410 → bump; anything else stops probing.
      if (res.status === 200) {
        if (v !== this.apiVersion) {
          const from = this.apiVersion;
          this.apiVersion = v;
          this.logger.info('aula.api.version_changed', { from, to: v });
          this.onVersionChanged?.(from, v);
        }
        this.versionVerified = true;
        return v;
      }
      if (res.status === 410) {
        this.logger.warn('aula.api.version_gone', { version: v });
        continue;
      }
      throw new AulaApiError(
        `Unexpected status ${res.status} probing API version ${v}`,
        res.status,
        url,
        res.body.slice(0, 300),
      );
    }
    throw new AulaApiVersionError(
      `Could not find a working API version in v${this.apiVersion}..v${this.maxApiVersion}`,
      tried,
    );
  }

  // --- Methods --------------------------------------------------------------

  async getProfilesByLogin(): Promise<ProfilesByLoginData> {
    return this.getJson<ProfilesByLoginData>('profiles.getProfilesByLogin');
  }

  async getProfileContext(role: 'guardian' | 'employee' = 'guardian'): Promise<ProfileContextData> {
    const data = await this.getJson<ProfileContextData>('profiles.getProfileContext', {
      portalrole: role,
    });
    this.profileContextPromise ??= Promise.resolve();
    return data;
  }

  async getDailyOverview(childIds: readonly number[]): Promise<DailyOverviewEntry[]> {
    if (childIds.length === 0) return [];
    const params = new URLSearchParams();
    params.set('method', 'presence.getDailyOverview');
    for (const id of childIds) params.append('childIds[]', String(id));
    const data = await this.getJsonRaw<DailyOverviewEntry[]>(params);
    return data ?? [];
  }

  /**
   * `presence.getPresenceTemplates` — the recurring komme/gå templates
   * (drop-off + pickup times parents register per day). Returns the raw
   * `presenceWeekTemplates` envelope; each entry carries the
   * `institutionProfile.id` that {@link updatePresenceTemplate} needs.
   */
  async getPresenceTemplates(args: GetPresenceTemplatesArgs): Promise<PresenceTemplatesData> {
    if (args.institutionProfileIds.length === 0) return {};
    const params = new URLSearchParams();
    params.set('method', 'presence.getPresenceTemplates');
    // Array params take the `[]` suffix, same as childIds[] above.
    for (const id of args.institutionProfileIds) {
      params.append('filterInstitutionProfileIds[]', String(id));
    }
    params.set('fromDate', args.fromDate);
    params.set('toDate', args.toDate);
    const data = await this.getJsonRaw<PresenceTemplatesData>(params);
    return data ?? {};
  }

  /**
   * `presence.updatePresenceTemplate` — register or overwrite a komme/gå
   * template for one child on one day. A non-`never` `repeatPattern` makes
   * it recur on that weekday until `repeatUntil`.
   *
   * This is a write to the live Aula platform — the MCP server gates the
   * tool that calls it behind `AULA_MCP_WRITE=1`.
   */
  async updatePresenceTemplate(args: UpdatePresenceTemplateArgs): Promise<unknown> {
    return this.postJson<unknown>(
      'presence.updatePresenceTemplate',
      JSON.stringify(buildPresenceTemplateBody(args)),
    );
  }

  /**
   * `presence.updateStatusByInstitutionProfileIds` — report a child sick, or
   * take the report back.
   *
   * Mirrors the presence frontend's `UPDATE_SICK` action, which posts
   * `{ institutionProfileIds, status }` and shows either
   * SUCCESS_TOAST_REGISTER_SICK or SUCCESS_TOAST_UNREGISTER_SICK depending on
   * whether `status` is SICK. One method does both directions.
   *
   * Takes `PRESENCE_STATUS_CODE` values — the same numbering
   * `getDailyOverview` returns. See the comment on that constant.
   *
   * An institution can withhold this from guardians (the presence
   * configuration's `report_sick` flag). Aula answers with an error in that
   * case; it is not something we can tell in advance without a second call.
   *
   * This is a write to the live Aula platform — the MCP server gates the
   * tool that calls it behind `AULA_MCP_WRITE=1`.
   */
  async updatePresenceStatus(args: {
    institutionProfileIds: number[];
    status: PresenceStatusCode;
  }): Promise<unknown> {
    return this.postJson<unknown>(
      'presence.updateStatusByInstitutionProfileIds',
      JSON.stringify({
        institutionProfileIds: args.institutionProfileIds,
        status: args.status,
      }),
    );
  }

  async getCalendarEvents(args: GetCalendarEventsArgs): Promise<CalendarEvent[]> {
    const body = JSON.stringify({
      instProfileIds: args.profileIds,
      resourceIds: args.resourceIds ?? [],
      start: args.start,
      end: args.end,
    });
    return (
      (await this.postJson<CalendarEvent[]>(
        'calendar.getEventsByProfileIdsAndResourceIds',
        body,
      )) ?? []
    );
  }

  /**
   * One page of threads, keeping Aula's `moreMessagesExist` flag.
   *
   * Aula serves 20 threads per page and ignores `pageSize` — asking for 50
   * still returns 20. Without the flag a caller cannot tell a short page from
   * the end of the mailbox, so `getThreads` below (which drops it) is only
   * safe when you genuinely want the newest 20.
   *
   * `pageSize` is therefore applied HERE, by slicing: Aula's own frontend never
   * sends one, and forwarding it meant a caller asking for 5 silently got 20.
   * `hasMorePages` still describes Aula's page, not the slice.
   */
  async getThreadsPage(
    opts: {
      page?: number;
      pageSize?: number;
      /** `Unread` → only unread threads. Aula's own `filterOn` values. */
      filterOn?: ThreadReadFilter;
      /** Restrict to threads concerning these children (institutionProfileIds). */
      activeChildren?: readonly number[];
    } = {},
  ): Promise<ThreadsPage> {
    const params = new URLSearchParams({
      method: 'messaging.getThreads',
      sortOn: 'date',
      orderDirection: 'desc',
      page: String(opts.page ?? 0),
    });
    if (opts.filterOn) params.set('filterOn', opts.filterOn);
    // Array params take the `[]` suffix, same as childIds[] in getDailyOverview.
    for (const id of opts.activeChildren ?? []) params.append('activeChildren[]', String(id));
    const data = await this.getJsonRaw<ThreadsData>(params);
    const threads = data?.threads ?? [];
    return {
      threads: (opts.pageSize ? threads.slice(0, opts.pageSize) : threads).map((t) => ({
        ...t,
        webUrl: threadWebUrl(t.id),
      })),
      page: data?.page ?? opts.page ?? 0,
      hasMorePages: data?.moreMessagesExist ?? false,
    };
  }

  /** Threads only, discarding the pagination signal. See getThreadsPage. */
  async getThreads(
    opts: {
      page?: number;
      pageSize?: number;
      filterOn?: ThreadReadFilter;
      activeChildren?: readonly number[];
    } = {},
  ): Promise<MessageThread[]> {
    return (await this.getThreadsPage(opts)).threads;
  }

  /**
   * Fetch a single thread's messages. Throws AulaStepUpRequiredError when the
   * thread is sensitive and Aula returns status.code 403 — the user must
   * MitID step-up to read it.
   */
  async getMessagesForThread(
    threadId: number,
    opts: { page?: number } = {},
  ): Promise<{ subject?: string; messages: ThreadMessage[]; sensitive?: boolean }> {
    // Narrowed on purpose: the full object carries every participant and the
    // guardian's own mailbox, and get_thread passes this result through as is.
    const data = await this.getThreadData(threadId, opts);
    return {
      ...(data.subject ? { subject: data.subject } : {}),
      messages: data.messages ?? [],
      ...(data.sensitive === true ? { sensitive: true } : {}),
    };
  }

  /**
   * The whole `messaging.getMessagesForThread` object — subscription id,
   * `leaveTime`, mailbox owner and recipients included. For the reply path,
   * which has to check those before writing; reading tools use
   * getMessagesForThread.
   */
  async getThreadData(threadId: number, opts: { page?: number } = {}): Promise<ThreadMessagesData> {
    // Probe-aware version: every OTHER method routes through
    // getJsonRaw / postJson, which call ensureApiVersion() implicitly
    // and end up on the current working version. This
    // one bypasses both helpers because it needs custom 403 → step-up
    // handling, and used to pin `this.apiVersion` (then default 22) directly
    // — so a session that called get_thread before anything else
    // (e.g. straight from a cached threadId, skipping discover /
    // list_threads) hit /api/v22/ and got HTTP 410 from Aula's
    // deprecated-version response, surfacing as "410 error" to the
    // agent with no recovery.
    const version = await this.ensureApiVersion();
    await this.ensureProfileContext('messaging.getMessagesForThread');
    const url = this.apiUrl(version, {
      method: 'messaging.getMessagesForThread',
      threadId: String(threadId),
      page: String(opts.page ?? 0),
    });
    const res = await this.http.request(url, { method: 'GET' });
    if (res.status !== 200) {
      throw new AulaApiError(
        `getMessagesForThread failed (status ${res.status})`,
        res.status,
        url,
        res.body.slice(0, 300),
      );
    }
    const env = JSON.parse(res.body) as AulaEnvelope<ThreadMessagesData>;
    if (env.status?.code === 403) {
      throw new AulaStepUpRequiredError(
        env.status.message ??
          'Thread requires MitID step-up; ask the user to refresh their session.',
      );
    }
    if (env.status?.code && env.status.code !== 0) {
      throw new AulaApiError(
        `getMessagesForThread error code ${env.status.code}: ${env.status.message ?? '<unknown>'}`,
        res.status,
        url,
        res.body.slice(0, 300),
      );
    }
    const data: ThreadMessagesData = env.data ?? { messages: [] };
    return { ...data, messages: data.messages ?? [] };
  }

  /**
   * `messaging.reply` — post a message into an existing thread, to the
   * participants already in it.
   *
   * `threadId` is the thread's own `id` — what Aula's frontend sends as the
   * `id` of the getMessagesForThread object it has open (it calls the value
   * "subscriptionId", but it is NOT MessageThread.subscriptionId; see that
   * field). Aula answers with the posted message as `data[0]` (the frontend
   * appends exactly that to the thread). Plain-text HTML only, no
   * attachments, never a common or OTP inbox — those are the two `null`s.
   *
   * This is a write to the live Aula platform that other people receive — the
   * MCP server gates the tool that calls it behind `AULA_MCP_WRITE=1` and a
   * prepare/send draft.
   */
  async postReply(args: { threadId: number; html: string }): Promise<ThreadMessage | undefined> {
    const data = await this.postJson<ThreadMessage[]>(
      'messaging.reply',
      JSON.stringify({
        threadId: args.threadId,
        message: { text: args.html, attachmentIds: [] },
        commonInboxId: null,
        otpInboxId: null,
      }),
    );
    return Array.isArray(data) ? data[0] : undefined;
  }

  /**
   * `search.findRecipients` — the new-message form's recipient search, with
   * the parameters that form sends for people: `fromModule: messages`,
   * `docTypes: [Profile]`, the searcher's own institutionProfileId as `id`.
   * Read-only. `text` must not be empty — an empty search is how Aula's
   * frontend lists whole distribution lists.
   */
  async findRecipients(args: {
    text: string;
    ownInstitutionProfileId: number;
    portalRoles: readonly string[];
  }): Promise<RecipientSearchResult[]> {
    const text = args.text.trim();
    if (text.length === 0) throw new Error('findRecipients: empty search text');
    const params = new URLSearchParams({
      method: 'search.findRecipients',
      text,
      query: text,
      id: String(args.ownInstitutionProfileId),
      typeahead: 'true',
      limit: '100',
      fromModule: 'messages',
    });
    for (const role of args.portalRoles) params.append('portalRoles[]', role);
    params.append('docTypes[]', 'Profile');
    const data = await this.getJsonRaw<{ results?: RecipientSearchResult[] }>(params);
    return Array.isArray(data?.results) ? data.results : [];
  }

  /**
   * `messaging.startNewThread` — a new thread to the given people, never
   * sensitive, no BCC, no attachments, from the guardian's own inbox. The
   * frontend reads the new thread's id from `data.data`; that shape is only
   * read in the bundle, so callers confirm the thread by reading it back.
   *
   * This is a write to the live Aula platform that other people receive — the
   * MCP server gates the tool that calls it behind `AULA_MCP_WRITE=1` and a
   * prepare/send draft.
   */
  async startNewThread(args: {
    subject: string;
    html: string;
    recipients: readonly MailBoxOwnerRef[];
    creator: MailBoxOwnerRef;
  }): Promise<unknown> {
    return this.postJson<unknown>(
      'messaging.startNewThread',
      JSON.stringify({
        subject: args.subject,
        recipients: args.recipients,
        bccRecipients: [],
        sensitive: false,
        creator: args.creator,
        message: { text: args.html, attachmentIds: [] },
        forwardInfo: null,
      }),
    );
  }

  /**
   * `notifications.getNotificationsForActiveProfile` — what's unread.
   *
   * Aula has more event types than we've typed, so entries can be
   * `UnknownNotification`; narrow with `isKnownNotification` before reading
   * type-specific fields.
   */
  async getNotifications(): Promise<AulaNotification[]> {
    const list = await this.getJson<AulaNotification[]>(
      'notifications.getNotificationsForActiveProfile',
    );
    // Hand anything that isn't the array we've seen straight back, as before:
    // the CLI's asArray tolerates other nestings and this shouldn't start throwing.
    if (!Array.isArray(list)) return list;
    return list.map((n) =>
      isKnownNotification(n) && n.notificationEventType === 'PostSharedWithMe'
        ? { ...n, webUrl: postWebUrl(n.postId) }
        : n,
    );
  }

  /**
   * Every institution-profile id for the logged-in guardian — guardians first,
   * then children, across all institutions — from `consents.getConsentResponses`.
   *
   * This is what `getPosts` needs as `institutionProfileIds`: unscoped, Aula
   * answers 200 with an empty feed. `profiles.getProfilesByLogin` is no
   * substitute, it omits club (Klub/SFO) children that only the consent list
   * carries. Only the logged-in user's own profiles appear, so the other
   * parent can never leak in.
   */
  async getFamilyInstitutionProfileIds(): Promise<number[]> {
    // Like the messaging/posts/notifications reads, this 403s on a client that
    // hasn't activated the guardian profile yet (checked on a live account).
    await this.ensureProfileContext('consents.getConsentResponses');
    // rawRequest unwraps the Aula envelope to `.data`, so this is normally the
    // entry array itself; accept the wrapped shape too.
    const raw = (await this.rawRequest('consents.getConsentResponses', {
      returnOnlyPendingConsentResponses: 'false',
    })) as ConsentEntry[] | { data?: ConsentEntry[] } | null;
    const entries = Array.isArray(raw) ? raw : (raw?.data ?? []);

    const guardianIds: number[] = [];
    const childIds: number[] = [];
    for (const { institutionProfile: ip } of entries) {
      if (!ip?.id) continue;
      (ip.role === 'guardian' ? guardianIds : childIds).push(ip.id);
    }
    if (guardianIds.length === 0) {
      throw new AulaClientError(
        'getFamilyInstitutionProfileIds: consents.getConsentResponses returned no guardian ' +
          'profile to authorize the request.',
      );
    }
    return [...new Set([...guardianIds, ...childIds])];
  }

  /**
   * `groups.getGroupsByContext` — classes and groups the given children belong to.
   * `childInstitutionProfileIds` are institution-profile ids (the `id` on a child
   * in the discover manifest). Returns the raw `data` field.
   */
  async getGroups(childInstitutionProfileIds: number[]): Promise<unknown> {
    const params = new URLSearchParams({ method: 'groups.getGroupsByContext' });
    for (const id of childInstitutionProfileIds) {
      params.append('childInstitutionProfileIds[]', String(id));
    }
    return this.getJsonRaw<unknown>(params);
  }

  /**
   * `profiles.getContactlist` — members of one group (e.g. a class). Pages are
   * 1-based. Returns the raw `data` field.
   */
  async getContactList(opts: {
    groupId: number;
    filter?: string;
    page?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams({
      method: 'profiles.getContactlist',
      groupId: String(opts.groupId),
      filter: opts.filter ?? 'child',
      field: 'name',
      order: 'asc',
      page: String(opts.page ?? 1),
    });
    return this.getJsonRaw<unknown>(params);
  }

  /**
   * getGroups(), typed for the contacts tools that turn groups into opaque
   * `group_ref`s. For a guardian Aula's contacts page sends only
   * `childInstitutionProfileIds`, so the ids are a real filter here.
   */
  async getGroupsByContext(
    childInstitutionProfileIds: readonly number[],
  ): Promise<ContactGroupBlock[]> {
    const data = await this.getGroups([...childInstitutionProfileIds]);
    return Array.isArray(data) ? (data as ContactGroupBlock[]) : [];
  }

  /**
   * getContactList(), typed: one page of a group's members, sorted by name.
   * Pages start at 1 and hold up to 20 (Aula's frontend offers "load more"
   * when a page has 20).
   */
  async getContactEntries(args: {
    groupId: number;
    filter: ContactListFilter;
    page: number;
  }): Promise<ContactEntry[]> {
    const data = await this.getContactList(args);
    return Array.isArray(data) ? (data as ContactEntry[]) : [];
  }

  /**
   * `profiles.getContactParents` — the contacts page's "Kontaktforældre"
   * view. Takes no group; pages start at 1.
   */
  async getContactParents(page: number): Promise<ContactEntry[]> {
    const data = await this.getJsonRaw<ContactEntry[]>(
      new URLSearchParams({
        method: 'profiles.getContactParents',
        page: String(page),
        order: 'asc',
      }),
    );
    return Array.isArray(data) ? data : [];
  }

  /**
   * `posts.getAllPosts` — class-level news feed (teacher posts, etc.).
   * Returns the raw `data` field. Pagination via `limit` + `index` (both 0-based).
   */
  async getPosts(opts: GetPostsArgs = {}): Promise<PostsData | undefined> {
    const params = new URLSearchParams();
    params.set('method', 'posts.getAllPosts');
    // Without `parent=profile` + the institution-profile filter Aula answers
    // 200 with an empty `posts` array rather than an error, so an unscoped
    // call looks like an empty feed instead of a malformed one (#75).
    params.set('parent', opts.parent ?? 'profile');
    params.set('index', String(opts.index ?? 0));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    params.set('isUnread', opts.onlyUnread ? 'true' : 'false');
    // Array params take the `[]` suffix, same as childIds[] above.
    for (const id of opts.institutionProfileIds ?? []) {
      params.append('institutionProfileIds[]', String(id));
    }
    const data = await this.getJsonRaw<PostsData>(params);
    if (!data?.posts) return data;
    return {
      ...data,
      posts: data.posts.map((p) => (p.id == null ? p : { ...p, webUrl: postWebUrl(p.id) })),
    };
  }

  /**
   * Generic escape hatch for endpoints we haven't typed wrappers for.
   * The MCP server gates this behind AULA_MCP_RAW=1.
   *
   * @param method     Aula API method name (e.g. 'profiles.getProfilesByLogin')
   * @param params     Extra query-string params (access_token + method are added)
   * @param body       JSON body for POST requests; pass undefined for GET
   */
  /**
   * Mark a thread as read, up to and including `messageId`.
   *
   * Aula has no "mark as read" verb — it moves a per-thread read *marker*,
   * which is why the thread object carries `lastReadMessageId` rather than a
   * boolean. Passing the thread's newest message id is what the web client
   * does when you open a thread, and it clears the unread badge.
   *
   * `messageId` is Aula's opaque string id (e.g. "6a3d2467304484.24549709"),
   * not a number — it comes from `thread.latestMessage.id` on getThreads or
   * from a message in getMessagesForThread.
   *
   * `commonInboxId` / `otpInboxId` select a shared or OTP mailbox; null means
   * the guardian's personal inbox, which is the only one this client reads.
   */
  async setLastReadMessage(threadId: number, messageId: string): Promise<unknown> {
    return this.postJson<unknown>(
      'messaging.setLastReadMessage',
      JSON.stringify({ threadId, messageId, commonInboxId: null, otpInboxId: null }),
    );
  }

  /**
   * `messaging.reply` — post a reply into an existing thread of the guardian's
   * personal inbox. `html` is the message body as Aula stores it (HTML).
   * Request shape from the reverse-engineered app (eisbaw/aulalibre); it has not
   * been verified against a live account.
   */
  async replyToThread(threadId: number, html: string): Promise<unknown> {
    return this.postJson<unknown>(
      'messaging.reply',
      JSON.stringify({
        threadId,
        message: { text: html, attachmentIds: [] },
        commonInboxId: null,
        bundleId: null,
      }),
    );
  }

  /**
   * Set threads read (`isRead: true`) or unread (`false`) by their
   * SUBSCRIPTION ids — `messaging.updateSubscriptionStatus`.
   *
   * Unlike setLastReadMessage this flips the thread's read state as a whole,
   * which is the only way found to put a thread back to unread. The method
   * name and body (`subscriptionIds`, `isRead`) come from Aula's own Android
   * app as decompiled in eisbaw/aulalibre (`MessagingWebService.
   * SetMessageThreadsSubscriptionStatus`, `UpdateMessageThreadsSubscription
   * StatusRequest`), NOT from a live measurement — callers should confirm
   * the result by re-reading the listing rather than trusting the answer.
   */
  async updateSubscriptionStatus(
    subscriptionIds: readonly number[],
    isRead: boolean,
  ): Promise<unknown> {
    return this.postJson<unknown>(
      'messaging.updateSubscriptionStatus',
      JSON.stringify({ subscriptionIds, isRead }),
    );
  }

  async rawRequest(
    method: string,
    params: Record<string, string> = {},
    body?: unknown,
  ): Promise<unknown> {
    if (body !== undefined) {
      return this.postJson<unknown>(method, JSON.stringify(body));
    }
    return this.getJson<unknown>(method, params);
  }

  /**
   * Get a token for a third-party widget (Min Uddannelse / EasyIQ / Meebook
   * / Systematic). Used by the WidgetTokenManager (next package layer).
   */
  async getWidgetToken(widgetId: string): Promise<string> {
    const data = await this.getJsonRaw<string>(
      new URLSearchParams({ method: 'aulaToken.getAulaToken', widgetId }),
    );
    if (!data) throw new AulaApiError('aulaToken response missing data', 200, '', '');
    return data;
  }

  /** Generic GET that returns the parsed `data` field of the envelope. */
  async getJson<T>(method: string, query: Record<string, string> = {}): Promise<T> {
    const params = new URLSearchParams({ method, ...query });
    const data = await this.getJsonRaw<T>(params);
    if (data === undefined) {
      throw new AulaApiError(`${method} response missing data field`, 200, '', '');
    }
    return data;
  }

  /** GET with a manually-built params object (allows array fields like `childIds[]`). */
  async getJsonRaw<T>(params: URLSearchParams): Promise<T | undefined> {
    const method = params.get('method') ?? '';
    if (NEEDS_PROFILE_CONTEXT.test(method)) await this.ensureProfileContext(method);
    const send = (version: number) => {
      params.set('access_token', this.tokens.access_token);
      return this.http.request(`${this.apiBaseHost}/api/v${version}/?${params.toString()}`, {
        method: 'GET',
      });
    };
    return this.parseEnvelope<T>(await send(await this.ensureApiVersion()), send);
  }

  /** POST JSON body to an Aula API method. Sets CSRF header from cookie jar. */
  async postJson<T>(method: string, body: string): Promise<T | undefined> {
    const version = await this.ensureApiVersion();
    await this.ensureProfileContext(method);
    const send = async (v: number) => {
      const params = new URLSearchParams({ method, access_token: this.tokens.access_token });
      const url = `${this.apiBaseHost}/api/v${v}/?${params.toString()}`;
      const csrf = await this.http.jar.getCookieValue(url, 'Csrfp-Token');
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (csrf) headers['csrfp-token'] = csrf;
      return this.http.request(url, { method: 'POST', headers, body });
    };
    return this.parseEnvelope<T>(await send(version), send);
  }

  /**
   * Aula rejects every POST method, and GETs such as the messaging ones, with
   * HTTP 403 (envelope code 10 / subCode 23) until `profiles.getProfileContext`
   * has run on the session — it is what selects the acting profile
   * server-side. A process that restores tokens from the store has never
   * called it, so the first call of the process fails. The Csrfp-Token
   * cookie is NOT sufficient on its own: `profiles.getProfilesByLogin` sets
   * the cookie and the call still 403s; only getProfileContext clears it.
   * Establish it once per client: a token refresh builds a new client, and
   * the new access token needs its own activation.
   * Memoised, not a bare boolean: concurrent calls (an agent calling two
   * tools at once) would all observe the flag as false and race ahead of the
   * in-flight context call, so some still 403. Sharing one promise makes
   * every caller wait for the same bootstrap.
   */
  private async ensureProfileContext(method: string): Promise<void> {
    if (!this.profileContextPromise) {
      this.logger.debug('aula.api.profile_context_bootstrap', { method });
      this.profileContextPromise = this.getProfileContext().then(
        () => undefined,
        (e: unknown) => {
          // Best-effort: let the call run and surface Aula's own error rather
          // than this one, but clear the memo so the next call retries instead
          // of inheriting a bootstrap that never actually happened.
          this.profileContextPromise = undefined;
          this.logger.warn('aula.api.profile_context_bootstrap_failed', {
            method,
            error: e instanceof Error ? e.message : String(e),
          });
        },
      );
    }
    await this.profileContextPromise;
  }

  /**
   * Probe-aware envelope parser. On 410, re-probes the version and re-sends
   * the original request through `send` (#246/#248 mid-session bumps). The
   * caller owns `send` so a retried POST stays a POST with its body and CSRF
   * header — rebuilding it here as a bare GET broke every write.
   */
  private async parseEnvelope<T>(
    res: AulaResponse,
    send: (version: number) => Promise<AulaResponse>,
  ): Promise<T | undefined> {
    const { url, status, body } = res;
    if (status === 410 && this.versionVerified) {
      // Mid-session bump.
      this.versionVerified = false;
      this.apiVersion += 1;
      this.logger.warn('aula.api.version_410', { newProbeFrom: this.apiVersion });
      const newVersion = await this.ensureApiVersion();
      return this.parseEnvelope<T>(await send(newVersion), send);
    }
    if (status !== 200) {
      throw new AulaApiError(`API returned status ${status}`, status, url, body.slice(0, 300));
    }
    const env = JSON.parse(body) as AulaEnvelope<T>;
    if (env.status?.code && env.status.code !== 0) {
      throw new AulaApiError(
        `API error code ${env.status.code}: ${env.status.message ?? '<unknown>'}`,
        status,
        url,
        body.slice(0, 300),
      );
    }
    return env.data;
  }

  private apiUrl(version: number, params: Record<string, string>): string {
    const qs = new URLSearchParams(params);
    qs.set('access_token', this.tokens.access_token);
    return `${this.apiBaseHost}/api/v${version}/?${qs.toString()}`;
  }
}

/**
 * Build the `presence.updatePresenceTemplate` POST body.
 *
 * The shape mirrors the Aula presence frontend's `preparePresenceTemplateParams`:
 * `presenceActivity` nests a different time block per `activityType` —
 * `pickup` / `selfDecider` / `sendHome` / `goHomeWith`. `expiresAt` only
 * means anything for a repeating template, so it's nulled for a one-off.
 */
function buildPresenceTemplateBody(args: UpdatePresenceTemplateArgs): Record<string, unknown> {
  const repeatPattern = args.repeatPattern ?? 'never';
  const entryTime = args.entryTime ?? null;
  const exitTime = args.exitTime ?? null;

  const presenceActivity: Record<string, unknown> = {
    activityType: PRESENCE_ACTIVITY_TYPE[args.activityType],
  };
  switch (args.activityType) {
    case 'picked_up_by':
      presenceActivity.pickup = { entryTime, exitTime, exitWith: args.pickedUpBy ?? null };
      break;
    case 'self_decider':
      presenceActivity.selfDecider = {
        entryTime,
        exitStartTime: args.selfDeciderStartTime ?? null,
        exitEndTime: args.selfDeciderEndTime ?? null,
      };
      break;
    case 'send_home':
      presenceActivity.sendHome = { entryTime, exitTime };
      break;
    case 'go_home_with':
      presenceActivity.goHomeWith = { entryTime, exitTime, exitWith: args.pickedUpBy ?? null };
      break;
  }

  return {
    institutionProfileId: args.institutionProfileId,
    byDate: args.date,
    presenceActivity,
    comment: args.comment ?? null,
    repeatPattern,
    expiresAt: repeatPattern === 'never' ? null : (args.repeatUntil ?? null),
  };
}

// Avoid unused-import lint when using AulaCookieJar transitively.
void AulaCookieJar;
