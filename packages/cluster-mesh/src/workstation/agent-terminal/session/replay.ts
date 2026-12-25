import { randomBytes } from 'node:crypto';
import type { SessionMessage } from '../types.js';
import type { AgentBlock, AgentMessage } from './agent.js';

// Hold only a possible copy of a history entry while a native answer streams.
const prefixes = ['[call', '[result', 'earlier, stp '];
export function possibleHistory(text: string) {
  const start = text.trimStart().slice(0, 16).toLowerCase();
  return prefixes.some(prefix => start.startsWith(prefix) || prefix.startsWith(start));
}

function copied(text: string) {
  const value = text.trim();
  if (/^\[(?:call|result)\s+[\s\S]*\]$/i.test(value)) return true;
  return value.split('\n').every(line =>
    /^Earlier, stp (?:used ".+" with inputs \{.*\}|recorded (?:an error|a result)(?: \(truncated\))? ".*"|skipped an unfinished .+)\.$/.test(line));
}

export function checkAnswer(text: string) {
  if (copied(text)) throw new Error('The model copied tool history as text. Ask it to use the tool directly.');
}

/** Keep the number and order of messages for chat-core checkpoints. Across a switch only
 * completed pairs get new, linked ids. The native text input receives past-tense prose. */
export function forAgent(history: readonly SessionMessage[], plain: boolean, foreign?: Set<string>): AgentMessage[] {
  const ids = new Map<string, string>();
  return history.map(({ role, content }, index) => {
    if (typeof content === 'string') return { role, content };
    const blocks = content.filter((block): block is AgentBlock => block.type !== 'thinking');
    const next = history[index + 1]?.content;
    const finished = new Set(Array.isArray(next) ? next.flatMap(block =>
      block.type === 'tool_result' && !block.unfinished ? [block.tool_use_id] : []) : []);
    const wire = blocks.flatMap((block): AgentBlock[] => {
      if (block.type === 'text') return [block];
      if (plain) return [];
      if (block.type === 'tool_use') {
        if (!foreign) return [block];
        if (!finished.has(block.id)) return [];
        // Nine alphanumeric characters also fit gateways with strict tool id formats.
        let id: string;
        do { id = randomBytes(5).toString('hex').slice(0, 9); } while (foreign.has(id));
        foreign.add(id);
        ids.set(block.id, id);
        return [{ ...block, id }];
      }
      const id = foreign ? ids.get(block.tool_use_id) : block.tool_use_id;
      if (!id || (foreign && block.unfinished)) return [];
      return [{ type: 'tool_result', tool_use_id: id, content: block.content, is_error: block.is_error }];
    });
    if (wire.some(block => block.type !== 'text')) return { role, content: wire };
    return { role, content: blocks.map(block => {
      if (block.type === 'text') return copied(block.text) ? 'An earlier reply copied tool history.' : block.text;
      if (block.type === 'tool_use') return finished.has(block.id)
        ? `Earlier, stp used ${JSON.stringify(block.name)} with inputs ${JSON.stringify(block.input)}.`
        : 'Earlier, stp skipped an unfinished request.';
      if (block.unfinished) return 'Earlier, stp skipped an unfinished result. Check for possible effects.';
      return `Earlier, stp recorded ${block.is_error ? 'an error' : 'a result'}${block.truncated ? ' (truncated)' : ''} ${JSON.stringify(block.content)}.`;
    }).join('\n') };
  });
}
