import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BoundedLocalMessagingStore,
  type BoundedLocalMessagingOptions,
  type ClusterMeshMessagingPort,
  type MessageTopicRoutePort,
  type MessagingProductAuthorizationPort,
  type NativeDrainCoordinatorPort,
} from '../src/index.js';
import type { DurableMessagingOptions, DurableMessagingPort } from '../src/messaging/durable-contracts.js';
import { openSqliteMessagingStore } from '../src/messaging/sqlite.js';
import { createPostgresMessagingStore } from '../src/messaging/postgres.js';
import { pgEnabled, testPgDriver } from './storage/pg-driver.js';

export type MessagingBackend = 'memory' | 'sqlite' | 'postgres';
export type AnyMessagingStore = ClusterMeshMessagingPort & NativeDrainCoordinatorPort;
type AuthorizationHandler = MessagingProductAuthorizationPort['authorize'];
type RouteHandler = MessageTopicRoutePort['resolve'];

export const activeMessagingBackends = (): readonly MessagingBackend[] =>
  pgEnabled ? ['memory', 'sqlite', 'postgres'] : ['memory', 'sqlite'];

export interface OpenMessagingFixture {
  readonly backend: MessagingBackend;
  readonly store: AnyMessagingStore;
  readonly durable?: DurableMessagingPort;
  readonly authorizationCalls: Array<Parameters<AuthorizationHandler>[0]>;
  readonly routeCalls: Array<Parameters<RouteHandler>[0]>;
  advance(ms: number): void;
  setAuthorization(handler: AuthorizationHandler): void;
  setRoutes(handler: RouteHandler): void;
  reopen(): Promise<void>;
  close(): Promise<void>;
}

const activeFixtures: OpenMessagingFixture[] = [];

export const closeAllMessagingFixtures = async (): Promise<void> => {
  for (const fixture of activeFixtures.splice(0)) {
    await fixture.close().catch(() => undefined);
  }
};

export async function openMessagingFixture(
  backend: MessagingBackend,
  input: {
    readonly options?: Partial<DurableMessagingOptions>;
    readonly authorize?: AuthorizationHandler;
    readonly routes?: RouteHandler;
  } = {},
): Promise<OpenMessagingFixture> {
  let nowMs = Date.parse('2030-01-01T00:00:00.000Z');
  const counters = new Map<string, number>();
  const authorizationCalls: Array<Parameters<AuthorizationHandler>[0]> = [];
  const routeCalls: Array<Parameters<RouteHandler>[0]> = [];
  let authorize: AuthorizationHandler = input.authorize ?? (async ({ context }) => ({
    ok: true, decisionRef: 'allow-1', policyRevision: context.policyRevision,
  }));
  let resolve: RouteHandler = input.routes ?? (async () => ['mailbox-b', 'mailbox-a', 'mailbox-a']);

  const options: DurableMessagingOptions = {
    maxMessages: 20, maxBytes: 100_000, maxMessageBytes: 10_000,
    maxSubscriptions: 4, defaultVisibilityTimeoutMs: 100,
    maxVisibilityTimeoutMs: 1_000, ackTombstoneTtlMs: 1_000,
    maxAckTombstones: 10, maxDrainLeaseMs: 1_000,
    now: () => new Date(nowMs),
    id: (kind) => {
      const next = (counters.get(kind) ?? 0) + 1;
      counters.set(kind, next);
      return `${kind}-${next}`;
    },
    ...input.options,
  };
  const authorization: MessagingProductAuthorizationPort = {
    async authorize(call) { authorizationCalls.push(call); return authorize(call); },
  };
  const routes: MessageTopicRoutePort = {
    async resolve(call) { routeCalls.push(call); return resolve(call); },
  };

  let sqliteDir: string | undefined;
  let sqlitePath: string | undefined;
  let pgSchema: string | undefined;
  let pgHandle: ReturnType<typeof testPgDriver> | undefined;
  let store!: AnyMessagingStore;
  let durable: DurableMessagingPort | undefined;

  const open = async (): Promise<void> => {
    if (backend === 'memory') {
      store = new BoundedLocalMessagingStore({ options, authorization, routes });
      durable = undefined;
      return;
    }
    if (backend === 'sqlite') {
      if (!sqliteDir) {
        sqliteDir = mkdtempSync(join(tmpdir(), 'cm-msg-'));
        sqlitePath = join(sqliteDir, 'messaging.db');
      }
      const opened = openSqliteMessagingStore({ path: sqlitePath!, options, authorization, routes });
      store = opened;
      durable = opened;
      return;
    }
    if (!pgHandle) pgHandle = testPgDriver();
    if (!pgSchema) pgSchema = `msg_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const opened = await createPostgresMessagingStore({
      driver: pgHandle.driver, schema: pgSchema, options, authorization, routes,
    });
    store = opened;
    durable = opened;
  };

  await open();

  let closed = false;
  const fixture: OpenMessagingFixture = {
    backend,
    get store() { return store; },
    get durable() { return durable; },
    authorizationCalls,
    routeCalls,
    advance(ms: number) { nowMs += ms; },
    setAuthorization(handler: AuthorizationHandler) { authorize = handler; },
    setRoutes(handler: RouteHandler) { resolve = handler; },
    async reopen() {
      if (durable) await durable.close();
      await open();
    },
    async close() {
      if (closed) return;
      closed = true;
      if (durable) await durable.close().catch(() => undefined);
      if (pgHandle && pgSchema) {
        await pgHandle.driver.transaction(
          { isolation: 'serializable', readOnly: false, deadlineMs: 5000 },
          (s) => s.execute({ text: `DROP SCHEMA IF EXISTS "${pgSchema}" CASCADE`, values: [] }),
        ).catch(() => undefined);
        await pgHandle.close().catch(() => undefined);
      }
      if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
    },
  };
  activeFixtures.push(fixture);
  return fixture;
}
