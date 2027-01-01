import { spawn } from 'node:child_process';
import { supervisedSync } from './t3-processes.mjs';
import { enterProxyDirectFallback, exitProxyDirectFallback, inspectDialProxyBypass,
  kubectlProxyConnectCount, kubectlProxyEnv, stripOwnedProxyEnv } from './t3-kubectl-proxy.mjs';
import { chrono, chronoSince, chronoStart } from './t3-chrono.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildProbes, claimDead, claimRecovery, effectiveTimeout, monoMs, readRecoveryClaim, releaseRecovery,
  runKubectl, loadState, saveState, stepTimeoutMs, utcNow, validateObservers, validateProbes } from './t3-lib.mjs';
import { ROTATED_KEYS, preCommitRollback, templateDigest, waitZeroPods } from './t3-rollback.mjs';
import { ensureStarted, finishOpen } from './t3-finish-open.mjs';
import { checkApplicability } from './t3-applicability.mjs';
import { preflight } from './t3-preflight-static.mjs';
import { prepareFencedReceipt } from './t3-rehearsal.mjs';
import { VERIFICATION_SECRET, assertVerificationSecret, verificationCredential } from './verification-boundary.mjs';
import { tierOf } from './guards.mjs';
import { prioritized, t3PriorityClass } from './ops.mjs';
import { inspectPostgresVersion, validatePostgresVersionReceipt } from './t3-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const TOTAL_BUDGET_MS = 300_000;
export const COMMIT_CUTOFF_MS = 175_000;
export const FINISH_CUTOFF_MS = 175_000;
export const COMMIT_MARKER = 1793577600000;

// RBAC matrix, 50 (resource, verb) couples from the executed command set.
export const RBAC_MATRIX = [
  ['deployments', ['get', 'list', 'watch', 'patch', 'update']],
  ['deployments/scale', ['get', 'patch', 'update']],
  ['replicasets', ['get', 'list', 'patch']],
  ['statefulsets', ['get', 'list']],
  ['daemonsets', ['get', 'list']],
  ['pods', ['get', 'list', 'watch', 'create', 'delete']],
  ['pods/log', ['get']],
  ['pods/exec', ['create', 'get']],
  ['jobs', ['get', 'list', 'watch', 'create', 'delete']],
  ['cronjobs', ['get', 'list', 'patch']],
  ['configmaps', ['get', 'create', 'patch', 'update']],
  ['secrets', ['get', 'create', 'patch', 'delete']],
  ['persistentvolumeclaims', ['get', 'create', 'patch']],
  ['ingresses.networking.k8s.io', ['get', 'patch']],
  ['endpointslices.discovery.k8s.io', ['get', 'list']],
  ['middlewares.traefik.io', ['get', 'create', 'patch', 'delete']],
];
export const RBAC_COUNT = RBAC_MATRIX.reduce((n, [, verbs]) => n + verbs.length, 0);

// The classifier SQL is a test asset under api/tests/api so the vitest that
// plays it against a migrated DB resolves it inside the CI api image, which
// ships api/ but never deploy/. The driver (full checkout) reads the same file.
const CLASSIFY_SQL_URL = new URL('../../../api/tests/api/t3-classify.sql', import.meta.url);
export function loadSql(name) {
  if (name !== 't3-classify.sql') throw new Error(`unknown sql asset: ${name}`);
  return readFileSync(CLASSIFY_SQL_URL, 'utf8');
}

export function hashRows(text) {
  return createHash('sha256').update(text).digest('hex');
}

// buildProbes lives in t3-lib.mjs so the standalone finish-open CLI shares
// the exact endpoint-to-probe mapping without a driver import cycle.
export { buildProbes };

export function splitSql(text) {
  const parts = {};
  let current = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^-- (Q[1-6]):/);
    if (m) { current = m[1]; parts[current] = ''; continue; }
    if (current && !line.startsWith('--')) parts[current] += `${line}\n`;
  }
  return parts;
}

// One delivered A4 entry point (execution.mjs / ops.mjs / run.mjs / verify.mjs)
// with file-path-only env, never secret values in argv.
export function delivered(ctx, script, env, timeoutMs) {
  if (script === 'execution.mjs' && env.A4_ACTION === 'fence') {
    script = 't3-fence.mjs';
    env = { ...env, T3_STATE_DIR: ctx.stateDir };
  }
  const flat = Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ');
  if (ctx.dryRun) { ctx.print(`# dry-run: ${flat} node ${script}`); return ''; }
  try {
    if (ctx.stateDir) {
      const cur = loadState(ctx.stateDir);
      if (cur) { cur.childPid = process.pid; saveState(ctx.stateDir, cur); }
    }
  } catch { /* observability only */ }
  const started = chronoStart(), kc = env.A4_KUBECONFIG_FILE ?? ctx.config?.kubeconfigFile;
  const before = kubectlProxyConnectCount(kc);
  const chronoEnv = { T3_CHRONO_FILE: process.env.T3_CHRONO_FILE ?? (ctx.stateDir ? `${ctx.stateDir}/t3-chrono.jsonl` : '') };
  const res = supervisedSync('node', [join(HERE, script)],
    { env: { ...kubectlProxyEnv(process.env, { kubeconfig: kc }), ...chronoEnv, ...env }, encoding: 'utf8', timeout: timeoutMs }, ctx.stateDir);
  chrono('delivered', started, { script, operation: env.A4_OPERATION ?? env.A4_ACTION ?? env.A4_PHASE, status: res.status,
    proxyConnects: kubectlProxyConnectCount(kc) - before }, chronoEnv);
  try {
    if (ctx.stateDir) {
      const cur = loadState(ctx.stateDir);
      if (cur) { cur.childPid = res?.pid ?? null; saveState(ctx.stateDir, cur); }
    }
  } catch { /* observability only */ }
  if (res.error || res.status !== 0) {
    throw new Error(`delivered_failed: ${script} ${(res.stderr ?? '').slice(0, 200)}`);
  }
  return res.stdout;
}

