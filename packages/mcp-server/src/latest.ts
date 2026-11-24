/**
 * aula.messages.get_latest — only the messages the user asked about, not the
 * whole thread.
 *
 * Why it exists: get_thread returns the thread object as Aula sends it. On
 * 2026-11-15 that was 50,438 characters for a thread whose newest message was
 * four lines — every earlier message, every participant and their read
 * receipts. An agent asked "what did the teacher just write" needs the newest
 * message, the unread ones, or the last few, each with sender, time and the
 * whole text.
 *
 * Kept apart from the tool registration so the selection rules can be tested
 * without a server.
 */

import {
  htmlToText,
  type ThreadMessage,
  type ThreadMessageAttachment,
  type ThreadMessagesData,
} from '@aula-mcp/aula-client';

/** Upper bound for `n`, and for how many unread messages one call returns. */
export const MAX_LATEST_N = 10;

/** Thread pages read at most before giving up on finding more messages. */
export const MAX_THREAD_PAGES = 3;

export type LatestMode = 'latest' | 'latest_unread' | 'latest_n';

export interface ReadableMessage {
  sender: string | null;
  senderRole?: string;
  sentAt: string | null;
  /** The whole message as plain text — paragraphs kept, never cut. */
  text: string;
  /** File names only; the files are fetched with aula.messages.get_attachment. */
  attachments: string[];
}

function attachmentName(a: ThreadMessageAttachment): string {
  return a.file?.name ?? a.media?.file?.name ?? '(unnamed attachment)';
}

/** One message as the user should read it: who, when, all of the text. */
export function readableMessage(m: ThreadMessage): ReadableMessage {
  const html = m.text?.html;
  const text = html ? htmlToText(html) : (m.text?.plain ?? '').trim();
  const role = m.sender?.mailBoxOwner?.portalRole;
  return {
    sender: m.sender?.fullName ?? null,
    ...(role !== undefined ? { senderRole: role } : {}),
    sentAt: m.sendDateTime ?? null,
    text,
    attachments: (m.attachments ?? []).map(attachmentName),
  };
}

const timeOf = (m: { sendDateTime?: string }): number => {
  const t = Date.parse(m.sendDateTime ?? '');
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
};

/**
 * Newest first, by `sendDateTime`. The order Aula returns messages in has not
 * been measured, so it is not relied on; undated messages sort last and keep
 * their relative order (Array.prototype.sort is stable).
 */
export function newestFirst(messages: readonly ThreadMessage[]): ThreadMessage[] {
  return [...messages].sort((a, b) => timeOf(b) - timeOf(a));
}

/** Where the guardian's own read marker stands in this thread. */
export interface ReadMarker {
  messageId?: string;
  at?: string;
}

/**
 * The guardian's own read marker from the opened thread: the participant
 * whose mailbox is the thread's `mailBoxOwner`. Measured 2026-10-10 on the
 * listing, each participant carries `lastReadMessageId` and
 * `lastReadTimestamp`; Aula's app model spells the latter
 * `lastReadTimeStamp`, so both are read. Undefined when the guardian is not
 * among the participants or carries no marker — the caller then falls back
 * to the listing's read flag instead of guessing.
 */
export function ownReadMarker(data: ThreadMessagesData): ReadMarker | undefined {
  const ownId = data.mailBoxOwner?.id;
  if (ownId === undefined) return undefined;
  const own = (data.recipients ?? []).find((r) => r.mailBoxOwner?.id === ownId) as
    | { lastReadMessageId?: unknown; lastReadTimestamp?: unknown; lastReadTimeStamp?: unknown }
    | undefined;
  if (own === undefined) return undefined;
  const id = own.lastReadMessageId;
  const at = own.lastReadTimestamp ?? own.lastReadTimeStamp;
  const marker: ReadMarker = {
    ...(typeof id === 'string' || typeof id === 'number' ? { messageId: String(id) } : {}),
    ...(typeof at === 'string' && at.length > 0 ? { at } : {}),
  };
  return marker.messageId === undefined && marker.at === undefined ? undefined : marker;
}

