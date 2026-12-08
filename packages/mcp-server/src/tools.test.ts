import { afterEach, describe, expect, test } from 'bun:test';
import { TokenStoreError } from '@aula-mcp/aula-auth';
import {
  AulaApiError,
  AulaStepUpRequiredError,
  type CalendarEvent,
  htmlToText,
  type TabulexChildAccess,
} from '@aula-mcp/aula-client';
import {
  annotateParallelEvents,
  createTabulexChildRefs,
  describeReadFailure,
  extractPostLinks,
  guardTabulex,
  plainTextToHtml,
  previewMessage,
  redactCprFromError,
  registerTools,
  slimPost,
  slimPostAttachment,
  stripTabulexRaw,
  validateSetTemplateArgs,
} from './tools.ts';

// Tests toggle AULA_MCP_SENSITIVE; never let a failed assertion leak it into the next test.
afterEach(() => {
  delete process.env.AULA_MCP_SENSITIVE;
});

describe('validateSetTemplateArgs', () => {
  test('picked_up_by needs pickedUpBy', () => {
    expect(validateSetTemplateArgs({ activityType: 'picked_up_by' })[0]).toContain('pickedUpBy');
    expect(validateSetTemplateArgs({ activityType: 'picked_up_by', pickedUpBy: 'Far' })).toEqual(
      [],
    );
  });

  test('go_home_with needs pickedUpBy', () => {
    expect(validateSetTemplateArgs({ activityType: 'go_home_with' })[0]).toContain('pickedUpBy');
  });

  test('self_decider needs both window times', () => {
    expect(
      validateSetTemplateArgs({ activityType: 'self_decider', selfDeciderStartTime: '14:00' })[0],
    ).toContain('self_decider');
    expect(
      validateSetTemplateArgs({
        activityType: 'self_decider',
        selfDeciderStartTime: '14:00',
        selfDeciderEndTime: '16:00',
      }),
    ).toEqual([]);
  });

  test('send_home with no extra fields is fine', () => {
    expect(validateSetTemplateArgs({ activityType: 'send_home' })).toEqual([]);
  });

  test('a repeating template needs repeatUntil', () => {
    expect(validateSetTemplateArgs({ activityType: 'send_home', repeat: 'weekly' })[0]).toContain(
      'repeatUntil',
    );
    expect(
      validateSetTemplateArgs({
        activityType: 'send_home',
        repeat: 'weekly',
        repeatUntil: '2026-06-30',
      }),
    ).toEqual([]);
  });

  test('a one-off (repeat never / unset) does not need repeatUntil', () => {
    expect(validateSetTemplateArgs({ activityType: 'send_home', repeat: 'never' })).toEqual([]);
    expect(validateSetTemplateArgs({ activityType: 'send_home' })).toEqual([]);
  });
});

/**
 * aula.messages.mark_read is registered only when AULA_MCP_WRITE=1. It takes
 * the same thread addressing as get_thread (a thread_ref from the listing, or
 * a legacy id the listing has shown), refuses sensitive threads, and resolves
 * the newest message itself. Capture the handlers off a stub McpServer rather
 * than driving the whole transport — the registration shape is all we need.
 */
