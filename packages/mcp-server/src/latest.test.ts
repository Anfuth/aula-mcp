/**
 * aula.messages.get_latest: only the messages asked about, never the whole
 * thread. Every thread, name and id below is a fixture invented for this file.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type {
  AulaClient,
  MessageThread,
  ThreadMessage,
  ThreadMessagesData,
} from '@aula-mcp/aula-client';
import { AulaApiError, AulaStepUpRequiredError } from '@aula-mcp/aula-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AulaContext } from './aula-context.ts';
import {
  coversListingLatest,
  MAX_LATEST_N,
  newestFirst,
  ownReadMarker,
  readableMessage,
  selectMessages,
} from './latest.ts';
import { registerTools } from './tools.ts';

// --- fixtures --------------------------------------------------------------

/** Message k of a thread, sent k hours after a fixed start. */
function msg(k: number, over: Partial<ThreadMessage> = {}): ThreadMessage {
  const at = new Date(Date.UTC(2026, 10, 10, 6 + k)).toISOString();
  return {
    id: `m-${k}`,
    sendDateTime: at,
    sender: { fullName: `Afsender ${k}`, mailBoxOwner: { id: 100 + k, portalRole: 'employee' } },
    text: { html: `<p>Besked nummer ${k}</p>` },
    ...over,
  };
}

/** Messages 1..count, in the order Aula is assumed to send them (newest first). */
function messages(count: number): ThreadMessage[] {
  return Array.from({ length: count }, (_, i) => msg(count - i));
}

const OWN_MAILBOX = 900;

function threadData(
  msgs: ThreadMessage[],
  over: Partial<ThreadMessagesData> & Record<string, unknown> = {},
): ThreadMessagesData {
  return {
    id: 1001,
    subject: 'Tur til skoven',
    messages: msgs,
    mailBoxOwner: { id: OWN_MAILBOX },
    recipients: [{ fullName: 'Anden Forælder', mailBoxOwner: { id: 6 } }],
    ...over,
  };
}

/** The guardian's own participant entry, with a read marker. */
function ownRecipient(marker: Record<string, unknown>) {
  return { fullName: 'Mig Selv', mailBoxOwner: { id: OWN_MAILBOX }, ...marker } as {
    fullName?: string;
    mailBoxOwner?: { id?: number };
  };
}

function listed(over: Partial<MessageThread> = {}): MessageThread {
  return {
    id: 1001,
    subscriptionId: 9001,
    read: false,
    subject: 'Tur til skoven',
    latestMessage: { id: 'm-5', sendDateTime: msg(5).sendDateTime as string },
    ...over,
  };
}

// --- harness ---------------------------------------------------------------

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
}>;

interface Calls {
  threadData: Array<{ id: number; page: number }>;
  setLastRead: Array<[number, string]>;
  subscriptionStatus: Array<[readonly number[], boolean]>;
  unreadListing: number;
}

