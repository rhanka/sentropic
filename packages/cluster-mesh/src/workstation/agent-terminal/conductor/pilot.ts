// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadWorkstationPolicy, resolveStateDir } from '../../lane-pilot/policy.js';
import { isTerminalLane, LANE_RECEIPT_SCHEMA, type HeadlessLaneReceipt } from '../../lane-pilot/types.js';
import type { Screen } from '../types.js';
import { privateText, type Review } from './list.js';

const label = 'stp-conductor';
export function stateFolder(env: NodeJS.ProcessEnv) {
  const loaded = loadWorkstationPolicy({ env });
  if (!loaded.ok) throw new Error(loaded.reason);
  return resolveStateDir(loaded.policy, env);
}

const claim = (state: string, job: Review) => join(state, 'jobs', job.id + '.json');
export const claimed = (state: string, job: Review) => !!lstatSync(claim(state, job), { throwIfNoEntry: false });

export async function pilot(job: Review, brief: string, folder: string, env: NodeJS.ProcessEnv,
  signal: AbortSignal, screen: Pick<Screen, 'line'>) {
  signal.throwIfAborted();
  const cli = fileURLToPath(new URL('../../lane-pilot/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, '_stp', '--profile', 'stp', '--name', job.id, '--conductor', label,
    '--repo-root', folder, '--worktree', job.worktree, '--model', job.model, '--max-turns', String(job.turns),
    '--max-tokens', String(job.tokens), '--max-duration-ms', String(job.minutes * 60_000)], { env, stdio: 'pipe' });
  const stop = () => { child.kill('SIGTERM'); };
  signal.addEventListener('abort', stop, { once: true });
  let output = '', failed = false;
  const fail = () => { failed = true; };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail).setEncoding('utf8').on('data', part => { output += part; });
  // After the progress lines stderr also contains the answer. Read that only from its audited file.
  const progress = createInterface({ input: child.stderr, crlfDelay: Infinity });
  let finished = false;
  progress.on('error', fail).on('line', line => {
    if (finished || !line.startsWith(`[stp · ${job.id}] `)) return;
    screen.line('notice', line);
    finished = line.endsWith('] Answer ready') || line.endsWith('] Réponse disponible');
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end(brief);
  await closed;
  signal.removeEventListener('abort', stop);
  if (!output) throw new Error('No receipt, full reservation kept · ' + job.id);
  const r: HeadlessLaneReceipt = JSON.parse(output);
  if (failed || r.schema !== LANE_RECEIPT_SCHEMA || r.profile !== 'stp' || r.jobId !== job.id || r.laneName !== job.id
    || r.conductor !== label || r.requestedModel !== job.model || !/^\d+-[a-f0-9]{8}$/.test(r.runId)
    || !isTerminalLane(r.state)) throw new Error('Invalid review receipt');
  screen.line('notice', JSON.stringify(r));
  return r;
}

export function refused(r: HeadlessLaneReceipt) {
  if (r.state === 'stopped') return r.turns === 0 && r.tokens === 0;
  return r.state === 'failed' && !r.tokens && (r.turns === 0 || (r.turns === undefined &&
    /^lane-(job-invalid|job-conflict|nested-caller-forbidden|worktree-invalid|worktree-occupied|model-not-allowed|cage-unavailable|runtime-unsupported-node|admission-\w+|quota-blocked|gate-timeout)$/.test(r.code ?? '')));
}

export function answer(state: string, job: Review, r: HeadlessLaneReceipt) {
  const file = join(state, 'runs', r.runId + '.stdout.log');
  const { initial } = JSON.parse(privateText(claim(state, job)).text);
  if (initial.runId !== r.runId || initial.jobId !== job.id || r.logs.stdout !== file
    || r.effectiveModel !== job.model || r.networkMode !== 'none') throw new Error('Unverified review answer');
  return privateText(file, 65_537).text;
}
