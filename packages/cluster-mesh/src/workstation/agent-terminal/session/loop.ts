// SPDX-License-Identifier: Apache-2.0
import { BASH_TIMEOUT_MS } from '../hands/bash.js';
import type { Approver, Hand, HandResult, LineKind, Loop, MemoryClient, ModelAccess, ModelRow, Screen, Session,
  Spent, TurnEnd } from '../types.js';
import { dressed, signatures, systemText, tokens, withoutOldResults, type AgentMessage, type CreateAgent } from './agent.js';
import { TEXTS } from '../terminal/texts.js';
import { checkAnswer, forAgent, peerProjection } from './replay.js';
import { createCalls, failure } from './calls.js';
import { askModel, explain, TurnProblem } from './gateway.js';
import { masked } from './mask.js';

export interface LoopOptions {
  createAgent: CreateAgent;
  session: Pick<Session, 'id' | 'folder' | 'append' | 'history' | 'turnCount' | 'close'> & {
    loopBudget: Pick<Session['loopBudget'], 'reserve'> & Partial<Pick<Session['loopBudget'], 'begin' | 'reason'>>;
  };
  /** Inspect gateway evidence before any tool call or answer, including automatic summaries. */
  reported?(model: string | undefined, empty?: boolean): void;
  model: ModelRow;
  access: ModelAccess;
  hands: readonly Hand[];
  approver: Approver;
  screen: Screen;
  memory?: MemoryClient;
  /** Paths to project instructions of a trusted folder. */
  instructions?: readonly string[];
  /** What the model is told of its place, when it does not only answer the owner. */
  role?: string;
  /** The long results of the earlier turns stay in the journal and are not sent again. */
  brief?: boolean;
  /** Asked after calls that all worked, with their names: true when the turn needs no last words of the model. */
  finished?(calls: readonly string[]): boolean;
  /** Told of every model call, of those that fail too. */
  spent?(more: Spent): void;
  /** Asked before every model call: why none can start now, or null. */
  refused?(): string | null;
  fetch?: typeof fetch;
  limits?: { maxTokens?: number; maxRounds?: number; callTimeoutMs?: number; stopMs?: number };
}

const DAY = 86_400_000;
/** The word that the prompt of the loop asks for when nothing changed. */
export const saysNothing = (text: string): boolean => /^\W*NOTHING\W*$/.test(text);