describe('aula.messages.mark_read', () => {
  type ToolHandler = (args: Record<string, unknown>) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
  }>;

  /** `state.pages` models Aula's 20-per-page paging: one array per page. It
   *  can be swapped between the listing and the write. */
  function register(pages: unknown[][]): {
    list: (args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    markRead: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    state: { pages: unknown[][] };
    calls: Array<[number, string]>;
    pagesRequested: number[];
  } {
    const state = { pages };
    const calls: Array<[number, string]> = [];
    const pagesRequested: number[] = [];
    const fakeClient = {
      async getThreadsPage({ page = 0 }: { page?: number } = {}) {
        pagesRequested.push(page);
        return {
          threads: state.pages[page] ?? [],
          page,
          hasMorePages: page + 1 < state.pages.length,
        };
      },
      async setLastReadMessage(threadId: number, messageId: string) {
        calls.push([threadId, messageId]);
        return { ok: true };
      },
    };
    const context = {
      async getClient() {
        return fakeClient;
      },
      async getGuardianUserId() {
        return '5000';
      },
    };
    const handlers = new Map<string, ToolHandler>();
    const server = {
      registerTool(name: string, _config: unknown, fn: ToolHandler) {
        handlers.set(name, fn);
      },
    };
    const previous = process.env.AULA_MCP_WRITE;
    process.env.AULA_MCP_WRITE = '1';
    try {
      // biome-ignore lint/suspicious/noExplicitAny: structural stubs for McpServer/AulaContext
      registerTools(server as any, context as any);
    } finally {
      if (previous === undefined) delete process.env.AULA_MCP_WRITE;
      else process.env.AULA_MCP_WRITE = previous;
    }
    const call = async (name: string, args: Record<string, unknown>) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`${name} was not registered`);
      const res = await handler(args);
      const [first] = res.content;
      if (!first) throw new Error('tool returned no content');
      return JSON.parse(first.text) as Record<string, unknown>;
    };
    return {
      list: (args = {}) => call('aula.messages.list_threads', args),
      markRead: (args) => call('aula.messages.mark_read', args),
      state,
      calls,
      pagesRequested,
    };
  }

  /** The thread_ref the listing gave the thread with `subject`; `null` for the
   *  one sensitive row, which the listing withholds without a subject. */
  function refOf(listing: Record<string, unknown>, subject: string | null): string {
    const threads = listing.threads as Array<{
      subject?: string;
      thread_ref: string;
      withheld?: boolean;
    }>;
    const found = threads.find((t) =>
      subject === null ? t.withheld === true : t.subject === subject,
    );
    if (!found) throw new Error(`no listed thread with subject ${subject}`);
    return found.thread_ref;
  }

  test('marks the newest message of the thread a thread_ref points at', async () => {
    const { list, markRead, calls } = register([
      [
        { id: 7, subject: 'a', latestMessage: { id: 'aaa.1' } },
        { id: 42, subject: 'b', latestMessage: { id: 'bbb.2' } },
      ],
    ]);
    const ref = refOf(await list(), 'b');
    const out = await markRead({ thread_ref: ref });
    expect(calls).toEqual([[42, 'bbb.2']]);
    expect(out.ok).toBe(true);
    expect(out.thread_ref).toBe(ref);
    // The raw id stays out of the answer when the caller used a ref.
    expect(out.threadId).toBeUndefined();
  });

  test('pages past the first 20 to find an older thread', async () => {
    const { list, markRead, calls, pagesRequested } = register([
      [{ id: 7, subject: 'a', latestMessage: { id: 'aaa.1' } }],
      [{ id: 8, subject: 'b', latestMessage: { id: 'bbb.2' } }],
      [{ id: 42, subject: 'c', latestMessage: { id: 'ccc.3' } }],
    ]);
    const ref = refOf(await list({ page: 2 }), 'c');
    pagesRequested.length = 0;
    await markRead({ thread_ref: ref });
    expect(pagesRequested).toEqual([0, 1, 2]);
    expect(calls).toEqual([[42, 'ccc.3']]);
  });

  test('stops paging when Aula says there are no more pages, and writes nothing', async () => {
    const { list, markRead, state, calls, pagesRequested } = register([
      [{ id: 42, subject: 'x', latestMessage: { id: 'xxx.1' } }],
    ]);
    const ref = refOf(await list(), 'x');
    // The thread has since dropped out of the listing.
    state.pages = [
      [{ id: 7, subject: 'a', latestMessage: { id: 'aaa.1' } }],
      [{ id: 8, subject: 'b', latestMessage: { id: 'bbb.2' } }],
    ];
    pagesRequested.length = 0;
    const out = await markRead({ thread_ref: ref });
    expect(pagesRequested).toEqual([0, 1]);
    expect(calls).toEqual([]);
    expect(out.error).toBe('message_id_unresolved');
  });

  test('reports message_id_unresolved rather than writing a bogus marker', async () => {
    const { list, markRead, calls } = register([[{ id: 42, subject: 'x' }]]);
    const out = await markRead({ thread_ref: refOf(await list(), 'x') });
    expect(calls).toEqual([]);
    expect(out.error).toBe('message_id_unresolved');
  });

  test('refuses a thread the listing marked sensitive, before any lookup', async () => {
    const { list, markRead, calls, pagesRequested } = register([
      [{ id: 42, subject: 'fortroligt', sensitive: true, latestMessage: { id: 'sss.1' } }],
    ]);
    const ref = refOf(await list(), null);
    pagesRequested.length = 0;
    const out = await markRead({ thread_ref: ref });
    expect(out.error).toBe('sensitive_thread');
    expect(calls).toEqual([]);
    expect(pagesRequested).toEqual([]);
  });

  test('refuses when the thread turns sensitive between listing and write', async () => {
    const { list, markRead, state, calls } = register([
      [{ id: 42, subject: 'x', latestMessage: { id: 'xxx.1' } }],
    ]);
    const ref = refOf(await list(), 'x');
    state.pages = [[{ id: 42, subject: 'x', sensitive: true, latestMessage: { id: 'xxx.1' } }]];
    const out = await markRead({ thread_ref: ref });
    expect(out.error).toBe('sensitive_thread');
    expect(calls).toEqual([]);
  });

  test('a legacy threadId works only once a listing has shown the thread', async () => {
    const { list, markRead, calls } = register([
      [{ id: 42, subject: 'x', latestMessage: { id: 'xxx.1' } }],
    ]);
    await expect(markRead({ threadId: 42 })).rejects.toThrow(/list_threads/);
    expect(calls).toEqual([]);
    await list();
    const out = await markRead({ threadId: 42 });
    expect(calls).toEqual([[42, 'xxx.1']]);
    expect(out.threadId).toBe(42);
  });

  test('is not registered without AULA_MCP_WRITE=1', () => {
    let seen = false;
    const server = {
      registerTool(name: string) {
        if (name === 'aula.messages.mark_read') seen = true;
      },
    };
    const previous = process.env.AULA_MCP_WRITE;
    delete process.env.AULA_MCP_WRITE;
    try {
      // biome-ignore lint/suspicious/noExplicitAny: structural stub for McpServer
      registerTools(server as any, {} as any);
    } finally {
      if (previous !== undefined) process.env.AULA_MCP_WRITE = previous;
    }
    expect(seen).toBe(false);
  });
});

describe('describeReadFailure', () => {
  test('classifies step-up, expired session, network and unknown', () => {
    expect(describeReadFailure(new AulaStepUpRequiredError('x')).error).toBe('step_up_required');
    expect(describeReadFailure(new AulaApiError('x', 401, 'https://a/b', '')).error).toBe(
      'session_expired',
    );
    const server = describeReadFailure(new AulaApiError('x', 500, 'https://a/b', ''));
    expect(server).toMatchObject({ error: 'unreadable', retryable: true });
    expect(describeReadFailure(new TypeError('fetch failed')).error).toBe('network');
    expect(describeReadFailure(new Error('boom')).error).toBe('unreadable');
  });

  test('410 is a retired API version, not an expired session', () => {
    const out = describeReadFailure(new AulaApiError('x', 410, 'https://a/b', ''));
    expect(out).toMatchObject({ error: 'unreadable', retryable: false });
  });

  test('missing tokens on disk is session_expired; other token store errors are not', () => {
    const missing = new TokenStoreError('No tokens on disk. Run `aula login` first.');
    expect(describeReadFailure(missing).error).toBe('session_expired');
    expect(describeReadFailure(new TokenStoreError('Token file is not valid JSON')).error).toBe(
      'unreadable',
    );
    expect(describeReadFailure(new Error('No tokens here')).error).toBe('unreadable');
  });

  test('never echoes raw error text for non-step-up failures', () => {
    const out = describeReadFailure(new Error('access_token=SECRET'));
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });
});

describe('previewMessage', () => {
  test('short messages come back whole', () => {
    const p = previewMessage({
      text: { html: '<p>Husk badetøj</p>' },
      sender: { fullName: 'Lærer' },
      sendDateTime: '2026-10-29T08:00:00+01:00',
    });
    expect(p.text).toBe('Husk badetøj');
    expect(p.needsSummary).toBe(false);
    expect(p.excerpt).toBeUndefined();
    expect(p.sender).toBe('Lærer');
  });

  test('long messages get an excerpt and a summarise flag, not the full text', () => {
    const long = `${'ord '.repeat(400)}slut`;
    const p = previewMessage({ text: { plain: long }, attachments: [{}] });
    expect(p.needsSummary).toBe(true);
    expect(p.text).toBeUndefined();
    expect(p.excerpt?.length).toBeLessThan(320);
    expect(p.excerpt?.endsWith('…')).toBe(true);
    expect(p.length).toBe(long.length);
    expect(p.hasAttachments).toBe(true);
  });
});