export function psql(ctx, statement, timeoutMs = 30_000) {
  if (ctx.dryRun && !ctx.probeReadOnly) {
    ctx.print(`# dry-run sql: ${statement.split('\n')[0]}...`);
    return '';
  }
  const started = chronoStart();
  // Explicit role: exec lands as OS root, which has no DB role (trust auth
  // admits the existing app role without a password).
  const out = ctx.call(['exec', ctx.postgresPod, '--',
    'psql', '-U', ctx.postgresUser ?? 'app', '-v', 'ON_ERROR_STOP=1', '-X', '-qAt'], statement);
  if (ctx.probeReadOnly) ctx.print(`# ${chrono('psql', started, {}, {}).elapsedMs.toFixed(3)}ms psql ${statement.split('\n')[0]}...`);
  return out;
}

// Classification: cheap read-only round trips, no static reference to an
// optional relation (B2). Q1 (locks) and Q5 (artifact relations) are always
// read; the caller must verify locks === 0 before trusting committed.
export function classify(ctx) {
  const sql = splitSql(loadSql('t3-classify.sql'));
  const q1 = psql(ctx, sql.Q1).trim().split('|');
  const journal = q1[0] === 't';
  const locks = Number(q1[1] ?? 0);
  let committed = false, receipts = 0;
  const relations = [];
  if (journal) {
    committed = psql(ctx, sql.Q2).trim() === 't';
    const hasAssetCol = psql(ctx, sql.Q3).trim() === 't';
    if (hasAssetCol) receipts = Number(psql(ctx, sql.Q4).trim() || 0);
    const q5 = psql(ctx, sql.Q5).trim();
    for (const line of q5 ? q5.split('\n') : []) {
      const [name, flag] = line.split('|');
      if (name) relations.push({ name, present: flag === 't' });
    }
  }
  let apiReady = false;
  try {
    const d = JSON.parse(ctx.call(['get', 'deployment', 'api', '-o', 'json']));
    const img = d.spec?.template?.spec?.containers?.find(c => c.name === 'api')?.image;
    apiReady = d.spec?.replicas === 1 && d.status?.readyReplicas === 1
      && d.status?.observedGeneration === d.metadata?.generation && img === ctx.config.candidateImage;
  } catch { apiReady = false; }
  return { journal, locks, committed, receipts, apiReady, relations };
}

export function checkRbac(ctx) {
  if (ctx.dryRun && !ctx.probeReadOnly) {
    ctx.print(`# dry-run: ${RBAC_COUNT} kubectl auth can-i checks`);
    return;
  }
  for (const [resource, verbs] of RBAC_MATRIX) {
    for (const verb of verbs) {
      const out = ctx.call(['auth', 'can-i', verb, resource]);
      if (String(out).trim() !== 'yes') throw new Error(`rbac_denied: ${verb} ${resource}`);
    }
  }
}

// Hard per-step cutoffs from fence start. All nominal work stops by 175 s,
// leaving the rest of the original 300 s budget for recovery.
export const STEP_CUTOFFS = { W1: 25_000, W2: 35_000, W3: 50_000, W4: 70_000,
  W5: 110_000, W6: 125_000, W7a: 135_000, W7b: 175_000, W8: FINISH_CUTOFF_MS, W9: FINISH_CUTOFF_MS };

// The watchdog kills only past the step's hard deadline: synchronous kubectl
// phases (W0 matrix, rollout waits) legitimately block heartbeats, so staleness
// alone is not a fault — staleness past the deadline is.
function heartbeat(ctx, state, step) {
  const now = ctx.now ?? monoMs;
  state.step = step;
  state.heartbeatMonoMs = now();
  // Step entry measured from the fence, on the same chronometer as every kubectl round trip.
  if (state.t0MonoMs != null) {
    chrono(`step:${step}`, chronoSince(state.heartbeatMonoMs - state.t0MonoMs), {},
      { T3_CHRONO_FILE: process.env.T3_CHRONO_FILE, T3_STATE_DIR: ctx.stateDir });
  }
  state.stepDeadlineMonoMs = state.t0MonoMs != null && STEP_CUTOFFS[step] != null
    ? state.t0MonoMs + STEP_CUTOFFS[step]
    : now() + 600_000;
  saveState(ctx.stateDir, state);
  if (ctx.timeoutRef) ctx.timeoutRef.deadlineMs = state.stepDeadlineMonoMs;
}

