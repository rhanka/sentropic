import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: undefined } }));
const harness = vi.hoisted(() => ({ binding: undefined as never, tx: undefined as never, events: [] as string[], repeat: false }));
vi.mock('../../../src/services/identity/cm-auth-runtime', () => ({
  withAppCmAuth: (operation: (runner: unknown) => Promise<unknown>) => operation({
    request: async (work: never) => work(harness.binding, harness.tx),
    complete: async (_flow: string, work: never) => {
      try {
        // A serialization conflict runs the whole work again for the same request.
        if (harness.repeat) await work(harness.binding, harness.tx);
        return { committed: true, value: await work(harness.binding, harness.tx) };
      }
      catch (error) { harness.events.push('rollback'); throw error; }
    },
  }),
}));
vi.mock('../../../src/services/identity/cm-host-scope', () => ({ assertCmHostHealthy: vi.fn() }));
vi.mock('../../../src/routes/auth/oauth', () => ({ createSentropicOAuthStateCodec: () => ({}) }));

import { checkCmMailQuota, type CmMailQuotaQuery } from '../../../src/services/identity/cm-mail-quota';
import { cmEmailHandlers } from '../../../src/routes/namespaces/auth/cm-email';
import { cmMagicLinkHandlers } from '../../../src/routes/namespaces/auth/cm-magic-link';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const at = (minutesAgo: number) => NOW - minutesAgo * 60_000;

interface SeedRow { kind: string; email: string; state: string; createdAtMs: number }

const fakeQuery = (seed: readonly SeedRow[], seen: string[][] = []): CmMailQuotaQuery => async (text, values) => {
  seen.push([...values]);
  const limit = Number(/LIMIT (\d+)/.exec(text)![1]);
  const rows = seed
    .filter(row => text.includes(`'${row.kind}'`))
    .filter(row => row.email === values[0] && row.createdAtMs >= Date.parse(values[1]!))
    .filter(row => !text.includes("state = 'pending'") || row.state === 'pending')
    .sort((left, right) => right.createdAtMs - left.createdAtMs)
    .slice(0, limit);
  return { rows: rows.map(row => ({ created_at: new Date(row.createdAtMs).toISOString() })) };
};

const seed = (overrides: Partial<SeedRow> = {}): SeedRow => ({
  kind: 'email_code', email: 'person@example.com', state: 'pending', createdAtMs: at(20), ...overrides,
});

describe('CM mail quota', () => {
  it('refuses the 4th mail in 10 minutes across both kinds, with the exact wait', async () => {
    const rows = [
      seed({ kind: 'email_code', state: 'consumed', createdAtMs: at(2) }),
      seed({ kind: 'magic_link', state: 'consumed', createdAtMs: at(3) }),
      seed({ kind: 'email_code', state: 'consumed', createdAtMs: at(4) }),
    ];
    await expect(checkCmMailQuota(fakeQuery(rows), 'person@example.com', NOW))
      .resolves.toEqual({ allowed: false, retryAfterSeconds: 360, windowEndMs: at(-6) });
  });

  it('refuses the 11th unanswered mail in 24 hours, with the exact wait', async () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      seed({ createdAtMs: at(60 * (index + 1)) }));
    await expect(checkCmMailQuota(fakeQuery(rows), 'person@example.com', NOW))
      .resolves.toEqual({ allowed: false, retryAfterSeconds: 14 * 3600, windowEndMs: at(-14 * 60) });
  });

  it('ignores answered mails for the 24 hour cap and normalizes the address', async () => {
    const seen: string[][] = [];
    const rows = Array.from({ length: 10 }, (_, index) =>
      seed({ state: 'consumed', createdAtMs: at(60 * (index + 1)) }));
    await expect(checkCmMailQuota(fakeQuery(rows, seen), ' Person@Example.COM ', NOW))
      .resolves.toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(seen[0]?.[0]).toBe('person@example.com');
  });
});

