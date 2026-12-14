import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { createSessionNamespaceModule } from '../src/hono/session-router.js';
import { createClusterMeshRuntime } from '../src/runtime/generation.js';
import { sessionTurnOperationForPath, type SessionTurnStreamRefusal } from '../src/sessions/turn-stream.js';
import type { SessionTurnEvent, SessionTurnMeter } from '../src/sessions/turn.js';

const generationId = 'generation-1';
const [sessionId, workspaceId, turnId] = ['session-1', 'workspace-1', 'turn-1'];
const address = { sessionId, workspaceId, generationId, turnId };
const meter: SessionTurnMeter = { elapsedMs: 1, contextTokens: 2, inputTokens: 2, outputTokens: 1,
  estimatedSpendMicros: 1, remainingBudgetMicros: 9 };
const terminal: SessionTurnEvent = { turnId, sequence: 1, type: 'terminal', reason: 'final', meter };

it('maps a mounted session-turn path to its operation without touching the frozen wire paths', () => {
  const mounted = '/api/v1/auth/session/turn/v1';
  expect(sessionTurnOperationForPath(`${mounted}/submit`)).toBe('submit');
  expect(sessionTurnOperationForPath(`${mounted}/stream`)).toBe('stream');
  expect(sessionTurnOperationForPath(`${mounted}/cancel`)).toBe('cancel');
  // A mount prefix never changes the operation, and no neighbouring path claims one.
  expect(sessionTurnOperationForPath('/session/turn/v1/stream')).toBe('stream');
  for (const path of [`${mounted}/submits`, `${mounted}/lease`, `${mounted}/sessions`,
    `${mounted}/stream/../submit`, '/api/v1/auth/session', '']) {
    expect(sessionTurnOperationForPath(path)).toBeUndefined();
  }
});

it('refuses an unknown or cross-generation stream as JSON before the event stream opens', async () => {
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  const authority = {
    tenantId: 'tenant-1', generation: runtime.generation,
    context: { generationId, principal: { principalId: 'actor-1' }, workspace: { workspaceId } },
    binding: { sessionId, tenantId: 'tenant-1', workspaceId, principalId: 'actor-1', status: 'attached' as const },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: Date.now() + 60_000 },
  };
  const refusals = new Map<string, SessionTurnStreamRefusal>([
    [turnId, { status: 404, error: 'session_turn_stream_unavailable' }],
    ['turn-stale', { status: 403, error: 'session_turn_authority_refused' }],
  ]);
  const opened = vi.fn();
  const stream = vi.fn(async function* () { opened(); yield terminal; });
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused },
    projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns: {
      authorize: async () => authority,
      submit: async () => ({ turnId, streamRef: 'stream-1' }),
      stream,
      cancel: async () => true,
      preflight: async turn => refusals.get(turn.turnId) ?? null,
    },
  });
  const app = new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
  const post = (body: object) => app.request('/api/v1/auth/session/turn/v1/stream',
    { method: 'POST', body: JSON.stringify({ ...body, afterSequence: 0 }) });

  const unknown = await post(address);
  expect([unknown.status, unknown.headers.get('content-type')?.startsWith('application/json')]).toEqual([404, true]);
  expect(await unknown.json()).toEqual({ error: 'session_turn_stream_unavailable' });
  const stale = await post({ ...address, turnId: 'turn-stale' });
  expect([stale.status, stale.headers.get('content-type')?.startsWith('application/json')]).toEqual([403, true]);
  expect(await stale.json()).toEqual({ error: 'session_turn_authority_refused' });
  // The ownership answer lands before the stream is asked for anything: no SSE body was ever opened.
  expect(opened).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();

  const served = await post({ ...address, turnId: 'turn-owned' });
  expect(served.status).toBe(200);
  expect(served.headers.get('content-type')).toContain('text/event-stream');
  expect(opened).toHaveBeenCalledTimes(1);
});

