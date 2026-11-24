/**
 * Unit tests for AulaContext's own caching, as opposed to tools.test.ts and
 * friends, which fake the whole AulaContext.
 *
 * Every context uses `store: new MemoryTokenStore()`: it has no `filePath`,
 * so watchTokenFile() never touches the real ~/.config/aula-mcp/tokens.json.
 * getClient() is swapped for a fake that returns a new client on "refresh",
 * exactly as the real getClient() builds a new AulaClient once the access
 * token expires.
 */

import { describe, expect, test } from 'bun:test';
import {
  type AulaHttpClient,
  MemoryTokenStore,
  type StoredTokenRecord,
  silentLogger,
  type TokenStore,
} from '@aula-mcp/aula-auth';
import type { AulaClient, ProfilesByLoginData, WidgetTokenManager } from '@aula-mcp/aula-client';
import { AulaContext } from './aula-context.ts';

function contextWithSwappableClient() {
  const context = new AulaContext({ store: new MemoryTokenStore(), logger: silentLogger });
  const widgetTokenCalls: string[] = [];
  const primed: string[] = [];
  const makeClient = (tag: string) =>
    ({
      async getWidgetToken(widgetId: string) {
        widgetTokenCalls.push(`${tag}:${widgetId}`);
        return `widget-token-from-${tag}`;
      },
      async getProfileContext() {
        primed.push(tag);
        return { userId: 4242 };
      },
    }) as unknown as AulaClient;
  let current = makeClient('first');
  context.getClient = async () => current;
  return {
    context,
    widgetTokenCalls,
    primed,
    refresh: (tag: string) => {
      current = makeClient(tag);
    },
  };
}

describe('AulaContext.getWidgetManager — follows the current client (#164)', () => {
  test('the same client keeps the same manager', async () => {
    const { context } = contextWithSwappableClient();
    expect(await context.getWidgetManager()).toBe(await context.getWidgetManager());
  });

  test('after a token refresh, widget tokens come from the new client', async () => {
    // #164: the manager outlived the client it was built with, so every
    // aulaToken.getAulaToken after the first refresh went out on the expired
    // access token and got 403 until restart.
    const { context, widgetTokenCalls, refresh } = contextWithSwappableClient();
    expect(await (await context.getWidgetManager()).get('0029')).toBe('widget-token-from-first');

    refresh('after-refresh');
    expect(await (await context.getWidgetManager()).get('0029')).toBe(
      'widget-token-from-after-refresh',
    );
    expect(widgetTokenCalls).toEqual(['first:0029', 'after-refresh:0029']);
  });
});

describe('AulaContext.getGuardianUserId — primes once per client', () => {
  test('the same client is primed once', async () => {
    const { context, primed } = contextWithSwappableClient();
    expect(await context.getGuardianUserId()).toBe('4242');
    expect(await context.getGuardianUserId()).toBe('4242');
    expect(primed).toEqual(['first']);
  });

  test('a new client after a token refresh is primed again', async () => {
    // getProfileContext also activates the guardian profile for the access
    // token it is called with; a cached id must not skip that for a new token.
    const { context, primed, refresh } = contextWithSwappableClient();
    await context.getGuardianUserId();
    refresh('after-refresh');
    await context.getGuardianUserId();
    expect(primed).toEqual(['first', 'after-refresh']);
  });
});

function recordExpiringIn(seconds: number): StoredTokenRecord {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: 1,
    username: 'demo',
    tokens: {
      access_token: 'AT',
      refresh_token: 'RT',
      token_type: 'Bearer',
      expires_in: 3600,
      expires_at: now + seconds,
      obtained_at: now,
    },
    saved_at: now,
  };
}

/** In-memory store, so a refresh is visible to the next load. */
class MemoryStore implements TokenStore {
  constructor(public record: StoredTokenRecord | null) {}
  async load(): Promise<StoredTokenRecord | null> {
    return this.record;
  }
  async save(record: StoredTokenRecord): Promise<void> {
    this.record = record;
  }
  async clear(): Promise<void> {
    this.record = null;
  }
}

/** Answers the OAuth token endpoint and counts how often it was hit. */
function tokenEndpoint(): AulaHttpClient & { refreshes: number } {
  const http = {
    refreshes: 0,
    async request() {
      http.refreshes++;
      // Let concurrent callers pile up before the refresh resolves.
      await new Promise((r) => setTimeout(r, 10));
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          access_token: `AT${http.refreshes}`,
          refresh_token: `RT${http.refreshes}`,
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      };
    },
  };
  return http as unknown as AulaHttpClient & { refreshes: number };
}

function contextWith(record: StoredTokenRecord | null) {
  const store = new MemoryStore(record);
  const http = tokenEndpoint();
  const context = new AulaContext({ store, http, logger: silentLogger });
  return { store, http, context };
}

