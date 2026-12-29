/** `cluster-mesh portfolio …`: the only writer of the private record. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { openPosixControllingTty } from '../consent/tty-posix.js';
import type { ConsentTtyPort } from '../consent/tty-prompt.js';
import { checkPortfolios } from './check.js';
import { EDITS, PortfolioUsageError } from './command-edits.js';
import { describe } from './describe.js';
import { importPortfolios, sameContent } from './import.js';
import { writeSwarmList } from './list-file.js';
import { allowNames } from './names.js';
import { EMPTY_PORTFOLIO_RECORD, type PortfolioRecord } from './record.js';
import { PortfolioError, portfolioRecordPath, readPortfolio, writePortfolioRecord } from './store.js';
import { parseLayout, parseSwarmList } from './swarm-list.js';

export const PORTFOLIO_USAGE = `Usage: cluster-mesh portfolio <command>
  list [--json]
  create <name> | rename <portfolio> <name> | order <portfolio> <position> | remove <portfolio>
  add <folder> <portfolio> | move <repository> <portfolio> [position] | label <repository> <name>
  active <repository> on|off | folder <repository> <folder>
  role <repository> <role>|none <conversation>
  names on|off                       on: the owner types a code at a terminal
  import --list <file> --layout <file> [--write]
  export <file>
  check --layout <file>              layout: output of h2a layout ls --json`;

export interface PortfolioIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Default: the controlling terminal. It throws when there is none. */
  readonly openTty?: () => ConsentTtyPort;
  /** The conversations that run now, when the caller knows them: only `check` reads them. */
  readonly openConversations?: () => Promise<ReadonlySet<string>>;
}

const DONE = 0;
const FAILED = 1;
const USAGE = 2;

function load(io: PortfolioIo): PortfolioRecord {
  const { state, record } = readPortfolio({ env: io.env });
  if (state === 'unreadable') throw new PortfolioError(`The record is unreadable, so no name is sent: ${portfolioRecordPath({ env: io.env })}`);
  return record ?? EMPTY_PORTFOLIO_RECORD;
}

function readInput<T>(path: string, parse: (raw: string) => T | null, what: string): T {
  let value: T | null = null;
  try { value = parse(readFileSync(path, 'utf8')); } catch { /* same refusal as another content */ }
  if (value === null) throw new PortfolioError(`Not ${what}: ${path}`);
  return value;
}
const readLayout = (path: string) => readInput(path, parseLayout, 'the output of h2a layout ls --json');

async function run(argv: readonly string[], io: PortfolioIo): Promise<number> {
  const [command = '', ...args] = argv;
  const words = args.join(' ');
  const home = io.env.HOME || homedir();
  const save = (next: PortfolioRecord) => {
    const { revision } = writePortfolioRecord(next, { env: io.env });
    io.out(`Saved, revision ${revision}.`);
    return DONE;
  };

  const edit = Object.hasOwn(EDITS, command) ? EDITS[command] : undefined;
  if (edit && args.length >= edit[0] && args.length <= edit[1]) return save(await edit[2](load(io), args));
  if (command === 'list' && (words === '' || words === '--json')) {
    const record = load(io);
    for (const line of words ? [JSON.stringify(record, null, 2)] : describe(record)) io.out(line);
    return DONE;
  }
  if (command === 'names' && words === 'on') return save(await allowNames(load(io), io.openTty ?? openPosixControllingTty, new Date()));
  if (command === 'names' && words === 'off') return save({ ...load(io), namesAllowedAt: null });
  if (command === 'import' && args[0] === '--list' && args[2] === '--layout' && (args.length === 4 || (args.length === 5 && args[4] === '--write'))) {
    const current = load(io);
    if (current.namesAllowedAt) throw new PortfolioError('The owner has said yes: the record is the source now, and the import is refused.');
    const list = readInput(args[1]!, parseSwarmList, 'a list of portfolios');
    const { record, notes } = await importPortfolios(list, readLayout(args[3]!), current, home);
    for (const line of [...describe(record), ...notes]) io.out(line);
    if (current.portfolios.length > 0) {
      if (!sameContent(record, current)) {
        const refusal = 'The record is not empty and holds something else: import --write would lose it, and is refused. Nothing was written. ' +
          'Change the record with the other words of this command.';
        if (args.length === 5) throw new PortfolioError(refusal);
        io.out(refusal);
      } else io.out('The record already says the same. Nothing was written.');
      return DONE;
    }
    if (args.length === 5) return save(record);
    io.out('Nothing was written. Add --write to save.');
    return DONE;
  }
  if (command === 'export' && args.length === 1) {
    const record = load(io);
    if (record.portfolios.length === 0) throw new PortfolioError('The record has no portfolio: nothing was written.');
    const { changed, notes } = writeSwarmList(args[0]!, record, home);
    for (const line of [...notes, changed ? `Written: ${args[0]}` : 'The file already says the same.']) io.out(line);
    return DONE;
  }
  if (command === 'check' && args.length === 2 && args[0] === '--layout') {
    const { differences, notes } = await checkPortfolios(load(io), readLayout(args[1]!), home, await io.openConversations?.());
    for (const line of notes) io.out(line);
    for (const line of differences) io.err(line);
    if (differences.length === 0) io.out('No difference with h2a.');
    return differences.length === 0 ? DONE : FAILED;
  }
  io.err(PORTFOLIO_USAGE);
  return USAGE;
}

/** Exit code: 0 done, 1 refused or different, 2 not understood. */
export async function runPortfolioCommand(argv: readonly string[], io: PortfolioIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    io.err(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!(error instanceof PortfolioUsageError)) return FAILED;
    io.err(PORTFOLIO_USAGE);
    return USAGE;
  }
}