// Recovery after any step failure, cutoff breach or driver fault. Re-reads
// the truth (never trusts the in-memory step) then rolls back pre-commit or
// converges post-commit. Returns the process exit code. The recovery claim
// keeps exactly one writer: the loser stands down with exit 5.
let RECOVERY_IN_FLIGHT = false;
export async function recover(ctx, state, reason) {
  // An explicit false marker means the new driver's fence never began.
  // The child persists it immediately before the first authorized write;
  // reread after stopping automation so an in-flight fence cannot be missed.
  if (state.fenceStarted === false) {
    state.fenceStarted = loadState(ctx.stateDir)?.fenceStarted === true;
    if (!state.fenceStarted) {
      state.step = 'DONE';
      state.watchdogDone = true;
      state.refusalReason = reason;
      saveState(ctx.stateDir, state);
      return 1;
    }
  }
  // Reconcile child-persisted fence intent before saving the handoff state.
  if (!ctx.recoverOwner && state.watchdogArmed && state.watchdogPid) {
    state.recoveryRequested = reason;
    saveState(ctx.stateDir,state);
    ctx.print?.('# recovery handed to armed watchdog');
    return 5;
  }
  // In-process single-flight: a second concurrent recover() (overlapping
  // watchdog ticks, or a drive() catch racing the watchdog) stands down
  // instead of running a second recovery in parallel.
  if (RECOVERY_IN_FLIGHT) {
    ctx.print?.('recovery stood down, already in flight');
    return 5;
  }
  const me = ctx.recoverOwner ?? `pid-${process.pid}`;
  // The watchdog claims before calling: the same owner holding a live claim
  // proceeds without re-claiming. Anything else must win the claim.
  const held = readRecoveryClaim(ctx.stateDir);
  if (!(held && held.owner === me && !claimDead(held))) {
    if (!claimRecovery(ctx.stateDir, me)) {
      const owner = readRecoveryClaim(ctx.stateDir);
      if (!claimDead(owner)) {
        ctx.print?.(`recovery stood down, owned by ${owner?.owner}`);
        return 5;
      }
      releaseRecovery(ctx.stateDir);
      if (!claimRecovery(ctx.stateDir, me)) return 5;
    }
  }
  RECOVERY_IN_FLIGHT = true;
  enterProxyDirectFallback();
  try {
    const now = ctx.now ?? monoMs;
    // Nominal work stops at 175 s, reserving recovery within the SAME fence.
    // A failed operation never extends the original 300 s deadline.
    const globalDeadline = state.t0MonoMs == null ? now() + 125_000 : state.t0MonoMs + TOTAL_BUDGET_MS;
    // Driver recovery has its own lease inside the fence, leaving 65 s for
    // the independent watchdog if the recovery owner itself stalls.
    const deadlineMs = Math.min(now() + (ctx.recoveryBudgetMs ?? (ctx.recoverOwner ? 125_000 : 60_000)),
      globalDeadline - (ctx.recoverOwner ? 0 : 65_000));
    if (deadlineMs <= now()) throw new Error('budget_exhausted');
    const originalCall = ctx.call;
    const boundedCall = (args, input, cap) => originalCall(args, input,
      effectiveTimeout(cap ?? 60_000, { deadlineMs }, now()));
    if (originalCall?.async) {
      boundedCall.async = (args, input, cap, opts) => originalCall.async(args, input,
        effectiveTimeout(cap ?? 60_000, { deadlineMs }, now()), opts);
    }
    ctx = { ...ctx, call: boundedCall };
    state.stepDeadlineMonoMs = deadlineMs;
    if (ctx.timeoutRef) {
      ctx.timeoutRef.deadlineMs = deadlineMs;
    }
    state.recoveryReason = reason;
    // Budget start point in the driver's own clock: the recovery lease begins
    // here, so observers (watchdog, tests) measure the recover phase from it.
    state.recoveryStartedMonoMs = now();
    try {
      const cur = loadState(ctx.stateDir);
      if (cur) { cur.childPid = process.pid; saveState(ctx.stateDir, cur); }
    } catch { /* observability only */ }
    saveState(ctx.stateDir, state);
    // Freeze writers BEFORE reading the truth: the commit transaction can
    // land between classify() and the scale-down, which would fork the
    // recovery onto an already-committed database while rolling the code
    // back. The wait is scoped to api: frontals may already run (W8).
    ctx.print?.('# recover: stopping api before classify');
    try {
      ctx.call(['scale', 'deployment/api', '--replicas=0']);
    } catch (err) {
      ctx.print?.(`# scale api 0 failed: ${err.message}`);
    }
    waitZeroPods(ctx.call, Math.min(deadlineMs, now() + 40_000), ['api'], now);
    let info;
    if (ctx.dryRun && !ctx.probeReadOnly) {
      // Pure dry-run executes nothing, not even reads: simulate the
      // committed branch so the printed plan covers the nominal W8 opening.
      ctx.print?.('# dry-run: simulated classify (committed, api ready)');
      info = { journal: true, locks: 0, committed: true, receipts: 1, apiReady: true, relations: [] };
    } else {
      info = classify(ctx);
      // PostgreSQL purges the backend of the killed api pod asynchronously:
      // wait briefly for the advisory lock to drain instead of aborting the
      // automatic recovery on the first locked read (same budget as the
      // emergency classifier).
      const waitStart = monoMs();
      const waitBudget = ctx.lockWaitMs ?? 60_000;
      while (info.locks > 0 && monoMs() - waitStart < waitBudget && monoMs() + 2000 < deadlineMs) {
        ctx.print?.(`# recover: migration lock held (${info.locks}), waiting for backend drain`);
        await new Promise(resolve => setTimeout(resolve, 2000));
        info = classify(ctx);
      }
    }
    state.commitVerified = info.committed;
    state.apiReady = info.apiReady;
    state.locks = info.locks;
    state.receipts = info.receipts;
    state.relations = info.relations;
    saveState(ctx.stateDir, state);
    if (info.locks > 0) throw new Error(`migration_locks_held: ${info.locks}`);
    // Q5 is observability, not a gate: a missing artifact relation is
    // unexpected on a migrated database, so record it and warn loudly
    // instead of deciding blind.
    const missingRelations = info.relations.filter(r => !r.present);
    if (missingRelations.length > 0) {
      ctx.print?.(`# recover: missing artifact relations: ${missingRelations.map(r => r.name).join(',')}`);
    }
    if (!info.committed) {
      await preCommitRollback({ call: ctx.call,
        templateDigests: state.templateDigests ?? ctx.config.templateDigests, preCmDir: ctx.config.preCmDir,
        dryRun: ctx.dryRun, probeReadOnly: ctx.probeReadOnly, note: ctx.print, probe: ctx.probe,
        healthUrl: ctx.config.endpoints?.appHealth, jwksUrl: ctx.config.endpoints?.idpJwks,
        witness: ctx.config.witness,
        deadlineMs,
        now,
        zeroPodsTimeoutMs: ctx.probeReadOnly ? 10_000 : undefined });
      // The driver recovered itself: mark DONE so the detached watchdog
      // stands down instead of running a second recovery on the reopened
      // cluster (Argon v3 BLOCKER 1).
      state.step = 'DONE';
      state.watchdogDone = true;
      saveState(ctx.stateDir, state);
      return 3;
    }
    const { probes, externalProbes, restrictedProbes } = buildProbes(ctx.config);
    // The api was frozen above, so a committed database always restarts the
    // api here before converging. Never boots a legacy image: ensureStarted
    // pins the candidate image.
    ctx.print?.('# recover: restarting committed api before finish-open');
    ensureStarted(ctx.call, 'api', ctx.config.images.candidate, { dryRun: ctx.dryRun, print: ctx.print });
    await finishOpen({ call: ctx.call, probe: ctx.probe, state, dryRun: ctx.dryRun, print: ctx.print, verification: verificationOf(ctx),
      save: next => saveState(ctx.stateDir, next), images: ctx.config.images, probes, externalProbes, restrictedProbes, deadlineMs, now });
    // Same single-writer guard on the post-commit branch.
    state.step = 'DONE';
    state.watchdogDone = true;
    saveState(ctx.stateDir, state);
    return 4;
  } finally {
    exitProxyDirectFallback();
    RECOVERY_IN_FLIGHT = false;
  }
}

