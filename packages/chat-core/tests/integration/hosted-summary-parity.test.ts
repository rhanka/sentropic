import { expect, it, vi } from 'vitest';
import { compactContext, injectSummary, summaryTokens } from '../../src/context-budget.js';

const begin = '[CONTEXT_COMPACT_SUMMARY_BEGIN]', end = '[CONTEXT_COMPACT_SUMMARY_END]';
const serialize = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v);

// Frozen oracle from chat-service.ts before extraction (a00511647).
function hostedSystem(prompt: string, answer: string) {
  const start = prompt.indexOf(begin), stop = prompt.indexOf(end);
  const clean = start === -1 || stop < start ? prompt.trim()
    : (prompt.slice(0, start).trim() + '\n\n' + prompt.slice(stop + end.length).trim()).trim();
  if (!answer.trim()) return clean;
  return [clean, '', begin, 'Conversation context summary (auto-generated for context budget compaction):',
    answer.trim(), end].join('\n').trim();
}

it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 20])('matches hosted compaction for %i messages', async length => {
  const messages = Array.from({ length }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: i === 1 ? 'é'.repeat(32001) : i === 2 ? [{ type: 'text', text: 'notes' }] : 'line' + i,
  }));
  const summarize = vi.fn(async (_prompt: string) => '  key points  ');
  const result = await compactContext(messages, serialize, summarize);
  const keep = length > 8 ? 8 : Math.min(2, length);
  if (length <= keep) {
    expect(summarize).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    return;
  }
  const target = messages.slice(0, -keep);
  const input = target.map(({ role, content }, i) =>
    '#' + (i + 1) + ' ' + role.toUpperCase() + '\n' + serialize(content).slice(0, 32000)).join('\n\n');
  expect(summaryTokens).toBe(700);
  expect(summarize).toHaveBeenCalledExactlyOnceWith([
    'Summarize the conversation history for continuity.',
    '- Keep key user goals, constraints, and unresolved questions.',
    '- Keep factual tool outputs/evidence already established.',
    '- Keep language concise, neutral, and faithful.',
    '- Return plain markdown bullet points (max 12 bullets).',
    '', input,
  ].join('\n'));
  expect(result).toEqual({ summary: 'key points', summarizedCount: target.length, tail: messages.slice(-keep) });
});

it.each(['', ' keep ', 'before ' + begin + ' old ' + end + ' after', begin, end + begin])(
  'matches hosted marker replacement in "%s"', prompt => {
    for (const answer of ['  key points  ', '  '])
      expect(injectSummary(prompt, answer)).toBe(hostedSystem(prompt, answer));
  });
