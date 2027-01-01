import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { it, expect, vi } from 'vitest';
import { projectAccounts, readAccounts } from '../../src/workstation/seat-usage/read.js';
import type { Inventory } from '../../src/workstation/seat-usage/model.js';
import { accountsGrantError } from '../../src/workstation/seat-usage/mcp-tool.js';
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

it('belongs to cluster-mesh: the h2a server neither lists nor answers the account reader', async () => {
  const home = mkdtempSync(join(tmpdir(), 'seat-h2a-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_STATE_HOME', home);
  try {
    const { H2A_CLI_MCP_TOOL_NAMES } = await import('../../src/workstation/local/h2a/mcp.js');
    const { embeddedTools } = await import('../../src/workstation/local/h2a/runtime/mcp-central-descriptor.js');
    const { createMcpServer } = await import('../../src/workstation/local/h2a/runtime/mcp/server.js');
    const server = createMcpServer({ root: join(home, 'h2a') });
    const names = [...H2A_CLI_MCP_TOOL_NAMES, ...embeddedTools.map((tool: { name: string }) => tool.name),
      ...server.listTools().map((tool) => tool.name)];
    expect(names).toContain('h2a_send');
    expect(names.filter((name) => name.includes('accounts'))).toEqual([]);
    expect(await runAccounts(['mcp-access', 'on'], { env: process.env, uid: process.getuid?.() ?? -1, out: () => {}, err: () => {} })).toBe(0);
    const answer = await Promise.resolve().then(() => server.callTool('cluster_mesh_accounts', {})).catch(String);
    expect(JSON.stringify(answer)).not.toContain('asOf');
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it('opens the projected snapshot to sessions only with the local grant and never writes on a read', async () => {
  const state = mkdtempSync(join(tmpdir(), 'seat-grant-'));
  const uid = process.getuid?.() ?? -1;
  const env = { ...process.env, HOME: state, XDG_STATE_HOME: state };
  const cli = (...args: string[]) => runAccounts(args, { env, uid, out: () => {}, err: () => {} });
  const dir = join(state, 'sentropic', 'mesh');
  const read = () => readAccounts(dir, uid, Date.now(), 'mcp');
  try {
    expect(await cli('add', 'muse', 'private seat')).toBe(0);
    expect(read()).toBeNull();
    expect(accountsGrantError.message).toContain('cluster-mesh accounts mcp-access on');
    expect(await cli('mcp-access', 'on')).toBe(0);
    const before = readFileSync(join(dir, 'seat-usage.json'), 'utf8');
    expect(read()?.accounts[0].name).toBe('account 1');
    expect(readFileSync(join(dir, 'seat-usage.json'), 'utf8')).toBe(before);
    expect(await cli('mcp-access', 'off')).toBe(0);
    expect(read()).toBeNull();
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