// W3 rotation keys (Astra B3): wire applies the runtime overlay but never
// touches secret data, so the tenant key acts are explicit steps here —
// JWT_SECRET + SECRET_ENCRYPTION_KEY into sentropic-api, plus the dedicated
// auth-idp-session-signing secret. Values travel only via stdin (never argv,
// never logs: mutating calls print stdin as <redacted-stdin>). Merge patches
// only: kubectl apply would record every rotated value in the
// last-applied-configuration annotation.
function writePatchFile(ctx, name, text) {
  mkdirSync(ctx.stateDir, { recursive: true, mode: 0o700 });
  const path = `${ctx.stateDir}/.t3-${name}-${process.pid}.json`;
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

export function applyRotationKeys(ctx) {
  const files = ctx.config.rotationKeyFiles ?? {};
  if (ctx.dryRun) {
    ctx.print('# dry-run: pose rotation keys from rotationKeyFiles (apiJwtSecretFile, secretEncryptionKeyFile, idpSessionJwtFile)');
    ctx.print('# dry-run: patch secret sentropic-api --type=merge via --patch-file (redacted)');
    ctx.call(['patch', 'secret', 'sentropic-api', '--type=merge', '--patch-file=<redacted>']);
    return;
  }
  let apiJwt = 'dry-run', encKey = 'dry-run', idpJwt = 'dry-run';
  if (files.apiJwtSecretFile && files.secretEncryptionKeyFile && files.idpSessionJwtFile) {
    apiJwt = readFileSync(files.apiJwtSecretFile, 'utf8').trim();
    encKey = readFileSync(files.secretEncryptionKeyFile, 'utf8').trim();
    idpJwt = readFileSync(files.idpSessionJwtFile, 'utf8').trim();
    if (!apiJwt || !encKey || !idpJwt) throw new Error('rotation_keys_empty');
  } else if (!ctx.dryRun) {
    throw new Error('rotation_keys_missing: apiJwtSecretFile,secretEncryptionKeyFile,idpSessionJwtFile');
  }
  const b64 = s => Buffer.from(s, 'utf8').toString('base64');
  // Secrets travel only via --patch-file (0600, unlinked in finally) or via
  // stdin (create -f -): never in argv, never in logs. kubectl patch does
  // not create a last-applied-configuration annotation.
  const apiPatch = JSON.stringify({ data: { JWT_SECRET: b64(apiJwt), SECRET_ENCRYPTION_KEY: b64(encKey) } });
  const apiPatchFile = writePatchFile(ctx, 'api-patch', apiPatch);
  try {
    ctx.call(['patch', 'secret', 'sentropic-api', '--type=merge', `--patch-file=${apiPatchFile}`]);
  } finally {
    try { unlinkSync(apiPatchFile); } catch { /* best-effort */ }
  }
  let idpExists = false;
  try {
    const cur = ctx.call(['get', 'secret', 'auth-idp-session-signing', '-o', 'json']);
    idpExists = Boolean(cur && JSON.parse(cur || '{}').metadata);
  } catch { idpExists = false; }
  if (idpExists) {
    const idpPatch = JSON.stringify({ data: { JWT_SECRET: b64(idpJwt) } });
    const idpPatchFile = writePatchFile(ctx, 'idp-patch', idpPatch);
    try {
      ctx.call(['patch', 'secret', 'auth-idp-session-signing', '--type=merge', `--patch-file=${idpPatchFile}`]);
    } finally {
      try { unlinkSync(idpPatchFile); } catch { /* best-effort */ }
    }
  } else {
    ctx.call(['create', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'Secret',
      metadata: { name: 'auth-idp-session-signing', namespace: ctx.config.namespace }, type: 'Opaque',
      data: { JWT_SECRET: b64(idpJwt) } }));
  }
  if (!ctx.dryRun) {
    const after = JSON.parse(ctx.call(['get', 'secret', 'sentropic-api', '-o', 'json']) || '{"data":{}}');
    const left = ROTATED_KEYS.filter(key => after.data?.[key] === undefined);
    if (left.length > 0) throw new Error(`rotation_keys_not_applied: ${left.join(',')}`);
    const idp = JSON.parse(ctx.call(['get', 'secret', 'auth-idp-session-signing', '-o', 'json']) || '{"data":{}}');
    if (idp.data?.JWT_SECRET === undefined) throw new Error('rotation_keys_not_applied: auth-idp-session-signing');
  }
  ctx.print?.('# W3 rotation keys posed: JWT_SECRET, SECRET_ENCRYPTION_KEY, auth-idp-session-signing');
}

