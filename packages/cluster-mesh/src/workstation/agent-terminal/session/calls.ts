import type { Approver, Hand, HandResult, LineKind, Session } from '../types.js';
import { masked } from './mask.js';

export const failure = (text: string, status: HandResult['status'] = 'error'): HandResult => ({ status, text, truncated: false });

function cut(result: HandResult, bytes: number): HandResult {
  const text = masked(result.text), size = Buffer.byteLength(text);
  if (size <= bytes) return { ...result, text };
  return { ...result, truncated: true, text: Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD+$/, '') };
}

/** What the owner sees of a command that ran: its first line, then the end of its output. The model can report it wrongly. */
const SHOWN_LINES = 12;
function seen(text: string): string {
  const [head = '', ...rest] = text.trimEnd().split('\n'), left = rest.length - SHOWN_LINES;
  return [head, ...(left > 0 ? [`... ${left} lines above`] : []), ...rest.slice(-SHOWN_LINES)].map(line => '  ' + line.slice(0, 400)).join('\n');
}

export interface CallHost {
  session: Pick<Session, 'append'>;
  approver: Approver;
  show(kind: LineKind, text: string): void;
  /** Time left to a call after a stop. */
  stopMs: number;
}

/** Runs the calls of the model on the hands. It never throws. */
export function createCalls({ session, approver, show, stopMs }: CallHost) {
  /** Preview, question, effect. Everything that can go wrong becomes a result. */
  async function act(hand: Hand, args: object, id: string, turn: string, signal: AbortSignal): Promise<HandResult> {
    const preview = { ...await hand.preview(args), turn };
    if (signal.aborted) return failure('Not done: the owner stopped the turn.', 'interrupted');
    const line = [preview.verb.padEnd(7), preview.target, preview.detail].filter(Boolean).join('  ');
    if (preview.refusal) {
      show('warning', `${line}  refused: ${preview.refusal}`);
      return failure(preview.refusal);
    }
    if (preview.asks === 'nothing') show('tool', line);
    const verdict = await approver.ask(preview, signal);
    if (signal.aborted) return failure('Not done: the owner stopped the turn.', 'interrupted');
    if (!verdict.allow) return failure('The owner refused this call. Do not look for another way to do it.');
    if (preview.asks !== 'nothing') await session.append({ type: 'intent', callId: id, name: hand.name });
    if (signal.aborted) return failure('Not done: the owner stopped the turn.', 'interrupted');
    const result = await hand.run(args, verdict, signal);
    if (preview.asks === 'command') show(result.status === 'ok' ? 'tool' : 'warning', seen(result.text));
    else if (result.status !== 'ok') show('warning', `${hand.name}: ${result.text.split('\n', 1)[0].slice(0, 200)}`);
    return result;
  }

  /** `act`, bounded: a call that ignores a stop does not hold the turn. */
  return async function call(hand: Hand, args: object, id: string, turn: string, signal: AbortSignal): Promise<HandResult> {
    let timer: NodeJS.Timeout | undefined, stopped!: () => void;
    const late = new Promise<HandResult>(resolve => {
      stopped = () => { timer = setTimeout(() =>
        resolve(failure('Interrupted, and still not finished: its effects are unknown.', 'interrupted')), stopMs); };
      signal.addEventListener('abort', stopped, { once: true });
      if (signal.aborted) stopped();
    });
    try {
      const work = act(hand, args, id, turn, signal).catch((error: Error) => failure(`${hand.name} failed: ${error.message}`));
      return cut(await Promise.race([work, late]), hand.resultBytes);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stopped);
    }
  };
}
