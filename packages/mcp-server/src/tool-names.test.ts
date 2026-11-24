/**
 * Every tool name must be registered once. The SDK refuses a second
 * registerTool() with the same name at startup, so a duplicate is not a
 * cosmetic problem: the server would not come up. Merging tools from two
 * branches (e.g. two versions of aula.contacts.list) is the easy way to get
 * one, and the write/raw tools only register behind their env gates, so the
 * test turns every gate on and records names through a spy instead of
 * relying on the SDK to throw.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AulaContext } from './aula-context.ts';
import { registerTools } from './tools.ts';

const GATES = ['AULA_MCP_WRITE', 'AULA_MCP_RAW'] as const;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of GATES) {
    saved[k] = process.env[k];
    process.env[k] = '1';
  }
});

afterAll(() => {
  for (const k of GATES) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** Records registerTool() names; every other server method is a no-op. */
function recordToolNames(): string[] {
  const names: string[] = [];
  const spy = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === 'registerTool'
          ? (name: string) => {
              names.push(name);
              return { enable() {}, disable() {}, remove() {}, update() {} };
            }
          : () => undefined,
    },
  ) as unknown as McpServer;
  registerTools(spy, {} as AulaContext);
  return names;
}

describe('tool names', () => {
  test('every tool name is registered exactly once, with all gates on', () => {
    const names = recordToolNames();
    // The gates really were on: write and raw tools are in the list.
    expect(names).toContain('aula.presence.set_template');
    expect(names).toContain('aula.raw_request');
    const duplicates = names.filter((n, i) => names.indexOf(n) !== i);
    expect(duplicates).toEqual([]);
  });
});