// The fence returns as soon as the Deployments are scaled, but the legacy api and auth-idp pods
// stay Terminating for their whole grace period (about 31 s in rehearsal r9: Node as PID 1 ignores
// SIGTERM). Until they are gone they can still write, they hold the CPU requests and limits the
// custodian needs, and the W5 fence assertion rejects them. The wait spends W3 slack only: its
// deadline is the W3 cutoff, so a pod that never leaves routes to the pre-commit rollback.
export function awaitWritersGone(ctx, deadlineMs) {
  if (ctx.dryRun && ctx.probeReadOnly) {
    ctx.print('# note: legacy pods not awaited (no fence here)');
    return;
  }
  const started = chronoStart();
  try {
    waitZeroPods(ctx.call, deadlineMs, undefined, ctx.now ?? monoMs);
  } finally {
    chrono('writersGone', started, {}, { T3_CHRONO_FILE: process.env.T3_CHRONO_FILE, T3_STATE_DIR: ctx.stateDir });
  }
}

// W0, before the fence: the credential the probes will send must be the one Traefik will accept.
// With a missing or different Secret the restricted routers answer nothing useful after COMMIT,
// when only the probes can accept the candidate; refused here, nothing is written.
export function checkVerification(ctx) {
  if (ctx.dryRun && !ctx.probeReadOnly) {
    ctx.print?.(`# dry-run: secret ${VERIFICATION_SECRET} not compared with the local verification credential`);
    return null;
  }
  const { header, users } = verificationCredential(ctx.config.verificationCredentialFile, ctx.read);
  let secret;
  try { secret = JSON.parse(ctx.call(['get', 'secret', VERIFICATION_SECRET, '-o', 'json'])); }
  catch { throw new Error('verification_secret_missing'); }
  assertVerificationSecret(secret, users);
  return header;
}

export function checkPostgresVersion(ctx, psqlFn) {
  if (ctx.dryRun && !ctx.probeReadOnly) {
    ctx.print?.('# dry-run: postgres-version server and client pins');
    return;
  }
  let receipt;
  try {
    const raw = ctx.read ? ctx.read(ctx.config.postgresVersionFile)
      : readFileSync(ctx.config.postgresVersionFile, 'utf8');
    receipt = JSON.parse(raw);
  } catch {
    throw new Error('postgres_version_receipt_invalid');
  }
  validatePostgresVersionReceipt(receipt, ctx.config.namespace);
  inspectPostgresVersion(ctx, psqlFn);
}

