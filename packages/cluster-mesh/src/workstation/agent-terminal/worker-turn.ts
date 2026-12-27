// SPDX-License-Identifier: Apache-2.0
import { dirname } from 'node:path';
import { loadAgent } from './index.js';
import { gatewayIdleMs } from './models/config.js';
import { createModels } from './models/index.js';
import { loopBudget, loopLimits } from './repeat/budget.js';
import { createLoop } from './session/loop.js';
import { sessionDirectory } from './session/store.js';
import { masked } from './session/mask.js';
import { visibleLine } from './terminal/visible.js';
import type { Hand } from './types.js';

export interface JobTurn {
  id: string; folder: string; model: string; signal: AbortSignal;
  maxTurns: number; maxTokens: number; maxDurationMs: number;
  observed: string; turns: number; tokens: number; refusal?: string; modelMismatch?: boolean;
  progress(en: string, fr: string): void;
  answered(): void;
}

async function jobModel(access: ReturnType<typeof createModels>, id: string) {
  const row = await access.find(id);
  if (row?.id === id && row.state === 'ready') return { row };
  return { reason: `${id}: ${row?.note ?? 'choose an exact gateway model with tools from stp models'}` };
}

export async function checkJobModel(folder: string, id: string) {
  const env = process.env;
  if (!loopLimits(env).allowPaid) return 'Gateway requires loop.allowPaid';
  const access = createModels({ folder, stateDir: dirname(dirname(sessionDirectory(folder, env))), idleMs: gatewayIdleMs(env) });
  try { return (await jobModel(access, id)).reason ?? null; }
  finally { await access.stop(); }
}

/** Trusted side of the pipes. No history, owner memory, resumable session or command interpreter. */
export async function answerBrief(job: JobTurn, prompt: string, hands: Hand[]) {
  const { folder, id, signal, maxTurns, maxTokens, progress } = job;
  const env = process.env, limits = loopLimits(env);
  if (!limits.allowPaid) throw new Error('loop.allowPaid');
  const dir = sessionDirectory(folder, env), budget = loopBudget(dir, limits);
  const access = createModels({ folder, stateDir: dirname(dirname(dir)), idleMs: gatewayIdleMs(env) });
  const reported = (name?: string, empty?: boolean) => {
    job.observed = name && /^[\w.:/-]{1,128}$/.test(name) ? name : '';
    if (job.observed !== job.model) {
      job.modelMismatch = true;
      throw new Error('Unconfirmed model');
    }
    if (empty) throw new Error(job.refusal = 'Empty model answer');
  };
  async function reserve(amount: number) {
    signal.throwIfAborted();
    if (job.turns >= maxTurns || amount > maxTokens - job.tokens) {
      job.refusal = job.turns >= maxTurns ? 'Job turn limit' : 'Job token limit';
      throw new Error(job.refusal);
    }
    if (!await budget.begin()) throw new Error('Folder limit');
    const settle = await budget.reserve(amount);
    job.turns++;
    job.tokens += amount;
    progress(`Turn ${job.turns}/${maxTurns} · ${job.model}`, `Tour ${job.turns}/${maxTurns} · ${job.model}`);
    signal.throwIfAborted();
    return async (used: number | null) => {
      if (used) job.tokens += used - amount;
      await settle(used);
    };
  }

  try {
    const { row: model, reason } = await jobModel(access, job.model);
    if (!model) throw new Error(job.refusal = reason);
    const createAgent = await loadAgent();
    signal.throwIfAborted();
    const output = Math.min(16_000, Math.max(1, Math.floor(maxTokens / 2)));
    const loop = createLoop({
      access, model, hands, createAgent, reported,
      limits: { maxRounds: maxTurns, maxTokens: output, callTimeoutMs: job.maxDurationMs },
      approver: { async ask(p) { return { allow: p.asks === 'nothing', network: false, gitWrite: false, space: 'closed' }; } },
      screen: { status() {}, line() {} },
      session: {
        folder, id, history: () => [], async close() {}, loopBudget: { reserve },
        async append() {},
      },
    });
    const stop = () => loop.stop();
    signal.addEventListener('abort', stop, { once: true });
    try {
      const end = await loop.turn(prompt, { from: 'schedule' });
      signal.throwIfAborted();
      if (end.status === 'failed') throw new Error(job.refusal ??= visibleLine(masked(end.cause ?? 'The turn failed.')));
      if (end.status !== 'done' || !end.text.trim() || job.observed !== model.id) throw new Error('No verified answer');
      job.answered();
      return end.text;
    } finally { signal.removeEventListener('abort', stop); await loop.close(); }
  } finally {
    if (!signal.aborted && budget.reason) {
      job.refusal = 'Folder budget · ' + budget.reason;
      progress(job.refusal, 'Budget du dossier · ' + budget.reason);
    }
    await access.stop();
  }
}
