// Shared RM-E authority fixtures: in-memory SQLite store, injected clock,
// memory audit sink, real Ed25519 node/instance keys and clause-12 proof
// factory. Public-repo safe: no client or customer identifiers.
import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  EnrolmentAuthority,
  OWNER_STEP_UP_ACR,
  createEnrolmentStore,
  createMemoryAuditPort,
  createSqliteEnrolmentAdapter,
  rawPublicKeyBase64,
  signEnrolmentPayload,
  type ClientMetaTuple,
  type EnrolmentAuditPort,
  type SqliteEnrolmentDb,
  type EnrolmentUsage,
  type ReplayGuardPort,
  type StepUpAssurance,
  type StepUpProof,
} from '../../src/node-enrolment/index.js';

export const BINDING = {
  meshId: 'remote-prod',
  endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
} as const;

export const T0_ISO = '2026-12-09T10:00:00.000Z';
export const USER_ID = 'user-1';
/** Authenticated site session: the only human context an owner act receives. */
export const SESSION = {
  userId: USER_ID,
  siteSessionId: 'site-session-1',
  /** Verified ID-token assurance the trusted adapter resolved. */
  assurance: { acr: OWNER_STEP_UP_ACR, amr: ['hwk', 'user', 'mfa'] as readonly string[] },
};
/** OIDC client the fixture ID token was issued to (`client` proof field). */
export const SITE_CLIENT_ID = 'sentropic-remote';
/** Assurance the fixture site-login adapter verified server-side. */
export const OWNER_ASSURANCE = {
  acr: OWNER_STEP_UP_ACR,
  amr: ['hwk', 'user', 'mfa'] as readonly string[],
};

export interface TestKey {
  readonly privateKey: KeyObject;
  readonly publicKey: string;
}

export const makeStore = async () => {
  const database = new DatabaseSync(':memory:');
  const store = createEnrolmentStore(createSqliteEnrolmentAdapter(database), {});
  await store.applySchema();
  return { database, store };
};

export interface CountedStore {
  readonly database: DatabaseSync;
  readonly store: ReturnType<typeof createEnrolmentStore>;
  /** Writing statements the driver was asked to run since the last reset. */
  writes(): number;
  resetWrites(): void;
}

const WRITING_SQL = /^\s*(insert|update|delete|replace|create|alter|drop|vacuum)\b/i;

/**
 * The same in-memory store, with its SQL driver counting every statement that
 * can write. "Mutates nothing" is then proven by the driver — transaction
 * control and reads are not writes, and no row comparison can hide a rewrite.
 */
export const makeCountedStore = async (): Promise<CountedStore> => {
  const database = new DatabaseSync(':memory:');
  let writes = 0;
  const counted: SqliteEnrolmentDb = {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      return {
        all: (...params: unknown[]) => statement.all(...params) as Record<string, unknown>[],
        get: (...params: unknown[]) => statement.get(...params) as Record<string, unknown> | undefined,
        run: (...params: unknown[]) => {
          if (WRITING_SQL.test(sql)) {
            writes += 1;
          }
          return statement.run(...params);
        },
      };
    },
    exec(sql: string) {
      if (WRITING_SQL.test(sql)) {
        writes += 1;
      }
      database.exec(sql);
    },
  };
  const store = createEnrolmentStore(createSqliteEnrolmentAdapter(counted), {});
  await store.applySchema();
  return {
    database,
    store,
    writes: () => writes,
    resetWrites: () => { writes = 0; },
  };
};

export const makeKey = (): TestKey => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: rawPublicKeyBase64(publicKey) };
};

export const CLIENT_META: ClientMetaTuple = {
  clientVersion: 'h2a/0.27.0',
  platform: 'linux',
  arch: 'x64',
};

export interface AuthorityFixture {
  readonly authority: EnrolmentAuthority;
  readonly audit: ReturnType<typeof createMemoryAuditPort>;
  readonly clock: {
    nowIso(): string;
    nowSec(): number;
    set(iso: string): void;
    advanceMs(ms: number): void;
    advanceDays(days: number): void;
  };
  close(): void;
}