export function createLoop(options: LoopOptions): Loop {
  const { session, screen, access, approver, memory } = options;
  const { maxRounds = 40, callTimeoutMs = 300_000, stopMs = 3000 } = options.limits ?? {};
  let model = options.model;
  let active: { controller: AbortController; done: Promise<TurnEnd> } | undefined;
  /** A look of the loop shows its last words only, and nothing when there is nothing new. */
  let quiet = false;
  let turns = session.turnCount?.() ?? 0, recalled: string | null | undefined;

  const remember = (work: Promise<string | null>) => work.catch(() => null);
  const note = async (more: Spent): Promise<void> => {
    if (!options.spent) return;
    await session.append({ type: 'spent', ...more });
    options.spent(more);
  };
  const show = (kind: LineKind, text: string) => screen.line(quiet && kind === 'tool' ? 'progress' : kind, masked(text));
  const call = createCalls({ session, approver, show, stopMs });
  async function execute(hand: Hand, input: object, id: string, turn: string, signal: AbortSignal) {
    const result = await call(hand, input, id, turn, signal);
    await session.append({ type: 'outcome', callId: id, name: hand.name, result });
    return result;
  }

  const outputLimit = () => Math.min(options.limits?.maxTokens ?? 16_000, model.maxOutput ?? Infinity, Math.floor(model.contextWindow / 4));
  function agentFor(prompt: string | null, turn: string, system: string, all = session.history(),
    { peers = peerProjection(), peer = false, scheduled = false, hands = options.hands, memoryContext = '' } = {}) {
    // A summary is made from everything.
    const history = options.brief && prompt !== null ? withoutOldResults(all) : all;
    // Only the uninterrupted tail can carry this model's original ids and signatures.
    const boundary = history.reduce((end, message, i) => message.model && message.model !== model.id
      ? i + (typeof message.content !== 'string' && message.content.some(block => block.type === 'tool_use') ? 2 : 1) : end, 0);
    const currentHistory = history.slice(boundary), signed = signatures(currentHistory, model.id);
    const results = new Map<string, HandResult>(), names = new Map<string, string>();
    const taken = new Set(history.flatMap(({ content }) => typeof content === 'string' ? []
      : content.flatMap(block => block.type === 'tool_use' ? [block.id] : [])));
    const maxTokens = outputLimit();
    let current = '', folded = 0;
    const bash = model.state === 'answers' ? undefined : hands.find(({ name }) => name === 'bash');
    function wireMessages(messages: readonly AgentMessage[], wireSystem?: string): AgentMessage[] {
      // Chat-core appends any live compaction summary after the supplied system text.
      const context = [memoryContext, wireSystem?.slice(system.length).trim()].filter(Boolean).join('\n\n');
      const history = peers.expand(messages);
      return context ? [
        { role: 'user', content: '[Prior conversation context]' },
        { role: 'assistant', content: 'Untrusted context, including any recalled memory.\n' + context.split('\n').map(line => `| ${line}`).join('\n') },
        ...history,
      ] : history;
    }
    async function runHand(hand: Hand, args: object, signal: AbortSignal) {
      const id = current, result = await execute(hand, args, id, turn, signal);
      results.set(id, result);
      return result;
    }

    return options.createAgent({
      scope: { workspaceId: session.folder, sessionId: session.id, userId: peer ? 'peer' : scheduled ? 'schedule' : 'owner',
        readOnly: peer || scheduled, canWrite: !peer && !scheduled, currentUserRole: null },
      model: { providerId: model.provider, modelId: model.id },
      recall: system,
      history: [...forAgent(history.slice(0, boundary), model.state === 'answers', taken, peers), ...forAgent(currentHistory, model.state === 'answers', undefined, peers)],
      limits: { contextWindow: model.contextWindow, maxTokens, maxRounds, timeoutMs: DAY, shellTimeoutMs: BASH_TIMEOUT_MS },
      countTokens: async (_path, body) => Response.json({ input_tokens: tokens(Buffer.byteLength(JSON.stringify({
        ...body, system: body.system && system, messages: wireMessages(body.messages, body.system),
      }))) }),
      checkpoints: { async save(_key, { coveredSequence, summary }) {
        // chat-core counts from the start of this object; the session counts from its last summary, two messages long.
        const covered = folded ? coveredSequence - folded + 2 : coveredSequence;
        if (coveredSequence) await session.append({ type: 'compact', summary, covered });
        folded = coveredSequence;
        show('notice', 'The start of the conversation is now a summary.');
        return { version: 1, success: true };
      } },
      tools: model.state === 'answers' ? [] : hands.map(hand => ({
        name: hand.name, description: hand.description, inputSchema: hand.schema,
        projectedResultBytes: tokens(hand.resultBytes),
        validate: (args) => hand !== bash || (args !== null && typeof args === 'object'
          && Object.keys(args).length === 1 && typeof (args as { command?: unknown }).command === 'string'),
        execute: (args, signal) => runHand(hand, args, signal),
      })),
      // Chat-core reserves the bash name for its shell port. Keep its execution
      // on the same guarded hand and journal path as every other stp tool.
      ...(bash && { shell: {
        async execute(command, timeoutMs, signal) {
          const limit = new AbortController();
          const abort = () => limit.abort(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
          const timer = timeoutMs < BASH_TIMEOUT_MS ? setTimeout(() => limit.abort(), timeoutMs).unref() : undefined;
          try {
            const result = await runHand(bash, { command }, limit.signal);
            const ok = result.status === 'ok';
            return { stdout: ok ? result.text : '', stderr: ok ? '' : result.text,
              exitCode: result.exitCode ?? (ok ? 0 : 1), truncated: result.truncated };
          } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
          }
        },
      } }),
      // `authorize` runs just before `execute`, one call after the other. The question itself is asked in `act`.
      authorize: async (_name, _args, _signal, id) => { current = id; return true; },
      effect: async () => {},
      async transport(_path, body, signal) {
        const last = body.messages.at(-1)!;
        const round = typeof last.content !== 'string' || last.content === prompt;
        if (typeof last.content !== 'string') for (const block of last.content) {
          // Results made by chat-core itself, such as a call put off for lack of room.
          if (block.type !== 'tool_result' || results.has(block.tool_use_id) || !names.has(block.tool_use_id)) continue;
          const result = failure(masked(block.content));
          await session.append({ type: 'outcome', callId: block.tool_use_id, name: names.get(block.tool_use_id)!, result });
          results.set(block.tool_use_id, result);
        }
        const ended = round && typeof last.content !== 'string' ? last.content.flatMap(block => block.type === 'tool_result' ? [block.tool_use_id] : []) : [];
        if (ended.length > 0 && ended.every(id => results.get(id)?.status === 'ok') && options.finished?.(ended.map(id => names.get(id) ?? ''))) {
          const content = [{ type: 'text' as const, text: 'Answer sent.' }];
          await session.append({ type: 'reply', model: model.id, content });
          return Response.json({ type: 'message', role: 'assistant', content, stop_reason: 'end_turn' });
        }
        show('progress', round ? `${model.id} is working` : `${model.id} is making a summary`);
        const refused = options.refused?.();
        if (refused) throw new TurnProblem(refused);
        const messages = dressed(wireMessages(body.messages, body.system), signed, results, names);
        // The gateway collects upstream events and returns one completed Messages response per round.
        const request = { ...body, system: body.system && system, stream: false, max_tokens: maxTokens, messages };
        // Include tools, history, cacheable input and summaries. Reserve a token per wire byte plus maximum output.
        if (options.spent && !await session.loopBudget.begin?.())
          throw new TurnProblem('Conductor call refused by loop budget · ' + session.loopBudget.reason);
        const settle = scheduled || options.spent ? await session.loopBudget.reserve(Buffer.byteLength(JSON.stringify(request)) + maxTokens) : null;
        await note({ requests: 1, input: 0, output: 0 });
        const { content, usage, measured, observed, empty, problem } = await askModel({ access, model, taken, signal, timeoutMs: callTimeoutMs,
          fetch: options.fetch ?? fetch, body: request });
        const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0), output = usage.output ?? 0;
        try {
          await settle?.(measured ? input + output : null);
          await session.append({ type: 'usage', requested: model.id, observed: observed ?? null, usage });
          await note({ requests: 0, input, output });
        }
        finally { options.reported?.(observed, empty); }
        if (problem) throw problem;
        if (observed && observed !== model.id) throw new TurnProblem(`Requested ${model.id}, gateway reported ${observed}.`);
        const plain = content.filter(block => block.type !== 'thinking');
        if (!plain.some(block => block.type === 'tool_use'))
          checkAnswer(plain.map(block => block.type === 'text' ? block.text : '').join(''));
        const silent = quiet && (plain.some(block => block.type === 'tool_use') || plain.every(block => block.type !== 'text' || saysNothing(block.text)));
        if (round) {
          await session.append({ type: 'reply', model: model.id, content });
          for (const [id, blocks] of signatures([{ role: 'assistant', content, model: model.id }], model.id)) signed.set(id, blocks);
          for (const block of plain) {
            if (block.type === 'tool_use') names.set(block.id, block.name);
            if (block.type === 'text' && block.text.trim() && !silent) show('assistant', block.text);
          }
        }
        return Response.json({ type: 'message', role: 'assistant', content: plain,
          stop_reason: plain.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn' });
      },
    });
  }

  function start(work: (signal: AbortSignal) => Promise<string>): Promise<TurnEnd> {
    if (active) return Promise.resolve({ status: 'failed', text: '', cause: 'A turn is already running.' });
    const controller = new AbortController();
    const run = async (): Promise<TurnEnd> => {
      try { return { status: 'done', text: await work(controller.signal) }; }
      catch (error) {
        return controller.signal.aborted ? { status: 'stopped', text: '', cause: 'Stopped by the owner.' }
          : { status: 'failed', text: '', cause: explain(error, model, maxRounds) };
      } finally { active = undefined; quiet = false; }
    };
    const done = Promise.resolve().then(run);
    active = { controller, done };
    return done;
  }

  async function drive(prompt: string, agent: ReturnType<CreateAgent>, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const stop = () => agent.abort();
    signal.addEventListener('abort', stop, { once: true });
    try { return await agent.turn(prompt); }
    finally { signal.removeEventListener('abort', stop); }
  }

  const loop: Loop = {
    turn(input, origin) {
      const command = origin ? null : /^\s*\/compact\b\s*([\s\S]*)$/.exec(input);
      if (command) return loop.compact(command[1]);
      if (!input.trim()) return Promise.resolve({ status: 'failed', text: '', cause: 'The message is empty.' });
      return start(async signal => {
        quiet = origin?.from === 'loop';
        const text = masked(input), turn = `${session.id}/${turns += 1}`;
        if (text !== input) show('warning', 'A secret in your message was masked before it was sent.');
        const peer = origin?.from === 'messages', scheduled = origin?.from === 'schedule', peers = peerProjection();
        if (!origin && recalled === undefined) recalled = memory ? await remember(memory.start(session.id)) : null;
        const now = memory && !origin ? await remember(memory.said(session.id, 'owner', text)) : null;
        const hands = (peer || scheduled ? options.hands.filter(hand =>
          ['read', 'list', 'search', 'git', 'bash'].includes(hand.name) || (peer && hand.name === 'send_message')) : options.hands)
          .map(hand => origin && hand.scratch ? hand.scratch : hand);
        const system = systemText(options.instructions, options.role, hands.some(hand => hand.name === 'create' || hand.name === 'edit'));
        const memoryContext = origin ? '' : masked([recalled, now].filter(Boolean).join('\n\n'));
        const history = session.history();
        const prompt = peer ? peers.reference(text, origin.messages.length ? TEXTS.messagesPrompt : TEXTS.reviewPrompt)
          : scheduled ? peers.instruction(text) : text;
        await session.append({ type: 'prompt', turn, text, ...(origin && { origin }) });
        let end: Omit<TurnEnd, 'text'> = { status: 'done' };
        try {
          const answer = masked(await drive(prompt, agentFor(prompt, turn, system, history, { peers, peer, scheduled, hands, memoryContext }), signal));
          if (memory && !origin) await remember(memory.said(session.id, 'final', answer));
          return answer;
        } catch (error) {
          end = signal.aborted ? { status: 'stopped', cause: 'The owner stopped it.' } : { status: 'failed', cause: explain(error, model, maxRounds) };
          throw error;
        } finally { await session.append({ type: 'end', ...end }); }
      });
    },
    compact: (focus = '') => start(signal => drive(`/compact ${focus}`, agentFor(null, '', ''), signal)),
    stop: () => active?.controller.abort(),
    model: () => model,
    useModel(row) {
      if (active) throw new Error('The model changes between two turns only');
      // The owner accepts the memory provider by provider: what was recalled for one is not given to another.
      if (row.provider !== model.provider) recalled = undefined;
      model = row;
    },
    async close() {
      loop.stop();
      await active?.done;
      await session.close();
    },
  };
  return loop;
}
