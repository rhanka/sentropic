// SPDX-License-Identifier: Apache-2.0
import type { Approver, Preview, Verdict } from '../types.js';
import { makeVisible } from '../hands/text.js';
import { openOwnerTerminal, type OwnerTerminal } from './terminal.js';
import type { ApprovalMode } from '../terminal/arguments.js';

export { ownerAbsent, parentsOf, presenceFacts, type PresenceFacts } from './presence.js';
export { openOwnerTerminal, type OwnerTerminal } from './terminal.js';

export interface ApproverOptions {
  /** The owner can answer approval prompts. See `ownerAbsent`. */
  readonly canAsk: boolean;
  /** Auto mode may grant closed-space work even where approval prompts are disabled. */
  readonly canAuto?: boolean;
  readonly mode?: ApprovalMode;
  /** One terminal for one question. */
  readonly openTerminal?: () => OwnerTerminal;
}

const REFUSED: Verdict = Object.freeze({ allow: false, space: 'closed', network: false, gitWrite: false });

const grant = (preview: Preview): Verdict => ({ allow: true, space: preview.space, network: preview.network, gitWrite: preview.gitWrite });

function questionText(preview: Preview): string {
  const target = makeVisible(preview.target), detail = makeVisible(preview.detail ?? '');
  return `\n  ${preview.verb}  ${target}${detail ? `  (${detail})` : ''}\n${makeVisible(preview.diff ?? '')}\n  [y] accept   [n] refuse${preview.asks === 'edit' && preview.turn ? '   [a] all edits of this turn' : ''} : `;
}

/** Asks the owner on the real terminal, one question at a time. Every unexpected answer refuses. */
export function createApprover(options: ApproverOptions): Approver {
  const open = options.openTerminal ?? openOwnerTerminal;
  let turn: string | undefined, last: Promise<unknown> = Promise.resolve();

  const question = async (preview: Preview, signal: AbortSignal): Promise<Verdict> => {
    if (signal.aborted) return REFUSED;
    const known = preview.asks === 'edit' && preview.turn !== undefined && preview.turn === turn;
    let terminal: OwnerTerminal | undefined;
    try {
      terminal = open();
      const text = questionText(preview);
      if (known) {
        await terminal.write(`${text.slice(0, text.lastIndexOf('\n'))}\n  accepted before: all edits of this turn\n`);
        return grant(preview);
      }
      const cut = text.lastIndexOf('\n') + 1;
      await terminal.write(text.slice(0, cut));
      await terminal.forget();
      await terminal.write(text.slice(cut));
      const answer = (await terminal.readLine(signal))?.trim();
      if (signal.aborted || answer === undefined) { await terminal.write('\n'); return REFUSED; }
      const letter = answer.toLowerCase();
      if (letter === 'y') return grant(preview);
      if (letter === 'a' && preview.asks === 'edit' && preview.turn) { turn = preview.turn; return grant(preview); }
      return REFUSED;
    } catch { return REFUSED; }
    finally { try { await terminal?.close(); } catch { /* the answer stands */ } }
  };

  return {
    async ask(preview, signal) {
      if (signal.aborted || preview.refusal !== undefined) return REFUSED;
      if (preview.asks === 'nothing') {
        // A reading asks for nothing more than the closed space. Anything else here is a fault: it is refused.
        return preview.space === 'closed' && !preview.network && !preview.gitWrite && preview.diff === undefined ? grant(preview) : REFUSED;
      }
      const inside = preview.space === 'closed' && !preview.network && !preview.gitWrite;
      if (preview.asks === 'edit' || preview.asks === 'command') {
        if (!inside) return REFUSED;
        const mode = options.mode ?? 'auto';
        if ((mode === 'auto' && (options.canAuto ?? options.canAsk)) ||
            (mode === 'yolo' && options.canAsk)) return grant(preview);
      }
      if (!options.canAsk) return REFUSED;
      if (preview.asks === 'external' && options.mode === 'yolo') return grant(preview);
      const mine = last.then(() => question(preview, signal));
      last = mine.catch(() => undefined);
      return mine;
    },
  };
}
