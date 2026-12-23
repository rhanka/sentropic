import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGateway, type Gateway } from '../../../../src/workstation/agent-terminal/models/gateway.js';

const HOST = `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync(join(process.env.HOME, 'tokens.json'), 'secret');
console.log('started ' + JSON.stringify(Object.keys(process.env)));
let sessions = 0;
createServer((request, response) => {
  if (request.url === '/readyz') return response.end('{"ready":true}');
  if (request.url === '/v1/session') return response.end(JSON.stringify({ gatewayToken: 'token-' + process.pid + '-' + (sessions += 1) }));
  response.statusCode = 404; response.end();
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
let home: string, stateDir: string;
const open: Gateway[] = [];
const servers: Server[] = [];
const make = (command = [process.execPath, join(home, 'host.mjs')] as const, env = {}, idleMs = 0): Gateway => {
  const gateway = createGateway({ stateDir, folder: '/work', env: { PATH: process.env.PATH, HOME: home, H2A_INSTANCE: 'someone', CLAUDE_CODE_SESSION: 'x', ...env }, command: () => command, idleMs });
  open.push(gateway);
  return gateway;
};
const pid = (): number => JSON.parse(readFileSync(join(stateDir, 'gateway', 'gateway.json'), 'utf8')).pid;
const gone = (id: number): boolean => { try { process.kill(id, 0); return false; } catch { return true; } };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stp-gateway-'));
  stateDir = join(home, 'state');
  writeFileSync(join(home, 'host.mjs'), HOST);
});
afterEach(async () => {
  for (const gateway of open.splice(0)) await gateway.stop();
  for (const server of servers.splice(0)) server.close();
  rmSync(home, { recursive: true, force: true });
});

it('starts one private gateway, keeps its token, and leaves nothing running', async () => {
  const gateway = make();
  const [first, second] = await Promise.all([gateway.ensure(), gateway.ensure()]);
  expect(first).toEqual(second);
  expect(first.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(await gateway.ensure()).toEqual(first);
  const keeper = pid(), log = readFileSync(gateway.logFile()!, 'utf8');
  expect(log).toContain('SENTROPIC_LLM_MESH_KEYRING_DIR');
  expect(log).not.toMatch(/H2A_INSTANCE|CLAUDE_CODE_SESSION/);
  expect(statSync(join(stateDir, 'gateway')).mode & 0o777).toBe(0o700);
  expect(statSync(gateway.logFile()!).mode & 0o777).toBe(0o600);
  await gateway.stop();
  expect(gone(keeper)).toBe(true);
  // The tokens of the sessions end with the gateway.
  expect(existsSync(join(stateDir, 'gateway', 'home'))).toBe(false);
  expect(existsSync(join(stateDir, 'gateway', 'gateway.json'))).toBe(false);
});

it('starts again after the gateway died, and after an enrolment', async () => {
  const gateway = make();
  const first = await gateway.ensure(), old = pid();
  process.kill(old, 'SIGTERM');
  await vi.waitFor(() => expect(gone(old)).toBe(true), 4_000);
  const second = await gateway.ensure();
  expect(second.token).not.toBe(first.token);
  const before = pid();
  expect(await gateway.reload()).toBe(true);
  expect(gone(before)).toBe(true);
  expect((await gateway.ensure()).token).not.toBe(second.token);
});

it('ends alone when its stp was killed, and stays while another one lives', async () => {
  const gateway = make();
  await gateway.ensure();
  const users = join(stateDir, 'gateway', 'users'), [mine] = readdirSync(users), keeper = pid();
  // Another live program takes the place of a second stp.
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  const stat = readFileSync(`/proc/${other.pid}/stat`, 'utf8');
  writeFileSync(join(users, `${other.pid}-${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`), '');
  await gateway.stop();
  expect(readdirSync(users)).not.toContain(mine);
  expect(gone(keeper)).toBe(false);
  other.kill('SIGKILL');
  await vi.waitFor(() => expect(gone(keeper)).toBe(true), 5_000);
});

it('rests after a time without a call, not during one, and starts again with another token', async () => {
  const gateway = make(undefined, {}, 200), pause = () => new Promise((done) => { setTimeout(done, 700); });
  const first = await gateway.ensure(), keeper = pid();
  await gateway.ensure();
  gateway.used();
  await pause();
  expect(gone(keeper)).toBe(false);
  gateway.used();
  await vi.waitFor(() => expect(gone(keeper)).toBe(true), 4_000);
  expect(readdirSync(join(stateDir, 'gateway', 'users'))).toEqual([]);
  expect((await gateway.ensure()).token).not.toBe(first.token);
  const again = pid();
  await pause();
  expect(gone(again)).toBe(false);
});

it('uses the shared gateway when it runs, and never restarts it', async () => {
  const server = createServer((request, response) => {
    response.end(request.url === '/readyz' ? '{"ready":true}' : '{"gatewayToken":"shared"}');
  });
  servers.push(server);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const { port } = server.address() as AddressInfo;
  mkdirSync(join(home, '.sentropic'));
  writeFileSync(join(home, '.sentropic', 'llm-mesh-token.json'), JSON.stringify({ pid: process.pid, baseUrl: `http://localhost:${port}` }));
  const gateway = make();
  expect(await gateway.ensure()).toEqual({ endpoint: `http://127.0.0.1:${port}`, token: 'shared' });
  expect(await gateway.reload()).toBe(false);
  expect(gateway.logFile()).toBe(join(home, '.sentropic', 'llm-mesh.log'));
  expect(existsSync(join(stateDir, 'gateway'))).toBe(false);
});

it('says where the log is when the gateway does not start', async () => {
  await expect(make([process.execPath, join(home, 'absent.mjs')]).ensure()).rejects.toThrow(/did not start.*gateway\.log/);
});
