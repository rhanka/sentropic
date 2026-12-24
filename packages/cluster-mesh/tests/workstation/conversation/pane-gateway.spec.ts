import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { gateway, GatewaySample } from '../../../src/workstation/conversation/pane-gateway.js';
import { shared, until } from './broker.js';
import { user } from './fixtures.js';

const base = 'http://127.0.0.1:3002';
const model = 'claude-sonnet-4-6';
const row = { clientSessionId: 'demo', gatewaySessionId: 'PRIVATE', account: { label: 'PRIVATE' },
  state: 'idle', updatedAt: new Date().toISOString(), inFlightRequests: 0, detailsAmbiguous: false,
  requestedModel: model, upstreamModel: 'gpt-5.4', requestCount: 1 };
const read = (more = {}, url = base) => gateway('demo', url, 1, model, async () => Response.json({ ...row, ...more }));

it('projects only a different settled model for this client', async () => {
  expect(await gateway('demo', base, Date.now() + 1, model, async () => Response.json(row)))
    .toEqual({ gateway: 'unknown' });
  expect(await read()).toEqual({ gateway: 'idle', served: 'gpt-5.4' });
  for (const patch of [{ upstreamModel: model }, { upstreamModel: 'PRIVATE' }, { upstreamModel: 'a@b' },
    { requestedModel: 'claude-haiku-4' }, { detailsAmbiguous: true }, { inFlightRequests: 1 }, { requestCount: 0 }]) {
    expect(await read(patch)).not.toHaveProperty('served');
  }
  expect(await read({ state: 'active', inFlightRequests: 1 })).toEqual({ gateway: 'active' });
  expect(await read({ state: 'rate-limited', lastRateLimit: { at: row.updatedAt } })).toEqual({ gateway: 'rate-limited' });
  for (const patch of [{ clientSessionId: 'other' }, { updatedAt: 'bad' }, { state: 'PRIVATE' },
    { inFlightRequests: 1 }, { state: 'active', inFlightRequests: 0 },
    { state: 'active', inFlightRequests: 1, updatedAt: '2020-01-01' }, { state: 'rate-limited' }]) {
    expect(await read(patch)).toEqual({ gateway: 'unknown' });
  }
});

it('never follows redirects or sends credentials, and distinguishes missing from unreachable', async () => {
  const get = vi.fn(async () => new Response(null, { status: 404 }));
  for (const url of ['https://example.com', 'http://private@localhost']) {
    expect(await gateway('demo', url, 1, model, get)).toEqual({ gateway: 'unavailable' });
  }
  expect(get).not.toHaveBeenCalled();
  expect(await gateway('demo', base + '/PRIVATE', 1, model, get)).toEqual({ gateway: 'unknown' });
  expect(get).toHaveBeenCalledWith(base + '/v1/status/client/demo', expect.objectContaining({ redirect: 'error' }));
  expect(await gateway('demo', '', 1, model, get)).toEqual({ gateway: 'off' });
});

it.each([true, false])('reads the exact native client behind consent %s', async agreed => {
  const { claude, broker } = await shared(agreed);
  const get = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(row));
  try {
    writeFileSync(join(claude.proc, String(claude.pid), 'environ'),
      'H2A_NATIVE_PTY_SESSION=demo\0ANTHROPIC_BASE_URL=' + base + '\0');
    claude.append(JSON.stringify({ ...JSON.parse(user('a', '')), type: 'assistant',
      message: { role: 'assistant', model, content: [] } }) + '\n');
    const last = () => broker.of('x-sx-summary').at(-1);
    if (!agreed) {
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(get).not.toHaveBeenCalled();
      expect(last()).toBeUndefined();
      return;
    }
    await until(() => last()?.served === 'gpt-5.4');
    expect(JSON.stringify(last())).not.toContain('PRIVATE');
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 30001);
    get.mockImplementation(async () => Response.json({ ...row, state: 'active', inFlightRequests: 1 }));
    await until(() => last()?.gateway === 'active');
    expect(last()).not.toHaveProperty('served');
    writeFileSync(join(claude.proc, String(claude.pid), 'environ'), 'H2A_NATIVE_PTY_SESSION=demo\0');
    await until(() => last()?.gateway === 'off');
    writeFileSync(join(claude.proc, String(claude.pid), 'environ'), 'H2A_NATIVE_PTY_SESSION=other\0');
    await until(() => last()?.gateway === undefined);
  } finally { vi.restoreAllMocks(); }
});

it('treats a timed out request as unknown', async () => {
  expect(await gateway('demo', base, 1, model, async () => {
    throw new DOMException('timeout', 'TimeoutError');
  })).toEqual({ gateway: 'unknown' });
});

it('limits route changes and never reuses a served model for a different request', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const get = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(row));
  const cache = new GatewaySample();
  try {
    expect(await cache.sample('demo', base, 1, model)).toHaveProperty('served');
    now = 29999;
    expect(await cache.sample('demo', base, 1, model)).toHaveProperty('served');
    expect(await cache.sample('demo', base, 1, 'claude-opus-4')).toEqual({ gateway: 'unknown' });
    expect(get).toHaveBeenCalledTimes(1);
    now++;
    expect(await cache.sample('demo', base, 1, 'claude-opus-4')).toEqual({ gateway: 'idle' });
    expect(get).toHaveBeenCalledTimes(2);
  } finally { vi.restoreAllMocks(); }
});