describe('aula.messages.list_threads content', () => {
  type H = (a: { includeContent?: 'unread' | 'all' | 'none' }) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
  }>;

  function run(
    getMessages: (id: number) => Promise<{ messages: unknown[]; sensitive?: boolean }>,
    threads: Array<Record<string, unknown>> = [
      { id: 1, read: false },
      { id: 2, read: true },
    ],
  ): (a: { includeContent?: 'unread' | 'all' | 'none' }) => Promise<Record<string, unknown>> {
    const client = {
      async getThreadsPage() {
        return { threads, page: 0, hasMorePages: false };
      },
      getMessagesForThread: getMessages,
    };
    const context = {
      async getClient() {
        return client;
      },
      async getGuardianUserId() {
        return '5000';
      },
    };
    let handler: H | undefined;
    const server = {
      registerTool(name: string, _c: unknown, fn: H) {
        if (name === 'aula.messages.list_threads') handler = fn;
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: structural stubs for McpServer/AulaContext
    registerTools(server as any, context as any);
    if (!handler) throw new Error('list_threads was not registered');
    const h = handler;
    return async (a) => {
      const first = (await h(a)).content[0];
      if (!first) throw new Error('no content');
      return JSON.parse(first.text) as Record<string, unknown>;
    };
  }

  test('adds the newest message to each thread and marks unreadable ones', async () => {
    process.env.AULA_MCP_SENSITIVE = '1';
    const list = run(async (id) => {
      if (id === 2) throw new AulaStepUpRequiredError('step up');
      return {
        messages: [
          { text: { plain: 'gammel' }, sendDateTime: '2026-10-01' },
          { text: { plain: 'nyeste' }, sendDateTime: '2026-10-02' },
        ],
      };
    });
    const out = (await list({ includeContent: 'all' })) as {
      threads: Array<{ latest: Record<string, unknown> }>;
    };
    expect(out.threads[0]?.latest.text).toBe('nyeste');
    expect(out.threads[0]?.latest.readable).toBe(true);
    // The compact listing hands out a thread_ref, never the raw id.
    const blocked = out.threads[1] as unknown as { thread_ref?: string; id?: number };
    expect(blocked.thread_ref).toBeString();
    expect(blocked.id).toBeUndefined();
    expect(out.threads[1]?.latest).toMatchObject({
      readable: false,
      error: 'step_up_required',
      retryable: true,
    });
    expect(String(out.threads[1]?.latest.action)).toContain('aula login');
    delete process.env.AULA_MCP_SENSITIVE;
  });

  describe('sensitive threads', () => {
    const sensitiveRow = {
      id: 3,
      read: false,
      sensitive: true,
      subject: 'Bekymring om trivsel',
      lastMessage: { sendDateTime: '2026-12-01T08:00:00', sender: { fullName: 'Lærer' } },
      latestMessage: { id: 'm.1', sendDateTime: '2026-12-01T08:00:00' },
      regardingChildren: [{ displayName: 'Barn' }],
      webUrl: 'https://www.aula.dk/portal/#/beskeder/3',
    };

    test('withheld by default: no subject, sender, participants or content', async () => {
      delete process.env.AULA_MCP_SENSITIVE;
      const fetched: number[] = [];
      const list = run(
        async (id) => {
          fetched.push(id);
          return { messages: [{ text: { plain: 'hemmeligt' }, sendDateTime: '2026-12-01' }] };
        },
        [{ id: 1, read: false }, sensitiveRow],
      );
      const out = (await list({ includeContent: 'all' })) as {
        threads: Array<Record<string, unknown>>;
      };
      expect(fetched).toEqual([1]);
      const row = out.threads[1] ?? {};
      expect(row).toMatchObject({ sensitive: true, withheld: true, unread: true });
      expect(row).not.toHaveProperty('id');
      expect(row.latest).toMatchObject({ readable: false, error: 'sensitive_withheld' });
      const text = JSON.stringify(row);
      for (const leak of ['Bekymring', 'Lærer', 'Barn', 'hemmeligt']) {
        expect(text).not.toContain(leak);
      }
    });

    test("withheld with includeContent: 'none' too", async () => {
      delete process.env.AULA_MCP_SENSITIVE;
      const list = run(async () => ({ messages: [] }), [sensitiveRow]);
      const out = (await list({ includeContent: 'none' })) as {
        threads: Array<Record<string, unknown>>;
      };
      expect(JSON.stringify(out.threads)).not.toContain('Bekymring');
      expect(out.threads[0]).toMatchObject({ withheld: true });
      expect(out.threads[0]).not.toHaveProperty('id');
    });

    test('withheld when only the thread payload carries the flag', async () => {
      delete process.env.AULA_MCP_SENSITIVE;
      const list = run(
        async () => ({ sensitive: true, messages: [{ text: { plain: 'hemmeligt' } }] }),
        [{ id: 4, read: false, subject: 'Skjult emne' }],
      );
      const out = (await list({})) as { threads: Array<Record<string, unknown>> };
      expect(JSON.stringify(out.threads)).not.toContain('hemmeligt');
      expect(JSON.stringify(out.threads)).not.toContain('Skjult emne');
      expect(out.threads[0]).toMatchObject({ withheld: true });
      expect(out.threads[0]).not.toHaveProperty('id');
    });

    test('a step-up refusal is withheld like any sensitive thread', async () => {
      delete process.env.AULA_MCP_SENSITIVE;
      const list = run(async () => {
        throw new AulaStepUpRequiredError('step up');
      }, [{ id: 5, read: false, subject: 'Skjult emne' }]);
      const out = (await list({})) as { threads: Array<Record<string, unknown>> };
      expect(out.threads[0]?.latest).toMatchObject({ error: 'sensitive_withheld' });
      expect(JSON.stringify(out.threads)).not.toContain('Skjult emne');
    });

    // Stricter than upstream: the flag shows the row, but its text is read
    // only through aula.sensitive.* — the listing never fetches it.
    test('AULA_MCP_SENSITIVE=1 shows the row but never fetches its text', async () => {
      process.env.AULA_MCP_SENSITIVE = '1';
      let fetches = 0;
      const list = run(async () => {
        fetches += 1;
        return { sensitive: true, messages: [{ text: { plain: 'hemmeligt' } }] };
      }, [sensitiveRow]);
      const out = (await list({ includeContent: 'all' })) as {
        threads: Array<Record<string, unknown>>;
      };
      delete process.env.AULA_MCP_SENSITIVE;
      expect(out.threads[0]?.subject).toBe('Bekymring om trivsel');
      expect(fetches).toBe(0);
      expect(JSON.stringify(out)).not.toContain('hemmeligt');
    });
  });

  test('by default only unread threads are fetched', async () => {
    const fetched: number[] = [];
    const list = run(async (id) => {
      fetched.push(id);
      return { messages: [{ text: { plain: 'ny' }, sendDateTime: '2026-10-02' }] };
    });
    const out = (await list({})) as { threads: Array<Record<string, unknown>> };
    expect(fetched).toEqual([1]);
    expect(out.threads[0]?.latest).toBeDefined();
    expect(out.threads[1]?.latest).toBeUndefined();
  });

  test("includeContent: 'none' skips the per-thread fetch", async () => {
    let fetched = 0;
    const list = run(async () => {
      fetched++;
      return { messages: [] };
    });
    const out = (await list({ includeContent: 'none' })) as {
      threads: Array<Record<string, unknown>>;
    };
    expect(fetched).toBe(0);
    expect(out.threads[0]?.latest).toBeUndefined();
  });

  // The consent gate: a sensitive thread's body is read only through
  // aula.sensitive.prepare_read. A token carrying the sensitive scope lets
  // getMessagesForThread succeed, so the fake here answers for every id —
  // only the listing's own gate can keep the body out.
  for (const includeContent of ['unread', 'all'] as const) {
    test(`a sensitive thread gets no preview and no fetch (includeContent: ${includeContent})`, async () => {
      const fetched: number[] = [];
      const list = run(
        async (id) => {
          fetched.push(id);
          return { messages: [{ text: { plain: `body of ${id}` }, sendDateTime: '2026-10-02' }] };
        },
        [
          { id: 1, read: false },
          {
            id: 2,
            read: false,
            sensitive: true,
            subject: 'Fortroligt',
            latestMessage: { sendDateTime: '2026-10-02', text: { html: '<p>body of 2</p>' } },
          },
        ],
      );
      const out = (await list({ includeContent })) as {
        threads: Array<{ sensitive?: boolean; latest?: Record<string, unknown> }>;
      };
      // Known positive: the ordinary unread thread IS fetched and previewed.
      expect(fetched).toContain(1);
      expect(out.threads[0]?.latest?.text).toBe('body of 1');
      // Known negative: the sensitive one is not.
      expect(fetched).not.toContain(2);
      const sensitive = out.threads[1];
      expect(sensitive?.sensitive).toBe(true);
      expect(sensitive?.latest?.text).toBeUndefined();
      expect(sensitive?.latest?.excerpt).toBeUndefined();
      expect(sensitive?.latest?.preview).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain('body of 2');
    });
  }
});

describe('plainTextToHtml', () => {
  test('escapes markup and builds paragraphs and line breaks', () => {
    expect(plainTextToHtml('Hej <b>&\nTak\n\nVenlig hilsen')).toBe(
      '<p>Hej &lt;b&gt;&amp;<br>Tak</p><p>Venlig hilsen</p>',
    );
  });
});

describe('aula.messages.reply', () => {
  type Args = { threadId: number; text: string; send?: boolean };
  type Handler = (a: Record<string, unknown>) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
  }>;

  /**
   * Thread 42 is ordinary, 43 is marked sensitive by the listing. Thread 44
   * is ordinary in the first listing and sensitive in every later one — a
   * thread that became sensitive after the agent last listed.
   */
  function register(): {
    reply: (a: Args) => Promise<Record<string, unknown>>;
    list: () => Promise<unknown>;
    sent: unknown[][];
  } {
    const sent: unknown[][] = [];
    let listings = 0;
    const client = {
      async replyToThread(id: number, html: string) {
        sent.push([id, html]);
        return { ok: true };
      },
      async getThreadsPage() {
        listings++;
        return {
          threads: [
            { id: 42, read: true, subject: 'Tur' },
            { id: 43, read: true, subject: 'Fortroligt', sensitive: true },
            { id: 44, read: true, subject: 'Senere fortroligt', sensitive: listings > 1 },
          ],
          page: 0,
          hasMorePages: false,
        };
      },
    };
    const context = {
      async getClient() {
        return client;
      },
      async getGuardianUserId() {
        return '5000';
      },
    };
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _c: unknown, fn: Handler) {
        handlers.set(name, fn);
      },
    };
    const previous = process.env.AULA_MCP_WRITE;
    process.env.AULA_MCP_WRITE = '1';
    try {
      // biome-ignore lint/suspicious/noExplicitAny: structural stubs for McpServer/AulaContext
      registerTools(server as any, context as any);
    } finally {
      if (previous === undefined) delete process.env.AULA_MCP_WRITE;
      else process.env.AULA_MCP_WRITE = previous;
    }
    const call = async (name: string, a: Record<string, unknown>) => {
      const h = handlers.get(name);
      if (!h) throw new Error(`${name} was not registered`);
      const first = (await h(a)).content[0];
      if (!first) throw new Error('tool returned no content');
      return JSON.parse(first.text) as Record<string, unknown>;
    };
    return {
      reply: (a) => call('aula.messages.reply', a),
      list: () => call('aula.messages.list_threads', { includeContent: 'none' }),
      sent,
    };
  }

  test('without send it only previews and posts nothing', async () => {
    const { reply, list, sent } = register();
    await list();
    const out = await reply({ threadId: 42, text: 'Tak' });
    expect(out.sent).toBe(false);
    expect(sent).toEqual([]);
  });

  test('send: true posts the HTML-encoded text', async () => {
    const { reply, list, sent } = register();
    await list();
    const out = await reply({ threadId: 42, text: 'Tak <3', send: true });
    expect(out.sent).toBe(true);
    expect(sent).toEqual([[42, '<p>Tak &lt;3</p>']]);
  });

  // The consent gate: a thread the listing marks sensitive is answered only
  // through aula.sensitive.prepare_reply. Thread 42 is the known positive in
  // the test above; 43 must be refused, preview and send alike.
  test('a sensitive thread is refused, with no preview and nothing sent', async () => {
    const { reply, list, sent } = register();
    await list();
    const preview = await reply({ threadId: 43, text: 'Tak' });
    expect(preview.error).toBe('sensitive_thread');
    expect(preview.sent).toBeUndefined();
    const send = await reply({ threadId: 43, text: 'Tak', send: true });
    expect(send.error).toBe('sensitive_thread');
    expect(sent).toEqual([]);
  });

  test('a thread that became sensitive after the last listing is not sent to', async () => {
    const { reply, list, sent } = register();
    await list(); // 44 is ordinary here
    // The preview still relies on that listing…
    expect((await reply({ threadId: 44, text: 'Tak' })).sent).toBe(false);
    // …but the send asks Aula again and finds it sensitive now.
    const out = await reply({ threadId: 44, text: 'Tak', send: true });
    expect(out.error).toBe('sensitive_thread');
    expect(sent).toEqual([]);
  });

  test('a raw id no listing has shown is refused before anything is sent', async () => {
    const { reply, sent } = register();
    await expect(reply({ threadId: 43, text: 'Tak', send: true })).rejects.toThrow(/list_threads/);
    expect(sent).toEqual([]);
  });
});

