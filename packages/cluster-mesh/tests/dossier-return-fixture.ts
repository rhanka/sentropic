import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DossierReturnRegisterInput } from '../src/dossier-return/index.js';
import type { DossierReturnRegistrationStore } from '../src/dossier-return/store.js';
import { openSqliteDossierReturnStore } from '../src/dossier-return/sqlite.js';
import { createPostgresDossierReturnStore } from '../src/dossier-return/postgres.js';
import { openSqliteMessagingStore } from '../src/messaging/sqlite.js';
import { createPostgresMessagingStore } from '../src/messaging/postgres.js';
import type { DurableMessagingPort } from '../src/messaging/durable-contracts.js';
import type { MessagingProductContext } from '../src/messaging/message-contracts.js';
import { pgEnabled, testPgDriver } from './storage/pg-driver.js';

export const dossierBackends = pgEnabled ? (['sqlite', 'postgres'] as const) : (['sqlite'] as const);
export const ownerCtx = { principalId: 'owner-1' };
export const otherCtx = { principalId: 'other-2' };
export const ownerMsgCtx: MessagingProductContext = {
  principalId: 'owner-1', scopes: ['messages'], policyRevision: 'r1', authenticationEvidenceRef: 'a1',
};
export const otherMsgCtx: MessagingProductContext = {
  principalId: 'other-2', scopes: ['messages'], policyRevision: 'r1', authenticationEvidenceRef: 'a2',
};

export const baseDossierInput = (
  overrides: Partial<DossierReturnRegisterInput> = {},
): DossierReturnRegisterInput => ({
  artifactId: 'art-1',
  federation: 'prod',
  workspaceId: 'ws-1',
  relay: 'focus:dossier-return:abc123def456',
  releaseId: 'rel-1',
  documentDigest: 'sha256:' + 'a'.repeat(64),
  publishedAt: '2030-01-01T00:00:00.000Z',
  requester: { instance: 'mac:session-a', h2aSessionId: 'sess-1' },
  questions: [{
    code: 'D1', questionId: 'q-1', trackDecisionId: '01TRACKDECISIONID',
    proof: 'native-required',
    options: [{ code: 'A', optionId: 'opt-a' }, { code: 'B', optionId: 'opt-b' }],
  }],
  ...overrides,
});

export interface DossierFixture {
  readonly store: DossierReturnRegistrationStore;
  readonly messaging: DurableMessagingPort;
  reopen(): Promise<void>;
  close(): Promise<void>;
}

const openFixtures: DossierFixture[] = [];

export const closeAllDossierFixtures = async (): Promise<void> => {
  for (const f of openFixtures.splice(0)) await f.close().catch(() => undefined);
};

export async function openDossierFixture(backend: 'sqlite' | 'postgres'): Promise<DossierFixture> {
  const nowMs = Date.parse('2030-01-01T00:00:00.000Z');
  const msgOpts = {
    maxMessages: 20, maxBytes: 100_000, maxMessageBytes: 10_000,
    maxSubscriptions: 2, defaultVisibilityTimeoutMs: 1000, maxVisibilityTimeoutMs: 10_000,
    ackTombstoneTtlMs: 1000, maxAckTombstones: 10, maxDrainLeaseMs: 1000,
    now: () => new Date(nowMs),
  };
  const authorization = { async authorize({ context }: { context: MessagingProductContext }) {
    return { ok: true as const, decisionRef: 'ok', policyRevision: context.policyRevision };
  } };
  const routes = { async resolve() { return []; } };
  let dir: string | undefined;
  let pgHandle: ReturnType<typeof testPgDriver> | undefined;
  let schema: string | undefined;
  let messaging!: DurableMessagingPort;
  let store!: DossierReturnRegistrationStore;

  const open = async (): Promise<void> => {
    if (backend === 'sqlite') {
      if (!dir) dir = mkdtempSync(join(tmpdir(), 'cm-dossier-'));
      messaging = openSqliteMessagingStore({ path: join(dir, 'msg.db'), options: msgOpts, authorization, routes });
      store = openSqliteDossierReturnStore({ path: join(dir, 'reg.db'), now: () => new Date(nowMs), messaging });
      return;
    }
    if (!pgHandle) pgHandle = testPgDriver();
    if (!schema) schema = `dossier_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    messaging = await createPostgresMessagingStore({
      driver: pgHandle.driver, schema, options: msgOpts, authorization, routes,
    });
    store = await createPostgresDossierReturnStore({
      driver: pgHandle.driver, schema, now: () => new Date(nowMs), messaging,
    });
  };
  await open();

  const fixture: DossierFixture = {
    get store() { return store; },
    get messaging() { return messaging; },
    async reopen() { await store.close(); await messaging.close(); await open(); },
    async close() {
      await store.close().catch(() => undefined);
      await messaging.close().catch(() => undefined);
      if (pgHandle && schema) {
        await pgHandle.driver.transaction(
          { isolation: 'serializable', readOnly: false, deadlineMs: 5000 },
          (s) => s.execute({ text: `DROP SCHEMA IF EXISTS "${schema}" CASCADE`, values: [] }),
        ).catch(() => undefined);
        await pgHandle.close().catch(() => undefined);
      }
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
  openFixtures.push(fixture);
  return fixture;
}