export type Selection =
  | {
      ok: true;
      /** Newest first. */
      selected: ThreadMessage[];
      /** latest_unread only: more unread messages exist than were returned. */
      moreUnread?: boolean;
      /** latest_unread only: what decided which messages are unread. */
      unreadSource?: 'read_marker' | 'listing';
      /** The selection may continue past the messages fetched so far. */
      needsMore: boolean;
    }
  | { ok: false; error: 'unread_state_unknown'; message: string };

/**
 * Which messages a mode returns, from messages sorted newest first.
 *
 * Unread = newer than the guardian's own read marker: everything before the
 * marker's message id, or — when that id is not among the fetched messages —
 * everything sent after the marker's timestamp. With no marker at all only
 * the listing's thread-level flag is known: a read thread has no unread
 * messages, but for an unread one there is no telling how many, so that is
 * refused rather than guessed.
 */
export function selectMessages(
  sorted: readonly ThreadMessage[],
  mode: LatestMode,
  n: number,
  marker: ReadMarker | undefined,
  listingUnread: boolean | undefined,
  moreInThread: boolean,
): Selection {
  if (mode === 'latest') {
    return {
      ok: true,
      selected: sorted.slice(0, 1),
      needsMore: sorted.length === 0 && moreInThread,
    };
  }
  if (mode === 'latest_n') {
    return {
      ok: true,
      selected: sorted.slice(0, n),
      needsMore: sorted.length < n && moreInThread,
    };
  }

  // latest_unread
  if (marker === undefined) {
    if (listingUnread === false) {
      return { ok: true, selected: [], unreadSource: 'listing', needsMore: false };
    }
    return {
      ok: false,
      error: 'unread_state_unknown',
      message:
        'Aula did not say which messages in this thread you have read, so the unread ones ' +
        "cannot be told apart. Use mode 'latest' or 'latest_n' instead.",
    };
  }
  const byId =
    marker.messageId !== undefined
      ? sorted.findIndex((m) => m.id !== undefined && String(m.id) === marker.messageId)
      : -1;
  let unread: ThreadMessage[];
  let reachedMarker: boolean;
  if (byId >= 0) {
    unread = sorted.slice(0, byId);
    reachedMarker = true;
  } else if (marker.at !== undefined) {
    const at = Date.parse(marker.at);
    if (Number.isNaN(at)) {
      return {
        ok: false,
        error: 'unread_state_unknown',
        message: "The read marker's time could not be read. Use mode 'latest' or 'latest_n'.",
      };
    }
    unread = sorted.filter((m) => timeOf(m) > at);
    reachedMarker = unread.length < sorted.length;
  } else {
    // A marker id that is not among the fetched messages and no time to fall
    // back on: it may be on an older page, or the thread may be all unread.
    if (moreInThread) return { ok: true, selected: [], needsMore: true };
    return {
      ok: false,
      error: 'unread_state_unknown',
      message:
        "The read marker points at a message that was not found in the thread. Use mode 'latest' " +
        "or 'latest_n'.",
    };
  }
  return {
    ok: true,
    selected: unread.slice(0, MAX_LATEST_N),
    ...(unread.length > MAX_LATEST_N ? { moreUnread: true } : {}),
    unreadSource: 'read_marker',
    needsMore: !reachedMarker && moreInThread && unread.length <= MAX_LATEST_N,
  };
}

/**
 * Guards against the one silent failure: showing an older message as "the
 * latest". The listing's newest message must be among the fetched ones, or
 * no newer than the newest fetched — if the listing knows a newer one, the
 * thread's pages did not start where this code assumes they do.
 */
export function coversListingLatest(
  sorted: readonly ThreadMessage[],
  listing: { latestMessageId: string | undefined; latestSentAt: string | undefined },
): boolean {
  if (listing.latestMessageId !== undefined) {
    if (sorted.some((m) => m.id !== undefined && String(m.id) === listing.latestMessageId)) {
      return true;
    }
  }
  if (listing.latestSentAt === undefined) return true;
  const listed = Date.parse(listing.latestSentAt);
  if (Number.isNaN(listed)) return true;
  const newest = sorted[0];
  return newest !== undefined && timeOf(newest) >= listed;
}

/** `moreMessagesExist` on the opened thread — in Aula's app model, not in ours. */
export function moreMessagesExist(data: ThreadMessagesData): boolean {
  return (data as { moreMessagesExist?: unknown }).moreMessagesExist === true;
}