function setup(opts: {
  listing?: MessageThread[];
  /** pages[n] is getThreadData(id, { page: n }). */
  pages: ThreadMessagesData[];
  /** What the Unread filter returns after marking. */
  unreadAfter?: MessageThread[];
  /** Thrown by both mark calls, as Aula's 400 on updateSubscriptionStatus was (2026-11-23). */
  markThrows?: Error;
  /** Thrown by getThreadData. */
  readThrows?: Error;
}) {
  const calls: Calls = {
    threadData: [],
    setLastRead: [],
    subscriptionStatus: [],
    unreadListing: 0,
  };
  const client = {
    async getThreadsPage(o: { page?: number; filterOn?: string }) {
      if (o.filterOn === 'Unread') {
        calls.unreadListing++;
        return { threads: opts.unreadAfter ?? [], page: 0, hasMorePages: false };
      }
      return { threads: opts.listing ?? [listed()], page: 0, hasMorePages: false };
    },
    async getThreadData(id: number, o: { page?: number } = {}) {
      const page = o.page ?? 0;
      calls.threadData.push({ id, page });
      if (opts.readThrows) throw opts.readThrows;
      return opts.pages[page] ?? threadData([]);
    },
    async setLastReadMessage(threadId: number, messageId: string) {
      calls.setLastRead.push([threadId, messageId]);
      if (opts.markThrows) throw opts.markThrows;
      return true;
    },
    async updateSubscriptionStatus(ids: readonly number[], isRead: boolean) {
      calls.subscriptionStatus.push([ids, isRead]);
      if (opts.markThrows) throw opts.markThrows;
      return true;
    },
  } as unknown as AulaClient;
  const context = {
    async getClient() {
      return client;
    },
    async getGuardianUserId() {
      return 'g-1';
    },
  } as unknown as AulaContext;

  const handlers = new Map<string, Handler>();
  const schemas = new Map<string, Record<string, z.ZodTypeAny>>();
  const server = {
    registerTool(name: string, config: { inputSchema?: Record<string, z.ZodTypeAny> }, h: Handler) {
      handlers.set(name, h);
      if (config.inputSchema) schemas.set(name, config.inputSchema);
    },
  };
  registerTools(server as unknown as McpServer, context);
  const call = async (name: string, args: Record<string, unknown>) => {
    const h = handlers.get(name);
    if (!h) throw new Error(`${name} not registered`);
    const first = (await h(args)).content[0];
    if (!first) throw new Error('no content');
    return JSON.parse(first.text) as Record<string, unknown>;
  };
  /** A thread_ref issued the way the agent gets one: from the listing. */
  const ref = async (): Promise<string> => {
    const out = (await call('aula.messages.list_threads', { includeContent: 'none' })) as {
      threads: Array<{ thread_ref: string }>;
    };
    const r = out.threads[0]?.thread_ref;
    if (!r) throw new Error('listing issued no thread_ref');
    return r;
  };
  const schema = () => {
    const s = schemas.get('aula.messages.get_latest');
    if (!s) throw new Error('no schema');
    return z.object(s);
  };
  return { call, ref, calls, schema };
}

interface Out {
  subject?: string;
  messages: Array<{
    sender: string | null;
    sentAt: string | null;
    text: string;
    attachments: string[];
  }>;
  unreadCount?: number;
  moreUnread?: boolean;
  note?: string;
  error?: string;
  mark?: Record<string, unknown>;
}

const texts = (o: Out) => o.messages.map((m) => m.text);

let savedWrite: string | undefined;
beforeEach(() => {
  savedWrite = process.env.AULA_MCP_WRITE;
});
afterEach(() => {
  if (savedWrite === undefined) delete process.env.AULA_MCP_WRITE;
  else process.env.AULA_MCP_WRITE = savedWrite;
});

// --- pure rules ------------------------------------------------------------

describe('readableMessage', () => {
  test('whole text with paragraphs kept, sender, time and attachment names', () => {
    const r = readableMessage(
      msg(1, {
        text: { html: '<p>Husk madpakke</p><p>og gummist&oslash;vler</p>' },
        attachments: [
          { file: { name: 'Seddel.pdf' } },
          { file: null, media: { file: { name: 'Billede.jpg' } } },
        ],
      }),
    );
    expect(r.text).toBe('Husk madpakke\nog gummistøvler');
    expect(r.sender).toBe('Afsender 1');
    expect(r.senderRole).toBe('employee');
    expect(r.attachments).toEqual(['Seddel.pdf', 'Billede.jpg']);
  });

  test('a long message is never cut', () => {
    const long = `${'ord '.repeat(2000)}slut`;
    expect(readableMessage(msg(1, { text: { plain: long } })).text).toBe(long);
  });
});

describe('newestFirst', () => {
  test('sorts by sendDateTime whatever order Aula sends', () => {
    const sorted = newestFirst([msg(2), msg(5), msg(1)]);
    expect(sorted.map((m) => m.id)).toEqual(['m-5', 'm-2', 'm-1']);
  });
});