export const makeAuthority = async (options: {
  readonly binding?: { readonly meshId: string; readonly endpoint: string };
  readonly sharedStore?: Awaited<ReturnType<typeof makeStore>>;
  readonly siteClient?: 'remote' | 'pages';
  readonly audit?: EnrolmentAuditPort;
  readonly config?: Record<string, unknown>;
  readonly networkLookup?: unknown;
  readonly trustedProxyCidrs?: readonly string[];
  readonly replayGuard?: ReplayGuardPort;
  readonly edgeClientIpMode?: 'unavailable' | 'trusted-proxy';
  readonly onLinkClose?: (event: { enrolmentRef: string; reason: string }) => void;
  readonly onLinkRefresh?: (event: { enrolmentRef: string; linkAuthExpiresAt: string }) => void;
  readonly onLifecycle?: (event: {
    enrolmentRef: string;
    kind: string;
    hardExpiresAt: string;
    thresholdDays?: number;
  }) => void;
  readonly allowIsolationFixtureTenant?: boolean;
  readonly onInstanceRevoked?: (event: { enrolmentRef: string; instanceId: string }) => void;
  readonly onDisplacementProbe?: (event: {
    enrolmentRef: string; priorGeneration: number; probeId: string;
  }) => Promise<string | null | undefined>;
  readonly displacementProbeTimeoutMs?: number;
  readonly bootstrapTenantIds?: readonly string[];
  readonly ownerClientId?: string;
  readonly decorateStore?: (
    store: import('../../src/node-enrolment/index.js').EnrolmentStore,
    clock: { nowIso(): string; set(iso: string): void; advanceMs(ms: number): void },
  ) => import('../../src/node-enrolment/index.js').EnrolmentStore;
} = {}): Promise<AuthorityFixture> => {
  const shared = options.sharedStore;
  const database = shared?.database ?? new DatabaseSync(':memory:');
  const store = shared?.store ?? createEnrolmentStore(createSqliteEnrolmentAdapter(database), {});
  await store.applySchema();
  let nowMs = Date.parse(T0_ISO);
  const clockController = {
    nowIso: () => new Date(nowMs).toISOString(),
    set: (iso: string) => { nowMs = Date.parse(iso); },
    advanceMs: (ms: number) => { nowMs += ms; },
  };
  const authorityStore = options.decorateStore
    ? options.decorateStore(store, clockController)
    : store;
  const audit = createMemoryAuditPort();
  const config: Record<string, unknown> = {
    maxEnrolmentAgeDays: 90,
    refreshIntervalHours: 24,
    refreshWindowDays: 14,
    expiryWarningThresholdsDays: [14, 7, 1],
    habitRetentionDays: 90,
    knownNetworksCapacity: 16,
    knownFingerprintsCapacity: 4,
    maxStepUpProofAgeSec: 300,
    edgeClientIpMode: options.edgeClientIpMode ?? 'unavailable',
    ...(options.config ?? {}),
  };
  const authority = new EnrolmentAuthority({
    store: authorityStore,
    binding: options.binding ?? BINDING,
    config,
    siteClient: options.siteClient ?? 'remote',
    ownerClientId: options.ownerClientId ?? SITE_CLIENT_ID,
    audit: options.audit ?? audit,
    now: () => new Date(nowMs),
    refreshNonceKey: new Uint8Array(32).fill(7),
    networkLookup: options.networkLookup as never,
    trustedProxyCidrs: options.trustedProxyCidrs,
    replayGuard: options.replayGuard,
    onLinkClose: options.onLinkClose as never,
    onLinkRefresh: options.onLinkRefresh as never,
    onLifecycle: options.onLifecycle as never,
    allowIsolationFixtureTenant: options.allowIsolationFixtureTenant,
    onInstanceRevoked: options.onInstanceRevoked as never,
    onDisplacementProbe: options.onDisplacementProbe as never,
    displacementProbeTimeoutMs: options.displacementProbeTimeoutMs,
    bootstrapTenantIds: options.bootstrapTenantIds ?? ['sentropic', 'quota-tenant', 'second-tenant'],
  });
  await authority.bootstrapFirstLogin({ tenantId: 'sentropic', subjectUserId: USER_ID });
  return {
    authority,
    audit: options.audit ? (audit as never) : audit,
    clock: {
      nowIso: () => new Date(nowMs).toISOString(),
      nowSec: () => Math.floor(nowMs / 1000),
      set: (iso) => { nowMs = Date.parse(iso); },
      advanceMs: (ms) => { nowMs += ms; },
      advanceDays: (days) => { nowMs += days * 86_400_000; },
    },
    close: () => {
      try {
        database.close();
      } catch {
        // Shared-store fixtures close the same connection twice.
      }
    },
  };
};

let proofCounter = 0;

export interface ProofOverrides {
  readonly purpose?: string;
  readonly targetId: string;
  readonly userId?: string;
  readonly siteSessionId?: string;
  readonly client?: string;
  readonly tenantId?: string;
  /** Epoch seconds, or an ISO instant rendered to epoch seconds. */
  readonly authTime?: number | string;
  /** Epoch milliseconds, or an ISO instant rendered to epoch milliseconds. */
  readonly expiresAt?: number | string;
  readonly jti?: string;
}

