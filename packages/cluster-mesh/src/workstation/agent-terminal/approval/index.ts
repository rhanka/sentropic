import type { Approver, Preview, Verdict } from '../types.js';
import { countHidden, makeVisible } from '../hands/text.js';
import { openOwnerTerminal, type OwnerTerminal } from './terminal.js';

export { ownerAbsent, parentsOf, presenceFacts, type PresenceFacts } from './presence.js';
export { openOwnerTerminal, type OwnerTerminal } from './terminal.js';

export interface ApproverOptions {
  /** False when nobody can answer: every edit and every command is refused. See `ownerAbsent`. */
  readonly canAsk: boolean;
  /** One terminal for one question. */
  readonly openTerminal?: () => OwnerTerminal;
}

/** Beyond, the start of a command can be above the screen. */
const MANY_LINES = 15;

const REFUSED: Verdict = Object.freeze({ allow: false, space: 'closed', network: false, gitWrite: false });

const grant = (preview: Preview): Verdict => ({ allow: true, space: preview.space, network: preview.network, gitWrite: preview.gitWrite });

/** Only a command that asks for nothing more than the closed space can be remembered. */
const canRemember = (preview: Preview): boolean =>
  preview.asks === 'command' && preview.space === 'closed' && !preview.network && !preview.gitWrite;

const quoted = (text: string): string => makeVisible(text).split('\n').map((line) => `  | ${line}`).join('\n');

/** The whole text that will run or be written. Nothing is shortened: what is not shown cannot be accepted. */
export function questionText(preview: Preview): string {
  const target = makeVisible(preview.target), [short = '', ...notes] = makeVisible(preview.detail ?? '').split('\n'), detail = short ? `  (${short})` : '';
  if (preview.asks === 'edit') {
    return `\n  ${preview.verb}  ${target}${detail}\n${makeVisible(preview.diff ?? '')}\n  [y] accept   [n] refuse${preview.turn ? '   [a] all edits of this turn' : ''} : `;
  }
  const hidden = countHidden(preview.target), lines = preview.target.split('\n').length;
  const warning = (hidden > 0 ? `\n  Warning: ${hidden} hidden characters, written <U+...>.` : '')
    + (lines > MANY_LINES ? `\n  Warning: ${lines} lines: read them from the top.` : '')
    + notes.map((note) => `\n  Warning: ${note}`).join('');
  const text = `${quoted(preview.target)}${warning}`;
  if (preview.space === 'outside') {
    return `\n  ${preview.verb}  OUTSIDE the closed space: network, Docker and every file of the owner${detail}\n${text}\n  type "outside" to accept, Enter to refuse : `;
  }
  const more = [preview.network ? 'NETWORK: the internet and the services that run on this machine (databases, gateway, agents)' : 'no network', ...(preview.gitWrite ? ['WRITES the git history'] : [])].join(', ');
  return `\n  ${preview.verb}  closed space, ${more}${detail}\n${text}\n  [y] once${canRemember(preview) ? '   [s] this exact command for the session' : ''}   [n] refuse : `;
}

/** Asks the owner on the real terminal, one question at a time. Every unexpected answer refuses. */
export function createApprover(options: ApproverOptions): Approver {
  const open = options.openTerminal ?? openOwnerTerminal;
  const commands = new Set<string>();
  let turn: string | undefined, last: Promise<unknown> = Promise.resolve();

  const question = async (preview: Preview, signal: AbortSignal): Promise<Verdict> => {
    if (signal.aborted) return REFUSED;
    const key = JSON.stringify([preview.hand, preview.target, preview.detail ?? '']);
    const known = preview.asks === 'edit' ? preview.turn !== undefined && preview.turn === turn : canRemember(preview) && commands.has(key);
    let terminal: OwnerTerminal | undefined;
    try {
      terminal = open();
      const text = questionText(preview);
      if (known) {
        await terminal.write(`${text.slice(0, text.lastIndexOf('\n'))}\n  accepted before: ${preview.asks === 'edit' ? 'all edits of this turn' : 'this exact command for the session'}\n`);
        return grant(preview);
      }
      const cut = text.lastIndexOf('\n') + 1;
      await terminal.write(text.slice(0, cut));
      await terminal.forget();
      await terminal.write(text.slice(cut));
      const answer = (await terminal.readLine(signal))?.trim();
      if (signal.aborted || answer === undefined) { await terminal.write('\n'); return REFUSED; }
      if (preview.space === 'outside') return answer === 'outside' ? grant(preview) : REFUSED;
      const letter = answer.toLowerCase();
      if (letter === 'y') return grant(preview);
      if (letter === 'a' && preview.asks === 'edit' && preview.turn) { turn = preview.turn; return grant(preview); }
      if (letter === 's' && canRemember(preview)) { commands.add(key); return grant(preview); }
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
