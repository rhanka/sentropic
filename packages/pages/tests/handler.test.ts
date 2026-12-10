import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPagesLifecycle, parsePagesConfig } from '../server/handler.ts';
const env = { PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', PAGES_RAW_BASE: 'preprod.pages.sent-tech.ca',
  OIDC_ISSUER: 'https://issuer.example.test' };
test('explicit config accepts a valid tier environment', () => {
  assert.deepEqual(parsePagesConfig(env), { origin: env.PUBLIC_URL, host: env.PAGES_RAW_BASE,
    rawBase: env.PAGES_RAW_BASE, oidcIssuer: env.OIDC_ISSUER });
});
test('explicit config refuses unknown tier, raw mismatch and OIDC drift', () => {
  assert.throws(() => parsePagesConfig({ ...env, PUBLIC_URL: 'https://other.example.test' }), /Invalid Pages tier origins/);
  assert.throws(() => parsePagesConfig({ ...env, PAGES_RAW_BASE: 'other.example.test' }), /Invalid Pages tier origins/);
  assert.throws(() => parsePagesConfig({ ...env, OIDC_CLIENT_ID: 'other' }), /Invalid Pages OIDC configuration/);
  assert.throws(() => parsePagesConfig({ ...env, SESSION_TTL_HOURS: '24' }), /Invalid Pages OIDC configuration/);
});
test('lifecycle close runs each adapter step exactly once', async () => {
  const calls: string[] = [];
  const lifecycle = createPagesLifecycle([
    async () => { calls.push('comments'); }, () => { calls.push('sessions'); }, async () => { calls.push('artifacts'); }]);
  await lifecycle.close();
  await lifecycle.close();
  assert.deepEqual(calls, ['comments', 'sessions', 'artifacts']);
});
test('lifecycle concurrent close calls share a single shutdown', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const lifecycle = createPagesLifecycle([
    async () => { calls.push('first'); await gate; calls.push('first-done'); },
    async () => { calls.push('second'); }]);
  const pending = [lifecycle.close(), lifecycle.close(), lifecycle.close()];
  assert.equal(pending[1], pending[0]);
  assert.equal(pending[2], pending[0]);
  release();
  await Promise.all(pending);
  assert.deepEqual(calls, ['first', 'second', 'first-done']);
});
test('lifecycle a synchronous throw still runs every step and rejects once', async () => {
  const boom = new Error('sync boom');
  const calls: string[] = [];
  const lifecycle = createPagesLifecycle([
    () => { calls.push('first'); throw boom; },
    () => { calls.push('second'); },
    async () => { calls.push('third'); }]);
  await assert.rejects(lifecycle.close(), (error: unknown) => error === boom);
  assert.deepEqual(calls, ['first', 'second', 'third']);
  await assert.rejects(lifecycle.close(), (error: unknown) => error === boom);
  assert.deepEqual(calls, ['first', 'second', 'third']);
});
test('lifecycle an asynchronous rejection propagates to close callers', async () => {
  const boom = new Error('async boom');
  const lifecycle = createPagesLifecycle([async () => { throw boom; }, async () => undefined]);
  await assert.rejects(lifecycle.close(), (error: unknown) => error === boom);
});
test('lifecycle several failures reject with an AggregateError', async () => {
  const first = new Error('first failure');
  const second = new Error('second failure');
  const lifecycle = createPagesLifecycle([
    () => { throw first; }, async () => { throw second; }, async () => undefined]);
  await assert.rejects(lifecycle.close(), (error: unknown) =>
    error instanceof AggregateError && error.errors.length === 2 &&
    error.errors[0] === first && error.errors[1] === second);
});