const toEpochSeconds = (value: number | string): number =>
  typeof value === 'number' ? value : Math.floor(Date.parse(value) / 1000);

const toEpochMillis = (value: number | string): number =>
  typeof value === 'number' ? value : Date.parse(value);

/**
 * The canonical clause-12 proof record (`@sentropic/auth-hono/site-login`
 * `StepUpProof`): exactly the nine wire fields. This alone is client-shaped
 * data and must be refused; tests that need an acceptable proof use
 * `mintProof`, which plays the site-login minting role server-side.
 */
export const makeProof = (fixture: AuthorityFixture, overrides: ProofOverrides): StepUpProof => {
  proofCounter += 1;
  const nowMs = Date.parse(fixture.clock.nowIso());
  return {
    jti: overrides.jti ?? `jti-proof-${proofCounter}`,
    purpose: overrides.purpose ?? 'enrol-approve',
    targetId: overrides.targetId,
    siteSessionId: overrides.siteSessionId ?? SESSION.siteSessionId,
    userId: overrides.userId ?? USER_ID,
    client: overrides.client ?? SITE_CLIENT_ID,
    tenantId: overrides.tenantId ?? 'sentropic',
    authTime: overrides.authTime === undefined
      ? fixture.clock.nowSec()
      : toEpochSeconds(overrides.authTime),
    expiresAt: overrides.expiresAt === undefined
      ? nowMs + 300_000
      : toEpochMillis(overrides.expiresAt),
  };
};

/** Server-side assurance verified from the ID token; never a browser field. */
export const makeAssurance = (
  overrides: { readonly acr?: string; readonly amr?: readonly string[] } = {},
): StepUpAssurance => ({
  acr: overrides.acr ?? OWNER_ASSURANCE.acr,
  amr: [...(overrides.amr ?? OWNER_ASSURANCE.amr)],
});

/** Mints a fresh proof through the authority, as the site-login adapter does. */
export const mintProof = async (
  fixture: AuthorityFixture,
  overrides: ProofOverrides,
  assurance: StepUpAssurance = makeAssurance(),
  issuedAt: string = fixture.clock.nowIso(),
): Promise<StepUpProof> => {
  const proof = makeProof(fixture, overrides);
  const registered = await fixture.authority.registerMintedStepUpProof({ proof, assurance, issuedAt });
  if (!registered.ok) {
    throw new Error(`mintProof refused: ${registered.code}`);
  }
  return proof;
};

export interface OpenCeremonyResult {
  readonly ceremonyRef: string;
  readonly code: string;
  readonly pollNonce: string;
  readonly expiresAt: string;
  readonly fingerprint: string;
}

/** Opens a correctly signed ceremony for `key` through the authority. */
export const openCeremony = async (fixture: AuthorityFixture, options: {
  readonly key: TestKey;
  readonly nodeId?: string;
  readonly userId?: string;
  readonly tenantId?: string;
  readonly usages?: readonly EnrolmentUsage[];
  readonly workspaceScope?: string;
  readonly clientMeta?: ClientMetaTuple;
  readonly deviceName?: string;
  readonly instances?: readonly { instanceId: string; key: TestKey }[];
  readonly network?: { asn: string; country: string };
  readonly signWith?: TestKey;
}): Promise<OpenCeremonyResult> => {
  const authority = fixture.authority;
  const instanceRequests = (options.instances ?? []).map((entry) => {
    const payload = authority.instanceBindPayload({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: options.tenantId ?? 'sentropic',
      nodeId: options.nodeId ?? 'node-1',
      instanceId: entry.instanceId,
      instancePublicKey: entry.key.publicKey,
    });
    return {
      instanceId: entry.instanceId,
      instancePublicKey: entry.key.publicKey,
      sig: signEnrolmentPayload(entry.key.privateKey, payload),
    };
  });
  const core = {
    meshId: BINDING.meshId,
    endpoint: BINDING.endpoint,
    tenantId: options.tenantId ?? 'sentropic',
    userId: options.userId ?? USER_ID,
    nodeId: options.nodeId ?? 'node-1',
    publicKey: options.key.publicKey,
    deviceName: options.deviceName ?? 'work-laptop',
    clientMeta: options.clientMeta ?? CLIENT_META,
    usages: options.usages ?? (['sessions.observe', 'sessions.operate'] as const),
    workspaceScope: options.workspaceScope ?? 'personal',
    instances: instanceRequests,
  };
  const sig = signEnrolmentPayload((options.signWith ?? options.key).privateKey, authority.ceremonyOpenPayload(core));
  const result = await authority.openCeremony({ ...core, sig }, options.network);
  if (!result.ok) {
    throw new Error(`openCeremony refused: ${result.code}`);
  }
  return result.value;
};

