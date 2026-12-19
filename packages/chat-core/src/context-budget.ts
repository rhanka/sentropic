/**
 * BR14b Lot 21a — pure context-budget helpers.
 *
 * Extracted verbatim from `api/src/services/chat-service.ts`
 * (`runAssistantGeneration`). Pre-Lot 21a the closure
 * `writeContextBudgetStatus` (chat-service.ts line 3009-3037) captured
 * three mutable locals — `streamSeq`, `lastBudgetAnnouncedPct`, and
 * `options.assistantMessageId` — and emitted a single
 * `status:context_budget_update` stream event whenever the occupancy
 * percentage moved or the zone left the `normal` band. Lot 21a turns
 * the closure into a pure function that takes the captured cursors as
 * explicit inputs and returns the updated cursors as result fields:
 *
 *   - `lastBudgetAnnouncedPct` (in: previous announced pct, out: new
 *     announced pct) — the caller assigns the returned value back to
 *     its local counter so the next call short-circuits on identical
 *     occupancy + normal zone (verbatim pre-Lot 21a behaviour).
 *
 *   - The shared `streamSeq` cursor is now driven by the
 *     `StreamSequencer` port (Lot 20). The helper allocates a sequence
 *     via `streamSequencer.allocate(streamId)` and appends via
 *     `streamBuffer.append(...)`. The caller no longer mutates
 *     `streamSeq` around the helper; it re-syncs from
 *     `streamSequencer.peek(streamId) + 1` after the call — same
 *     pattern Lot 20 introduced around `evaluateReasoningEffort`.
 *
 * Behaviour preservation is the absolute contract — same short-circuit
 * (`snapshot.occupancyPct === lastBudgetAnnouncedPct && zone === 'normal'`
 * skips the append), same event payload shape, same allocation
 * semantics. Mirrors the Lot 19 `steer.ts` + Lot 14b `history.ts`
 * pure-helper extraction pattern so any future CLI/runtime consumer
 * can wire its own `StreamBuffer` + `StreamSequencer` adapters.
 *
 * `ContextBudgetZone` + `ContextBudgetSnapshot` move to this module
 * because they are the helper's input contract and downstream consumers
 * (the tool-loop slice migrating in Lot 21b) will read them as the
 * runtime boundary type.
 */
import type { StreamBuffer } from './stream-port.js';
import type { StreamSequencer } from './stream-sequencer-port.js';

/**
 * Context-budget occupancy zone. Mirrors the union previously declared
 * in `chat-service.ts` (`type ContextBudgetZone = 'normal' | 'soft' |
 * 'hard'`). Defaults match the hosted API.
 */
export type ContextBudgetZone = 'normal' | 'soft' | 'hard';

/**
 * Verbatim copy of `chat-service.ts` `type ContextBudgetSnapshot` (line
 * 315-320 pre-Lot 21a). The four fields are the snapshot consumed by
 * the runtime budget evaluator and projected through the
 * `status:context_budget_update` stream event.
 */
export type ContextBudgetSnapshot = {
  readonly estimatedTokens: number;
  readonly maxTokens: number;
  readonly occupancyPct: number;
  readonly zone: ContextBudgetZone;
};

/**
 * Phase tag carried in the `status:context_budget_update` event payload.
 * Mirrors the `phase` parameter of the chat-service closure pre-Lot 21a.
 * `pre_model` brackets reasoning passes; `pre_tool` brackets tool
 * dispatches.
 */
export type ContextBudgetPhase = 'pre_model' | 'pre_tool';

/**
 * Input contract for `writeContextBudgetStatus`. Pre-Lot 21a these
 * fields lived as closure captures in `runAssistantGeneration`. The
 * pure helper surfaces them as explicit fields.
 *
 *   - `streamBuffer` / `streamSequencer` — append + allocation ports
 *     (the postgres adapters in chat-service, the in-memory adapters
 *     in chat-core tests).
 *   - `streamId` — chat-service uses `options.assistantMessageId` as
 *     both the stream id and the message id.
 *   - `phase` / `snapshot` / `extras` — the public arguments the
 *     closure exposed.
 *   - `lastBudgetAnnouncedPct` — the captured cursor pre-Lot 21a;
 *     drives the short-circuit and is returned advanced when the
 *     helper appended an event.
 */
export type WriteContextBudgetStatusInput = {
  readonly streamBuffer: StreamBuffer;
  readonly streamSequencer: StreamSequencer;
  readonly streamId: string;
  readonly phase: ContextBudgetPhase;
  readonly snapshot: ContextBudgetSnapshot;
  readonly lastBudgetAnnouncedPct: number;
  readonly extras?: Record<string, unknown>;
};

/**
 * Pure result of `writeContextBudgetStatus`. `appended` is `true` when
 * the helper actually emitted a stream event (i.e. the short-circuit
 * did not fire), `false` when the snapshot was the same occupancy +
 * still in the `normal` zone. `lastBudgetAnnouncedPct` is the cursor
 * the caller should assign back: advanced to `snapshot.occupancyPct`
 * when `appended === true`, unchanged otherwise.
 */
export type WriteContextBudgetStatusResult = {
  readonly appended: boolean;
  readonly lastBudgetAnnouncedPct: number;
};