describe('htmlToText', () => {
  test('block-level tags become line breaks, inline markup is dropped', () => {
    expect(htmlToText('<p>Husk badetøj</p><p>og håndklæde</p>')).toBe('Husk badetøj\nog håndklæde');
    expect(htmlToText('Line one<br/>Line two')).toBe('Line one\nLine two');
    expect(htmlToText('<div><strong>Fed</strong> tekst</div>')).toBe('Fed tekst');
  });

  test('decodes the entities Aula actually emits', () => {
    expect(htmlToText('Mor &amp; far')).toBe('Mor & far');
    expect(htmlToText('a&nbsp;b')).toBe('a b');
    expect(htmlToText('&lt;ikke en tag&gt;')).toBe('<ikke en tag>');
  });

  test('collapses runs of blank lines and trims', () => {
    expect(htmlToText('<p>a</p><p></p><p></p><p>b</p>')).toBe('a\n\nb');
  });

  test('empty content is empty, not "undefined"', () => {
    expect(htmlToText('')).toBe('');
  });
});

describe('slimPost', () => {
  test('keeps the fields a reader and get_attachment need', () => {
    const slim = slimPost({
      id: 42,
      title: 'Sommerfest',
      publishAt: '2026-06-01T10:00:00+02:00',
      isImportant: true,
      content: { html: '<p>Kom glad</p>' },
      ownerProfile: {
        fullName: 'Lærer Hansen',
        institution: { institutionName: 'Klub Solsikken' },
      },
      attachments: [
        { file: { name: 'plan.pdf', url: 'https://cdn/plan.pdf', mediaType: 'application/pdf' } },
      ],
    });

    expect(slim.id).toBe(42);
    expect(slim.title).toBe('Sommerfest');
    expect(slim.date).toBe('2026-06-01T10:00:00+02:00');
    expect(slim.author).toBe('Lærer Hansen');
    // institutionName is what tells school and club apart at a glance.
    expect(slim.institution).toBe('Klub Solsikken');
    expect(slim.isImportant).toBe(true);
    expect(slim.content).toBe('Kom glad');
    expect(slim.attachments?.[0]?.url).toBe('https://cdn/plan.pdf');
  });

  test('keeps webUrl when the client set one, and omits it otherwise', () => {
    expect(slimPost({ id: 1, webUrl: 'https://www.aula.dk/portal/#/overblik/1' }).webUrl).toBe(
      'https://www.aula.dk/portal/#/overblik/1',
    );
    expect('webUrl' in slimPost({ id: 1 })).toBe(false);
  });

  test('falls back to timestamp when publishAt is absent', () => {
    expect(slimPost({ timestamp: '2026-05-05T08:00:00Z' }).date).toBe('2026-05-05T08:00:00Z');
  });

  test('omits isImportant and attachments rather than emitting empty values', () => {
    const slim = slimPost({ id: 1, content: { html: '<p>hej</p>' } });
    expect('isImportant' in slim).toBe(false);
    expect('attachments' in slim).toBe(false);
  });

  test('lists attachments with no usable URL instead of dropping them', () => {
    const slim = slimPost({
      id: 1,
      attachments: [{ name: 'ingen-url.pdf' }, { file: { name: 'ok.pdf', url: 'https://cdn/ok' } }],
    });
    expect(slim.attachments).toHaveLength(2);
    expect(slim.attachments?.[0]).toMatchObject({
      kind: 'unknown',
      name: 'ingen-url.pdf',
      downloadable: false,
      fields: ['name'],
    });
    expect(slim.attachments?.[1]).toMatchObject({
      kind: 'file',
      name: 'ok.pdf',
      downloadable: true,
    });
  });
});

