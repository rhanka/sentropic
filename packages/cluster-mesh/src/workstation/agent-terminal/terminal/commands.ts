// SPDX-License-Identifier: Apache-2.0
import type { Conductor } from '../conductor/index.js';
import type { Memory } from '../memory/index.js';
import { checkText, dispatch } from '../messages/dispatch.js';
import type { Messages } from '../messages/index.js';
import { loopText } from '../repeat/text.js';
import type { Loop, ModelRow, Session } from '../types.js';
import { readSend } from './arguments.js';
import { modelMenu, namedModel, enterKey, type ChoosingParts } from './choosing.js';
import { login, logout } from './login.js';
import { TEXTS } from './texts.js';

export type Command = (rest: string) => Promise<void | 'leave'>;
export interface CommandParts {
  readonly choosing: ChoosingParts;
  readonly mask: (text: string) => string;
  readonly memory: Memory | null;
  /** Null: the commands that need them are refused before. */
  readonly messages: Messages | null;
  readonly session: () => Session;
  readonly poll: () => Promise<number>;
  readonly conductor: Conductor | null;
  readonly repeat: (rest: string) => Promise<void>;
  readonly model: () => ModelRow;
  /** Changes the model of the conversation. */
  readonly use: (row: ModelRow) => Promise<void>;
  readonly turn: (work: (loop: Loop) => ReturnType<Loop['turn']>) => Promise<{ ok: boolean }>;
  /** Closes the conversation and opens a new one. */
  readonly restart: () => Promise<void>;
}

/** What the owner types after `/`. */
export function createCommands({ choosing, mask, memory, messages, session, poll, conductor, model, use, turn, restart, repeat }: CommandParts): Readonly<Record<string, Command>> {
  const { screen, models } = choosing;
  async function refreshModel() {
    const row = await models.find(model().id);
    if (row && row.state !== model().state) await use(row);
  }
  const connect = (action: typeof login): Command => async rest => {
    if (rest) return screen.line('warning', TEXTS.connectionTakesNoArgs);
    if (await action(choosing)) await refreshModel();
  };
  return {
    help: async () => screen.text(conductor ? TEXTS.conductorHelp : `${TEXTS.commandHelp}\n  ${loopText(choosing.env).usage}`),
    exit: async () => 'leave',
    quit: async () => 'leave',
    async model(rest) {
      const row = rest ? await namedModel(choosing, rest) : await modelMenu(choosing, true);
      if (!row) return;
      await use(row);
      if (row.state === 'answers') screen.line('notice', TEXTS.modelAnswersOnly(row.id));
    },
    login: connect(login),
    logout: connect(logout),
    async key(rest) {
      if (rest) { screen.line('warning', TEXTS.keyTakesNoArgs); return; }
      if (await enterKey(choosing)) await refreshModel();
    },
    async memory() {
      const state = memory?.state();
      if (!state) return screen.line('notice', TEXTS.memoryNone);
      screen.line('notice', state.on ? TEXTS.memoryOn(state.cli) : TEXTS.memoryOff(state.why));
      if (!state.on) { screen.text(TEXTS.memoryJoin(memory!.joinCommand())); return; }
      const recalled = memory!.recalled();
      screen.line('notice', recalled ? TEXTS.memoryRecalled : TEXTS.memoryNothing);
      if (recalled) screen.line('memory', recalled);
    },
    async sessions() {
      const peers = await messages!.sessions();
      screen.text(peers.length === 0 ? TEXTS.noPeer : [TEXTS.peersTitle, ...peers.map(TEXTS.peerRow)].join('\n'));
    },
    async inbox() {
      // Taken away here, a message would get no answer.
      if (conductor) return screen.line('notice', TEXTS.messagesComeAlone);
      if (await poll() === 0) screen.line('notice', TEXTS.noMessage);
    },
    async loop(rest) {
      if (conductor) screen.line('notice', conductor.loop(rest));
      else await repeat(rest);
    },
    async seat() { screen.line('notice', conductor ? await conductor.seat() : TEXTS.conductorOnly); },
    async send(rest) {
      const send = readSend(rest);
      if (!send) return screen.line('warning', TEXTS.sendUsage);
      checkText(send.text);
      const id = await dispatch(session(), messages!, send.to, mask(send.text));
      screen.line('notice', TEXTS.sent(send.to, id));
    },
    async compact(rest) { if ((await turn((running) => running.compact(rest))).ok) screen.line('notice', TEXTS.compacted); },
    clear: restart,
  };
}

/** What is typed in the pane of a conductor can come from another program: only what sends nothing, spends nothing and forgets nothing. */
export const IN_CONDUCTOR: ReadonlySet<string> = new Set(['help', 'exit', 'loop', 'seat']);
/** The commands that need the message service. */
export const NEED_MESSAGES: ReadonlySet<string> = new Set(['sessions', 'inbox', 'send']);
