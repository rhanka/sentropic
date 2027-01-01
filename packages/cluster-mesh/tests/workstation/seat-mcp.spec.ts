import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { it, expect, vi } from 'vitest';
import { projectAccounts, readAccounts } from '../../src/workstation/seat-usage/read.js';
import type { Inventory } from '../../src/workstation/seat-usage/model.js';
import { runAccounts } from '../../src/workstation/seat-usage/command.js';

function hasStdioDependencies(): boolean {
  try {
    return ['@sentropic/mcp-platform/tool-configuration', '@modelcontextprotocol/sdk/types.js']
      .every((name) => existsSync(new URL(import.meta.resolve(name))));
  } catch {
    return false;
  }
}

it.skipIf(!hasStdioDependencies())('lists only the account reader, enforces the grant and refuses arguments over stdio', async () => {
  const { openAccountsMcp } = await import('../../src/workstation/seat-usage/mcp.js');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const inventory: Inventory = { v: 1, serial: 1, active: {}, codexEvent: 0, mcp: false,
    seats: [{ tool: 'muse', alias: 1, name: 'spare seat', share: false, checked: null,
      started: null, issue: null, cells: [], latest: [] }] };
  const now = Date.parse('2026-12-31T17:00:00Z');
  const before = structuredClone(inventory.seats);
  const server = await openAccountsMcp(() => inventory.mcp ? projectAccounts(inventory, now, 'mcp') : null, { stdin, stdout });
  await server.start();
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve) => {
    stdout.once('data', (chunk) => resolve(JSON.parse(String(chunk))));
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: method, method, params }) + '\n');
  });
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'monitor-test', version: '1' } });
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const name = 'cluster_mesh_accounts';
    expect((await request('tools/list', {})).result.tools.map((tool: { name: string }) => tool.name)).toEqual([name]);
    expect((await request('tools/call', { name, arguments: {} })).result.isError).toBe(true);
    inventory.mcp = true;
    const reply = await request('tools/call', { name, arguments: {} });
    expect(JSON.parse(reply.result.content[0].text)).toEqual(projectAccounts(inventory, now, 'mcp'));
    expect(reply.result.content[0].text).not.toContain('spare seat');
    const invalid = await request('tools/call', { name, arguments: { extra: true } });
    expect(invalid.error || invalid.result.isError).toBeTruthy();
    expect(inventory.seats).toEqual(before);
    inventory.mcp = false;
    expect((await request('tools/call', { name, arguments: {} })).result.isError).toBe(true);
  } finally {
    await server.close();
  }
});

it('numbers aliases per tool and reserves generated names against collisions with shared labels', () => {
  const seats = (['claude', 'muse', 'muse'] as const).map((tool, index) => ({
    tool, name: index === 2 ? 'account 1' : 'work', share: index === 2, alias: 10 + 5 * index,
    checked: null, started: null, issue: null, cells: [], latest: [],
  }));
  const inventory: Inventory = { v: 1, serial: 20, seats, active: {}, codexEvent: 0, mcp: true };
  expect(projectAccounts(inventory, 0, 'mcp').accounts.map(({ tool, name }) => [tool, name]))
    .toEqual([['claude', 'account 1'], ['muse', 'account 1'], ['muse', 'account 2']]);
});

it('serves the same projected snapshot through h2a with the local grant and no store writes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'seat-h2a-'));
  const state = join(home, 'sentropic', 'mesh');
  const uid = process.getuid?.() ?? -1;
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_STATE_HOME', home);
  try {
    const { createMcpServer, isCentralLockFreeRead } = await import('../../src/workstation/local/h2a/runtime/mcp/server.js');
    const server = createMcpServer({ root: join(home, 'h2a') });
    const name = 'cluster_mesh_accounts';
    const cli = (...args: string[]) => runAccounts(args, { env: process.env, uid, out: () => {}, err: () => {} });
    expect(server.listTools().find((tool) => tool.name === name)?.inputSchema.additionalProperties).toBe(false);
    expect(isCentralLockFreeRead(name)).toBe(true);
    const { isDocumentedUnprefixedToolName } = await import('../../src/workstation/local/h2a/runtime/mcp/host-tools.js');
    expect(isDocumentedUnprefixedToolName(name)).toBe(true);
    expect(isDocumentedUnprefixedToolName(`${name}_x`)).toBe(false);
    expect(await server.callTool(name, {})).toMatchObject({ isError: true });
    expect(await cli('add', 'muse', 'private seat')).toBe(0);
    expect(await cli('mcp-access', 'on')).toBe(0);
    const file = join(state, 'seat-usage.json');
    const before = readFileSync(file, 'utf8');
    const reply = await server.callTool(name, {});
    if (!('content' in reply)) throw new Error('Expected an MCP tool result');
    const snapshot = JSON.parse(reply.content[0].text);
    expect(snapshot).toEqual(readAccounts(state, uid, Date.parse(snapshot.asOf), 'mcp'));
    expect(snapshot.accounts[0].name).toBe('account 1');
    expect(await server.callTool(name, { extra: true })).toMatchObject({ isError: true });
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(await cli('mcp-access', 'off')).toBe(0);
    const closed = await server.callTool(name, {});
    expect(closed).toMatchObject({ isError: true });
    if (!('content' in closed)) throw new Error('Expected an MCP tool result');
    expect(closed.content[0].text).toContain('cluster-mesh accounts mcp-access on');
    expect(closed.content[0].text).not.toContain('private seat');
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