export function checkPriorityAdmission(ctx) {
  const tierName = ctx.tier ?? ctx.config?.tier;
  if (!tierName && ctx.dryRun && !ctx.probeReadOnly) return;
  const tier = tierOf({ A4_TIER: tierName });
  if (!prioritized(tier).length) return;
  if (ctx.dryRun && !ctx.probeReadOnly) {
    ctx.print?.(`# dry-run: priority class ${t3PriorityClass} server admission`);
    return;
  }
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'sentropic-t3-priority-probe', namespace: ctx.config.namespace },
    spec: {
      priorityClassName: t3PriorityClass,
      automountServiceAccountToken: false,
      restartPolicy: 'Never',
      securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{
        name: 'probe',
        image: ctx.config.candidateImage,
        command: ['true'],
        resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '50m', memory: '64Mi' } },
        securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true },
      }],
    },
  };
  let admitted;
  try {
    admitted = JSON.parse(ctx.call(['create', '--dry-run=server', '-o', 'json', '-f', '-'], JSON.stringify(pod)) || '{}');
  } catch {
    throw new Error('priority_class_unadmitted');
  }
  if (admitted.spec?.priorityClassName !== t3PriorityClass) throw new Error('priority_class_unadmitted');
}

export function checkTemplateDigests(ctx, state) {
  if (ctx.dryRun && !ctx.probeReadOnly) {
    ctx.print?.('# dry-run: deployment template digests');
    return;
  }
  const configured = ctx.config.templateDigests;
  const recorded = {};
  for (const deploy of ['api', 'auth-idp', 'ui']) {
    const expected = configured?.[deploy];
    if (!/^[a-f0-9]{64}$/.test(String(expected ?? ''))) throw new Error(`template_digest_missing: ${deploy}`);
    const live = JSON.parse(ctx.call(['get', 'deployment', deploy, '-o', 'json']) || '{}');
    const actual = templateDigest(live.spec?.template);
    if (actual !== expected) throw new Error(`template_digest_stale_before_fence: ${deploy}`);
    recorded[deploy] = actual;
  }
  if (state) {
    state.templateDigests = recorded;
    saveState(ctx.stateDir, state);
  }
}

export function checkDialProxy(ctx, connectsBefore = 0) {
  if (ctx.dryRun && !ctx.probeReadOnly) return;
  const kc = ctx.call?.kubectlProxyKubeconfig;
  if (!kc) return;
  const bypass = inspectDialProxyBypass(process.env, kc);
  const proxyConnects = kubectlProxyConnectCount(kc) - connectsBefore;
  chrono('dialProxy', chronoStart(), { proxyConnects, bypassed: bypass },
    { T3_CHRONO_FILE: process.env.T3_CHRONO_FILE, T3_STATE_DIR: ctx.stateDir });
  if (bypass) { ctx.print?.(`dialProxy: bypassed(${bypass})`); return; }
  if (proxyConnects < 1) throw new Error('kubectl_proxy_unverified');
}

// The watchdog and the recovery start from the configuration alone: same private file, read again.
const verificationOf = ctx => ctx.verification
  ?? (ctx.dryRun ? null : verificationCredential(ctx.config.verificationCredentialFile, ctx.read).header);

function baseEnv(ctx, extra = {}) {
  return { A4_TIER: ctx.tier, A4_KUBECONFIG_FILE: ctx.config.kubeconfigFile,
    A4_REQUEST_FILE: `${ctx.stateDir}/request.json`, A4_DRY_RUN: ctx.dryRun ? '1' : '0', ...extra };
}

// W0..W9 with hard per-step cutoffs measured from t0 (fence start). Any throw
// or cutoff breach routes to recover(); the watchdog covers driver death.
export async function drive(ctx) {
  const state = ctx.initialState ?? initializeState(ctx);
  try {
    return await driveInner(ctx, state);
  } catch (err) {
    return recover(ctx, state, `throw:${err.message}`);
  }
}

function initializeState(ctx) {
  assertPreviewSafe(ctx);
  const built = buildProbes(ctx.config);
  validateProbes(built.probes);
  validateObservers(built);
  const state = { version: 1, step: 'W0', fenceStarted: false, startedAtUtc: utcNow(), driverPid: process.pid,
    watchdogPid: ctx.watchdogPid,
    childPid: process.pid, namespace: ctx.config.namespace, operationId: ctx.config.request?.operationId,
    middlewareSpec: ctx.config.middlewareSpec ?? null,
    stepDeadlineMonoMs: monoMs() + 600_000 };
  saveState(ctx.stateDir, state);
  return state;
}

function assertPreviewSafe(ctx) {
  const previous = loadState(ctx.stateDir);
  if (ctx.dryRun && ((previous && previous.step !== 'DONE') || readRecoveryClaim(ctx.stateDir))) {
    throw new Error('preview_active_state: use a separate state directory');
  }
}

