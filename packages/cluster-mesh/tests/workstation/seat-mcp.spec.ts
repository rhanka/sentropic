import { PassThrough } from 'node:stream';
import { it, expect } from 'vitest';
import { openAccountsMcp } from '../../src/workstation/seat-usage/mcp.js';
import { projectAccounts } from '../../src/workstation/seat-usage/read.js';
import type { Inventory } from '../../src/workstation/seat-usage/model.js';

it('lists only the account reader, enforces the grant and refuses arguments over stdio', async () => {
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
