import { programOf } from '../engines/index.js';
import { loopBudget, loopLimits } from '../repeat/budget.js';
import { inFrench } from '../repeat/text.js';
import { sessionDirectory } from '../session/store.js';
import type { Screen, Seat } from '../types.js';
import { privateText, type OwnerList } from './list.js';
import { answer, claimed, pilot, refused, stateFolder } from './pilot.js';

/** Only a regular seat poll can advance the list. A stop lasts for the rest of the pane. */
export function reviews(list: OwnerList, folder: string, env: NodeJS.ProcessEnv, screen: Pick<Screen, 'line'>,
  seat: () => Promise<Seat>, deliver: (text: string) => void) {
  const control = new AbortController(), { signal } = control;
  let active: Promise<void> | undefined, expiry: NodeJS.Timeout | undefined, held = false;
  function stop() {
    clearTimeout(expiry);
    if (!signal.aborted && active) screen.line('warning', inFrench(env) ? 'Arrêt de la revue demandé.' : 'Review stop requested.');
    control.abort();
    return active;
  }
  function observe(now?: Seat) {
    if (signal.aborted) return;
    const end = Date.parse(now?.until ?? '');
    if (!now?.mine || !(end > Date.now())) {
      if (held) void stop();
      return;
    }
    held = true;
    clearTimeout(expiry);
    expiry = setTimeout(stop, end - Date.now());
    return end;
  }
  async function next(end: number) {
    const state = stateFolder(env);
    const job = list.jobs.find(j => !claimed(state, j) && Date.parse(j.until) > Date.now());
    if (!job || end - Date.now() < job.minutes * 60_000) return;
    if (!list.current()) throw new Error('Settings changed. Restart the pane.');
    const brief = privateText(job.brief).text;
    // Share the durable ledger, keeping the in-memory refusal of each caller separate.
    const ledger = loopBudget(sessionDirectory(folder, env), loopLimits(env));
    const settle = await ledger.reserve(job.tokens, !!programOf(job.model)).catch(() => {
      throw new Error('Review budget · ' + ledger.reason);
    });
    let launched = false;
    try {
      if (signal.aborted) return;
      const until = observe(await seat());
      if (!until || until - Date.now() < job.minutes * 60_000 || Date.parse(job.until) <= Date.now()) return;
      if (!list.current() || stateFolder(env) !== state) throw new Error('Settings changed. Restart the pane.');
      if (claimed(state, job)) return;
      launched = true;
      const receipt = await pilot(job, brief, folder, env, signal, screen);
      // A stop in the queue has no worker counters. Leave the original hold intact.
      if (receipt.state === 'stopped' && receipt.tokens === undefined) return;
      if (refused(receipt)) {
        await settle(0, true);
        if (!claimed(state, job)) throw new Error('Review refused before claim · ' + job.id);
        return;
      }
      await settle(receipt.tokens ?? null);
      if (receipt.state !== 'done') return;
      const text = answer(state, job, receipt);
      screen.line('message', text);
      if (!signal.aborted) deliver(`Read-only review ${job.id} · ${receipt.runId}\n${text}`);
    } finally {
      if (!launched) await settle(0, true);
    }
  }
  return {
    stop, observe,
    poll(now: Seat) {
      const end = observe(now);
      if (!end || active) return;
      active = next(end).catch(error => {
        control.abort();
        clearTimeout(expiry);
        screen.line('warning', 'Reviews stopped · ' + String(error));
      }).finally(() => { active = undefined; });
    },
  };
}