describe('extractPostLinks', () => {
  test('keeps link URLs and text that htmlToText drops', () => {
    const html =
      '<p>Læs nærmere i det vedhæftet <a href="https://x.dk/a?b=1&amp;c=2" target="_blank">dokument</a>.</p>' +
      '<p><img alt="" src="https://cdn/pic.jpg"></p>';
    expect(extractPostLinks(html)).toEqual([
      { kind: 'link', url: 'https://x.dk/a?b=1&c=2', text: 'dokument' },
      { kind: 'image', url: 'https://cdn/pic.jpg' },
    ]);
  });

  test('skips data: images, non-http links and duplicates', () => {
    const html =
      '<a href="mailto:a@b.dk">mail</a><img src="data:image/png;base64,AAAA">' +
      "<a href='https://x.dk'>1</a><a href='https://x.dk'>2</a>";
    expect(extractPostLinks(html)).toEqual([{ kind: 'link', url: 'https://x.dk', text: '1' }]);
  });

  test('stays fast on malformed HTML (no catastrophic backtracking)', () => {
    const t = performance.now();
    extractPostLinks('<a href="x" '.repeat(20_000));
    extractPostLinks('<img src="'.repeat(20_000));
    expect(performance.now() - t).toBeLessThan(500);
  });

  test('reads unquoted and upper-case attributes', () => {
    expect(extractPostLinks('<A HREF=https://u.dk/x>Ud&amp;flugt</A>')).toEqual([
      { kind: 'link', url: 'https://u.dk/x', text: 'Ud&flugt' },
    ]);
  });

  test('slimPost adds links only when there are some', () => {
    expect('links' in slimPost({ id: 1, content: { html: '<p>hej</p>' } })).toBe(false);
    expect(
      slimPost({ id: 1, content: { html: '<a href="https://x.dk">x</a>' } }).links,
    ).toHaveLength(1);
  });
});

