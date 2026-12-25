import { record } from './bridge.js';
import type { Turn } from './turn.js';
import { checkActivity, checkNotice, empty, inventory, subagentWork, toolName } from './claude-policy.js';
import { checkAnswer, possibleHistory } from '../session/replay.js';

const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
type Event = Record<string, unknown>;
const missingInit = 'The program did not list its tools and model at startup.';

export function claudeEvents(turn: Turn, bridge: { admit(): void; revoke(): void }) {
  let started = false, ended = false, answer = '', partial = '', buffered = '';
  const ids = new Set<string>(), results = new Set<string>();
  function observe(model: unknown) {
    if (typeof model !== 'string' || !/^[\w.:-]{1,128}$/.test(model)) throw new Error('Missing or invalid reported model.');
    turn.receipt.observed = model;
    if (model !== turn.model.id) throw new Error(`Requested ${turn.model.id}, program reported ${model}.`);
  }
  // A token can span deltas. Hold assignments and key headers as well as the unfinished word.
  function write(text: string, flush = false) {
    buffered += text;
    let end = buffered.length;
    if (!flush) {
      if (possibleHistory(partial || buffered)) return;
      while (end && !/\s/.test(buffered[end - 1]!)) end--;
      const sensitive = buffered.search(/-----BEGIN|\b(?:api_secret|secret_key|private_key|auth_token|access_token|client_secret|db_password|database_password)\b/i);
      if (sensitive >= 0) end = Math.min(end, sensitive);
    }
    if (end > 0) { turn.fragment(buffered.slice(0, end)); buffered = buffered.slice(end); }
  }
  function assistant(message: Event) {
    checkActivity(message, observe);
    if (!Array.isArray(message.content)) throw new Error('Missing assistant content.');
    for (const block of message.content) {
      if (block.type !== 'tool_use') checkActivity(block, observe);
      if (block.type === 'text' && typeof block.text === 'string') {
        if (partial) checkAnswer(partial);
        checkAnswer(block.text);
        if (!partial) write(block.text);
        write('', true);
        answer = block.text;
        partial = '';
      }
      if (block.type === 'tool_use') {
        if (!turn.tools.some(tool => toolName(tool.name) === block.name)) throw new Error('Unexpected tool in the reply.');
        if (!block.id || typeof block.id !== 'string' || ids.has(block.id)) throw new Error('Repeated or missing tool call id.');
        ids.add(block.id);
      }
    }
  }
  function result(event: Event) {
    ended = true;
    bridge.revoke();
    const usage = record(event.usage) ? event.usage : {};
    const byModel = record(event.modelUsage) ? event.modelUsage : {};
    const detail = byModel[turn.model.id];
    const reported = record(detail) ? detail : {};
    const cost = event.total_cost_usd ?? reported.costUSD;
    turn.receipt.usage = {
      input: count(usage.input_tokens ?? reported.inputTokens), output: count(usage.output_tokens ?? reported.outputTokens),
      cacheRead: count(usage.cache_read_input_tokens ?? reported.cacheReadInputTokens),
      cacheWrite: count(usage.cache_creation_input_tokens ?? reported.cacheCreationInputTokens), rounds: count(event.num_turns),
      costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
    };
    if (subagentWork(event.subagent_stats)) throw new Error('The program reported work by another agent.');
    for (const model of Object.keys(byModel)) observe(model);
    if (!empty(event.permission_denials)) throw new Error('The program refused a tool request. Check its permission settings.');
    if (event.is_error || event.subtype !== 'success') throw new Error('The program could not finish the request. Check its login and allowance.');
    checkActivity(event, observe);
    const final = typeof event.result === 'string' ? event.result : partial || answer;
    if (partial) checkAnswer(partial);
    checkAnswer(final);
    if (!answer && !partial) write(final);
    write('', true);
    answer = final;
  }

  function read(value: unknown) {
    if (!record(value) || ended) throw new Error('Unexpected event from the program.');
    const { type, subtype } = value;
    if (typeof type !== 'string') throw new Error('The program sent an event without a type.');
    if (type === 'system' && subtype === 'init') {
      if (started) throw new Error('The program tried to start a second turn.');
      checkActivity(value, observe);
      if (value.model === undefined) throw new Error('The program did not identify its model.');
      inventory(value, turn);
      bridge.admit();
      started = true;
      return;
    }
    if (!started) {
      if (['assistant', 'user', 'stream_event', 'result'].includes(type)) throw new Error(missingInit);
      checkNotice(value, observe);
      turn.receipt.ignoredEvents++;
      return;
    }
    if (type === 'result') return result(value);
    checkActivity(value, observe);
    if (type === 'assistant') {
      if (!record(value.message)) throw new Error('The program sent an unreadable answer.');
      return assistant(value.message);
    }
    if (type === 'stream_event' && record(value.event)) {
      const { message, delta, content_block: block } = value.event;
      if (!['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop']
        .includes(String(value.event.type))) {
        checkNotice(value.event, observe);
        turn.receipt.ignoredEvents++;
        return;
      }
      checkActivity(value.event, observe);
      if (record(delta)) checkActivity(delta, observe);
      if (record(message)) checkActivity(message, observe);
      if (record(block)) {
        if (block.type !== 'tool_use') checkActivity(block, observe);
        else if (!turn.tools.some(tool => toolName(tool.name) === block.name)) throw new Error('Unexpected streaming tool.');
      }
      if (record(delta) && delta.type === 'text_delta' && typeof delta.text === 'string') {
        partial += delta.text;
        if (partial.length > 2 ** 20) throw new Error('The reply is too large.');
        write(delta.text);
      }
      return;
    }
    if (type === 'user' && record(value.message) && Array.isArray(value.message.content)) {
      checkActivity(value.message, observe);
      for (const block of value.message.content) {
        if (block.type === 'tool_result' && ids.has(block.tool_use_id) && !results.has(block.tool_use_id)) {
          results.add(block.tool_use_id);
          continue;
        }
        checkNotice(block, observe);
      }
      return;
    }
    if (type === 'rate_limit_event') return;
    checkNotice(value, observe);
    if (type !== 'system' || !['status', 'thinking_tokens'].includes(String(subtype))) turn.receipt.ignoredEvents++;
  }
  return {
    read,
    finish() {
      if (!started && turn.receipt.ignoredEvents) throw new Error(missingInit);
      if (!ended || !answer.trim()) throw new Error('The program stopped without a final answer.');
      return answer;
    },
  };
}
