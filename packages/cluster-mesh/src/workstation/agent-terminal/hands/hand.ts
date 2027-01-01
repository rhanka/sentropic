// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { Confirm, Hand, HandResult, Preview, Verdict } from '../types.js';
import { Refusal, explain } from './folder.js';
import { byteLength, clip, headBytes, makeVisible, maskText } from './text.js';

export const RESULT_BYTES = 64 * 1024;

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export type Args = Readonly<Record<string, unknown>>;
type Asked = Pick<Preview, 'target'> & Partial<Pick<Preview, 'detail' | 'diff' | 'asks' | 'space' | 'network' | 'gitWrite'>>;

export interface HandParts {
  readonly name: string; readonly verb: string; readonly description: string;
  readonly properties: Readonly<Record<string, object>>; readonly required: readonly string[];
  readonly asks: Preview['asks'];
  readonly resultBytes?: number;
  preview(args: Args): Promise<Asked> | Asked;
  run(args: Args, verdict: Verdict, signal: AbortSignal, confirm?: Confirm): Promise<HandResult>;
}

export const result = (status: HandResult['status'], text: string, max = RESULT_BYTES): HandResult => {
  const cut = clip(makeVisible(maskText(text)), max);
  return { status, ...cut };
};

/** Refuses a wrong type, a missing or an unknown argument, so that nothing the model asks for is dropped in silence. */
export function checkArgs(parts: Pick<HandParts, 'properties' | 'required'>, args: unknown): Args {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Refusal('the arguments must be an object');
  const given = args as Args;
  for (const name of parts.required) if (given[name] === undefined) throw new Refusal(`argument ${name} is missing`);
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(parts.properties, name)) throw new Refusal(`unknown argument ${makeVisible(name.slice(0, 40))}`);
    const rule = parts.properties[name] as { type: string; enum?: unknown[]; minimum?: number; maximum?: number };
    const type = Array.isArray(value) ? 'array' : Number.isSafeInteger(value) ? 'integer' : typeof value;
    if (type !== rule.type) throw new Refusal(`argument ${name} must be of type ${rule.type}`);
    if (rule.type === 'array' && !(value as unknown[]).every((v) => typeof v === 'string')) throw new Refusal(`argument ${name} must hold texts`);
    if (rule.enum && !rule.enum.includes(value)) throw new Refusal(`argument ${name} must be one of ${rule.enum.join(', ')}`);
    if (typeof value === 'number' && (value < (rule.minimum ?? value) || value > (rule.maximum ?? value))) {
      throw new Refusal(`argument ${name} must be between ${rule.minimum} and ${rule.maximum}`);
    }
  }
  return structuredClone(given);
}

/** Turns the parts into a hand that never throws, runs nothing that was not allowed and respects its size. */
export function defineHand(parts: HandParts): Hand {
  const resultBytes = parts.resultBytes ?? RESULT_BYTES;
  const base = { hand: parts.name, verb: parts.verb, asks: parts.asks, space: 'closed' as const, network: false, gitWrite: false };
  return {
    name: parts.name, description: parts.description, resultBytes,
    schema: { type: 'object', properties: parts.properties, required: parts.required, additionalProperties: false },
    async preview(args) {
      try { return { ...base, ...await parts.preview(checkArgs(parts, args)) }; }
      catch (error) {
        const asked = (args ?? {}) as Args, target = asked['path'] ?? asked['command'] ?? asked['text'] ?? '';
        return { ...base, target: typeof target === 'string' ? headBytes(makeVisible(maskText(target)), 200) : '', refusal: makeVisible(maskText(explain(error))) };
      }
    },
    async run(args, verdict, signal, confirm) {
      if (verdict.allow !== true) return result('error', 'Refused by the owner. Nothing was done.', resultBytes);
      if (signal.aborted) return result('interrupted', 'Stopped before the start. Nothing was done.', resultBytes);
      try {
        const done = await parts.run(checkArgs(parts, args), verdict, signal, confirm);
        return byteLength(done.text) <= resultBytes ? done : { ...done, ...clip(done.text, resultBytes), truncated: true };
      } catch (error) {
        return signal.aborted ? result('interrupted', 'Stopped.', resultBytes) : result('error', explain(error), resultBytes);
      }
    },
  };
}

const canonical = (value: unknown): string => JSON.stringify(value, (_, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

/**
 * Ties what runs to what was shown. The preview leaves its plan here; the run takes it once, with the same arguments.
 * A call with other arguments, or a second run of the same preview, finds nothing.
 */
export class ShownPlans<T> {
  readonly #plans = new Map<string, T>();
  show(args: Args, plan: T): T {
    const key = canonical(args);
    this.#plans.delete(key);
    this.#plans.set(key, plan);
    if (this.#plans.size > 32) this.#plans.delete(this.#plans.keys().next().value!);
    return plan;
  }
  take(args: Args): T {
    const key = canonical(args), plan = this.#plans.get(key);
    if (plan === undefined) throw new Refusal('this exact call was not shown to the owner: nothing was done');
    this.#plans.delete(key);
    return plan;
  }
}