/**
 * Emit a `status:context_budget_update` stream event when the budget
 * snapshot crosses the short-circuit guard. Verbatim port of the
 * `writeContextBudgetStatus` closure at `chat-service.ts` line
 * 3009-3037 (pre-Lot 21a). The closure body was:
 *
 *   if (snapshot.occupancyPct === lastBudgetAnnouncedPct &&
 *       snapshot.zone === 'normal') return;
 *   await writeStreamEvent(streamId, 'status', {
 *     state: 'context_budget_update', phase, occupancy_pct, ...
 *   }, streamSeq, streamId);
 *   streamSeq += 1;
 *   lastBudgetAnnouncedPct = snapshot.occupancyPct;
 *
 * Lot 21a turns the closure mutations into return values: the caller
 * assigns `result.lastBudgetAnnouncedPct` back to its local counter
 * and re-syncs `streamSeq` from `streamSequencer.peek(streamId) + 1`
 * after the call.
 */
export const writeContextBudgetStatus = async (
  input: WriteContextBudgetStatusInput,
): Promise<WriteContextBudgetStatusResult> => {
  const { snapshot, lastBudgetAnnouncedPct } = input;
  if (
    snapshot.occupancyPct === lastBudgetAnnouncedPct &&
    snapshot.zone === 'normal'
  ) {
    return { appended: false, lastBudgetAnnouncedPct };
  }
  const sequence = await input.streamSequencer.allocate(input.streamId);
  await input.streamBuffer.append(
    input.streamId,
    'status',
    {
      state: 'context_budget_update',
      phase: input.phase,
      occupancy_pct: snapshot.occupancyPct,
      estimated_tokens: snapshot.estimatedTokens,
      max_tokens: snapshot.maxTokens,
      zone: snapshot.zone,
      ...(input.extras ?? {}),
    },
    sequence,
    input.streamId,
  );
  return {
    appended: true,
    lastBudgetAnnouncedPct: snapshot.occupancyPct,
  };
};

export const estimateTokenCountFromChars = (chars: number) => Math.max(1, Math.ceil(chars / 4));
export const resolveBudgetZone = (pct: number, soft = 85, hard = 92): ContextBudgetZone =>
  pct >= hard ? 'hard' : pct >= soft ? 'soft' : 'normal';

export function budgetSnapshot(estimatedTokens: number, maxTokens: number, soft = 85, hard = 92) {
  const occupancyPct = Math.min(100, Math.max(0, Math.round(estimatedTokens / maxTokens * 100)));
  return { estimatedTokens, maxTokens, occupancyPct, zone: resolveBudgetZone(occupancyPct, soft, hard) };
}

export function estimateHostedBudget(input: {
  messages: readonly { role: string; content: unknown }[]; tools?: unknown; rawInput?: unknown[] | null;
}, maxTokens: number, serialize: (value: unknown) => string): ContextBudgetSnapshot {
  const messages = input.messages.reduce((n, m) => n + `${m.role}:${serialize(m.content)}`.length, 0);
  const tools = input.tools ? serialize(input.tools).length : 0;
  const raw = Array.isArray(input.rawInput)
    ? input.rawInput.reduce<number>((n, item) => n + serialize(item).length, 0) : 0;
  return budgetSnapshot(estimateTokenCountFromChars(messages + tools + raw), maxTokens);
}

export const summaryTokens = 700;
const retainedTail = (length: number) => length > 8 ? 8 : Math.min(2, length);

export function injectSummary(prompt: string, summary: string) {
  const begin = '[CONTEXT_COMPACT_SUMMARY_BEGIN]', end = '[CONTEXT_COMPACT_SUMMARY_END]';
  const i = prompt.indexOf(begin), j = prompt.indexOf(end);
  const clean = i < 0 || j < i ? prompt.trim()
    : [prompt.slice(0, i).trim(), prompt.slice(j + end.length).trim()].join('\n\n').trim();
  return summary.trim() ? [clean, '', begin,
    'Conversation context summary (auto-generated for context budget compaction):',
    summary.trim(), end].join('\n').trim() : clean;
}

function summaryPrompt(messages: readonly { role: string; content: unknown }[],
  serialize: (value: unknown) => string, instructions = '') {
  const input = messages.map(({ role, content }, i) =>
    `#${i + 1} ${String(role || 'unknown').toUpperCase()}\n${serialize(content).slice(0, 32000)}`).join('\n\n');
  return [
    'Summarize the conversation history for continuity.',
    '- Keep key user goals, constraints, and unresolved questions.',
    '- Keep factual tool outputs/evidence already established.',
    '- Keep language concise, neutral, and faithful.',
    '- Return plain markdown bullet points (max 12 bullets).',
    instructions, input,
  ].join('\n');
}

export async function compactContext<T extends { role: string; content: unknown }>(
  messages: readonly T[], serialize: (value: unknown) => string, summarize: (prompt: string) => Promise<string>,
  cut = messages.length - retainedTail(messages.length), instructions = '',
) {
  if (cut <= 0) return;
  const prompt = summaryPrompt(messages.slice(0, cut), serialize, instructions);
  return { summary: (await summarize(prompt)).trim(), tail: messages.slice(cut), summarizedCount: cut };
}