describe('slimPostAttachment', () => {
  test('reads images from media.file, as thread messages do', () => {
    expect(
      slimPostAttachment({
        file: null,
        media: {
          title: 'Billede',
          mediaType: 'image',
          file: { name: 'IMG_1.jpg', url: 'https://cdn/img' },
        },
        link: null,
        document: null,
      }),
    ).toEqual({
      kind: 'media',
      name: 'IMG_1.jpg',
      url: 'https://cdn/img',
      mediaType: 'image',
      downloadable: true,
    });
  });

  test('prefers file over media when both are set', () => {
    const out = slimPostAttachment({
      file: { name: 'a.pdf', url: 'https://cdn/a', mediaType: 'application/pdf' },
      media: { file: { name: 'b.jpg', url: 'https://cdn/b' } },
    });
    expect(out.kind).toBe('file');
    expect(out.url).toBe('https://cdn/a');
  });

  test('keeps a top-level url', () => {
    expect(slimPostAttachment({ name: 'x.pdf', url: 'https://cdn/x' })).toMatchObject({
      kind: 'file',
      url: 'https://cdn/x',
      downloadable: true,
    });
  });

  test('lists a web link as a link, not a download', () => {
    expect(
      slimPostAttachment({ file: null, link: { url: 'https://example.dk', name: 'Info' } }),
    ).toMatchObject({ kind: 'link', name: 'Info', url: 'https://example.dk', downloadable: false });
  });

  test('lists a Dokumenter file with its id and a note', () => {
    const out = slimPostAttachment({
      file: null,
      media: null,
      link: null,
      document: { id: 77, title: 'Forældrebrev', documentType: 'Internal' },
    });
    expect(out).toMatchObject({
      kind: 'document',
      name: 'Forældrebrev',
      documentId: 77,
      downloadable: false,
    });
    expect(out.note).toContain('Aula');
  });

  test('names the filled envelopes of an unknown shape, and nothing else', () => {
    const out = slimPostAttachment({
      id: 5,
      file: null,
      somethingNew: { url: 'secret' },
    } as never);
    expect(out.kind).toBe('unknown');
    expect(out.fields).toEqual(['id', 'somethingNew']);
    expect(JSON.stringify(out)).not.toContain('secret');
  });
});