describe('selectMessages', () => {
  const sorted = newestFirst(messages(12));

  test('latest = one message, the newest', () => {
    const s = selectMessages(sorted, 'latest', 1, undefined, undefined, false);
    expect(s.ok && s.selected.map((m) => m.id)).toEqual(['m-12']);
  });

  test('latest_n = the n newest', () => {
    const s = selectMessages(sorted, 'latest_n', 3, undefined, undefined, false);
    expect(s.ok && s.selected.map((m) => m.id)).toEqual(['m-12', 'm-11', 'm-10']);
  });

  test('latest_unread stops at the read marker id', () => {
    const s = selectMessages(sorted, 'latest_unread', 1, { messageId: 'm-9' }, true, false);
    expect(s.ok && s.selected.map((m) => m.id)).toEqual(['m-12', 'm-11', 'm-10']);
  });

  test('latest_unread falls back to the marker time', () => {
    const at = msg(10).sendDateTime as string;
    const s = selectMessages(sorted, 'latest_unread', 1, { messageId: 'gone', at }, true, false);
    expect(s.ok && s.selected.map((m) => m.id)).toEqual(['m-12', 'm-11']);
  });

  test(`latest_unread returns at most ${MAX_LATEST_N} and says there are more`, () => {
    const s = selectMessages(
      sorted,
      'latest_unread',
      1,
      { at: '2000-01-01T00:00:00Z' },
      true,
      false,
    );
    expect(s.ok && s.selected.length).toBe(MAX_LATEST_N);
    expect(s.ok && s.moreUnread).toBe(true);
  });

  test('no marker: a thread the listing calls read has no unread messages', () => {
    const s = selectMessages(sorted, 'latest_unread', 1, undefined, false, false);
    expect(s.ok && s.selected).toEqual([]);
  });

  test('no marker on an unread thread is refused, not guessed', () => {
    const s = selectMessages(sorted, 'latest_unread', 1, undefined, true, false);
    expect(s.ok).toBe(false);
  });
});

describe('ownReadMarker', () => {
  test("reads the guardian's own entry, not another participant's", () => {
    const data = threadData([], {
      recipients: [
        { fullName: 'Anden', mailBoxOwner: { id: 6 }, ...{ lastReadMessageId: 'm-1' } },
        ownRecipient({ lastReadMessageId: 'm-3', lastReadTimestamp: '2026-11-10T09:00:00Z' }),
      ] as NonNullable<ThreadMessagesData['recipients']>,
    });
    expect(ownReadMarker(data)).toEqual({ messageId: 'm-3', at: '2026-11-10T09:00:00Z' });
  });

  test('none when the guardian is not among the participants', () => {
    expect(ownReadMarker(threadData([]))).toBeUndefined();
  });
});

describe('coversListingLatest', () => {
  test('true when the listing’s newest message was fetched', () => {
    expect(
      coversListingLatest(newestFirst(messages(5)), {
        latestMessageId: 'm-5',
        latestSentAt: undefined,
      }),
    ).toBe(true);
  });

  test('false when the listing knows a newer message than the fetched ones', () => {
    expect(
      coversListingLatest(newestFirst(messages(3)), {
        latestMessageId: 'm-5',
        latestSentAt: msg(5).sendDateTime,
      }),
    ).toBe(false);
  });
});

// --- the tool --------------------------------------------------------------

