import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { createSessionNamespaceModule } from '../src/hono/session-router.js';
import { createClusterMeshRuntime } from '../src/runtime/generation.js';
import { createSessionTurnStream } from '../src/sessions/turn-stream.js';

const fixture = JSON.parse(readFileSync(new URL('./conformance/session-turn.json', import.meta.url), 'utf8'));

it('reattaches by sequence and reauthorizes cancellation without coupling it to disconnect', async () => {
  const { sessionId, workspaceId, generationId, turnId } = fixture.cancel.request.body;
  const tenantId = 'tenant-1', principalId = 'actor-1';
  const meter = fixture.stream.response.events[0].meter;
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  const release = vi.fn(() => runtime.admission.release(turnId));
  const journal = createSessionTurnStream(turnId, meter, release);
  const authorize = async (request: Request) => ({
    tenantId, generation: runtime.generation,
    context: { generationId, principal: { principalId }, workspace: { workspaceId } },
    binding: { sessionId, tenantId, workspaceId, principalId, status: 'attached' as const },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: request.headers.has('x-expired') ? 0 : Date.now() + 60_000 },
  });
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused }, projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns: {
      authorize, submit: async () => { runtime.admission.reserveBeforeSpawn({ reservationId: turnId, subjectRef: sessionId }); return fixture.web.response.body; },
      stream: (turn, _authority, signal) => journal.read(turn.afterSequence, signal),
      cancel: async () => { journal.finish('cancelled'); return true; },
      // The host owns the turn and its lease, so it raises no pre-stream refusal.
      preflight: async () => null,
    },
  });
  const app = new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
  const post = (request: { path: string; body: object }, patch = {}, headers = {}) =>
    app.request(request.path, { method: 'POST', body: JSON.stringify({ ...request.body, ...patch }), headers });
  expect(await (await post(fixture.web.request)).json()).toEqual(fixture.web.response.body);
  journal.output('first', meter);
  const reader = (await post(fixture.stream.request, { afterSequence: 0 })).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('id: 1');
  await reader.cancel();
  expect(journal.signal.aborted).toBe(false);
  expect(runtime.admission.reserved).toBe(1);

  journal.output('second', meter);
  expect((await post(fixture.stream.request, {}, { 'x-expired': 'yes' })).status).toBe(403);
  expect((await post(fixture.cancel.request, {}, { 'x-expired': 'yes' })).status).toBe(403);
  expect((await post(fixture.cancel.request)).status).toBe(204);
  expect((await post(fixture.cancel.request)).status).toBe(204);
  const resumed = await post(fixture.stream.request);
  const frames = (await resumed.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  expect(frames).toEqual([
    { sequence: 2, turnId, meter, type: 'output', data: 'second' },
    { sequence: 3, turnId, meter, type: 'terminal', reason: 'cancelled' },
  ]);
  expect(journal.signal.aborted).toBe(true);
  expect(runtime.admission.reserved).toBe(0);
  expect(release).toHaveBeenCalledTimes(1);
});
