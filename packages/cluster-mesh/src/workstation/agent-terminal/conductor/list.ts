// SPDX-License-Identifier: Apache-2.0
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { userConfigFile } from '../models/config.js';
import { inFrench } from '../repeat/text.js';

export type Review = {
  id: string; worktree: string; brief: string; model: string;
  turns: number; tokens: number; minutes: number; until: string;
};

export function privateText(file: string, limit = 65_536) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077 || st.nlink !== 1 || st.size > limit)
      throw new Error('Expected a private owner file (0600) · ' + file);
    const text = readFileSync(fd, 'utf8');
    if (!text.trim() || Buffer.byteLength(text) > limit) throw new Error('Invalid size · ' + file);
    return { text, date: st.mtime.toISOString() };
  } finally { closeSync(fd); }
}

const path = (s: unknown) => typeof s === 'string' && isAbsolute(s) && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s);
const cap = (n: number, max: number) => Number.isSafeInteger(n) && n > 0 && n <= max;
function valid(job: Review) {
  return job && typeof job.id === 'string' && /^(?!--)[\w-]{1,64}$/.test(job.id)
    && path(job.worktree) && path(job.brief) && typeof job.model === 'string' && /^(?!--)[\w.:/-]{1,128}$/.test(job.model)
    && cap(job.turns, 30) && cap(job.tokens, 600_000) && cap(job.minutes, 180)
    && typeof job.until === 'string' && Number.isFinite(Date.parse(job.until))
    && new Date(job.until).toISOString() === job.until.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z');
}

/** The list displayed at startup is the only list this pane can execute. */
export function ownerList(env: NodeJS.ProcessEnv) {
  const file = userConfigFile(env), fr = inFrench(env);
  let saved: ReturnType<typeof privateText> | undefined;
  try { saved = privateText(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const values = JSON.parse(saved?.text ?? '{}');
  const jobs: Review[] = values.conductor?.jobs ?? [];
  if (!Array.isArray(jobs) || !jobs.every(valid)) throw new Error('Invalid conductor.jobs');
  const total = jobs.reduce((sum, job) => sum + job.tokens, 0);
  const title = fr ? `Revues · fichier du ${saved?.date ?? '—'} · ${total} jetons`
    : `Reviews · file dated ${saved?.date ?? '—'} · ${total} tokens`;
  const lines = jobs.map(j => [j.id, j.worktree, j.brief, j.model,
    fr ? `${j.turns} tours · ${j.tokens} jetons` : `${j.turns} turns · ${j.tokens} tokens`,
    `${j.minutes} min`, j.until].join(' · '));
  return { values, jobs, notice: [title, ...lines].join('\n'), current: () => privateText(file).text === saved?.text };
}

export type OwnerList = ReturnType<typeof ownerList>;