describe('aula.messages.get_latest', () => {
  test('latest returns the newest message only, with subject — no other message text', async () => {
    const t = setup({ pages: [threadData(messages(5))] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
    })) as unknown as Out;
    expect(out.subject).toBe('Tur til skoven');
    expect(texts(out)).toEqual(['Besked nummer 5']);
    const raw = JSON.stringify(out);
    for (const k of [1, 2, 3, 4]) expect(raw).not.toContain(`Besked nummer ${k}`);
    // The other participants' names and read receipts stay out too.
    expect(raw).not.toContain('Anden Forælder');
  });

  test('latest_n returns the n newest, oldest first', async () => {
    const t = setup({ pages: [threadData(messages(5))] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mode: 'latest_n',
      n: 3,
    })) as unknown as Out;
    expect(texts(out)).toEqual(['Besked nummer 3', 'Besked nummer 4', 'Besked nummer 5']);
  });

  test('latest_n reads a further page when the first holds too few', async () => {
    const t = setup({
      pages: [
        threadData([msg(5), msg(4)], { moreMessagesExist: true }),
        threadData([msg(3), msg(2)], { moreMessagesExist: false }),
      ],
    });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mode: 'latest_n',
      n: 3,
    })) as unknown as Out;
    expect(texts(out)).toEqual(['Besked nummer 3', 'Besked nummer 4', 'Besked nummer 5']);
    expect(t.calls.threadData.map((c) => c.page)).toEqual([0, 1]);
  });

  test('latest_unread returns the messages after the own read marker', async () => {
    const t = setup({
      pages: [
        threadData(messages(5), { recipients: [ownRecipient({ lastReadMessageId: 'm-3' })] }),
      ],
    });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mode: 'latest_unread',
    })) as unknown as Out;
    expect(texts(out)).toEqual(['Besked nummer 4', 'Besked nummer 5']);
    expect(out.unreadCount).toBe(2);
  });

  test('latest_unread on a read thread says so, with no messages', async () => {
    const t = setup({
      pages: [
        threadData(messages(5), { recipients: [ownRecipient({ lastReadMessageId: 'm-5' })] }),
      ],
    });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mode: 'latest_unread',
    })) as unknown as Out;
    expect(out.messages).toEqual([]);
    expect(out.note).toBe('no_unread_messages');
  });

  test('n: 1 and 10 are accepted; 0, 11 and a missing n are not', async () => {
    const t = setup({ pages: [threadData(messages(12))] });
    const schema = t.schema();
    const base = { thread_ref: 'thr_x', mode: 'latest_n' };
    expect(schema.safeParse({ ...base, n: 1 }).success).toBe(true);
    expect(schema.safeParse({ ...base, n: 10 }).success).toBe(true);
    expect(schema.safeParse({ ...base, n: 0 }).success).toBe(false);
    expect(schema.safeParse({ ...base, n: 11 }).success).toBe(false);
    const ref = await t.ref();
    const missing = await t.call('aula.messages.get_latest', { thread_ref: ref, mode: 'latest_n' });
    expect(missing.error).toBe('n_required');
    const ten = (await t.call('aula.messages.get_latest', {
      thread_ref: ref,
      mode: 'latest_n',
      n: 10,
    })) as unknown as Out;
    expect(ten.messages).toHaveLength(10);
  });

  test('a thread_ref from another session comes back as a structured error with a next step', async () => {
    const t = setup({ pages: [threadData(messages(2))] });
    const out = await t.call('aula.messages.get_latest', { thread_ref: 'thr_from_yesterday' });
    expect(out.error).toBe('unknown_thread_ref');
    expect(String(out.next)).toContain('aula.messages.list_threads');
    expect(t.calls.threadData).toHaveLength(0);
  });

  test('a sensitive thread is refused before anything is fetched', async () => {
    const t = setup({ listing: [listed({ sensitive: true })], pages: [threadData(messages(2))] });
    const out = await t.call('aula.messages.get_latest', { thread_ref: await t.ref() });
    expect(out.error).toBe('sensitive_thread');
    expect(t.calls.threadData).toHaveLength(0);
  });

  test('a thread only its own payload marks sensitive is withheld (#186)', async () => {
    const t = setup({ pages: [threadData(messages(2), { sensitive: true })] });
    const out = await t.call('aula.messages.get_latest', { thread_ref: await t.ref() });
    expect(out).toMatchObject({ readable: false, error: 'sensitive_withheld' });
    expect(out.messages).toBeUndefined();
    expect(out.subject).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('1001');
  });

  test('a read Aula refuses comes back in the get_thread failure shape (#149)', async () => {
    // Step-up is asked only for sensitive threads: withheld, as upstream's #186 does.
    const t = setup({ pages: [], readThrows: new AulaStepUpRequiredError('step up') });
    const out = await t.call('aula.messages.get_latest', { thread_ref: await t.ref() });
    expect(out).toMatchObject({ readable: false, error: 'sensitive_withheld' });
    expect(out.thread_ref).toBeString();

    const down = setup({
      pages: [],
      readThrows: new AulaApiError('unavailable', 503, 'https://www.aula.dk/api'),
    });
    const out503 = await down.call('aula.messages.get_latest', { thread_ref: await down.ref() });
    expect(out503).toMatchObject({ readable: false, error: 'unreadable', retryable: true });
  });

  test('refuses rather than call an older message the newest', async () => {
    // The listing knows m-9; the thread page only holds up to m-5.
    const t = setup({
      listing: [
        listed({ latestMessage: { id: 'm-9', sendDateTime: msg(9).sendDateTime as string } }),
      ],
      pages: [threadData(messages(5))],
    });
    const out = await t.call('aula.messages.get_latest', { thread_ref: await t.ref() });
    expect(out.error).toBe('newest_message_not_found');
  });
});

