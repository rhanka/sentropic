// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { findProgram } from '../local/module-process.js';
import { createApprover, ownerAbsent, presenceFacts } from './approval/index.js';
import { createConductor, type Conductor } from './conductor/index.js';
import { stateOf } from './conductor/changes.js';
import { conductorSettings } from './conductor/settings.js';
import { inside } from './hands/folder.js';
import { gitPlaces } from './hands/git-data.js';
import { createHands } from './hands/index.js';
import { loadBash } from './hands/bash-port.js';
import { createMemory } from './memory/index.js';
import { createMessages } from './messages/index.js';
import { createMessageHands } from './messages/hands.js';
import { gatewayIdleMs } from './models/config.js';
import { createModels, type Models } from './models/index.js';
import { lackingPeers, peersMessage, reinstallCommand } from './peers.js';
import type { CreateAgent } from './session/agent.js';
import { createLoop } from './session/loop.js';
import { masked } from './session/mask.js';
import { createSessionStore } from './session/store.js';
import { readArguments } from './terminal/arguments.js';
import { askingOn, createKeyboard, createScreen, runTerminal, type TerminalParts } from './terminal/index.js';
import { TEXTS } from './terminal/texts.js';
import type { Loop } from './types.js';

export interface ProgramOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Folder where stp is started. */
  readonly start?: string;
  /** Null when the owner is here to answer. By default, read from the terminal and the programs above this one. */
  readonly absent?: string | null;
  readonly createAgent?: CreateAgent;
  readonly models?: Models;
  /** `keyboard`, `messages`, `answer` and `screen`, for a program that has no terminal. */
  readonly parts?: Partial<TerminalParts>;
}

const EXIT_CODES = { SIGHUP: 129, SIGTERM: 143 } as const;
const LEAVE_MS = 4_000;

/** The folder that holds `.git`, from the start folder upwards; the start folder itself when there is none. */
export function repositoryRoot(start: string): string {
  const real = realpathSync(start);
  for (let path = real; ; path = dirname(path)) {
    if (existsSync(join(path, '.git'))) return path;
    if (dirname(path) === path) return real;
  }
}

/** Name of the branch, or the first signs of the commit. Read without git: a repository can start programs. */
export function branchOf(root: string): string | null {
  try {
    const head = readFileSync(join(gitPlaces({ root })!.own, 'HEAD'), 'utf8').trim();
    return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0, 9);
  } catch { return null; }
}

/**
 * chat-core is an optional peer, so the other users of cluster-mesh do not install it, or keep an older one.
 * Before the version that `stpPeers` requires, `createAgentSession` ignores `maxRounds` and `maxTokens` without a word: the limits of stp would not hold.
 */
export async function loadAgent(): Promise<CreateAgent> {
  // The number first: 0.3.4 has no `agent` entry at all.
  const lacking = lackingPeers(['@sentropic/chat-core']);
  if (lacking.length > 0) throw new Error(peersMessage(lacking));
  return (await import('@sentropic/chat-core/agent')).createAgentSession;
}

