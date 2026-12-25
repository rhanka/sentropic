import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createModels, type Catalog, type Models } from '../../../../src/workstation/agent-terminal/models/index.js';
import type { Account } from '../../../../src/workstation/agent-terminal/models/h2a.js';

const NAMES: Record<string, { provider: string; own: boolean; window?: number }> = {
  'mistral-a': { provider: 'mistral', own: true, window: 262_144 }, 'muse-a': { provider: 'muse', own: true, window: 1_000_000 },
  'claude-own': { provider: 'anthropic', own: true }, 'claude-alias': { provider: 'anthropic', own: false }, 'mistral-b': { provider: 'mistral', own: true },
};
const catalog: Catalog = {
  modelProfiles: Object.entries(NAMES).map(([modelId, { provider, window }]) => ({ modelId, providerId: provider, capabilities: window ? { contextWindowTokens: window } : {} })),
  resolveRequestedTargets: ({ requestedModel: id }) => ({ kind: NAMES[id] ? 'known' : 'unknown-model', targets: NAMES[id]?.own ? [{ reason: 'exact' }] : [] }),
};
const line = (entry: object): string => `[gateway-host] request ${JSON.stringify({ route: '/v1/messages', ...entry })}\n`;
const refusal = (time: string, provider: string, model: string, upstream: object): string => line({ time, provider, model, requestedModel: model, status: 403, outcome: 'auth-failed', upstream });
const account = (seat: string, status = 'active', createdAt = '2026-12-01T00:00:00Z'): Account => ({ seat, status, createdAt });
let folder: string, log: string, server: Server, endpoint: string, accounts: Account[], enrolled: string[], shared: boolean;

const make = (): Models => createModels({
  stateDir: folder, folder, env: {}, idleMs: 0, catalog: async () => catalog, accounts: async () => accounts,
  enrolSeat: async (seat) => { enrolled.push(seat); accounts = [...accounts, account(seat, 'active', '2026-12-24T00:00:00Z')]; return true; },
  gateway: { ensure: async () => ({ endpoint, token: 'token' }), used: () => {}, logFile: () => log, reload: async () => !shared, stop: async () => {} },
});
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'stp-models-'));
  log = join(folder, 'gateway.log');
  enrolled = []; shared = false;
  accounts = [account('mistral-vibe'), account('muse'), account('claude-code')];
  server = createServer((request, response) => {
    if (request.headers['x-api-key'] !== 'token') { response.statusCode = 401; response.end(); return; }
    response.end(JSON.stringify({ data: ['mistral-a', 'muse-a', 'claude-own', 'claude-alias', 'nobody-knows'].map((id) => ({ id, owned_by: NAMES[id]?.provider ?? 'muse' })) }));
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => { server.close(); rmSync(folder, { recursive: true, force: true }); });

it('drops every gateway program row and alias when the program is absent', async () => {
  const rows = await make().models();
  expect(rows.map(({ id, state }) => [id, state])).toEqual([['mistral-a', 'ready'], ['muse-a', 'ready']]);
  expect(rows[0]).toMatchObject({ contextWindow: 262_144, maxOutput: null });
  expect(await make().find('claude-own')).toBeNull();
  expect(await make().find('claude-alias')).toBeNull();
});

it.each([
  ['client_attestation_denied', { status: 403, errorCode: 'client_attestation_denied' }],
  ['TOS_VIOLATION', { status: 403, errorStatus: 'PERMISSION_DENIED', reasons: ['TOS_VIOLATION'] }],
])('shows %s as a refusal of the program, never as an expired login', async (code, upstream) => {
  accounts = [account('mistral-vibe'), account('muse', 'reauth_required')];
  writeFileSync(log, refusal('2026-12-23T14:00:00Z', 'muse', 'muse-a', upstream));
  const models = make(), row = await models.find('muse-a');
  expect(row).toMatchObject({ state: 'down' });
  expect(row!.note).toContain(`refused by the provider for this program (${code})`);
  expect(row!.note).not.toContain('/seats');
  expect((await models.seats()).find(({ seat }) => seat === 'muse')).toMatchObject({ state: 'refused', code });
  expect(await models.explain('muse-a', Date.parse('2026-12-23T13:59:00Z'))).toMatchObject({ kind: 'program-refused', code });
  expect(models.tryAgain(row!)).toMatchObject({ id: 'muse-a', state: 'ready' });
});

it('forgets a refusal after a call that worked or a later account', async () => {
  const refused = refusal('2026-12-23T14:00:00Z', 'muse', 'muse-a', { errorCode: 'client_attestation_denied' });
  writeFileSync(log, refused + line({ time: '2026-12-23T15:00:00Z', provider: 'muse', model: 'muse-a', requestedModel: 'muse-a', outcome: 'success' }));
  expect(await make().find('muse-a')).toMatchObject({ state: 'ready' });
  writeFileSync(log, refused);
  accounts = [account('muse', 'active', '2026-12-23T16:00:00Z')];
  expect(await make().find('muse-a')).toMatchObject({ state: 'ready' });
});

it('tells a real expired login, a missing account and a model that is not offered', async () => {
  accounts = [account('mistral-vibe', 'reauth_required')];
  const models = make();
  expect(await models.find('mistral-a')).toMatchObject({ state: 'login', note: expect.stringContaining('/seats') });
  // h2a gives the same state to an account whose program was refused: stp does not promise that a login is enough.
  expect((await models.find('mistral-a'))!.note).toContain('not known');
  expect(await models.find('muse-a')).toMatchObject({ state: 'login', note: expect.stringContaining('no account') });
  expect(await models.find('nothing')).toBeNull();
  accounts = [account('mistral-vibe')];
  expect(await models.find('mistral-b')).toMatchObject({ state: 'down' });
  writeFileSync(log, line({ time: '2026-12-23T14:00:00Z', provider: 'mistral', model: 'mistral-a', requestedModel: 'mistral-a', outcome: 'unsupported-model' }));
  expect(await models.find('mistral-a')).toMatchObject({ state: 'down' });
});

it('does not give an old failure as the cause of a new one', async () => {
  writeFileSync(log, `noise\n[gateway-host] request {broken\n${refusal('2026-12-23T14:00:00Z', 'muse', 'muse-a', { errorCode: 'client_attestation_denied' })}`);
  expect(await make().explain('muse-a', Date.parse('2026-12-23T15:00:00Z'))).toBeNull();
});

it('enrols through h2a and says when the shared gateway must be restarted', async () => {
  const models = make(), seat = (await models.seats()).find(({ seat }) => seat === 'cloud-code')!;
  expect((await models.seats()).map(row => row.provider)).not.toContain('openai');
  expect(seat.state).toBe('none');
  expect(await models.enrol(seat)).toEqual({ worked: true, reloaded: true });
  expect((await models.seats()).find(({ seat }) => seat === 'cloud-code')!.state).toBe('ready');
  shared = true;
  expect(await models.enrol(seat)).toEqual({ worked: true, reloaded: false });
  expect(enrolled).toEqual(['cloud-code', 'cloud-code']);
});