async function driveInner(ctx, state) {
  const now = ctx.now ?? monoMs, connectsBefore = kubectlProxyConnectCount(ctx.call?.kubectlProxyKubeconfig);
  checkRbac(ctx);
  checkApplicability(ctx, psql, 'W0');
  ctx.verification = checkVerification(ctx);
  checkPostgresVersion(ctx, psql);
  checkPriorityAdmission(ctx);
  checkTemplateDigests(ctx, state);
  checkDialProxy(ctx, connectsBefore);
  const t0 = now();
  state.t0MonoMs = t0;
  const cutoff = ms => t0 + ms;
  const left = () => cutoff(TOTAL_BUDGET_MS) - now();
  // Per-command timeout: never outlive the current step's hard cutoff nor
  // the total budget. A sub-command that cannot finish in time fails fast
  // and routes to recovery instead of overrunning the step.
  const to = (ms, step) => Math.min(stepTimeoutMs(ms, t0 + STEP_CUTOFFS[step], now()), left());
  heartbeat(ctx, state, 'W1');
  // Injected executors own their mutation boundary; real execution records
  // it inside t3-fence after authorization validation, before kubectl.
  if (ctx.delivered) { state.fenceStarted = true; saveState(ctx.stateDir, state); }
  ctx.d1 = (ctx.delivered ?? delivered)(ctx, 'execution.mjs', { ...baseEnv(ctx), A4_ACTION: 'fence',
    A4_AUTHORIZATION_FILE: ctx.config.authorizationFile,
    A4_EXECUTION_FILE: ctx.config.executionFile, A4_EXECUTION_SHA256: ctx.config.executionSha256 }, to(30_000, 'W1'));
  state.fenceStarted = loadState(ctx.stateDir)?.fenceStarted === true;
  if (now() > cutoff(25_000)) return recover(ctx, state, 'W1_cutoff');
  heartbeat(ctx, state, 'W2');
  writeFileSync(`${ctx.stateDir}/request.json`, JSON.stringify(ctx.config.request), { mode: 0o600 });
  // B3: restrict only AFTER request.json exists (it asserts legacyWritersStopped).
  (ctx.delivered ?? delivered)(ctx, 'execution.mjs', { ...baseEnv(ctx), A4_ACTION: 'restrict',
    A4_EXECUTION_FILE: ctx.config.executionFile, A4_EXECUTION_SHA256: ctx.config.executionSha256 }, to(60_000, 'W2'));
  {
    // Real runs fail closed here (restrict must have created it). Probes have
    // no fence, so absence is expected and recorded instead.
    let missing = false;
    try {
      const mwOut = ctx.call(['get', 'middleware', 'a4-verification', '-o', 'json']);
      const parsed = mwOut ? JSON.parse(mwOut).spec ?? null : null;
      if (parsed) {
        state.middlewareSpec = parsed;
        saveState(ctx.stateDir, state);
      } else missing = true;
    } catch {
      missing = true;
    }
    if (missing && !ctx.probeReadOnly && !ctx.dryRun) throw new Error('middleware_missing_after_restrict');
    if (missing) ctx.print('# note: no a4-verification middleware (no fence here)');
  }
  checkApplicability(ctx, psql, 'W2');
  saveState(ctx.stateDir, state);
  if (now() > cutoff(35_000)) return recover(ctx, state, 'W2_cutoff');
  heartbeat(ctx, state, 'W3');
  ctx.d3 = (ctx.delivered ?? delivered)(ctx, 'ops.mjs', { ...baseEnv(ctx), A4_OPERATION: 'wire',
    A4_EXECUTION_FILE: ctx.config.executionFile, A4_EXECUTION_SHA256: ctx.config.executionSha256 }, to(60_000, 'W3'));
  applyRotationKeys(ctx);
  (ctx.delivered ?? delivered)(ctx, 'ops.mjs', { ...baseEnv(ctx), A4_OPERATION: 'budgets',
    A4_BUDGETS_FILE: ctx.config.budgetsFile }, to(60_000, 'W3'));
  awaitWritersGone(ctx, cutoff(STEP_CUTOFFS.W3));
  if (now() > cutoff(50_000)) return recover(ctx, state, 'W3_cutoff');
  for (const [step, script, env] of [
    ['W4', 'ops.mjs', { A4_OPERATION: 'custodian' }],
    ['W5', 'run.mjs', { A4_PHASE: 'snapshot' }],
    ['W6', 'run.mjs', { A4_PHASE: 'checkpoint' }],
    ['W7a', 'execution.mjs', { A4_ACTION: 'delete-custodian' }],
  ]) {
    heartbeat(ctx, state, step);
    (ctx.delivered ?? delivered)(ctx, script, { ...baseEnv(ctx), ...env,
      A4_EXECUTION_FILE: ctx.config.executionFile, A4_EXECUTION_SHA256: ctx.config.executionSha256 }, to(120_000, step));
    let rehearsalFile = ctx.config.rehearsalFile;
    if (step === 'W5') {
      checkApplicability(ctx, psql, 'W5');
      rehearsalFile = prepareFencedReceipt(ctx,psql);
    }
    if (step === 'W4' || step === 'W5') {
      (ctx.delivered ?? delivered)(ctx, 'ops.mjs', { ...baseEnv(ctx), A4_OPERATION: 'stage',
        A4_STAGE: step === 'W4' ? 'inputs' : 'rehearsal',
        A4_REMOTE_FILE: ctx.config.remoteFile, A4_REHEARSAL_FILE: rehearsalFile }, to(30_000, step));
    }
    if (now() > cutoff(STEP_CUTOFFS[step])) return recover(ctx, state, `${step}_cutoff`);
  }
  heartbeat(ctx, state, 'W7b');
  if (now() > cutoff(COMMIT_CUTOFF_MS)) return recover(ctx, state, 'W7_cutoff');
  (ctx.delivered ?? delivered)(ctx, 'execution.mjs', { ...baseEnv(ctx), A4_ACTION: 'start-api',
    A4_EXECUTION_FILE: ctx.config.executionFile, A4_EXECUTION_SHA256: ctx.config.executionSha256 }, to(120_000, 'W7b'));
  let info;
  if (ctx.dryRun && !ctx.probeReadOnly) {
    // Pure dry-run executes nothing, not even reads: simulate the committed
    // branch so the printed plan covers the nominal W8 opening.
    ctx.print('# dry-run: simulated classify (committed, api ready)');
    info = { journal: true, locks: 0, committed: true, receipts: 1, apiReady: true, relations: [] };
  } else {
    info = classify(ctx);
  }
  state.commitVerified = info.committed;
  state.apiReady = info.apiReady;
  state.locks = info.locks;
  state.receipts = info.receipts;
  saveState(ctx.stateDir, state);
  // Never open traffic on an unverified commit or a dead api: recovery rolls
  // back pre-commit, or restarts the api and converges post-commit.
  if (!info.committed) return recover(ctx, state, 'commit_unverified');
  if (!info.apiReady) return recover(ctx, state, 'api_not_ready');
  heartbeat(ctx, state, 'W8');
  if (now() > cutoff(FINISH_CUTOFF_MS)) return recover(ctx, state, 'W8_cutoff');
  const { probes, externalProbes, restrictedProbes } = buildProbes(ctx.config);
  await finishOpen({ call: ctx.call, probe: ctx.probe, state, dryRun: ctx.dryRun, print: ctx.print, verification: verificationOf(ctx),
    save: next => saveState(ctx.stateDir, next), images: ctx.config.images, probes, externalProbes,restrictedProbes,
    deadlineMs: t0 + FINISH_CUTOFF_MS, now });
  heartbeat(ctx, state, 'W9');
  if (now() > cutoff(TOTAL_BUDGET_MS)) return recover(ctx, state, 'total_budget');
  state.step = 'DONE';
  state.watchdogDone = true;
  state.heartbeatMonoMs = now();
  saveState(ctx.stateDir, state);
  return 0;
}

