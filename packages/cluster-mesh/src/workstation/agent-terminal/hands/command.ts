import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Hand, HandResult } from '../types.js';
import { stateRoot, type ClosedSpace } from './closed-space.js';
import { Refusal, type Folder } from './folder.js';
import { RESULT_BYTES, ShownPlans, defineHand, result, type Args } from './hand.js';
import { runProcess, type ProcessEnd } from './process.js';
import { byteLength, countHidden, makeVisible } from './text.js';

export const MAX_COMMAND = 2_000, DEFAULT_SECONDS = 120, MAX_SECONDS = 600;

/** The system bash today; the sentropic bash takes its place later. The text is its last argument, unchanged. */
export type Shell = (command: string) => readonly [file: string, ...args: string[]];
export const SYSTEM_BASH: Shell = (command) => ['/bin/bash', '--noprofile', '--norc', '-c', command];

const MAX_NAMED = 12;
/** The change time of a file is a little late on the clock. */
const CLOCK_MS = 20;

/** A closed command cannot leave the folder, but it can change what the owner starts later. */
function warningOf(changed: readonly string[] | null): string {
  if (changed === null) return '\nA closed command ran before, and its changes could not be listed: check the Makefile, package.json, scripts and compose files.';
  if (changed.length === 0) return '';
  const names = changed.slice(0, MAX_NAMED).map((name) => makeVisible(name).replace(/\n/g, '<U+000A>')).join(', ');
  return `\nChanged since a closed command ran, and this command may start them: ${names}${changed.length > MAX_NAMED ? ` and ${changed.length - MAX_NAMED} more` : ''}.`;
}

export interface CommandOptions {
  readonly closedSpace: ClosedSpace;
  readonly shell?: Shell;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Private folder for long outputs. */
  readonly logs?: string;
}

interface Plan {
  readonly command: string; readonly seconds: number;
  readonly space: 'closed' | 'outside'; readonly network: boolean; readonly gitWrite: boolean;
}

function planOf(args: Args): Plan {
  const command = String(args['command']), outside = args['outside'] === true;
  if (command.trim() === '') throw new Refusal('the command is empty');
  if (command.length > MAX_COMMAND) throw new Refusal(`a command has ${MAX_COMMAND} characters at most: create a file, then run it`);
  if (command.includes('\0') || Buffer.from(command, 'utf8').toString('utf8') !== command) throw new Refusal('the command is not a valid text');
  return Object.freeze({ command, seconds: Number(args['seconds'] ?? DEFAULT_SECONDS), space: outside ? 'outside' : 'closed',
    network: outside || args['network'] === true, gitWrite: outside || args['git_write'] === true });
}

export function createCommandHand(folder: Folder, options: CommandOptions): Hand {
  const plans = new ShownPlans<Plan>(), shell = options.shell ?? SYSTEM_BASH, env = options.env ?? process.env;
  /** Start of the first closed command since the last accepted command outside. */
  let closedSince: number | null = null;
  return defineHand({
    name: 'run', verb: 'run', asks: 'command',
    description: `Runs a bash command of ${MAX_COMMAND} characters at most, from the root of the repository, in a closed space: only the repository is writable, without network, git data read-only, secret files and other repositories empty, and what it writes in an existing node_modules is dropped. \`network\` and \`git_write\` ask the owner for more. \`outside\` leaves the closed space, for Docker, \`make\` targets that use it, and push: the owner must type a word, so ask only when it is needed. No terminal and no input. Every process ends with the command, except containers and services started outside.`,
    properties: {
      command: { type: 'string' },
      seconds: { type: 'integer', minimum: 1, maximum: MAX_SECONDS, description: `Time limit, ${DEFAULT_SECONDS} by default.` },
      network: { type: 'boolean' }, git_write: { type: 'boolean', description: 'Write the git history.' },
      outside: { type: 'boolean' },
    },
    required: ['command'],
    async preview(args) {
      const plan = planOf(args);
      if (plan.space === 'closed') {
        const missing = await options.closedSpace.missing();
        if (missing) throw new Refusal(`commands are refused: ${missing}`);
      }
      plans.show(args, plan);
      const hidden = countHidden(plan.command);
      const warning = plan.space === 'outside' && closedSince !== null ? warningOf(await options.closedSpace.changed(closedSince)) : '';
      return { target: plan.command, space: plan.space, network: plan.network, gitWrite: plan.gitWrite,
        detail: `${plan.seconds} s at most${hidden > 0 ? `, ${hidden} hidden characters` : ''}${warning}` };
    },
    async run(args, verdict, signal) {
      const plan = plans.take(args);
      // The owner grants what was shown, neither more nor less.
      if (verdict.space !== plan.space || (plan.space === 'closed' && (verdict.network !== plan.network || verdict.gitWrite !== plan.gitWrite))) {
        throw new Refusal('the grant of the owner is not the one that was asked: nothing was done');
      }
      const timeoutMs = plan.seconds * 1000, argv = shell(plan.command), logs = (): string => options.logs ?? stateRoot(env, homedir());
      if (plan.space === 'closed') {
        closedSince ??= Date.now() - CLOCK_MS;
        const end = await options.closedSpace.run({ argv, network: plan.network, gitWrite: plan.gitWrite, timeoutMs, signal });
        return report(end, plan, end.notes, logs);
      }
      closedSince = null;
      const [file, ...rest] = argv;
      const end = await runProcess({ file, args: rest, cwd: folder.root, env, timeoutMs, signal, closed: false });
      // Docker and the services of the system start programs for others: no group of stp holds those.
      return report(end, plan, ['A container or a service that this command started may still run.', ...(end.followed ? [] : ['Here, a program that left the terminal of this command could not be seen: it may still run.'])], logs);
    },
  });
}

function report(end: ProcessEnd, plan: Plan, notes: readonly string[], logs: () => string): HandResult {
  if (!end.entered) return result('error', `The command did not run: ${plan.space === 'closed' ? 'the closed space did not start' : 'the shell did not start'}. ${end.output.trim()}`.trim());
  const head = end.how === 'stopped' ? 'Stopped by the owner. Its effects are unknown.'
    : end.how === 'timeout' ? `Stopped after ${plan.seconds} seconds. Its effects are unknown.`
      : end.code === null ? 'Ended by a signal.' : `Exit code ${end.code}.`;
  const lines = [head, ...(end.left > 0 ? [`${end.left} processes could not be stopped.`] : []), ...notes];
  const body = end.output.trimEnd(), whole = [...lines, body || 'No output.'].join('\n');
  const status = end.how !== 'ended' ? 'interrupted' : end.code === 0 ? 'ok' : 'error';
  if (byteLength(whole) <= RESULT_BYTES) return { ...result(status, whole), truncated: end.dropped > 0 };
  const logFile = keep(logs, whole);
  // The notes stay at the start; the room left goes to the start and the end of the output.
  const room = RESULT_BYTES - byteLength(lines.join('\n')) - 1, cut = result(status, body, room);
  return { status, text: [...lines, cut.text].join('\n'), truncated: true, ...(logFile ? { logFile } : {}) };
}

/** The whole output, masked, for the owner. A full disk does not turn a finished command into a failure. */
function keep(logs: () => string, text: string): string | null {
  try {
    const root = logs();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const path = join(mkdtempSync(join(root, 'output-')), 'output.log');
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
    return path;
  } catch { return null; }
}
