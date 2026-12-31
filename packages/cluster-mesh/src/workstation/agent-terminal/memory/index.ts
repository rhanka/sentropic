// SPDX-License-Identifier: Apache-2.0
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { answerHook, type HookHost } from '../../../memory-host/hook/index.js';
import { resolveHookAccess } from '../../../memory-host/registry.js';
import { callLocal } from '../../local/client.js';
import { localServicePaths } from '../../local/paths.js';
import { TEXTS } from '../terminal/texts.js';
import type { MemoryClient } from '../types.js';

type Env = Readonly<Record<string, string | undefined>>;
const SERVICE = '.local/share/sentropic/mesh';
/**
 * One name per provider: the owner accepts, provider by provider, who receives the recalled text. The first word is
 * the provider of the gateway, `cli` the name to enrol, `provider` the word that the enrolment of the memory uses.
 */
const NAMES: Readonly<Record<string, { readonly cli: string; readonly provider: string }>> = {
  muse: { cli: 'stp', provider: 'meta' }, gemini: { cli: 'stp-google', provider: 'google' }, mistral: { cli: 'stp-mistral', provider: 'mistral' },
  anthropic: { cli: 'stp-anthropic', provider: 'anthropic' }, openai: { cli: 'stp-openai', provider: 'openai' },
};
export type MemoryState = { readonly on: true; readonly cli: string } | { readonly on: false; readonly cli: string | null; readonly why: string };
export interface Memory extends MemoryClient {
  /** For the present provider: what the owner accepted, read on disk, and the last answer of the service. */
  state(): MemoryState;
  /** What was recalled last in this session. Untrusted text. */
  recalled(): string | null;
  /** The command that the owner types in a terminal to join the memory. stp never runs it. */
  joinCommand(): string;
  end(id: string): Promise<void>;
}
export interface MemoryOptions {
  /** Root of the repository: the memory is accepted for one repository. */
  readonly folder: string;
  /** Provider of the present model, as the gateway names it. */
  readonly provider: () => string;
  /** One line for the owner, when the memory cannot serve. */
  readonly notice: (text: string) => void;
  readonly env?: Env;
  readonly host?: Pick<HookHost, 'stateDir' | 'call'>;
}

const quoted = (path: string): string => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

/** The entry that the memory offers to a CLI that joins later: the same limits, masks and refusals as the other CLIs. */
export function createMemory(options: MemoryOptions): Memory {
  const { folder, env = process.env } = options;
  const host = options.host ?? { stateDir: localServicePaths(env, process.getuid?.() ?? -1).memoryStateDir, call: callLocal };
  let recalled: string | null = null, lastNotice = '';
  const recording = new Map<string, string | null>();
  const name = () => NAMES[options.provider()];

  /** What the owner accepted, whether or not the service answers. */
  function accepted(): MemoryState {
    const cli = name()?.cli ?? null;
    if (!cli) return { on: false, cli, why: TEXTS.memoryNoName };
    try {
      const access = resolveHookAccess(host.stateDir, cli, folder);
      if (access.ok) return { on: true, cli };
      return { on: false, cli, why: access.reason === 'memory-enrollment-absent' ? TEXTS.memoryFolderAbsent : TEXTS.memoryNameAbsent(cli) };
    } catch { return { on: false, cli, why: TEXTS.memoryUnreadable }; }
  }

  async function tell(moment: 'start' | 'owner-text' | 'final-answer' | 'end', sessionId: string, text?: string): Promise<string | null> {
    // Without the word of the owner nothing leaves, and the status line already says that the memory is off.
    const access = accepted();
    if (!access.on) return null;
    let recorded = false;
    const answer = JSON.parse(await answerHook(
      { cli: access.cli, env, input: JSON.stringify({ moment, sessionId, startFolder: folder, ...(text === undefined ? {} : { text }) }) },
      { ...host, async call(socket, request, options) {
        const reply = await host.call(socket, request, options) as { schemaVersion?: string; state?: string; reason?: string } | null;
        if (text !== undefined && request.message?.moment === moment) {
          recorded = reply?.schemaVersion === 'sentropic.memory-hook-reply/v1'
            && (reply.state === 'recorded' || (reply.state === 'duplicate' && reply.reason !== 'memory-nothing-to-record'));
        }
        return reply;
      } }).catch(() => '{}')) as { block?: string; notice?: string };
    if (answer.notice && answer.notice !== lastNotice) options.notice(answer.notice);
    lastNotice = answer.notice ?? '';
    const problem = /^Memory off: (.+)$/.exec(answer.notice ?? '')?.[1];
    if (problem || text !== undefined) recording.set(access.cli, problem ?? (recorded ? null : TEXTS.memoryUnconfirmed));
    if (answer.block && !answer.notice) recalled = answer.block;
    return answer.block ?? null;
  }

  return {
    start: (id) => tell('start', id),
    said: (id, who, text) => tell(who === 'owner' ? 'owner-text' : 'final-answer', id, text),
    end: async (id) => { await tell('end', id); },
    state() {
      const state = accepted();
      if (!state.on) return state;
      const why = recording.has(state.cli) ? recording.get(state.cli) : TEXTS.memoryUnconfirmed;
      return why ? { on: false, cli: state.cli, why } : state;
    },
    recalled: () => recalled,
    joinCommand: () => {
      // Only the present provider: the owner accepts each one when he uses it. The program is the one of the local service.
      const mine = name() ?? { cli: '<name>', provider: '<provider>' };
      const program = env.HOME && existsSync(join(env.HOME, SERVICE, 'bin', 'cluster-mesh')) ? `~/${SERVICE}/node ~/${SERVICE}/bin/cluster-mesh` : 'cluster-mesh';
      return `${program} memory enrol --workspace ${quoted(folder)} --cli ${mine.cli}=${mine.provider} --share-text`;
    },
  };
}