export const pollCeremony = async (
  fixture: AuthorityFixture,
  key: TestKey,
  ceremonyRef: string,
  pollNonce: string,
) => fixture.authority.pollCeremony({
  ceremonyRef,
  pollNonce,
  sig: signEnrolmentPayload(key.privateKey, {
    action: 'enrol.ceremony-poll',
    ceremonyRef,
    pollNonce,
  }),
});

export const doRefresh = async (
  fixture: AuthorityFixture,
  key: TestKey,
  record: { enrolmentRef: string; nodeId: string },
  options: {
    readonly clientMeta?: ClientMetaTuple;
    readonly clientTime?: string;
    readonly signWith?: TestKey;
    readonly nonceOverride?: string;
    readonly network?: { asn: string; country: string };
  } = {},
) => {
  const authority = fixture.authority;
  const challenge = authority.issueRefreshChallenge({
    meshId: BINDING.meshId,
    endpoint: BINDING.endpoint,
    tenantId: 'sentropic',
    enrolmentRef: record.enrolmentRef,
    nodeId: record.nodeId,
  });
  const core = {
    meshId: BINDING.meshId,
    endpoint: BINDING.endpoint,
    tenantId: 'sentropic',
    enrolmentRef: record.enrolmentRef,
    nodeId: record.nodeId,
    refreshNonce: options.nonceOverride ?? challenge.refreshNonce,
    clientMeta: options.clientMeta ?? CLIENT_META,
    clientTime: options.clientTime ?? fixture.clock.nowIso(),
  };
  return authority.refresh({
    ...core,
    sig: signEnrolmentPayload((options.signWith ?? key).privateKey, authority.refreshCore(core)),
  }, options.network);
};

export const doHandshake = async (
  fixture: AuthorityFixture,
  key: TestKey,
  record: { enrolmentRef: string; nodeId: string },
  options: {
    readonly clientMeta?: ClientMetaTuple;
    readonly clientTime?: string;
    readonly signWith?: TestKey;
    readonly displacement?: {
      probeId: string;
      pongProbeId?: string | null;
      pongAfterNewSocketOpened: boolean;
    };
    readonly network?: { asn: string; country: string };
  } = {},
) => {
  const authority = fixture.authority;
  const challenge = authority.issueHandshakeChallenge({
    meshId: BINDING.meshId,
    endpoint: BINDING.endpoint,
    tenantId: 'sentropic',
  }) as { nonce: string; serverTime: string };
  const authCore = {
    nonce: challenge.nonce,
    meshId: BINDING.meshId,
    endpoint: BINDING.endpoint,
    tenantId: 'sentropic',
    serverTime: challenge.serverTime,
    nodeId: record.nodeId,
    enrolmentRef: record.enrolmentRef,
    protocolVersions: ['trunk/1'],
    clientMeta: options.clientMeta ?? CLIENT_META,
    clientTime: options.clientTime ?? fixture.clock.nowIso(),
  };
  return authority.verifyLinkHandshake({
    enrolmentRef: record.enrolmentRef,
    authCore,
    sig: signEnrolmentPayload((options.signWith ?? key).privateKey, authCore),
    displacement: options.displacement,
    network: options.network,
  });
};

/** Full happy path: open, approve with a fresh proof, poll to enrolled. */
export const enrolNode = async (fixture: AuthorityFixture, options: {
  readonly key?: TestKey;
  readonly clientMeta?: ClientMetaTuple;
  readonly nodeId?: string;
  readonly usages?: readonly EnrolmentUsage[];
  readonly instances?: readonly { instanceId: string; key: TestKey }[];
  readonly network?: { asn: string; country: string };
} = {}) => {
  const key = options.key ?? makeKey();
  const opened = await openCeremony(fixture, {
    key,
    clientMeta: options.clientMeta,
    nodeId: options.nodeId,
    usages: options.usages,
    instances: options.instances,
    network: options.network,
  });
  const approved = await fixture.authority.approveCeremony({
    ceremonyRef: opened.ceremonyRef,
    code: opened.code,
    session: SESSION,
    proof: await mintProof(fixture, { targetId: opened.ceremonyRef }),
  });
  if (!approved.ok) {
    throw new Error(`approveCeremony refused: ${approved.code}`);
  }
  const polled = await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce);
  return { key, opened, approved: approved.value, polled };
};
