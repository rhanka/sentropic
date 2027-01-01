import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CapacityAdmission } from '../../runtime/admission.js';
import { createFileCapacityAdmission, evaluateLaneAdmission, type AdmissionProbes } from './admission.js';
import { compileCageMountArgs } from './cage-mounts.js';
import { auditLaneCommitsOutOfCage, prepareLanePrivateGitDir } from './git-audit.js';
import { acquireProfileGate, createFileGateStore, resolveProfileGateDir, type GateDeps, type GateStore } from './profile-gate.js';
import { createAgyProcessProfile, triggerAgyQuotaBlockOnce } from './profiles/agy.js';
import { createVibeProcessProfile, verifyVibeCmdlineModel } from './profiles/vibe.js';
import { inFrench } from '../agent-terminal/repeat/text.js';
import { validJob } from './stp-job.js';
import { buildLaneScopeArgs } from './scope-runner.js';
import { teardownComposeProjects, writeDoneAtomic, writeJsonAtomic, type CommandRunner } from './teardown.js';
import {
  LANE_OWNERSHIP_SCHEMA, LANE_RECEIPT_SCHEMA, LANE_SLICE,
  type HeadlessLaneReceipt, type HeadlessLaneRequest, type LaneErrorCode,
  type LaneOwnershipManifest, type LaneState, type LockedProcessProfile, type WorkstationPolicy,
} from './types.js';
import type { VerifiedWorktree, WorktreeLockHandle, WorktreeLockRef } from './worktree.js';

export interface SupervisorRunPlan {
  readonly runId: string; readonly req: HeadlessLaneRequest; readonly policy: WorkstationPolicy;
  readonly stateDir: string; readonly worktree: VerifiedWorktree; readonly model: string;
  readonly runTmp: string; readonly resultPath: string; readonly manifestPath: string;
  readonly doneFile: string; readonly supervisorUnit?: string; readonly lock?: WorktreeLockHandle;
  readonly lockRef?: WorktreeLockRef;
}

export interface SupervisorDeps {
  readonly profiles?: Readonly<Record<'agy' | 'vibe', LockedProcessProfile>>;
  readonly gateDeps?: GateDeps; readonly gateStore?: GateStore; readonly gateDir?: string;
  readonly admissionProbes?: AdmissionProbes; readonly capacity?: CapacityAdmission;
  readonly spawnImpl?: typeof spawn; readonly runCompose?: CommandRunner;
  readonly useScopeWrapper?: boolean; readonly bwrapBin?: string;
  readonly systemdRunBin?: string; readonly watchdogTickMs?: number; readonly killGraceMs?: number;
}

const DEFAULT_MAX_DURATION_MS = 3_600_000;
const HARD_MAX_DURATION_MS = 10_800_000;

function writeMirror(mirrorDir: string | undefined, laneName: string, receipt: HeadlessLaneReceipt, state: LaneState): void {
  if (!mirrorDir) return;
  mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(mirrorDir, `${laneName}.result.json`), receipt, 0o644);
  writeDoneAtomic(join(mirrorDir, `${laneName}.done`), state);
}

/**
 * Unified supervisor: gate wait stays outside `h2a-agents-lanes.slice` (M4), reserves capacity
 * at scope entry, parses direct pipes only (M3), audits out-of-cage (B2/B4), discards N1 runTmp.
 */