function cliArg(argv, name) {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1] ?? null;
}

// Standalone entry: config file (0600) carries every input by path or value,
// never a secret on argv. Spawns the watchdog detached, then drives W0..W9.
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const configPath = cliArg(argv, '--config');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const stateDir = cliArg(argv, '--state-dir');
  const dryRun = argv.includes('--dry-run');
  const probeReadOnly = argv.includes('--probe-readonly');
  const timeoutRef = {};
  const call = runKubectl({ kubeconfig: config.kubeconfigFile, namespace: config.namespace,
    dryRun, probeReadOnly, execIsReadOnly: probeReadOnly, timeoutRef, print: console.log, stateDir });
  const ctx = { call, timeoutRef, config, stateDir, dryRun, probeReadOnly, tier: config.tier,
    postgresPod: config.postgresPod ?? 'postgres-0', probe: fetch, print: console.log };
  try {
    if (!dryRun) preflight(config);
    ctx.initialState = initializeState(ctx);
    const watchdog = spawn(process.execPath, [join(HERE, 't3-watchdog.mjs'),
      '--state-dir', stateDir, '--config', configPath,
      ...(dryRun ? ['--dry-run'] : []), ...(probeReadOnly ? ['--probe-readonly'] : [])],
      { detached: true, env: stripOwnedProxyEnv(process.env), stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('watchdog_arm_timeout')), 2000);
        const finish = fn => value => { clearTimeout(timer); fn(value); };
        watchdog.once('error', finish(reject));
        watchdog.once('exit', finish(() => reject(new Error('watchdog_start_failed'))));
        watchdog.once('message', finish(message => message?.armed === watchdog.pid
          ? resolve() : reject(new Error('watchdog_not_armed'))));
      });
      process.kill(watchdog.pid, 0);
      ctx.initialState.watchdogPid = watchdog.pid;
      ctx.initialState.watchdogArmed = true;
      saveState(stateDir, ctx.initialState);
    } catch (err) {
      watchdog.kill('SIGKILL');
      throw err;
    } finally {
      if (watchdog.connected) watchdog.disconnect();
      watchdog.unref();
    }
    process.exitCode = await drive(ctx);
  } catch (err) {
    console.error(`driver_fatal: ${err.message}`);
    process.exitCode = 1;
  }
}