describe('AulaContext.refreshIfExpiringWithin', () => {
  test('no stored login resolves to false instead of throwing', async () => {
    const { context, http } = contextWith(null);
    expect(await context.refreshIfExpiringWithin(900)).toBe(false);
    expect(http.refreshes).toBe(0);
    context.dispose();
  });

  test('leaves a token with more than the window left alone', async () => {
    const { context, http } = contextWith(recordExpiringIn(3000));
    expect(await context.refreshIfExpiringWithin(900)).toBe(false);
    expect(http.refreshes).toBe(0);
    context.dispose();
  });

  test('renews inside the window and swaps the cached client', async () => {
    const { context, http, store } = contextWith(recordExpiringIn(600));
    const before = await context.getClient();
    expect(await context.refreshIfExpiringWithin(900)).toBe(true);
    expect(http.refreshes).toBe(1);
    expect(store.record?.tokens.access_token).toBe('AT1');
    expect(await context.getClient()).not.toBe(before);
    context.dispose();
  });

  test('shares a refresh already in flight from a tool call', async () => {
    // Expired, so the tool call's getClient() refreshes.
    const { context, http } = contextWith(recordExpiringIn(30));
    const [, renewed] = await Promise.all([
      context.getClient(),
      context.refreshIfExpiringWithin(900),
    ]);
    // One refresh, reused by the keep-alive; the new token is fresh again.
    expect(http.refreshes).toBe(1);
    expect(renewed).toBe(false);
    context.dispose();
  });
});

/** Tabulex's own base URL — the jar is domain-scoped, so a cookie assertion
 *  has to use the host the session actually belongs to. */
const TABULEX_URL = 'https://foraeldre.tabulex.net/';

function fakeProfiles(tag: string): ProfilesByLoginData {
  return { profiles: [{ profileId: 1, displayName: tag, children: [] }] };
}

/** A real AulaContext with getClient() swapped for a counting fake, so the
 *  caching logic under test is AulaContext's own, not a stand-in's. */
function contextWithCountingClient(): { context: AulaContext; calls: () => number } {
  const context = new AulaContext({ store: new MemoryTokenStore(), logger: silentLogger });
  let callCount = 0;
  const fakeClient = {
    async getProfilesByLogin() {
      callCount++;
      return fakeProfiles(`call-${callCount}`);
    },
  } as unknown as AulaClient;
  // getClient is a plain (non-readonly) instance method — reassigning it on
  // the instance shadows the prototype implementation for this object only.
  context.getClient = async () => fakeClient;
  return { context, calls: () => callCount };
}

describe('AulaContext — a stale Tabulex session is dropped on invalidate', () => {
  /** A real AulaContext with only getWidgetManager() faked, so getTabulex()
   *  runs its own code against the real shared cookie jar. */
  function contextForTabulex(): AulaContext {
    const context = new AulaContext({ store: new MemoryTokenStore(), logger: silentLogger });
    context.getWidgetManager = async () => ({}) as unknown as WidgetTokenManager;
    return context;
  }

  async function seedFedAuth(context: AulaContext): Promise<void> {
    const headers = new Headers();
    headers.append('set-cookie', 'FedAuth=previous-login-session');
    await context.http.jar.storeFromResponse(headers, TABULEX_URL);
  }

  test('getTabulex() leaves the session alone when nothing was invalidated', async () => {
    const context = contextForTabulex();
    await seedFedAuth(context);
    await context.getTabulex();
    // The whole point of reusing the session is that it survives across
    // getTabulex() calls — clearing it here would reinstate the 27-call
    // handshake storm.
    expect(await context.http.jar.getCookieValue(TABULEX_URL, 'FedAuth')).toBe(
      'previous-login-session',
    );
  });

  test('invalidate() makes the next getTabulex() drop the previous session', async () => {
    const context = contextForTabulex();
    await seedFedAuth(context);

    context.invalidate();
    await context.getTabulex();

    // Without this, a token switch left the previous login's FedAuth in the
    // shared jar, and the new guardian's first Fravær call would adopt it
    // and read the previous guardian's children.
    expect(await context.http.jar.getCookieValue(TABULEX_URL, 'FedAuth')).toBeUndefined();
  });

  test('the clear happens once, not on every later getTabulex()', async () => {
    const context = contextForTabulex();
    context.invalidate();
    await context.getTabulex();
    await seedFedAuth(context);
    await context.getTabulex();
    expect(await context.http.jar.getCookieValue(TABULEX_URL, 'FedAuth')).toBe(
      'previous-login-session',
    );
  });
});

describe('AulaContext.getProfilesByLogin — caching', () => {
  test('a second call reuses the first result instead of refetching', async () => {
    const { context, calls } = contextWithCountingClient();
    const first = await context.getProfilesByLogin();
    const second = await context.getProfilesByLogin();
    expect(calls()).toBe(1);
    expect(second.profiles?.[0]?.displayName).toBe(first.profiles?.[0]?.displayName);
  });

  test('forceRefresh bypasses the cache — aula.discover must always see current data', async () => {
    const { context, calls } = contextWithCountingClient();
    await context.getProfilesByLogin();
    await context.getProfilesByLogin({ forceRefresh: true });
    expect(calls()).toBe(2);
  });

  test('invalidate() drops the cached profiles — a token switch must not serve stale children', async () => {
    const { context, calls } = contextWithCountingClient();
    await context.getProfilesByLogin();
    context.invalidate();
    await context.getProfilesByLogin();
    expect(calls()).toBe(2);
  });

  test('concurrent callers before the first resolves share one fetch', async () => {
    const { context, calls } = contextWithCountingClient();
    const [a, b] = await Promise.all([context.getProfilesByLogin(), context.getProfilesByLogin()]);
    expect(calls()).toBe(1);
    expect(a).toBe(b);
  });
});