describe('aula.messages.get_latest mark', () => {
  test("mark 'none' (default) writes nothing", async () => {
    process.env.AULA_MCP_WRITE = '1';
    const t = setup({ pages: [threadData(messages(5))] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
    })) as unknown as Out;
    expect(out.mark).toBeUndefined();
    expect(t.calls.setLastRead).toEqual([]);
    expect(t.calls.subscriptionStatus).toEqual([]);
  });

  test("mark 'read' moves the read marker to the newest message", async () => {
    process.env.AULA_MCP_WRITE = '1';
    const t = setup({ pages: [threadData(messages(5))] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mark: 'read',
    })) as unknown as Out;
    expect(t.calls.setLastRead).toEqual([[1001, 'm-5']]);
    expect(out.mark).toMatchObject({ requested: 'read', done: true });
  });

  test("mark 'unread' flips the subscription and reports verified from the Unread listing", async () => {
    process.env.AULA_MCP_WRITE = '1';
    const t = setup({ pages: [threadData(messages(5))], unreadAfter: [listed()] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mark: 'unread',
    })) as unknown as Out;
    expect(t.calls.subscriptionStatus).toEqual([[[9001], false]]);
    expect(out.mark).toMatchObject({ requested: 'unread', done: true, verified: true });
  });

  test("mark 'unread' that Aula does not reflect is reported as unverified", async () => {
    process.env.AULA_MCP_WRITE = '1';
    const t = setup({ pages: [threadData(messages(5))], unreadAfter: [] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mark: 'unread',
    })) as unknown as Out;
    expect(out.mark).toMatchObject({ done: true, verified: false });
  });

  test('without AULA_MCP_WRITE=1 nothing is marked, but the messages still come back', async () => {
    delete process.env.AULA_MCP_WRITE;
    const t = setup({ pages: [threadData(messages(5))] });
    const out = (await t.call('aula.messages.get_latest', {
      thread_ref: await t.ref(),
      mark: 'read',
    })) as unknown as Out;
    expect(texts(out)).toEqual(['Besked nummer 5']);
    expect(out.mark).toMatchObject({ done: false, error: 'writes_disabled' });
    expect(t.calls.setLastRead).toEqual([]);
  });

  // Measured live 2026-11-23: Aula answered updateSubscriptionStatus with HTTP
  // 400. A rejected mark must not take the messages that were read with it.
  test('a mark Aula rejects comes back as aula_rejected, with the messages', async () => {
    process.env.AULA_MCP_WRITE = '1';
    const rejected = new AulaApiError(
      'API returned status 400',
      400,
      'https://example.invalid',
      '',
    );
    for (const mark of ['unread', 'read'] as const) {
      const t = setup({ pages: [threadData(messages(5))], markThrows: rejected });
      const out = (await t.call('aula.messages.get_latest', {
        thread_ref: await t.ref(),
        mark,
      })) as unknown as Out;
      expect(texts(out)).toEqual(['Besked nummer 5']);
      expect(out.mark).toMatchObject({
        requested: mark,
        done: false,
        error: 'aula_rejected',
        status: 400,
      });
      // Nothing is read back after a rejected write.
      expect(t.calls.unreadListing).toBe(0);
    }
  });
});