export async function executeSupervisedLane(plan: SupervisorRunPlan, deps: SupervisorDeps = {}): Promise<HeadlessLaneReceipt> {
  const { runId, req, policy, stateDir, worktree, model, runTmp, resultPath, manifestPath, doneFile } = plan;
  const runsDir = join(stateDir, 'runs'), stdoutLog = join(runsDir, `${runId}.stdout.log`), stderrLog = join(runsDir, `${runId}.stderr.log`);
  mkdirSync(runsDir, { recursive: true, mode: 0o700 }); mkdirSync(runTmp, { recursive: true, mode: 0o700 });
  const stp = req.profile === 'stp';
  const maxDurationMs = Math.min(HARD_MAX_DURATION_MS, req.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  const startedAt = new Date().toISOString();
  const baseManifest = (state: LaneState, extra: Partial<LaneOwnershipManifest> = {}): LaneOwnershipManifest => ({
    schema: LANE_OWNERSHIP_SCHEMA, runId, laneName: req.laneName, conductor: req.conductor, profile: req.profile,
    worktree: worktree.worktree, authorizedRepoRoot: worktree.repoRoot, slice: LANE_SLICE, supervisorPid: process.pid,
    ...(stp && { requestedModel: model }),
    ...(plan.supervisorUnit ? { supervisorUnit: plan.supervisorUnit } : {}),
    state, allowDocker: false, composeProjects: req.composeProjects ?? [], runTmp, resultPath, doneFile, startedAt, ...extra,
  });
  const finish = (state: LaneState, extra: Partial<Omit<HeadlessLaneReceipt, 'schema' | 'runId' | 'laneName' | 'conductor' | 'profile' | 'state' | 'retrySafe' | 'requestedModel' | 'networkMode' | 'nodeVersion' | 'logs' | 'resultPath'>> & { code?: LaneErrorCode } = {}): HeadlessLaneReceipt => {
    if (state === 'stopped') {
      const reason = 'Stopped by request';
      const line = `[stp · ${req.laneName}] ${inFrench(process.env) ? 'Arrêt à la demande' : reason}\n`;
      appendFileSync(stderrLog, line, { mode: 0o600 });
      process.stderr.write(line);
      extra = { ...extra, code: 'lane-stopped', reason };
    }
    const receipt: HeadlessLaneReceipt = {
      schema: LANE_RECEIPT_SCHEMA, runId, laneName: req.laneName, conductor: req.conductor, profile: req.profile,
      state, retrySafe: false, requestedModel: model, effectiveModel: extra.effectiveModel ?? (stp ? '' : model),
      gateWaitMs: extra.gateWaitMs ?? 0, runDurationMs: extra.runDurationMs ?? 0, denials: extra.denials ?? 0,
      auditedCommits: extra.auditedCommits ?? [], allowDocker: extra.allowDocker ?? false,
      networkMode: stp ? 'none' : 'shared-loopback-deferred-m1', nodeVersion: process.versions.node,
      ...(stp && { jobId: req.laneName }),
      logs: { stdout: stdoutLog, stderr: stderrLog }, resultPath, ...extra,
      ...(plan.supervisorUnit ? { supervisorUnit: plan.supervisorUnit } : {}),
    };
    writeJsonAtomic(manifestPath, baseManifest(state, { ...(receipt.scopeUnit ? { scopeUnit: receipt.scopeUnit } : {}), allowDocker: receipt.allowDocker, ...(receipt.dockerApproval ? { dockerApproval: receipt.dockerApproval } : {}), finishedAt: new Date().toISOString() }));
    writeJsonAtomic(resultPath, receipt); writeDoneAtomic(doneFile, state); writeMirror(req.mirrorDir, req.laneName, receipt, state);
    return receipt;
  };
  writeJsonAtomic(manifestPath, baseManifest('queued'));
  const resolvedGateDir = deps.gateDir ?? resolveProfileGateDir(req.profile);
  const gateStore: GateStore | undefined = deps.gateStore ?? deps.gateDeps?.store ?? (resolvedGateDir ? createFileGateStore(resolvedGateDir) : undefined);
  const capacity: CapacityAdmission = deps.capacity ?? createFileCapacityAdmission({ stateDir, policy, generationId: 'lane-pilot' });
  let leasedSlot: { index: number; fd: number } | undefined, reservedCapacity = false;
  const control = new AbortController();
  const stop = () => control.abort('lane-stopped');
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
  if (stp) for (const name of signals) process.on(name, stop);
  try {
    if (stp && !validJob(req)) return finish('failed', { code: 'lane-job-invalid' });
    if (stp) process.stderr.write(`[stp · ${req.laneName}] ${inFrench(process.env) ? 'En attente d’une place' : 'Waiting for a slot'}\n`);
    const gitCtx = prepareLanePrivateGitDir({ commonGitDir: worktree.commonGitDir, worktree: worktree.worktree, runTmp, branch: worktree.branch, baseSha: worktree.baseSha });
    const promptFile = join(runTmp, 'prompt.txt');
    if (!stp) writeFileSync(promptFile, req.harness.prompt, { mode: 0o600 });
    const gate = await acquireProfileGate({ profile: req.profile, lane: req.laneName, policy, signal: control.signal },
      { ...deps.gateDeps, ...(gateStore ? { store: gateStore } : {}) });
    if (!gate.ok) return finish('failed', { code: gate.code, reason: gate.reason });
    leasedSlot = gate.lease.slot;
    const adm = evaluateLaneAdmission({ policy, role: req.role, conductor: req.conductor, reserve: { runId, subjectRef: `${req.conductor}:${req.laneName}` } }, { ...deps.admissionProbes, capacity });
    if (!adm.admitted) return finish('failed', { code: adm.code, reason: adm.reason, gateWaitMs: gate.lease.waitedMs });
    reservedCapacity = Boolean(adm.reservation);
    if (req.profile === 'stp') {
      const { runStpLane } = await import('./stp-run.js');
      const { state, ...meta } = await runStpLane(plan, deps, gitCtx, control, { stdout: stdoutLog, stderr: stderrLog },
        scopeUnit => writeJsonAtomic(manifestPath, baseManifest('running', { scopeUnit })));
      return finish(state, { ...meta, gateWaitMs: gate.lease.waitedMs });
    }
    const profile = (deps.profiles ?? { agy: createAgyProcessProfile(), vibe: createVibeProcessProfile() })[req.profile];
    const idleMs = req.idleTimeoutMs ?? profile.defaultIdleTimeoutMs;
    const home = process.env['HOME'] || homedir();
    const inv = profile.compileInvocation({ runId, laneName: req.laneName, worktree: worktree.worktree, runTmp, home, promptFile, promptText: req.harness.prompt, model, ...(req.effort ? { effort: req.effort } : {}), maxDurationMs, hostEnv: process.env }, req.harness);
    const cage = compileCageMountArgs({ policy, role: req.role, worktree: worktree.worktree, authorizedRepoRoot: worktree.repoRoot, home, runTmp, hostEnv: process.env, invocation: inv, harness: req.harness, git: gitCtx, ...(req.allowDocker !== undefined ? { allowDocker: req.allowDocker } : {}) });
    if (!cage.ok) return finish('failed', { code: cage.code, reason: cage.reason, gateWaitMs: gate.lease.waitedMs });
    const scope = (deps.useScopeWrapper ?? true) ? buildLaneScopeArgs({ conductor: req.conductor, laneName: req.laneName, runId, maxDurationMs, ...(deps.bwrapBin ? { bwrapBin: deps.bwrapBin } : {}), bwrapArgs: cage.bwrapArgs }) : undefined;
    writeJsonAtomic(manifestPath, baseManifest('running', { ...(scope ? { scopeUnit: scope.unit } : {}), allowDocker: cage.allowDocker, ...(cage.dockerApproval ? { dockerApproval: cage.dockerApproval } : {}) }));
    const runStart = Date.now(); let lastActivity = runStart, denials = 0, observedModel: string | undefined, fatalCode: 'agy-auth-required' | 'agy-account-banned' | undefined, stalled = false;
    const child = (deps.spawnImpl ?? spawn)(scope ? (deps.systemdRunBin ?? 'systemd-run') : (deps.bwrapBin ?? '/usr/bin/bwrap'), [...(scope ? scope.argv : cage.bwrapArgs)], { env: cage.env, stdio: ['pipe', 'pipe', 'pipe'], detached: false });
    const vibeCmdlineOk = req.profile === 'vibe' && child.pid ? verifyVibeCmdlineModel(child.pid, model) : false;
    if (inv.stdinPayload !== undefined && child.stdin) { child.stdin.write(inv.stdinPayload); child.stdin.end(); } else child.stdin?.end();
    const onChunk = (stream: 'stdout' | 'stderr', buf: Buffer) => {
      const text = buf.toString('utf8'); lastActivity = Date.now();
      appendFileSync(stream === 'stdout' ? stdoutLog : stderrLog, text, { mode: 0o600 });
      const info = profile.inspectPipeChunk(stream, text);
      if (info.denialsDelta) denials += info.denialsDelta;
      if (info.observedModel && !observedModel) observedModel = info.observedModel;
      if (info.fatalCode && !fatalCode) fatalCode = info.fatalCode;
    };
    child.stdout?.on('data', (b: Buffer) => onChunk('stdout', b)); child.stderr?.on('data', (b: Buffer) => onChunk('stderr', b));
    const exitCode = await new Promise<number | null>((resolveExit) => {
      const timer = setInterval(() => {
        const now = Date.now();
        if (now - lastActivity > idleMs || now - runStart > maxDurationMs) {
          stalled = true; clearInterval(timer); child.kill('SIGTERM');
          setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, deps.killGraceMs ?? 2_000).unref();
        }
      }, deps.watchdogTickMs ?? 1_000);
      timer.unref();
      child.once('error', () => { clearInterval(timer); resolveExit(-1); });
      child.once('exit', (code) => { clearInterval(timer); resolveExit(code); });
    });
    const runDurationMs = Date.now() - runStart, effectiveModel = observedModel ?? (vibeCmdlineOk ? model : model);
    const meta = { gateWaitMs: gate.lease.waitedMs, runDurationMs, denials, effectiveModel, scopeUnit: scope?.unit, allowDocker: cage.allowDocker, dockerApproval: cage.dockerApproval };
    if (fatalCode) {
      if (req.profile === 'agy' && resolvedGateDir) triggerAgyQuotaBlockOnce({ stateDir, gateDir: resolvedGateDir, code: fatalCode, runId });
      return finish('failed', { ...meta, code: fatalCode, reason: `pipe reported ${fatalCode}` });
    }
    if (stalled) return finish('stalled', { ...meta, code: 'lane-stalled', reason: 'idle or max duration exceeded' });
    if (observedModel && observedModel !== model) return finish('failed', { ...meta, code: 'lane-model-mismatch', reason: `observed ${observedModel} != ${model}` });
    const audit = auditLaneCommitsOutOfCage({ git: gitCtx, policy, runId });
    if (!audit.ok) return finish('failed', { ...meta, code: audit.code, reason: audit.reason });
    if (exitCode !== 0) return finish('failed', { ...meta, code: 'cli-process-failed', reason: `process exited with ${exitCode}`, auditedCommits: audit.auditedCommits, laneRef: audit.laneRef });
    if (req.profile === 'agy' && denials > 0) return finish('failed', { ...meta, code: 'agy-completed-with-denials', reason: `${denials} tool denial(s)`, auditedCommits: audit.auditedCommits, laneRef: audit.laneRef });
    return finish('done', { ...meta, auditedCommits: audit.auditedCommits, laneRef: audit.laneRef });
  } catch (err) {
    if (err === 'lane-stopped' && control.signal.reason === err) return finish('stopped');
    return finish('failed', { code: 'cli-process-failed', reason: err instanceof Error ? err.message : 'supervisor error' });
  } finally {
    if (stp) for (const name of signals) process.off(name, stop);
    if (!stp && req.composeProjects?.length) teardownComposeProjects(req.composeProjects, deps.runCompose);
    if (reservedCapacity) capacity.release(runId);
    if (leasedSlot && gateStore) gateStore.dropSlot(leasedSlot);
    if (existsSync(runTmp)) { try { rmSync(runTmp, { recursive: true, force: true }); } catch { /* best-effort */ } }
    plan.lock?.release();
  }
}
