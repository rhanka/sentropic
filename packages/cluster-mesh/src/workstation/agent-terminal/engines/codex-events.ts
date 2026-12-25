import { checkAnswer } from '../session/replay.js';
import { record, type toolQueue } from './bridge.js';
import { home } from './codex-box.js';
import { authStatus, checkNotice, client, inventory, native, threadStart, verifySettings, verifyThread } from './codex-policy.js';
import { count, observed, type Turn } from './turn.js';

type Fields = Record<string, unknown>;
const outside = 'Codex tried to act outside the stp tools.';

export function codexEvents(turn: Turn, tools: ReturnType<typeof toolQueue>, items: object[], send: (message: object) => void, end: () => void) {
  const calls = new Map<string, string>(), ids = new Set<unknown>();
  let threadId = '', announced = '', turnId = '', answer = '', completed = false, starting = false;
  let seq = 0, receive: ((result: Fields) => void) | undefined;

  // One client request at a time. Server requests have their own independent ids.
  function ask(method: string, params: object, next: (result: Fields) => void) {
    receive = next;
    send({ id: ++seq, method, params });
  }
  function start() {
    ask('initialize', client, result => {
      if (result.codexHome !== home) throw new Error('Codex did not use its private stp home.');
      send({ method: 'initialized' });
      ask('getAuthStatus', authStatus, status => {
        if (status.authMethod !== 'chatgpt' || status.authToken != null) throw new Error('Codex is not signed in for stp with ChatGPT.');
        ask('thread/start', threadStart(turn.model.id, turn.system, turn.tools), result => {
          threadId = verifyThread(turn, result);
          if (announced && announced !== threadId) throw new Error(outside);
          inspect(0);
        });
      });
    });
  }
  function inspect(index: number) {
    const entry = inventory[index];
    if (!entry) return items.length ? ask('thread/inject_items', { threadId, items }, begin) : begin();
    const params = entry.method === 'plugin/installed' ? {} : { threadId, ...(index === 0 && { limit: 500 }) };
    ask(entry.method, params, result => {
      if (!entry.check(result)) throw new Error(`Codex reported unexpected capabilities in ${entry.method}.`);
      inspect(index + 1);
    });
  }
  function begin() {
    starting = true;
    ask('turn/start', { threadId, environments: [], input: [{ type: 'text', text: turn.prompt, text_elements: [] }] },
      result => active(result.turn));
  }
  function active(value: unknown, done = false) {
    if (!starting || !record(value) || typeof value.id !== 'string' || !value.id || (turnId && value.id !== turnId)
      || value.error || value.status !== (done ? 'completed' : 'inProgress') || !Array.isArray(value.items))
      throw new Error('Codex reported an unexpected or unsuccessful turn.');
    if (!turnId) {
      if (done) throw new Error('Codex never started this turn.');
      turnId = value.id;
      tools.admit();
    }
    for (const item of value.items) inspectItem(item, done);
  }
  function inspectItem(item: unknown, done: boolean) {
    if (!record(item) || typeof item.type !== 'string') throw new Error('Unreadable Codex item.');
    if (item.type === 'dynamicToolCall') {
      if (item.namespace != null || !turn.tools.some(tool => 'stp_' + tool.name === item.tool)
        || (done && calls.get(String(item.id)) !== item.tool)) throw new Error(outside);
      return;
    }
    if (item.type === 'agentMessage') {
      if (item.memoryCitation || (Array.isArray(item.questions) && item.questions.length)) throw new Error(outside);
      if (done && (item.phase == null || item.phase === 'final_answer') && typeof item.text === 'string') answer = item.text;
      return;
    }
    if (!['userMessage', 'reasoning', 'plan'].includes(item.type)) throw new Error(outside);
  }
  function invoke(id: unknown, params: Fields) {
    const { callId, namespace, tool } = params;
    if (!turnId || completed || params.threadId !== threadId || params.turnId !== turnId || namespace != null
      || typeof tool !== 'string' || !tool.startsWith('stp_')) throw new Error(outside);
    if (typeof callId !== 'string' || !callId || calls.has(callId) || ids.has(id)) throw new Error('Repeated or missing Codex tool call id.');
    calls.set(callId, tool);
    ids.add(id);
    tools.call(tool.slice(4), params.arguments, result => send({ id, result: { success: result.status === 'ok',
      contentItems: [{ type: 'inputText', text: result.text }] } }));
  }
  function read(message: unknown) {
    if (!record(message)) throw new Error('Unreadable Codex message.');
    const { id, method, result } = message;
    if (method === undefined) {
      if (id !== seq || !receive || !record(result) || message.error) throw new Error('Codex rejected or lost a request from stp.');
      const next = receive;
      receive = undefined;
      return next(result);
    }
    if (typeof method !== 'string') throw new Error('Invalid Codex event.');
    const params = record(message.params) ? message.params : {};
    if (id != null) {
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw new Error('Invalid Codex request id.');
      if (method === 'item/tool/call') return invoke(id, params);
      send({ id, error: { code: -32601, message: 'Method not found' } });
      if (native.test(method)) throw new Error(outside);
      return;
    }
    if (native.test(method) || method === 'item/tool/call') throw new Error(outside);
    if (method === 'error') throw new Error('Codex reported a failure.');
    if (method === 'thread/started') {
      if (!record(params.thread) || typeof params.thread.id !== 'string' || params.thread.parentThreadId
        || ((threadId || announced) && params.thread.id !== (threadId || announced))) throw new Error(outside);
      announced = params.thread.id;
      checkNotice(params.thread, turn);
      return;
    }
    if (method === 'model/rerouted') return observed(turn, params.toModel);
    if (method === 'thread/settings/updated') return verifySettings(turn, record(params.threadSettings) ? params.threadSettings : {}, true);
    if (method === 'turn/started' || method === 'turn/completed') {
      if (completed || !threadId || params.threadId !== threadId) throw new Error('Unexpected Codex turn.');
      active(params.turn, method === 'turn/completed');
      if (method === 'turn/completed') {
        tools.revoke();
        completed = true;
        end();
      }
      return;
    }
    if (['item/started', 'item/completed', 'item/agentMessage/delta', 'thread/tokenUsage/updated'].includes(method)) {
      if (!turnId || params.threadId !== threadId || params.turnId !== turnId) throw new Error('Codex sent data for another turn.');
      if (method === 'thread/tokenUsage/updated') {
        const usage = record(params.tokenUsage) && params.tokenUsage.total;
        if (record(usage)) Object.assign(turn.receipt.usage, { input: count(usage.inputTokens), output: count(usage.outputTokens),
          cacheRead: count(usage.cachedInputTokens), cacheWrite: count(usage.cacheWriteInputTokens) });
        return;
      }
      if (completed) throw new Error('Codex sent an item after the turn.');
      // Use the complete message, so split secrets and copied tool history cannot leak through deltas.
      if (method !== 'item/agentMessage/delta') inspectItem(params.item, method === 'item/completed');
      return;
    }
    checkNotice(params, turn);
    turn.receipt.ignoredEvents++;
  }
  return {
    start, read,
    interrupt() {
      if (turnId && !completed) send({ id: ++seq, method: 'turn/interrupt', params: { threadId, turnId } });
    },
    finish() {
      if (!completed || receive || !answer.trim()) throw new Error('Codex stopped without a final answer.');
      checkAnswer(answer);
      turn.fragment(answer);
      return answer;
    },
  };
}
