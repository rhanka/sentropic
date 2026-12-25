import type { Approver, Preview, Verdict } from '../types.js';
import { makeVisible } from '../hands/text.js';
import { openOwnerTerminal, type OwnerTerminal } from './terminal.js';

export { ownerAbsent, parentsOf, presenceFacts, type PresenceFacts } from './presence.js';
export { openOwnerTerminal, type OwnerTerminal } from './terminal.js';

export interface ApproverOptions {
  /** False when nobody can answer: every edit is refused. See `ownerAbsent`. */
  readonly canAsk: boolean;
  /** One terminal for one question. */
  readonly openTerminal?: () => OwnerTerminal;
}

const REFUSED: Verdict = Object.freeze({ allow: false, space: 'closed', network: false, gitWrite: false });

const grant = (preview: Preview): Verdict => ({ allow: true, space: 'closed', network: preview.network, gitWrite: preview.gitWrite });

function questionText(preview: Preview): string {
  const target = makeVisible(preview.target), detail = makeVisible(preview.detail ?? '');
  return `\n  ${preview.verb}  ${target}${detail ? `  (${detail})` : ''}\n${makeVisible(preview.diff ?? '')}\n  [y] accept   [n] refuse${preview.turn ? '   [a] all edits of this turn' : ''} : `;
}

/** Asks the owner on the real terminal, one question at a time. Every unexpected answer refuses. */
export function createApprover(options: ApproverOptions): Approver {
  const open = options.openTerminal ?? openOwnerTerminal;
  let turn: string | undefined, last: Promise<unknown> = Promise.resolve();

  const question = async (preview: Preview, signal: AbortSignal): Promise<Verdict> => {
    if (signal.aborted) return REFUSED;
    const known = preview.turn !== undefined && preview.turn === turn;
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
      if (letter === 'a' && preview.turn) { turn = preview.turn; return grant(preview); }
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
      if (!options.canAsk) return REFUSED;
      const mine = last.then(() => question(preview, signal));
      last = mine.catch(() => undefined);
      return mine;
    },
  };
}
