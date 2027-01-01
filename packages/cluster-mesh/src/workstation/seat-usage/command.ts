import { localServicePaths } from '../local/paths.js';
import { clearDoubt, declareSeat, distinctName, findSeat, saveCells } from './binding.js';
import { formatAccounts, formatError, formatProgress } from './format.js';
import { observation } from './manual.js';
import { isTool, key, safeName } from './model.js';
import { readAccounts } from './read.js';
import { SeatError, updateStore } from './store.js';
import type { collect } from './collect.js';
import type { LocalCliDeps } from '../local/cli.js';

const help = `cluster-mesh accounts [--json]
  add|use|forget <tool> "<name>"
  rename <tool> "<name>" "<new name>"
  refresh
  record <tool> "<name>" <period> <used percent> <observed ISO time> [reset ISO time]
    For agy, use <gemini|claude-gpt>/<period>.
  record <tool> "<name>" <denied|login-required> <observed ISO time>
  share <tool> "<name>" <on|off>
  mcp-access <on|off>
  mcp`;

type Deps = Pick<LocalCliDeps, 'env' | 'uid' | 'out' | 'err'> & { now?: () => number; collect?: typeof collect };

export async function runAccounts(argv: readonly string[], deps: Deps): Promise<number> {
  const { env, uid, out, err, now = Date.now } = deps;
  const { stateDir } = localServicePaths(env, uid);
  const [command, tool, rawName, ...args] = argv;
  const name = rawName?.normalize('NFKC').trim().replace(/ +/g, ' ');
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || 'en';
  const read = () => readAccounts(stateDir, uid, now(), 'cli')!;
  const list = () => formatAccounts(read(), locale).forEach(out);
  try {
    if (!argv.length || (command === '--json' && argv.length === 1)) {
      if (command === '--json') out(JSON.stringify(read()));
      else list();
    } else if (command === '--help' && argv.length === 1) {
      out(help);
    } else if (command === 'mcp' && argv.length === 1) {
      const { openAccountsMcp } = await import('./mcp.js');
      const server = await openAccountsMcp(() => readAccounts(stateDir, uid, now(), 'mcp'));
      await server.start();
    } else if (command === 'mcp-access' && argv.length === 2 && (tool === 'on' || tool === 'off')) {
      await updateStore(stateDir, uid, (data) => { data.mcp = tool === 'on'; return true; });
    } else if (command === 'refresh' && argv.length === 1) {
      const { refreshAccounts } = await import('./refresh.js');
      const measured = await refreshAccounts(stateDir, uid, env, now, deps.collect,
        (remaining, done) => err(formatProgress(remaining, done, locale)));
      list();
      return measured ? 0 : 3;
    } else if (isTool(tool) && safeName(name)) {
      const [extra] = args;
      await updateStore(stateDir, uid, (data) => {
        if (command === 'add' && !args.length) {
          distinctName(data, tool, name);
          data.seats.push({ tool, name, alias: ++data.serial, share: false, checked: null,
            started: null, issue: null, cells: [], latest: [] });
          return true;
        }
        const row = findSeat(data, tool, name);
        const binding = data.active[tool];
        if (command === 'use' && !args.length) {
          declareSeat(data, row, now());
        } else if (command === 'rename' && args.length === 1 && safeName(extra)) {
          distinctName(data, tool, extra, row);
          row.name = extra;
          row.share = false;
        } else if (command === 'forget' && !args.length) {
          data.seats = data.seats.filter((entry) => entry !== row);
          if (binding?.alias === row.alias) delete data.active[tool];
        } else if (command === 'share' && args.length === 1 && (extra === 'on' || extra === 'off')) {
          row.share = extra === 'on';
        } else if (command === 'record') {
          const observed = observation(tool, args, now());
          const cell = observed.cell;
          if (binding?.alias === row.alias) binding.revision = ++data.serial;
          if (cell && row.cells.some((old) => key(old) === key(cell) && old.reading.measured > cell.reading.measured)) {
            clearDoubt(row);
            return true;
          }
          row.checked = row.started = now();
          if (cell) {
            const latest = row.latest;
            saveCells(row, [cell]);
            row.latest = [...new Set([...latest, ...row.latest])];
          } else if (observed.issue) {
            delete row.unreadableSince;
            clearDoubt(row);
            row.issue = observed.issue;
          }
        } else {
          throw new SeatError('Invalid account command');
        }
        return true;
      });
    } else {
      err(help);
      return 2;
    }
    return 0;
  } catch (error) {
    err(formatError(error instanceof SeatError ? error.message : 'Account monitor command failed', locale));
    return 1;
  }
}