/** The program `stp`: joins its parts on this workstation, then gives them to the terminal. Gives the exit code. */
export async function runStp(argv: readonly string[], options: ProgramOptions = {}): Promise<number> {
  const hostEnv = options.env ?? process.env, request = readArguments(argv), script = request.do === 'answer';
  const trial = hostEnv.STP2_TRIAL_ROOT;
  const env: NodeJS.ProcessEnv = trial && isAbsolute(trial) ? { ...hostEnv, PATH: `${join(trial, 'bin')}:${hostEnv.PATH ?? '/usr/bin:/bin'}`, XDG_CONFIG_HOME: join(trial, 'config'),
    XDG_STATE_HOME: join(trial, 'state'), XDG_DATA_HOME: join(trial, 'data'), XDG_CACHE_HOME: join(trial, 'cache') } : hostEnv;
  const screen = options.parts?.screen ?? createScreen({ out: script ? process.stderr : process.stdout, env, mask: masked, withoutAnswer: script });
  const absent = options.absent === undefined ? ownerAbsent(presenceFacts()) : options.absent;
  const conducts = request.do === 'talk' && request.conductor === true;
  const mode = request.do === 'talk' ? request.approval ?? 'auto' : 'ask';
  const interactive = absent === null && request.do === 'talk' && !conducts;
  const canAsk = interactive && env.H2A_NATIVE_PTY_SESSION === undefined;
  // Pane input can request work within auto mode. It cannot answer an approval prompt.
  const canAuto = interactive && mode === 'auto';
  const canAct = canAsk || canAuto;
  let loop: Loop | null = null, leaving = false;
  const release: (() => void)[] = [];
  try {
    // Everything at once, before anything else: one message, not one for each start. A program that brings its models has its packages.
    const lacking = options.models || ['help', 'version', 'wrong'].includes(request.do) ? [] : lackingPeers();
    if (lacking.some(({ optional }) => !optional)) throw new Error(peersMessage(lacking));
    const folder = repositoryRoot(options.start ?? process.cwd());
    const home = env.HOME || homedir();
    if (conducts) refuseConductor(folder, home);
    const base = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, '.local', 'state');
    const stateDir = join(base, 'sentropic', 'stp');
    // The lists of models and accounts work in any folder; a conversation needs one that stp accepts.
    const works = script || request.do === 'talk';
    const bash = works ? await loadBash().catch(() => undefined) : undefined;
    // A Bash that passes the version check but does not load is reinstalled with the command of its own line.
    if (works && !bash) {
      const reinstall = lackingPeers(['@sentropic/bash']).length === 0 ? [reinstallCommand('@sentropic/bash')] : [];
      screen.line('notice', [TEXTS.bashMissing, ...reinstall, ...(lacking.length > 0 ? [peersMessage(lacking)] : [])].join('\n'));
    }
    const hands = works ? createHands({ folder, canAct, single: conducts, closedSpace: { home, env }, ...(bash && { bash }) }) : null;
    const store = works ? createSessionStore({ folder, env }) : null;
    const createAgent = works ? options.createAgent ?? await loadAgent() : null;
    const models = options.models ?? createModels({ stateDir, folder, idleMs: gatewayIdleMs(env) });
    const { settings, notices } = conductorSettings(env, conducts);
    const messages = options.parts?.messages === undefined ? createMessages({ folder, env: hostEnv, ...(conducts && { conductor: { name: settings.name } }) }) : options.parts.messages;
    const modelMessages = canAsk && (options.parts?.messages || findProgram('h2a', hostEnv.PATH)) ? messages : null;
    const keyboard = options.parts?.keyboard ?? (process.stdin.isTTY && process.stdout.isTTY ? createKeyboard({ input: process.stdin, output: process.stdout }) : null);
    // Its lines come while the owner may be typing.
    const beside: Pick<typeof screen, 'line'> = { line: (kind, text) => { if (keyboard) keyboard.aside(() => screen.line(kind, text)); else screen.line(kind, text); } };
    const conductor: Conductor | null = conducts && messages ? createConductor({ settings, messages, env, screen: beside, mask: masked, state: () => stateOf(folder) }) : null;
    if (conducts) for (const notice of notices) screen.line('notice', notice);

    // A closed terminal or a polite stop: the running command must not stay behind.
    const leave = (signal: keyof typeof EXIT_CODES): void => {
      if (leaving) return;
      leaving = true;
      for (const out of [process.stdout, process.stderr]) out.on('error', () => { /* the terminal is gone */ });
      setTimeout(() => process.exit(EXIT_CODES[signal]), LEAVE_MS);
      void Promise.allSettled([conductor?.stop(), loop?.close(), messages?.close()]).then(() => models.stop()).finally(() => process.exit(EXIT_CODES[signal]));
    };
    for (const signal of ['SIGHUP', 'SIGTERM'] as const) {
      const act = (): void => leave(signal);
      process.on(signal, act);
      release.push(() => { process.off(signal, act); });
    }
    if (script) {
      const interrupt = () => loop?.stop();
      process.on('SIGINT', interrupt);
      release.push(() => { process.off('SIGINT', interrupt); });
    }

    return await runTerminal(argv, {
      version: version(), folder, env, stateDir, screen, mask: masked, answer: process.stdout, absent,
      keyboard, sandboxedShell: canAct, offlineBash: Boolean(bash),
      store: store!, models, conductor, branch: () => branchOf(folder),
      memory: (provider) => createMemory({ folder, provider, env, notice: (text) => screen.line('notice', text) }),
      openLoop: ({ session, model, memory, instructions }) => loop = createLoop({
        createAgent: createAgent!, session, model, access: models, screen,
        hands: [...hands!.hands, ...(conductor ? [conductor.hand] : modelMessages ? createMessageHands(modelMessages, session, masked) : [])],
        ...(conductor && { brief: true, role: TEXTS.conductorRole(settings.coordinator, Boolean(bash)), spent: conductor.spent, refused: conductor.callRefusal, finished: conductor.finished }),
        approver: askingOn(screen, createApprover({ canAsk, canAuto, mode })),
        ...(memory ? { memory } : {}), ...(instructions === undefined ? {} : { instructions }) }),
      ...options.parts, messages,
    });
  } catch (error) {
    screen.line('error', error instanceof Error ? error.message : String(error));
    return 1;
  } finally { for (const free of release) free(); }
}

const CONVERSATIONS = ['.claude', '.codex', '.vibe', '.gemini'] as const;
/** A conductor reads all day without a question. So it works in a whole clone only, never where conversations are kept. */
function refuseConductor(folder: string, home: string): void {
  for (const name of CONVERSATIONS) {
    const kept = join(realpathSync(home), name);
    if (inside(existsSync(kept) ? realpathSync(kept) : kept, folder) !== null) throw new Error(TEXTS.conductorNotHere(name));
  }
  const places = gitPlaces({ root: folder });
  if (!places || inside(folder, places.common) === null) throw new Error(TEXTS.conductorNeedsClone);
}

function version(): string {
  const { version: number } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
  return `stp, cluster-mesh ${number}`;
}
