// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { inFrench } from '../agent-terminal/repeat/text.js';
import { clip, maskText } from '../agent-terminal/hands/text.js';
import { masked } from '../agent-terminal/session/mask.js';
import { visible } from '../agent-terminal/terminal/visible.js';
import { answerBrief, type JobTurn } from '../agent-terminal/worker-turn.js';
import type { Hand } from '../agent-terminal/types.js';
import { auditLaneCommitsOutOfCage, type LanePrivateGitContext } from './git-audit.js';
import { createStpProcessProfile, stpCage } from './profiles/stp.js';
import { buildLaneScopeArgs } from './scope-runner.js';
import { syncFile } from '../shared/durable.js';
import { writeFileAtomic } from './teardown.js';
import type { SupervisorDeps, SupervisorRunPlan } from './supervisor.js';
import type { HeadlessLaneReceipt, LaneErrorCode, LaneState } from './types.js';

export async function runStpLane(plan: SupervisorRunPlan, deps: SupervisorDeps, git: LanePrivateGitContext,
  control: AbortController, logs: HeadlessLaneReceipt['logs'], running: (unit: string) => void) {
  const { runId, req, runTmp, model, worktree: { worktree } } = plan;
  // The first abort wins, even if the child closes or a deadline passes during cleanup.
  const start = Date.now(), { signal } = control;
  let active = start, scopeUnit: string | undefined;
  const progress = (en: string, fr: string) => {
    active = Date.now();
    const line = `[stp · ${req.laneName}] ${inFrench(process.env) ? fr : en}\n`;
    appendFileSync(logs.stderr, line, { mode: 0o600 });
    process.stderr.write(line);
  };
  const job: JobTurn = { id: runId, folder: worktree, model, progress, signal, turns: 0, tokens: 0, observed: '',
    answered() {
      if (Date.now() - start >= job.maxDurationMs) timeout();
      signal.throwIfAborted();
      clearTimeout(timer); clearInterval(watchdog);
    },
    maxTurns: req.maxTurns!, maxTokens: req.maxTokens!, maxDurationMs: req.maxDurationMs! };
  const result = (state: LaneState, code?: LaneErrorCode, reason?: string) => ({ state, code, reason, scopeUnit,
    runDurationMs: Date.now() - start, effectiveModel: job.observed, turns: job.turns, tokens: job.tokens });
  const timeout = () => control.abort('lane-stalled');
  const timer = setTimeout(timeout, job.maxDurationMs);
  const idle = createStpProcessProfile().defaultIdleTimeoutMs;
  const watchdog = setInterval(() => { if (Date.now() - active > idle) timeout(); }, deps.watchdogTickMs ?? 1000);
  const workerFailed = () => control.abort();
  try {
    signal.throwIfAborted();
    progress('Preparing read-only workspace', 'Préparation du dossier en lecture seule');
    const cage = await stpCage(plan, git, signal);
    const prompt = maskText(masked(req.harness.prompt));
    const inv = createStpProcessProfile(cage.covered).compileInvocation({ runId, laneName: req.laneName, worktree, runTmp,
      home: '', promptFile: '', promptText: prompt, model, maxDurationMs: job.maxDurationMs, hostEnv: {} }, req.harness);
    const scope = buildLaneScopeArgs({ conductor: req.conductor, laneName: req.laneName, runId, maxDurationMs: job.maxDurationMs,
      bwrapArgs: [...cage.args, inv.binary, ...inv.fixedSafetyArgs] });
    signal.throwIfAborted();
    running(scopeUnit = scope.unit);
    const child = (deps.spawnImpl ?? spawn)('/usr/bin/systemd-run', [...scope.argv], {
      env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }, stdio: ['pipe', 'pipe', 'pipe'] });
    let ending = false;
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    const closed = new Promise<number | null>(resolve => {
      child.once('error', workerFailed);
      child.once('close', code => { if (!ending) workerFailed(); resolve(code); });
    });
    child.stderr!.resume();
    child.stdin!.on('error', workerFailed);
    child.stdout!.on('error', workerFailed);
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })[Symbol.asyncIterator]();
    const exchange = async (request: string) => {
      signal.throwIfAborted();
      child.stdin!.write(request);
      const line = await lines.next();
      if (line.done) throw new Error('Worker closed');
      return JSON.parse(line.value);
    };
    let answer: string;
    try {
      const first: { prompt: string; hands: Hand[] } = await exchange(inv.stdinPayload!);
      if (first.prompt !== prompt) throw new Error('Changed brief');
      const hands: Hand[] = first.hands.map(({ name, schema, description, resultBytes }) => ({
        name, schema, description, resultBytes,
        async preview() { return { hand: name, verb: name, target: '', asks: 'nothing', space: 'closed', network: false, gitWrite: false }; },
        async run(args) {
          progress('Reading · ' + name, 'Lecture · ' + name);
          return exchange(JSON.stringify({ name, args }) + '\n');
        },
      }));
      answer = clip(visible(maskText(await answerBrief(job, first.prompt, hands))), 65_536).text;
      ending = true;
      child.stdin!.end();
      if (await closed !== 0) throw new Error('Worker stopped');
      signal.throwIfAborted();
    } finally {
      if (!ending && !signal.aborted) kill();
      await closed;
      signal.removeEventListener('abort', kill);
    }
    const audit = auditLaneCommitsOutOfCage({ git, policy: plan.policy, runId });
    if (!audit.ok) return result('failed', audit.code, audit.reason);
    if (audit.laneSha !== git.baseSha) return result('failed', 'lane-git-ref-tampered', 'Read-only lane changed HEAD');
    writeFileAtomic(logs.stdout, answer + '\n');
    syncFile(logs.stdout);
    progress('Answer ready', 'Réponse disponible');
    process.stderr.write(answer + '\n');
    return result('done');
  } catch (error) {
    if (signal.reason === 'lane-stopped') return result('stopped');
    const stalled = signal.reason === 'lane-stalled';
    progress(stalled ? 'Timed out' : 'Job failed', stalled ? 'Délai dépassé' : 'Échec du travail');
    if (stalled) return result('stalled', 'lane-stalled', 'Idle or duration limit');
    if (job.modelMismatch) return result('failed', 'lane-model-mismatch', 'Missing or different model');
    return result('failed', 'cli-process-failed', error instanceof Error && error.message === 'loop.allowPaid'
      ? 'Gateway requires loop.allowPaid' : job.refusal ?? 'stp could not complete the job under the requested limits');
  } finally {
    clearTimeout(timer); clearInterval(watchdog);
  }
}
