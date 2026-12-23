import type { Memory } from '../memory/index.js';
import type { Messages } from '../messages/index.js';
import type { Loop, ModelRow } from '../types.js';
import { readSend } from './arguments.js';
import { modelMenu, namedModel, seatMenu, type ChoosingParts } from './choosing.js';
import { TEXTS } from './texts.js';
import { visibleLine } from './visible.js';

export type Command = (rest: string) => Promise<void | 'leave'>;
export interface CommandParts {
  readonly choosing: ChoosingParts;
  readonly mask: (text: string) => string;
  readonly memory: Memory | null;
  /** Null: the commands that need them are refused before. */
  readonly messages: Messages | null;
  readonly model: () => ModelRow;
  /** Changes the model of the conversation. */
  readonly use: (row: ModelRow) => void;
  readonly turn: (work: (loop: Loop) => ReturnType<Loop['turn']>) => Promise<{ ok: boolean }>;
  /** Closes the conversation and opens a new one. */
  readonly restart: () => Promise<void>;
}

/** What the owner types after `/`. */
export function createCommands({ choosing, mask, memory, messages, model, use, turn, restart }: CommandParts): Readonly<Record<string, Command>> {
  const { screen, models } = choosing;
  return {
    help: async () => screen.text(TEXTS.commandHelp),
    exit: async () => 'leave',
    quit: async () => 'leave',
    async model(rest) {
      const row = rest ? await namedModel(choosing, rest) : await modelMenu(choosing, true);
      if (!row) return;
      use(row);
      if (row.state === 'answers') screen.line('notice', TEXTS.modelAnswersOnly(row.id));
    },
    async seats() {
      await seatMenu(choosing);
      // The present model may have found or lost its seat.
      const row = await models.find(model().id);
      if (row && row.state !== model().state && (row.state === 'ready' || row.state === 'answers')) use(row);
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
      const list = await messages!.read();
      if (list.length === 0) return screen.line('notice', TEXTS.noMessage);
      for (const message of list) {
        // The frame says who speaks: a message is never shown as words of the owner.
        screen.line('notice', TEXTS.messageFrom(visibleLine(message.from), visibleLine(message.at)));
        screen.line('message', message.text);
      }
    },
    async send(rest) {
      const send = readSend(rest);
      if (!send) return screen.line('warning', TEXTS.sendUsage);
      await messages!.send(send.to, mask(send.text));
      screen.line('notice', TEXTS.sent(send.to));
    },
    async compact(rest) { if ((await turn((running) => running.compact(rest))).ok) screen.line('notice', TEXTS.compacted); },
    async clear() {
      await restart();
      screen.line('notice', TEXTS.cleared);
    },
  };
}

/** The commands that need the message service. */
export const NEED_MESSAGES: ReadonlySet<string> = new Set(['sessions', 'inbox', 'send']);
