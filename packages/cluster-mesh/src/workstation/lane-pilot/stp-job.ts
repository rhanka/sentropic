// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { existsSync, linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inFrench } from '../agent-terminal/repeat/text.js';
import { ensureDurableDirectory, syncDirectory } from '../shared/durable.js';
import { isCertainlyDead, makeLockRec, parseLockRec, type LockRec } from '../shared/succession-lock.js';
import { writeDoneAtomic, writeFileAtomic, writeJsonAtomic } from './teardown.js';
import type { HeadlessLaneReceipt, HeadlessLaneRequest } from './types.js';
import type { VerifiedWorktree } from './worktree.js';

export function validJob(r: HeadlessLaneRequest) {
  return r.role === 'review' && !r.allowDocker && !r.composeProjects && !r.mirrorDir && r.idleTimeoutMs === undefined
    && !r.effort && r.foreground !== false && r.harness && Object.keys(r.harness).every(key => key === 'prompt')
    && typeof r.harness.prompt === 'string' && r.harness.prompt.trim() && Buffer.byteLength(r.harness.prompt) <= 65_536
    && [r.maxTurns, r.maxTokens, r.maxDurationMs].every(n => Number.isSafeInteger(n) && n! > 0)
    && r.maxTurns! <= 30 && r.maxTokens! <= 600_000 && r.maxDurationMs! <= 10_800_000;
}

type Claim = { digest: string; initial: HeadlessLaneReceipt; owner: LockRec };

function prior({ initial, owner }: Claim): HeadlessLaneReceipt {
  try {
    const result: HeadlessLaneReceipt = JSON.parse(readFileSync(initial.resultPath, 'utf8'));
    if (result.runId !== initial.runId || result.jobId !== initial.jobId) throw new Error('Invalid stp receipt');
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const reason = existsSync(initial.logs.stdout) && 'Answer exists without a terminal receipt.';
  if (!isCertainlyDead(owner)) return reason ? { ...initial, reason } : initial;
  if (reason) return { ...initial, state: 'failed', code: 'lane-supervisor-died', reason };
  return { ...initial, state: 'failed', code: 'lane-supervisor-died', reason: 'No terminal receipt. Inspect before assigning a new ID.' };
}

const file = (state: string, id: string) => join(state, 'jobs', id + '.json');

function readClaim(state: string, id: string): Claim {
  const claim: Claim = JSON.parse(readFileSync(file(state, id), 'utf8'));
  const { initial: r, digest, owner } = claim;
  if (!/^[a-f0-9]{64}$/.test(digest) || r.jobId !== id || r.laneName !== id || r.profile !== 'stp'
    || parseLockRec(owner).token !== r.runId || r.resultPath !== join(state, 'runs', r.runId + '.result.json')
    || r.logs.stdout !== join(state, 'runs', r.runId + '.stdout.log')) throw new Error('Invalid job claim');
  return claim;
}

export function readJob(state: string, id: string) {
  try { return prior(readClaim(state, id)); }
  catch { return null; } // A damaged claim cannot supply status. Look for a saved receipt.
}

function completionDate(initial: HeadlessLaneReceipt) {
  try {
    const manifest = JSON.parse(readFileSync(initial.resultPath.replace(/\.result\.json$/, '.lane.json'), 'utf8'));
    if (manifest.runId === initial.runId && manifest.state === 'done' && typeof manifest.finishedAt === 'string')
      return new Date(manifest.finishedAt).toISOString();
  } catch { /* A saved receipt can outlive its manifest. */ }
  return statSync(initial.resultPath).mtime.toISOString();
}

// Publish a complete, flushed claim without replacing even a dead supervisor's claim.
// A concurrent duplicate must find this before it can contend for the worktree.
export async function claimJob(state: string, req: HeadlessLaneRequest, wt: VerifiedWorktree, initial: HeadlessLaneReceipt) {
  const dir = join(state, 'jobs'), path = file(state, req.laneName), temp = path + '.' + initial.runId;
  ensureDurableDirectory(dir);
  const digest = createHash('sha256').update(JSON.stringify([req.conductor, wt.repoRoot, wt.worktree, wt.branch, wt.baseSha,
    req.model, req.maxTurns, req.maxTokens, req.maxDurationMs, req.harness.prompt])).digest('hex');
  const existing = () => {
    let held: Claim;
    try {
      held = readClaim(state, req.laneName);
      if (held.digest === digest) {
        const receipt = prior(held);
        if (receipt.state === 'done') {
          const notice = inFrench(process.env) ? 'Travail déjà terminé le' : 'Job already completed on';
          process.stderr.write(`[stp · ${req.laneName}] ${notice} ${completionDate(held.initial)}\n`);
        }
        return receipt;
      }
    } catch {
      return { ...initial, state: 'failed', code: 'lane-job-invalid', reason: 'Unreadable job claim or receipt' } as const;
    }
    const conflict = saveRefusal({ ...initial, state: 'failed', code: 'lane-job-conflict',
      reason: 'This job ID belongs to run ' + held.initial.runId });
    writeFileAtomic(held.initial.resultPath + '.conflict', conflict.runId);
    return conflict;
  };
  if (existsSync(path)) return existing();
  const { checkJobModel } = await import('../agent-terminal/worker-turn.js');
  const reason = await checkJobModel(wt.worktree, initial.requestedModel).catch(() => 'Model discovery failed');
  if (reason) return { ...initial, state: 'failed', code: 'lane-model-not-allowed', reason } as const;
  writeFileSync(temp, JSON.stringify({ digest, initial, owner: makeLockRec(initial.runId) }), { mode: 0o600, flag: 'wx', flush: true });
  try {
    linkSync(temp, path);
    syncDirectory(dir);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return existing();
  } finally { unlinkSync(temp); }
}

export function saveRefusal(receipt: HeadlessLaneReceipt) {
  writeJsonAtomic(receipt.resultPath, receipt);
  writeDoneAtomic(receipt.resultPath.replace(/\.result\.json$/, '.done'), receipt.state);
  return receipt;
}