describe('sensitive gate on get_thread, get_attachment and notifications', () => {
  type Handler = (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

  function tools(
    client: Record<string, unknown>,
    rows: Array<Record<string, unknown>> = [{ id: 3 }],
  ): (name: string) => Handler {
    const withList = {
      async getThreadsPage() {
        return { threads: rows, page: 0, hasMorePages: false };
      },
      ...client,
    };
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _c: unknown, fn: Handler) {
        handlers.set(name, fn);
      },
    };
    const context = {
      async getClient() {
        return withList;
      },
      async getGuardianUserId() {
        return '5000';
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: structural stubs for McpServer/AulaContext
    registerTools(server as any, context as any);
    return (name) => {
      const h = handlers.get(name);
      if (!h) throw new Error(`${name} was not registered`);
      return h;
    };
  }

  async function call(h: Handler, args: Record<string, unknown>): Promise<unknown> {
    return JSON.parse((await h(args)).content[0]?.text ?? 'null');
  }

  const sensitiveThread = {
    subject: 'Bekymring om trivsel',
    sensitive: true,
    messages: [
      {
        text: { plain: 'hemmeligt' },
        attachments: [{ file: { name: 'notat.pdf', url: 'https://example.invalid/x' } }],
      },
    ],
  };

  test('get_thread withholds a sensitive thread by default', async () => {
    delete process.env.AULA_MCP_SENSITIVE;
    const get = tools({ getMessagesForThread: async () => sensitiveThread })(
      'aula.messages.get_thread',
    );
    const out = await call(get, { threadId: 3 });
    expect(out).toMatchObject({ threadId: 3, readable: false, error: 'sensitive_withheld' });
    expect(JSON.stringify(out)).not.toContain('hemmeligt');
    expect(JSON.stringify(out)).not.toContain('Bekymring');
  });

  test('get_thread maps a step-up refusal to sensitive_withheld by default', async () => {
    delete process.env.AULA_MCP_SENSITIVE;
    const get = tools({
      getMessagesForThread: async () => {
        throw new AulaStepUpRequiredError('step up');
      },
    })('aula.messages.get_thread');
    expect(await call(get, { threadId: 3 })).toMatchObject({ error: 'sensitive_withheld' });
  });

  test('get_thread returns it in full with AULA_MCP_SENSITIVE=1', async () => {
    process.env.AULA_MCP_SENSITIVE = '1';
    const get = tools({ getMessagesForThread: async () => sensitiveThread })(
      'aula.messages.get_thread',
    );
    expect(await call(get, { threadId: 3 })).toMatchObject({ subject: 'Bekymring om trivsel' });
    delete process.env.AULA_MCP_SENSITIVE;
  });

  test('get_attachment refuses a sensitive thread by default without downloading', async () => {
    delete process.env.AULA_MCP_SENSITIVE;
    const get = tools({ getMessagesForThread: async () => sensitiveThread })(
      'aula.messages.get_attachment',
    );
    const out = await call(get, { threadId: 3, attachmentIndex: 0 });
    expect(out).toMatchObject({ error: 'sensitive_withheld' });
    expect(JSON.stringify(out)).not.toContain('notat.pdf');
  });

  test('notifications about sensitive messages lose their title and text', async () => {
    delete process.env.AULA_MCP_SENSITIVE;
    const list = tools({
      getNotifications: async () => [
        {
          notificationId: 'a',
          notificationEventType: 'NewSensitiveMessagePrivateInbox',
          notificationArea: 'Messages',
          threadId: 3,
          title: 'Bekymring om trivsel',
          messageText: 'hemmeligt',
        },
        { notificationId: 'b', notificationEventType: 'PostSharedWithMe', postTitle: 'Juletræ' },
      ],
    })('aula.notifications.list');
    const out = (await call(list, {})) as Array<Record<string, unknown>>;
    expect(out[0]).toMatchObject({ notificationId: 'a', threadId: 3, withheld: true });
    expect(JSON.stringify(out[0])).not.toContain('hemmeligt');
    expect(JSON.stringify(out[0])).not.toContain('Bekymring');
    expect(out[1]?.postTitle).toBe('Juletræ');
  });

  const plainThread = {
    subject: 'Bekymring om trivsel',
    messages: [
      {
        text: { plain: 'hemmeligt' },
        attachments: [{ file: { name: 'notat.pdf', url: 'https://example.invalid/x' } }],
      },
    ],
  };

  test('get_thread honours a flag that only the list row carries', async () => {
    const get = tools({ getMessagesForThread: async () => plainThread }, [
      { id: 3, sensitive: true },
    ])('aula.messages.get_thread');
    const out = await call(get, { threadId: 3 });
    expect(out).toMatchObject({ error: 'sensitive_withheld' });
    expect(JSON.stringify(out)).not.toContain('hemmeligt');
  });

  test('get_attachment honours a flag that only the list row carries', async () => {
    const get = tools({ getMessagesForThread: async () => plainThread }, [
      { id: 3, sensitive: true },
    ])('aula.messages.get_attachment');
    const out = await call(get, { threadId: 3, attachmentIndex: 0 });
    expect(out).toMatchObject({ error: 'sensitive_withheld' });
  });

  test('get_attachment maps a step-up refusal to sensitive_withheld', async () => {
    const get = tools({
      getMessagesForThread: async () => {
        throw new AulaStepUpRequiredError('step up');
      },
    })('aula.messages.get_attachment');
    expect(await call(get, { threadId: 3, attachmentIndex: 0 })).toMatchObject({
      readable: false,
      error: 'sensitive_withheld',
    });
  });

  test('called by thread_ref, the withheld answer carries the ref, not the raw id', async () => {
    delete process.env.AULA_MCP_SENSITIVE;
    const tool = tools({ getMessagesForThread: async () => sensitiveThread }, [
      { id: 3, read: true, subject: 'Bekymring om trivsel' },
    ]);
    const listing = (await call(tool('aula.messages.list_threads'), {})) as {
      threads: Array<{ thread_ref: string }>;
    };
    const ref = listing.threads[0]?.thread_ref;
    for (const [name, extra] of [
      ['aula.messages.get_thread', {}],
      ['aula.messages.get_attachment', { attachmentIndex: 0 }],
    ] as const) {
      const out = (await call(tool(name), { thread_ref: ref, ...extra })) as Record<
        string,
        unknown
      >;
      // get_thread finds it sensitive; get_attachment then refuses it before fetching.
      if (name === 'aula.messages.get_thread') {
        expect(out).toMatchObject({ thread_ref: ref, error: 'sensitive_withheld' });
      }
      expect(out).not.toHaveProperty('threadId');
      expect(JSON.stringify(out)).not.toContain('Bekymring');
    }
  });

  test('list_threads remembers a thread get_thread found sensitive', async () => {
    const tool = tools({ getMessagesForThread: async () => sensitiveThread }, [
      { id: 3, read: true, subject: 'Bekymring om trivsel' },
    ]);
    await call(tool('aula.messages.get_thread'), { threadId: 3 });
    for (const includeContent of ['none', 'unread'] as const) {
      const out = await call(tool('aula.messages.list_threads'), { includeContent });
      expect(JSON.stringify(out)).not.toContain('Bekymring');
    }
  });

  test('notifications: explicit flag, known thread, deep nesting and a bare object', async () => {
    const tool = tools({
      getMessagesForThread: async () => sensitiveThread,
      getNotifications: async () => ({
        data: {
          items: [
            {
              notificationEventType: 'NewMessagePrivateInbox',
              sensitive: true,
              title: 'A-hemmelig',
            },
            {
              notificationEventType: 'NewMessagePrivateInbox',
              threadId: 3,
              messageText: 'B-hemmelig',
            },
            { notificationEventType: 'NewMessagePrivateInbox', threadId: 9, messageText: 'synlig' },
          ],
        },
      }),
    });
    await call(tool('aula.messages.get_thread'), { threadId: 3 });
    const text = JSON.stringify(await call(tool('aula.notifications.list'), {}));
    expect(text).not.toContain('A-hemmelig');
    expect(text).not.toContain('B-hemmelig');
    expect(text).toContain('synlig');

    const bare = tools({
      getNotifications: async () => ({
        notificationEventType: 'NewSensitiveMessagePrivateInbox',
        title: 'C-hemmelig',
      }),
    })('aula.notifications.list');
    expect(JSON.stringify(await call(bare, {}))).not.toContain('C-hemmelig');
  });
});

// ---------------------------------------------------------------------------

/** A child entry shaped like Tabulex's, with an obviously fake CPR. */
function tabulexChild(overrides: Partial<TabulexChildAccess> = {}): TabulexChildAccess {
  return {
    fornavn: 'Barn',
    efternavn: 'Testesen',
    cpr: '0101209999',
    foedselsdato: '2020-01-01',
    klasse: '3A',
    skoleNavn: 'Testskolen',
    skoleKode: 'T1',
    skoleFravaerAdgang: true,
    skoleBestyrelsesValgAdgang: false,
    pige: false,
    // Tabulex's untouched response — the second place the CPR appears.
    raw: { Cpr: '0101209999', Fornavn: 'Barn', Noget: 'ukendt felt' },
    ...overrides,
  };
}

describe('Tabulex child refs — keeping CPR off the tool surface', () => {
  test('a child entry carries a ref and no CPR, in any field', () => {
    const refs = createTabulexChildRefs();
    const entry = refs.publicEntry(tabulexChild());

    expect(JSON.stringify(entry)).not.toContain('0101209999');
    expect(entry.child_ref).toMatch(/^tbx_/);
    expect(entry.cpr).toBeUndefined();
    expect(entry.raw).toBeUndefined();
  });

  test('the ref round-trips back to the CPR Tabulex needs', () => {
    const refs = createTabulexChildRefs();
    const entry = refs.publicEntry(tabulexChild());
    expect(refs.cprFor(entry.child_ref as string)).toBe('0101209999');
  });

  test('the same child keeps the same ref, different children do not share one', () => {
    const refs = createTabulexChildRefs();
    const first = refs.publicEntry(tabulexChild());
    const again = refs.publicEntry(tabulexChild());
    const sibling = refs.publicEntry(tabulexChild({ cpr: '0202215555', fornavn: 'Soskende' }));

    expect(again.child_ref).toBe(first.child_ref);
    expect(sibling.child_ref).not.toBe(first.child_ref);
    expect(refs.cprFor(sibling.child_ref as string)).toBe('0202215555');
  });

  test('refs from one server run mean nothing to another', () => {
    const first = createTabulexChildRefs();
    const entry = first.publicEntry(tabulexChild());
    const afterRestart = createTabulexChildRefs();

    expect(() => afterRestart.cprFor(entry.child_ref as string)).toThrow(/tabulex_boern/);
  });

  test('an unknown ref is refused rather than passed through as a CPR', () => {
    const refs = createTabulexChildRefs();
    expect(() => refs.cprFor('tbx_madeup')).toThrow(/Unknown child_ref/);
    // Nor may a caller smuggle a real CPR in through the ref parameter.
    expect(() => refs.cprFor('0101209999')).toThrow(/Unknown child_ref/);
  });

  test('fields with no role in absence reporting are withheld', () => {
    const entry = createTabulexChildRefs().publicEntry(tabulexChild());
    // A birth date is the first six digits of the CPR.
    expect(entry.foedselsdato).toBeUndefined();
    expect(entry.pige).toBeUndefined();
    expect(entry.skoleBestyrelsesValgAdgang).toBeUndefined();
    // What the model actually needs survives.
    expect(entry.fornavn).toBe('Barn');
    expect(entry.klasse).toBe('3A');
    expect(entry.skoleFravaerAdgang).toBe(true);
  });

  test('a child without a CPR gets no ref instead of a broken one', () => {
    // Omitted rather than set to undefined: `cpr?: string` under
    // exactOptionalPropertyTypes is "absent", not "present and undefined".
    const { cpr: _cpr, ...noCpr } = tabulexChild();
    const entry = createTabulexChildRefs().publicEntry(noCpr);
    expect(entry.child_ref).toBeUndefined();
    expect(entry.fornavn).toBe('Barn');
  });

  test('stripTabulexRaw drops the unfiltered passthrough but keeps the mapped fields', () => {
    const day = {
      dag: false,
      dato: '2026-09-10T00:00:00+02:00',
      note: null,
      aarsag: null,
      raw: { Dag: false, Cpr: '0101209999' },
    };
    const stripped = stripTabulexRaw(day);

    expect(JSON.stringify(stripped)).not.toContain('0101209999');
    expect('raw' in stripped).toBe(false);
    expect(stripped.dag).toBe(false);
    expect(stripped.dato).toBe('2026-09-10T00:00:00+02:00');
  });
});

describe('Tabulex failures — CPR stays out of the error the model sees', () => {
  // Review finding: a tool handler that throws has its message returned to the
  // client verbatim, and Tabulex errors embedded the request URL — CPR included.
  const leaky =
    'Tabulex GET https://foraeldre.tabulex.net/api/Fravaer/Idag/0101209999 failed (status 500)';

  test('redactCprFromError removes CPR-shaped numbers, dashed or not', () => {
    expect(redactCprFromError(new Error(leaky)).message).not.toContain('0101209999');
    expect(redactCprFromError('child 010120-9999 failed').message).not.toContain('010120-9999');
    expect(redactCprFromError(new Error(leaky)).message).toContain('status 500');
  });

  test('guardTabulex rewrites a thrown failure and passes successes through', async () => {
    const client = {
      async fail(): Promise<never> {
        throw new Error(leaky);
      },
      async ok(): Promise<string> {
        return 'fine';
      },
    };
    const guarded = guardTabulex(client);
    let message = '';
    try {
      await guarded.fail();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('status 500');
    expect(message).not.toContain('0101209999');
    expect(await guarded.ok()).toBe('fine');
  });
});

describe('parallel calendar events', () => {
  const lesson = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
    type: 'lesson',
    startDateTime: '2026-09-16T06:00:00.0000+00:00',
    endDateTime: '2026-09-16T07:30:00.0000+00:00',
    belongsToProfiles: [1000],
    ...over,
  });

  test('two entries in the same slot point at each other, and nothing is dropped', () => {
    const out = annotateParallelEvents([
      lesson({ id: 1, title: 'DAN' }),
      lesson({ id: 2, title: 'PÆD' }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]?.parallelWith).toEqual([{ id: 2, title: 'PÆD' }]);
    expect(out[1]?.parallelWith).toEqual([{ id: 1, title: 'DAN' }]);
    // The original fields survive untouched — this annotates, it does not merge.
    expect(out[0]?.title).toBe('DAN');
  });

  test('a lesson that stands alone is left unannotated', () => {
    const out = annotateParallelEvents([
      lesson({ id: 1, title: 'DAN' }),
      lesson({
        id: 2,
        title: 'MAT',
        startDateTime: '2026-09-16T08:00:00.0000+00:00',
        endDateTime: '2026-09-16T09:00:00.0000+00:00',
      }),
    ]);
    expect(out[0]?.parallelWith).toBeUndefined();
    expect(out[1]?.parallelWith).toBeUndefined();
  });

  test('three in one slot each name the other two', () => {
    const out = annotateParallelEvents([
      lesson({ id: 1, title: 'DAN' }),
      lesson({ id: 2, title: 'PÆD' }),
      lesson({ id: 3, title: 'UDESK' }),
    ]);
    expect(out[0]?.parallelWith).toHaveLength(2);
    expect(out[2]?.parallelWith).toEqual([
      { id: 1, title: 'DAN' },
      { id: 2, title: 'PÆD' },
    ]);
  });

  test('two children with class at the same time are NOT parallel', () => {
    // Conflating them would be a false claim about the data, not a display choice.
    const out = annotateParallelEvents([
      lesson({ id: 1, title: 'DAN', belongsToProfiles: [1000] }),
      lesson({ id: 2, title: 'MAT', belongsToProfiles: [1001] }),
    ]);
    expect(out[0]?.parallelWith).toBeUndefined();
    expect(out[1]?.parallelWith).toBeUndefined();
  });

  test('entries that belong to no child are never grouped', () => {
    const out = annotateParallelEvents([
      lesson({ id: 1, title: 'A', belongsToProfiles: [] }),
      lesson({ id: 2, title: 'B', belongsToProfiles: [] }),
    ]);
    expect(out[0]?.parallelWith).toBeUndefined();
    expect(out[1]?.parallelWith).toBeUndefined();
  });
});
