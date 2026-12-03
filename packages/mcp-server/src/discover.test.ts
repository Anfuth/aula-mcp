import { describe, expect, test } from 'bun:test';
import type { AulaTokens } from '@aula-mcp/aula-auth';
import type { AulaClient } from '@aula-mcp/aula-client';
import type { AulaContext } from './aula-context.ts';
import { buildDiscoverManifest } from './discover.ts';
import { INSTRUCTIONS } from './setup.ts';

const TOKENS: AulaTokens = {
  access_token: 'AT',
  refresh_token: 'RT',
  token_type: 'Bearer',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  obtained_at: Math.floor(Date.now() / 1000),
};

interface FakeOptions {
  widgets?: string[];
  username?: string;
  identityName?: string | null;
  childCount?: number;
}

function fakeContext(opts: FakeOptions = {}): AulaContext {
  const username = opts.username ?? 'cj';
  const identityName = opts.identityName === undefined ? 'Forælder' : opts.identityName;
  const widgets = opts.widgets ?? [];
  const childCount = opts.childCount ?? 1;
  const children = Array.from({ length: childCount }, (_, i) => ({
    id: 1000 + i,
    name: `Child ${i + 1}`,
    userId: 2000 + i,
    institutionProfile: {
      id: 9000 + i,
      institutionName: 'Demo Skole',
      institutionCode: 'D12345',
    },
  }));

  const fakeClient = {
    currentApiVersion: 22,
    async getProfilesByLogin() {
      return { profiles: [{ id: 1, name: 'Casper', children }] };
    },
    async getProfileContext() {
      return {
        userId: 5000,
        pageConfiguration: {
          // Match the live API's nested shape: { widget: { widgetId } }.
          widgetConfigurations: widgets.map((widgetId) => ({ widget: { widgetId } })),
        },
      };
    },
  };

  return {
    record: {
      version: 1 as const,
      username,
      tokens: TOKENS,
      saved_at: Math.floor(Date.now() / 1000),
      ...(identityName !== null ? { identityName } : {}),
    },
    async getClient(): Promise<AulaClient> {
      return fakeClient as unknown as AulaClient;
    },
    // buildDiscoverManifest calls context.getProfilesByLogin({forceRefresh:
    // true}) (the profiles cache, bypassed here same as the real AulaContext
    // bypasses it for discover) rather than client.getProfilesByLogin()
    // directly — mirror fakeClient's own implementation.
    async getProfilesByLogin() {
      return fakeClient.getProfilesByLogin();
    },
  } as unknown as AulaContext;
}

