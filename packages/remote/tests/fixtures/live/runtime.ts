import { approvedKey } from '../approved-key.ts';
// The shipped composition with the live auth stack, for one browser: every tab
// shares its cookie jar. `peers.ts` holds the workstation and the tabs.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrokerReceipt } from '../../../src/audit/broker.ts';
import { createMondayRemoteRuntime, readMondayServerConfig, type MondayRuntimeDeps } from '../../../src/main.ts';
import { InMemoryControlStateStore } from '../../../src/server/control-state-store.ts';
import { fakeClaimedBrokerGeneration } from '../broker/claimed-generation.ts';
import { Clock } from '../broker/scenario.ts';
import { preprodConfig } from '../config/activation.ts';
import { identityProvider } from './identity.ts';

const origin = preprodConfig.REMOTE_PUBLIC_ORIGIN;

export const siteKeys = () => ({ ...generateKeyPairSync('ed25519'), sessionKey: randomBytes(32).toString('base64') });

export async function liveRuntime(t: Pick<TestContext, 'after'>, env: Record<string, string> = {}, database?: { app: string; writer: string },
  overrides: MondayRuntimeDeps = {}, keys = siteKeys(), previousCookie?: string) {
  const clock = overrides.clock instanceof Clock ? overrides.clock : new Clock();
  clock.advance(Date.now());
  const credentials: Record<string, string> = {
    ...(database ? { REMOTE_DB_URL: database.app, REMOTE_AUDIT_DB_URL: database.writer } : {}),
    REMOTE_PINNED_NODE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    REMOTE_REFRESH_NONCE_KEY: randomBytes(32).toString('base64'),
    REMOTE_SESSION_KEY: keys.sessionKey,
    REMOTE_OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
  };
  const readCredential = (path: string) => credentials[path.slice(path.lastIndexOf('/') + 1)] ?? 'postgres://stub@127.0.0.1:1/stub';
  const config = readMondayServerConfig({
    ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_PUBLIC_PORT: '0', REMOTE_HEALTH_PORT: '0',
    REMOTE_UTC_ERROR_BOUND_MS: '100', ...env,
  }, { readCredential, now: clock.now });
  const provider = identityProvider({
    issuer: config.base.oidcIssuer, clientId: config.base.oidcClientId, subject: config.ownerUserId, tenantId: config.tenantId,
  });
  const consumed = new Set<string>();
  const consumeOnce = async (jti: string) => !consumed.has(jti) && Boolean(consumed.add(jti));
  const revoked = new Set<string>();
  const runtime = provider.serving(() => createMondayRemoteRuntime(config, {
    lookupApprovedKey: database ? undefined : approvedKey(config),
    useLiveAuth: true, readCredential, clock, host: '127.0.0.1', log: () => {}, termInBatchMs: 0,
    auditSink: database ? undefined : { isReady: () => true, append: async (_receipt: BrokerReceipt) => {} },
    stepUpJtiStore: database ? undefined : { consumeOnce, markConsumed: consumeOnce, isReady: () => true },
    sessionRevocationStore: database ? undefined : {
      async revoke(siteSessionId) { revoked.add(siteSessionId); },
      async isRevoked(siteSessionId) { return revoked.has(siteSessionId); },
    },
    controlStateStore: new InMemoryControlStateStore({ now: clock.now }),
    brokerGeneration: fakeClaimedBrokerGeneration(clock),
    qualifiedClock: { sample: () => ({ bootTimeMs: 1_000, utcMs: clock.now(), utcErrorBoundMs: 10 }) },
    // A database run reads cm_identity itself.
    verifyWorkspace: database ? undefined
      : async ({ workspaceId }) => (workspaceId === 'ws-live' ? { workspaceId, name: 'Live Workspace' } : null),
    ...overrides,
  }));
  const { publicPort, healthPort } = await runtime.start();
  t.after(async () => { const stopping = runtime.stop(); clock.advance(5_000); await stopping; });

  const jar = new Map<string, string>();
  const headers = () => ({ origin, cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') });
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(`http://127.0.0.1:${publicPort}${path}`, { redirect: 'manual', ...init, headers: { ...headers(), ...init.headers } });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/u.exec(cookie)!;
      if (value === '' || /max-age=0/iu.test(cookie)) jar.delete(name); else jar.set(name, value);
    }
    return response;
  }
  if (previousCookie !== undefined) {
    for (const item of previousCookie.split('; ').filter(Boolean)) {
      const at = item.indexOf('=');
      jar.set(item.slice(0, at), item.slice(at + 1));
    }
  } else {
    let signIn = await request('/auth/login');
    for (const until = Date.now() + 5_000; signIn.status === 503 && Date.now() < until;) {
      await sleep(20);
      signIn = await request('/auth/login');
    }
    assert.equal((await request(provider.approve(signIn.headers.get('location')!, clock.now()))).status, 303, 'the owner signs in');
  }

  /** Moves the clock in steps the workstation can answer its pings in. */
  async function pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 10_000) { clock.advance(Math.min(left, 10_000)); await sleep(20); }
  }
  return { clock, config, provider, request, pass, headers, publicPort, healthPort, privateKey: keys.privateKey,
    controlState: runtime.controlState, audit: runtime.audit, stop: runtime.stop };
}
export type LiveRuntime = Awaited<ReturnType<typeof liveRuntime>>;