it('consults the pre-stream answer for the stream operation only', async () => {
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  const authority = {
    tenantId: 'tenant-1', generation: runtime.generation,
    context: { generationId, principal: { principalId: 'actor-1' }, workspace: { workspaceId } },
    binding: { sessionId, tenantId: 'tenant-1', workspaceId, principalId: 'actor-1', status: 'attached' as const },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: Date.now() + 60_000 },
  };
  const preflight = vi.fn(async (): Promise<SessionTurnStreamRefusal> => ({ status: 404, error: 'session_turn_stream_unavailable' }));
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused },
    projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns: { authorize: async () => authority, submit: async () => ({ turnId, streamRef: 'stream-1' }),
      stream: vi.fn(async function* () { yield terminal; }), cancel: async () => true, preflight },
  });
  const app = new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
  const post = (operation: string, body: object) => app.request(`/api/v1/auth/session/turn/v1/${operation}`,
    { method: 'POST', body: JSON.stringify(body) });

  expect((await post('submit', { ...address, task: 'Where is the answer?',
    payloadDigest: 'be9b31005a179c3cf871a7f672c73ed524a73a82a80342dc4edd51537d5bad54' })).status).toBe(200);
  expect((await post('cancel', address)).status).toBe(204);
  expect(preflight).not.toHaveBeenCalled();
  expect((await post('stream', { ...address, afterSequence: 0 })).status).toBe(404);
  expect(preflight).toHaveBeenCalledTimes(1);
});

it('refuses a stream addressed to another generation before the event stream opens', async () => {
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  const authority = {
    tenantId: 'tenant-1', generation: runtime.generation,
    context: { generationId, principal: { principalId: 'actor-1' }, workspace: { workspaceId } },
    binding: { sessionId, tenantId: 'tenant-1', workspaceId, principalId: 'actor-1', status: 'attached' as const },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: Date.now() + 60_000 },
  };
  const stream = vi.fn(async function* () { yield terminal; });
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused },
    projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns: { authorize: async () => authority, submit: async () => ({ turnId, streamRef: 'stream-1' }), stream,
      cancel: async () => true, preflight: async () => null },
  });
  const app = new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
  const refused = await app.request('/api/v1/auth/session/turn/v1/stream', { method: 'POST',
    body: JSON.stringify({ ...address, generationId: 'generation-stale', afterSequence: 0 }) });
  expect(refused.status).toBe(403);
  expect(refused.headers.get('content-type')?.startsWith('application/json')).toBe(true);
  expect(stream).not.toHaveBeenCalled();
});

it('mounts the pilot lease beside the frozen turn routes and refuses it when unwired', async () => {
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  const ports = {
    authorize: async () => null, submit: async () => null, stream: async function* () { /* no events */ },
    cancel: async () => false, preflight: async () => null,
  };
  const mount = (turns: object | null) => createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused },
    projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns: turns as never,
  }).createRouter({ context: runtime.context, receipts: runtime.receiptPort });

  const served = new Hono().route('/api/v1/auth', mount({ ...ports, lease: c => c.json({ leased: true }) }));
  const accepted = await served.request('/api/v1/auth/session/turn/v1/lease', { method: 'POST', body: '{}' });
  expect(accepted.status).toBe(200);
  await expect(accepted.json()).resolves.toEqual({ leased: true });

  // A root that serves the turn routes without a pilot port keeps the frozen unavailable refusal.
  const unwired = new Hono().route('/api/v1/auth', mount(ports));
  const refused = await unwired.request('/api/v1/auth/session/turn/v1/lease', { method: 'POST', body: '{}' });
  expect(refused.status).toBe(503);
  await expect(refused.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
});

it('refuses to open a stream when the host serves no ownership decision', async () => {
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  const authority = {
    tenantId: 'tenant-1', generation: runtime.generation,
    context: { generationId, principal: { principalId: 'actor-1' }, workspace: { workspaceId } },
    binding: { sessionId, tenantId: 'tenant-1', workspaceId, principalId: 'actor-1', status: 'attached' as const },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: Date.now() + 60_000 },
  };
  const stream = vi.fn(async function* () { yield terminal; });
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused },
    projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    // Ownership and lease presence are host knowledge, so a host that serves streaming without them
    // cannot decide who may open the stream.
    turns: { authorize: async () => authority, submit: async () => ({ turnId, streamRef: 'stream-1' }), stream,
      cancel: async () => true },
  });
  const app = new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
  const response = await app.request('/api/v1/auth/session/turn/v1/stream', { method: 'POST',
    body: JSON.stringify({ ...address, afterSequence: 0 }) });

  expect(response.status).toBe(503);
  expect(response.headers.get('content-type')?.startsWith('application/json')).toBe(true);
  await expect(response.json()).resolves.toEqual({ error: 'session_turn_stream_unavailable' });
  expect(stream).not.toHaveBeenCalled();
});