describe('buildDiscoverManifest', () => {
  test('basic shape: user, children, apiVersion, tokens, capabilities', async () => {
    const m = await buildDiscoverManifest(fakeContext());
    expect(m.user.username).toBe('cj');
    expect(m.user.identityName).toBe('Forælder');
    expect(m.children).toHaveLength(1);
    expect(m.children[0]?.name).toBe('Child 1');
    expect(m.children[0]?.institution?.code).toBe('D12345');
    expect(m.apiVersion).toBe(22);
    expect(m.tokens.seconds_remaining).toBeGreaterThan(0);
    // Always present capability blocks:
    expect(Object.keys(m.capabilities).sort()).toEqual([
      'calendar',
      'contacts',
      'fravaer',
      'groups',
      'huskelisten',
      'lektier',
      'messages',
      'notifications',
      'opgaver',
      'posts',
      'presence',
      'profiles',
      'sensitive',
      'ugebrev',
      'ugeplan',
    ]);
  });

  test('detectedWidgets is empty when no widget configs are reported', async () => {
    const m = await buildDiscoverManifest(fakeContext({ widgets: [] }));
    expect(m.detectedWidgets).toEqual([]);
    // Capabilities for which no widget is detected get an inline note.
    expect(m.capabilities.ugeplan?.notes).toBeDefined();
    expect(m.capabilities.opgaver?.notes).toBeDefined();
  });

  test('Meebook widget (0004) → meebook tool listed first for ugeplan', async () => {
    const m = await buildDiscoverManifest(fakeContext({ widgets: ['0004'] }));
    expect(m.detectedWidgets).toContain('0004');
    expect(m.capabilities.ugeplan?.tools).toEqual(['aula.ugeplan.meebook']);
    expect(m.capabilities.ugeplan?.summary).toContain('meebook');
    // Meebook surfaces the one-time browser SSO prerequisite as a note.
    expect(m.capabilities.ugeplan?.notes).toContain('Meebook');
  });

  test('EasyIQ SkolePortal widget (0128) → easyiq_skoleportal listed first', async () => {
    const m = await buildDiscoverManifest(fakeContext({ widgets: ['0128'] }));
    expect(m.detectedWidgets).toContain('0128');
    expect(m.capabilities.ugeplan?.tools[0]).toBe('aula.ugeplan.easyiq_skoleportal');
  });

  test('all known widgets light up their respective capabilities', async () => {
    const m = await buildDiscoverManifest(
      fakeContext({ widgets: ['0001', '0029', '0030', '0062', '0128', '0142'] }),
    );
    expect(m.detectedWidgets).toEqual(['0001', '0029', '0030', '0062', '0128', '0142']);
    // ugeplan has both EasyIQ and SkolePortal detected
    expect(m.capabilities.ugeplan?.tools).toContain('aula.ugeplan.easyiq');
    expect(m.capabilities.ugeplan?.tools).toContain('aula.ugeplan.easyiq_skoleportal');
    // lektier surfaces only when 0142 is detected.
    expect(m.capabilities.lektier?.tools).toEqual(['aula.lektier.easyiq']);
    expect(m.capabilities.lektier?.notes).toBeUndefined();
    // No 'not detected' notes for these capabilities
    expect(m.capabilities.opgaver?.notes).toBeUndefined();
    expect(m.capabilities.ugebrev?.notes).toBeUndefined();
    expect(m.capabilities.huskelisten?.notes).toBeUndefined();
  });

  test('lektier carries a "not detected" note when 0142 absent', async () => {
    const m = await buildDiscoverManifest(fakeContext({ widgets: [] }));
    expect(m.capabilities.lektier?.notes).toContain('0142');
  });

  test('rawRequestEnabled reflects AULA_MCP_RAW env', async () => {
    const original = process.env.AULA_MCP_RAW;
    process.env.AULA_MCP_RAW = '1';
    try {
      const m = await buildDiscoverManifest(fakeContext());
      expect(m.rawRequestEnabled).toBe(true);
    } finally {
      if (original === undefined) delete process.env.AULA_MCP_RAW;
      else process.env.AULA_MCP_RAW = original;
    }
  });

  test('presence capability lists templates; set_template is gated by default', async () => {
    const m = await buildDiscoverManifest(fakeContext());
    expect(m.writeEnabled).toBe(false);
    expect(m.capabilities.presence?.tools).toEqual([
      'aula.presence.today',
      'aula.presence.templates',
    ]);
    expect(m.capabilities.presence?.notes).toContain('AULA_MCP_WRITE');
  });

  test('writeEnabled + set_template tool reflect AULA_MCP_WRITE env', async () => {
    const original = process.env.AULA_MCP_WRITE;
    process.env.AULA_MCP_WRITE = '1';
    try {
      const m = await buildDiscoverManifest(fakeContext());
      expect(m.writeEnabled).toBe(true);
      expect(m.capabilities.presence?.tools).toContain('aula.presence.set_template');
      expect(m.capabilities.presence?.tools).toContain('aula.presence.report_sick');
      // With writes on, the note switches from "this is gated" to a caution
      // about the one tool that notifies a school.
      expect(m.capabilities.presence?.notes).toContain('report_sick');
    } finally {
      if (original === undefined) delete process.env.AULA_MCP_WRITE;
      else process.env.AULA_MCP_WRITE = original;
    }
  });

  test('messages capability surfaces mark_read only when writes are enabled', async () => {
    const original = process.env.AULA_MCP_WRITE;
    try {
      delete process.env.AULA_MCP_WRITE;
      const off = await buildDiscoverManifest(fakeContext());
      expect(off.capabilities.messages?.tools).not.toContain('aula.messages.mark_read');
      expect(off.capabilities.messages?.notes).toContain('AULA_MCP_WRITE=1');

      process.env.AULA_MCP_WRITE = '1';
      const on = await buildDiscoverManifest(fakeContext());
      expect(on.capabilities.messages?.tools).toContain('aula.messages.mark_read');
      // With writes on the note stops explaining the gate and says there is
      // no way back to unread (Aula answered HTTP 400, measured 2026-11-23).
      expect(on.capabilities.messages?.notes).toContain('aula_rejected');
    } finally {
      if (original === undefined) delete process.env.AULA_MCP_WRITE;
      else process.env.AULA_MCP_WRITE = original;
    }
  });

  test('omits identityName when not set in record', async () => {
    const m = await buildDiscoverManifest(fakeContext({ identityName: null }));
    expect(m.user.identityName).toBeUndefined();
  });

  test('nameResolution points calendar profileIds at child.id, not child.userId', async () => {
    // Regression guard for #82: calendar.getEventsByProfileIdsAndResourceIds
    // takes instProfileIds, which are children[].id. Guidance that sent the
    // agent to children[].userId produced a 403 on every calendar call.
    const m = await buildDiscoverManifest(fakeContext());
    const hint = m.usage.nameResolution;
    expect(hint).toContain('child.id for presence childIds');
    expect(hint).toContain('aula.calendar.events profileIds');
    expect(hint).not.toMatch(/userId[^.]*for[^.]*profileIds/);
  });

  test('whichSource separates the skoleskema timetable from the ugeplan/ugebrev text', async () => {
    const m = await buildDiscoverManifest(fakeContext());
    expect(m.usage.whichSource).toMatch(/skoleskema[^.]*aula\.calendar\.events/);
    expect(m.usage.whichSource).toMatch(/ugeskema[^.]*check both/);
    expect(m.capabilities.calendar?.summary).toContain('Not the teacher-written weekly letter');
  });

  test('calendar times are described as Copenhagen, not UTC (#176)', async () => {
    // aula.calendar.events converts to Europe/Copenhagen since #176. Text
    // that still said "UTC, add 1-2 hours" would make the agent shift a
    // correct time a second time.
    const m = await buildDiscoverManifest(fakeContext());
    const text = JSON.stringify({ usage: m.usage, calendar: m.capabilities.calendar });
    expect(text).toContain('Europe/Copenhagen');
    expect(text).not.toMatch(/UTC|\+2h|\+1h/);
    expect(String(INSTRUCTIONS)).toContain('Europe/Copenhagen');
    expect(String(INSTRUCTIONS)).not.toMatch(/UTC|\+2h|\+1h/);
  });
});

