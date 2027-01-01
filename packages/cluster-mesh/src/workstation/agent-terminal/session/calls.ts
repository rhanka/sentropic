// SPDX-License-Identifier: Apache-2.0
import type { Approver, Confirm, Hand, HandResult, LineKind, Session } from '../types.js';
import { masked } from './mask.js';

export const failure = (text: string, status: HandResult['status'] = 'error'): HandResult => ({ status, text, truncated: false });

function cut(result: HandResult, bytes: number): HandResult {
  const text = masked(result.text), size = Buffer.byteLength(text);
  if (size <= bytes) return { ...result, text };
  return { ...result, truncated: true, text: Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD+$/, '') };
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
    if (preview.asks !== 'nothing') {
      show('tool', line);
      await session.append({ type: 'intent', callId: id, name: hand.name });
    }
    if (signal.aborted) return failure('Not done: the owner stopped the turn.', 'interrupted');
    let asked = false;
    const confirm: Confirm = async (change, limit) => {
      if (asked) return false;
      asked = true;
      const proposal = { ...preview, ...change, asks: 'command' as const };
      if (!(await approver.ask(proposal, limit)).allow || limit.aborted) return false;
      show('tool', `${proposal.verb.padEnd(7)}  ${proposal.target}  ${proposal.detail}`);
      await session.append({ type: 'intent', callId: id, name: hand.name });
      return !limit.aborted;
    };
    const result = await hand.run(args, verdict, signal, confirm);
    if (result.status !== 'ok') show('warning', `${hand.name}: ${result.text.split('\n', 1)[0].slice(0, 200)}`);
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
