import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ensurePrivateDirectory } from '../local/paths.js';
import { LockTimeoutError, withLock } from '../shared/locks.js';
import { fileRefresh } from './binding.js';
import { collect } from './collect.js';
import { hour, tools } from './model.js';
import { readStore, updateStore } from './store.js';

export async function refreshAccounts(stateDir: string, uid: number, env: NodeJS.ProcessEnv,
  now: () => number, probe = collect): Promise<boolean> {
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
  const active = readStore(stateDir, uid).active;
  const declared = tools.filter((tool) => active[tool]);
  if (declared.length) ensurePrivateDirectory(stateDir, uid);
  const results = await Promise.all(declared.map(async (tool) => {
    try {
      return await withLock(join(stateDir, `seat-usage-${tool}.lock`), async () => {
        const data = readStore(stateDir, uid);
        const binding = data.active[tool];
        if (!binding) return false;
        const row = data.seats.find((seat) => seat.alias === binding.alias)!;
        if (tool === 'vibe') {
          const checked = now();
          return row.issue === null && row.cells.some(({ reading }) => reading.measured <= checked &&
            reading.measured + hour > checked && (reading.reset === null || reading.reset > checked));
        }
        if (row.issue === 'to-confirm') return false;
        const started = now();
        const report = await probe(tool, binding, data.codexEvent, home, uid, now, env, stateDir);
        let measured = false;
        await updateStore(stateDir, uid, (current) => {
          if (current.active[tool]?.revision !== binding.revision) return false;
          const changed = fileRefresh(current, tool, binding.revision, report, started, now());
          const activeRow = current.seats.find((seat) => seat.alias === binding.alias)!;
          measured = activeRow.issue === null && (changed || ('idle' in report && activeRow.cells.some(({ reading }) =>
            reading.source === 'rollout' && reading.measured === current.codexEvent &&
            (reading.measured >= binding.since || reading.measured === binding.acceptedEvent) &&
            reading.measured <= now() && (reading.reset === null || reading.reset > now()))));
          return changed;
        });
        return measured;
      }, { timeoutMs: 200_000 });
    } catch (error) {
      if (error instanceof LockTimeoutError) return false;
      throw error;
    }
  }));
  return results.every(Boolean);
}