describe('buildDiscoverManifest — probe', () => {
  interface ProbeFakes {
    meebook: () => Promise<{ items: unknown[] }>;
    easyiq: () => Promise<{ items: unknown[] }>;
    skoleportal: () => Promise<{ items: unknown[] }>;
    ugebrev: () => Promise<{ items: unknown[] }>;
  }

  function probeContext(fakes: Partial<ProbeFakes>, calls: string[] = []): AulaContext {
    const base = fakeContext({ childCount: 1 }) as unknown as Record<string, unknown>;
    const wrap = (name: keyof ProbeFakes, method: string) => async () => ({
      [method]: async () => {
        calls.push(name);
        const fake = fakes[name];
        return fake ? await fake() : { items: [] };
      },
    });
    return {
      ...base,
      getGuardianUserId: async () => '5000',
      getMeebook: wrap('meebook', 'getWeekPlan'),
      getEasyIq: wrap('easyiq', 'getWeekPlan'),
      getEasyIqSkoleportal: wrap('skoleportal', 'getWeekPlan'),
      getMinUddannelse: wrap('ugebrev', 'getUgebrev'),
    } as unknown as AulaContext;
  }

  test('no probe by default — the providers are not called at all', async () => {
    const calls: string[] = [];
    const m = await buildDiscoverManifest(probeContext({}, calls));
    expect(m.probed).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('probe reports what each source actually returned', async () => {
    const m = await buildDiscoverManifest(
      probeContext({
        easyiq: async () => ({ items: [] }),
        skoleportal: async () => ({ items: [{}, {}] }),
        ugebrev: async () => ({ items: [{}] }),
      }),
      { probe: true },
    );
    const byTool = Object.fromEntries((m.probed ?? []).map((p) => [p.tool, p]));
    expect(m.probed).toHaveLength(4);
    expect(byTool['aula.ugeplan.easyiq']?.status).toBe('empty');
    expect(byTool['aula.ugeplan.easyiq_skoleportal']).toMatchObject({
      status: 'content',
      items: 2,
    });
    expect(byTool['aula.ugebrev.minuddannelse']).toMatchObject({ status: 'content', items: 1 });
  });

  test('one failing provider does not sink the others, and its error is sanitised', async () => {
    // The whole point of probing: the notat's school had three broken ugeplan
    // providers and the real content in ugebrev.
    const m = await buildDiscoverManifest(
      probeContext({
        meebook: async () => {
          throw new Error(
            'GET https://meebook.example/api/plan?access_token=SUPERSECRET&cpr=0101209999 failed (500)',
          );
        },
        ugebrev: async () => ({ items: [{}] }),
      }),
      { probe: true },
    );
    const meebook = (m.probed ?? []).find((p) => p.tool === 'aula.ugeplan.meebook');
    expect(meebook?.status).toBe('error');
    expect(meebook?.error).not.toContain('SUPERSECRET');
    expect(meebook?.error).not.toContain('0101209999');
    // The other three still report their real status.
    expect((m.probed ?? []).filter((p) => p.status !== 'error')).toHaveLength(3);
    expect((m.probed ?? []).find((p) => p.tool === 'aula.ugebrev.minuddannelse')?.status).toBe(
      'content',
    );
  });
});