describe('CM mail quota at the routes', () => {
  const recentFull = () => [
    seed({ state: 'consumed', createdAtMs: at(1) }),
    seed({ kind: 'magic_link', state: 'consumed', createdAtMs: at(2) }),
    seed({ state: 'consumed', createdAtMs: at(3) }),
  ];

  const setup = (rows: readonly SeedRow[], sent: string[]) => {
    harness.events.length = 0;
    const query = fakeQuery(rows);
    harness.tx = {
      lockEmail: vi.fn(async (email: string) => { harness.events.push(`lock:${email}`); }),
      hostTransaction: { query: async (text: string, values: readonly string[]) => {
        harness.events.push('count'); return query(text, values);
      } },
    } as never;
    harness.binding = {
      ports: { clock: { now: () => new Date(NOW) }, oauthStateStore: { findClient: async () => null } },
      emailVerification: {
        requestEmailCode: vi.fn(async () => { sent.push('code'); return { success: true, expiresAt: new Date(at(-10)) }; }),
        verifyEmailCode: vi.fn(),
      },
      magicLink: {
        requestMagicLink: vi.fn(async () => { sent.push('link'); return { success: true, expiresAt: new Date(at(-10)) }; }),
        verifyMagicLink: vi.fn(),
      },
      deferredMail: [],
    } as never;
  };

  beforeEach(() => { harness.events.length = 0; harness.repeat = false; });

  it('refuses a code request under the mailbox lock and sends nothing', async () => {
    const sent: string[] = [];
    setup(recentFull(), sent);
    const app = new Hono().post('/email/verify-request', cmEmailHandlers.requestEmailCode!);
    const response = await app.request('/email/verify-request', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'Person@Example.com' }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('420');
    const body = await response.json();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.retryAfterSeconds).toBe(420);
    expect(sent).toEqual([]);
    expect(harness.events).toEqual(['lock:person@example.com', 'count', 'count', 'rollback']);
  });

  it('refuses a magic-link request for the same mailbox and sends nothing', async () => {
    const sent: string[] = [];
    setup(recentFull(), sent);
    const app = new Hono().post('/magic-link/request', cmMagicLinkHandlers.requestMagicLink!);
    const response = await app.request('/magic-link/request', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com' }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('420');
    expect(await response.json()).toMatchObject({ error: { code: 'rate_limited', retryAfterSeconds: 420 } });
    expect(sent).toEqual([]);
  });

  it('counts every +tag form of one mailbox together across codes and links', async () => {
    const sent: string[] = [];
    setup([], sent);
    const app = new Hono()
      .post('/code', cmEmailHandlers.requestEmailCode!)
      .post('/link', cmMagicLinkHandlers.requestMagicLink!);
    const ask = (path: string, email: string) => app.request(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }),
    });
    for (let index = 0; index < 20; index += 1) {
      expect((await ask(index % 2 ? '/link' : '/code', `tagged+${index}@example.com`)).status).toBe(200);
    }
    // The service keeps the address as typed; only the count drops the tag.
    const { emailVerification } = harness.binding as unknown as {
      emailVerification: { requestEmailCode: ReturnType<typeof vi.fn> } };
    expect(emailVerification.requestEmailCode).toHaveBeenLastCalledWith({ email: 'tagged+18@example.com' });

    for (const [path, email] of [['/code', 'Tagged+new@Example.com'], ['/link', 'tagged@example.com']] as const) {
      const refused = await ask(path, email);
      expect(refused.status).toBe(429);
      const { error } = await refused.json();
      expect(error.code).toBe('rate_limited');
      expect(error.retryAfterSeconds).toBeGreaterThan(86_000);
      expect(refused.headers.get('retry-after')).toBe(String(error.retryAfterSeconds));
    }
    expect(sent).toHaveLength(20);
    expect((await ask('/code', 'tagged.other+1@example.com')).status).toBe(200);
  });

  it.each([
    ['codes', cmEmailHandlers.requestEmailCode!, 'daily-code@example.com'],
    ['links', cmMagicLinkHandlers.requestMagicLink!, 'daily-link@example.com'],
  ])('counts for the day only the admitted requests, once each: %s', async (_kind, handler, email) => {
    const app = new Hono().post('/mail', handler);
    const ask = () => app.request('/mail', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }),
    });
    const sent: string[] = [];
    setup(recentFull().map(row => ({ ...row, email })), sent);
    for (let press = 0; press < 25; press += 1) {
      const refused = await ask();
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('420');
    }
    expect(sent).toEqual([]);

    // The wait is over: all twenty requests of the day are left, even when a transaction repeats.
    setup([], sent);
    harness.repeat = true;
    for (let request = 0; request < 20; request += 1) expect((await ask()).status).toBe(200);
    const spent = await ask();
    expect(spent.status).toBe(429);
    expect(Number(spent.headers.get('retry-after'))).toBeGreaterThan(86_000);
  });

  it('lets another mailbox through when one mailbox is full', async () => {
    const sent: string[] = [];
    setup(recentFull().map(row => ({ ...row, email: 'other@example.com' })), sent);
    const app = new Hono().post('/email/verify-request', cmEmailHandlers.requestEmailCode!);
    const response = await app.request('/email/verify-request', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com' }),
    });
    expect(response.status).toBe(200);
    expect(sent).toEqual(['code']);
  });
});
