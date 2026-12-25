import { randomUUID } from 'node:crypto';
import type { Hand, HandResult, ModelRow, Screen, Session, SessionMessage, Usage } from '../types.js';
import type { AgentMessage } from '../session/agent.js';
import { forAgent } from '../session/replay.js';
import { masked } from '../session/mask.js';

/** A program owns one generation loop. Only stp can run a hand or write the conversation. */
export interface Turn {
  model: ModelRow;
  scheduled?: boolean;
  prompt: string;
  system: string;
  history: readonly AgentMessage[];
  readonly linkedHistory: readonly AgentMessage[];
  signal: AbortSignal;
  timeoutMs: number;
  maxRounds: number;
  maxTokens: number;
  tools: readonly { name: string; description: string; inputSchema: object }[];
  invoke(name: string, input: object, signal: AbortSignal): Promise<HandResult>;
  fragment(text: string): void;
  receipt: { observed: string | null; usage: Usage; ignoredEvents: number };
}

export type Engine = (turn: Turn) => Promise<string>;

type Installation = { state: 'ready'; note: string; run: Engine } | { state: 'login' | 'down'; note: string };

export interface Program {
  provider: string;
  owns(id: string): boolean;
  rows: readonly Pick<ModelRow, 'id' | 'contextWindow' | 'maxOutput'>[];
  installed(env: NodeJS.ProcessEnv, folder: string): Installation | undefined;
}

export const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;

export function observed(turn: Turn, model: unknown) {
  if (typeof model !== 'string' || !/^[\w.:-]{1,128}$/.test(model)) throw new Error('Missing or invalid reported model.');
  turn.receipt.observed = model;
  if (model !== turn.model.id) throw new Error(`Requested ${turn.model.id}, program reported ${model}.`);
}

/** Text programs receive past-tense history. Structured replay gets fresh linked ids, never signatures. */
export function prepareTurn(options: {
  scheduled?: boolean;
  model: ModelRow; session: Pick<Session, 'append'>; screen: Screen; hands: readonly Hand[]; history: readonly SessionMessage[];
  prompt: string; system: string; signal: AbortSignal; timeoutMs: number; maxRounds: number; maxTokens: number;
  execute(hand: Hand, args: object, id: string, signal: AbortSignal): Promise<HandResult>;
}) {
  const { session, screen, hands, execute, history, ...request } = options;
  const receipt: Turn['receipt'] = { observed: null, ignoredEvents: 0, usage: {
    input: null, output: null, cacheRead: null, cacheWrite: null, costUsd: null, rounds: null,
  } };
  let pending = '', answered = false;
  const turn: Turn = {
    ...request, receipt, get history() { return forAgent(history, true); },
    get linkedHistory() { return forAgent(history, false, new Set()); },
    tools: hands.map(({ name, description, schema }) => ({ name, description, inputSchema: schema })),
    fragment(text) {
      pending += text;
      if (screen.fragment) screen.fragment(masked(text));
      else screen.line('assistant', masked(text));
    },
    async invoke(name, input, signal) {
      signal.throwIfAborted();
      const hand = hands.find(tool => tool.name === name);
      if (!hand || !receipt.observed) throw new Error('Unrecognized tool or unverified program.');
      const id = randomUUID();
      await session.append({ type: 'reply', model: receipt.observed, content: [
        ...(pending ? [{ type: 'text' as const, text: masked(pending) }] : []),
        { type: 'tool_use', id, name, input },
      ] });
      pending = '';
      return execute(hand, input, id, signal);
    },
  };

  async function run(program: Engine | undefined, gateway: Engine): Promise<string> {
    if (!program) return gateway(turn);
    try {
      const answer = masked(await program(turn));
      turn.signal.throwIfAborted();
      if (!receipt.observed) throw new Error('The program did not report its model.');
      await session.append({ type: 'reply', model: receipt.observed, content: [{ type: 'text', text: answer }] });
      screen.line('notice', `Answered by ${receipt.observed}.`);
      answered = true;
      return answer;
    } catch (error) {
      if (turn.signal.aborted) throw error;
      const cause = error instanceof Error ? error.message : 'The program stopped unexpectedly.';
      throw new Error(cause.replace(/[\r\n]+/g, ' ') + ' Use /model to choose another model.', { cause: error });
    } finally {
      await session.append({ type: 'usage', requested: turn.model.id, ...receipt });
      const { input, output, cacheRead, cacheWrite, costUsd, rounds } = receipt.usage;
      if (answered || Object.values(receipt.usage).some(value => value !== null)) {
        const usd = costUsd === null ? 'unknown' : Number(costUsd.toFixed(4));
        screen.line('notice', `Usage: input ${input ?? 'unknown'}, output ${output ?? 'unknown'}, cache read ${cacheRead ?? 'unknown'}, `
          + `cache write ${cacheWrite ?? 'unknown'}, USD ${usd}, rounds ${rounds ?? 'unknown'}.`);
      }
    }
  }
  return run;
}
