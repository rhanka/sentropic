import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { localServicePaths } from '../local/paths.js';
import { distinctName, fileRefresh, findSeat, saveCells } from './binding.js';
import { formatAccounts } from './format.js';
import { observation } from './manual.js';
import { isTool, key, safeName, tools } from './model.js';
import { readAccounts } from './read.js';
import { readStore, SeatError, updateStore } from './store.js';
import type { collect } from './collect.js';
import type { LocalCliDeps } from '../local/cli.js';

const help = `cluster-mesh accounts [--json]
  add|use|forget <tool> "<name>"
  rename <tool> "<name>" "<new name>"
  refresh
  record <vibe|claude> "<name>" <period> <used percent> <observed ISO time> [reset ISO time]
  record <vibe|claude> "<name>" <denied|login-required> <observed ISO time>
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
  const fr = /^fr(?:$|[-_.@])/i.test(locale);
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
      const data = readStore(stateDir, uid);
      const probe = deps.collect ?? (await import('./collect.js')).collect;
      const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
      await Promise.all(tools.map(async (source) => {
        const binding = data.active[source];
        if (!binding || source === 'vibe') return;
        const started = now();
        const report = await probe(source, binding, data.codexEvent, home, uid, now);
        await updateStore(stateDir, uid, (current) => fileRefresh(current, source, binding.revision, report, started, now()));
      }));
      list();
    } else if (isTool(tool) && safeName(name)) {
      const [extra] = args;
      let confirmed = true;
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
          data.active[tool] = { alias: row.alias, revision: ++data.serial, since: now(), confirmed: row.issue === 'to-confirm' };
          row.started = null;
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
          if (row.cells.some((entry) => (!cell || key(cell) === key(entry)) && entry.reading.measured >= observed.measured)) {
            throw new SeatError('Observation is older than, or repeats, an existing reading');
          }
          row.checked = row.started = now();
          if (cell) {
            const latest = row.latest;
            confirmed = saveCells(row, [cell], binding?.alias === row.alias ? binding : undefined);
            if (confirmed) row.latest = [...new Set([...latest, ...row.latest])];
          } else if (observed.issue) row.issue = observed.issue;
        } else {
          throw new SeatError('Invalid account command');
        }
        return true;
      });
      if (!confirmed) { list(); return 1; }
    } else {
      err(help);
      return 2;
    }
    return 0;
  } catch (error) {
    err(fr ? 'Échec de la commande de suivi des comptes.' :
      error instanceof SeatError ? error.message : 'Account monitor command failed');
    return 1;
  }
}
