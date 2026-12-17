import { runAssistantRounds } from './assistant-rounds.js';
import { ChatRuntime, type WorkspaceAccessFlags } from './runtime.js';
import { InMemoryMessageStore, InMemorySessionStore, InMemoryCheckpointStore,
  InMemoryStreamBuffer, InMemoryStreamSequencer } from './in-memory/index.js';
import type { MeshDispatchPort } from './mesh-port.js';
import type { StoredStreamEvent } from './stream-port.js';
import type { SessionTurnPorts } from './session-turn.js';
import type { ChatState } from './types.js';

type Message = { role: 'user' | 'assistant'; content: string };
type Scope = WorkspaceAccessFlags & { workspaceId: string; sessionId: string; userId: string };
type Model = { providerId: string; modelId: string };
export interface AgentOptions {
  scope: Scope;
  model: Model;
  transport(path: '/v1/messages', body: { model: string; messages: readonly Message[];
    max_tokens: number; stream: boolean }, signal: AbortSignal): Promise<Response>;
  history?: readonly Message[];
  tools?: readonly { name: string; inputSchema: object }[];
  shell?: SessionTurnPorts['shell'];
  authorize?: (name: string, args: object, signal: AbortSignal) => Promise<boolean>;
  journal?: (turn: { scope: Scope; model: Model; prompt: string; content: string }) => Promise<void>;
  limits?: { timeoutMs?: number };
}

async function readAnswer(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.ok || !response.body) throw new Error(`Messages HTTP ${response.status}`);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '', bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 1_048_576) throw new Error('Messages response too large');
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
  signal.throwIfAborted();
  const answer = JSON.parse(json + decoder.decode());
  if (answer?.type !== 'message' || answer.role !== 'assistant' || answer.stop_reason !== 'end_turn'
    || !Array.isArray(answer.content) || !answer.content.every((b: Record<string, unknown>) =>
      b?.type === 'text' && typeof b.text === 'string')) throw new Error('Invalid Messages answer');
  const text = answer.content.map((b: { text: string }) => b.text).join('');
  if (!text.trim()) throw new Error('Empty Messages answer');
  return text;
}

export function createAgentSession(options: AgentOptions) {
  const scope = { ...options.scope }, model = { ...options.model };
  const { sessionId, workspaceId, userId } = scope;
  const { providerId, modelId } = model;
  const timeout = options.limits?.timeoutMs ?? 60_000;
  if (![sessionId, workspaceId, userId, providerId, modelId].every(s => s?.trim())
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647 || options.tools?.length)
    throw new Error('Invalid text session configuration');
  const history = structuredClone([...(options.history ?? [])]);
  const events: StoredStreamEvent[] = [];
  let active: AbortController | undefined;
  async function generate(prompt: string, signal: AbortSignal) {
    const sessionStore = new InMemorySessionStore(), messageStore = new InMemoryMessageStore();
    const streamBuffer = new InMemoryStreamBuffer(), createdAt = new Date();
    const streamId = streamBuffer.generateStreamId();
    const ids = { userId, sessionId, assistantMessageId: streamId };
    sessionStore.seed({ id: sessionId, userId, workspaceId, title: null, createdAt, updatedAt: createdAt,
      primaryContextType: null, primaryContextId: null });
    messageStore.seedSession(sessionId, userId);
    const user = { role: 'user' as const, content: prompt };
    const rows = [...history, user].map(({ role, content }, i) =>
      ({ id: String(i), sessionId, role, content, createdAt, sequence: i + 1 }));
    await messageStore.insertMany([...rows, { id: streamId, sessionId, role: 'assistant',
      content: null, sequence: rows.length + 1, createdAt }]);
    const mesh: MeshDispatchPort = {
      async invoke({ messages }) {
        signal.throwIfAborted();
        const pending = options.transport('/v1/messages', { model: modelId, stream: false,
          max_tokens: 1024, messages: messages as Message[] }, signal);
        const aborted = new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          signal.throwIfAborted();
        });
        const response = await Promise.race([pending, aborted]);
        return { raw: await readAnswer(response, signal) };
      },
      async *invokeStream(request) {
        const { raw } = await mesh.invoke(request);
        yield { type: 'content_delta', data: { delta: raw } };
      },
    };
    const runtime = new ChatRuntime({
      sessionStore, messageStore, streamBuffer, mesh, streamSequencer: new InMemoryStreamSequencer(),
      checkpointStore: new InMemoryCheckpointStore<ChatState>(),
      resolveWorkspaceAccess: async () => scope, resolveSessionWorkspaceId: async () => workspaceId,
      resolveModelSelection: async () => ({ provider_id: providerId, model_id: modelId }),
      normalizeVsCodeCodeAgent: () => null, normalizeMessageContexts: () => [], isChatContextType: () => false,
      listSessionDocuments: async () => [], listAssistantDetailsByMessageId: async () => ({}),
    });
    const { conversation } = await runtime.prepareAssistantRun(ids);
    const loopState = await runtime.beginAssistantRunLoop({ ...ids, conversation, systemPrompt: '',
      enforceTodoUpdateMode: false, todoProgressionFocusMode: false, hasActiveSessionTodo: false, baseMaxIterations: 1 });
    await runtime.initToolLoopState({ ...ids, conversation, providerId, assistantRowModel: modelId,
      sessionWorkspaceId: workspaceId, loopState, signal });
    await runAssistantRounds(loopState, async () => {
      const result = await runtime.consumeAssistantStream({ streamId, loopState, request: {
        messages: conversation, providerId, model: modelId, userId, sessionId, workspaceId, signal } });
      signal.throwIfAborted();
      if (result.doneReason !== 'normal' || loopState.toolCalls.length) throw new Error('Incomplete text turn');
      return 'stop';
    });
    const content = loopState.contentParts.join('');
    await runtime.emitFinalAssistantTurn({ ...ids, streamId, streamSeq: loopState.streamSeq,
      content, reasoning: null, model: modelId });
    signal.throwIfAborted();
    await options.journal?.({ scope: { ...scope }, model: { ...model }, prompt, content });
    history.push(user, { role: 'assistant', content });
    for (const event of streamBuffer.snapshot(streamId)) events.push({ ...event, sequence: events.length + 1 });
    return content;
  }
  return {
    async turn(prompt: string) {
      if (active) throw new Error('Session busy');
      if (!prompt.trim()) throw new Error('Empty prompt');
      active = new AbortController();
      const controller = active;
      const timer = setTimeout(() => controller.abort(new DOMException('Turn timed out', 'TimeoutError')), timeout);
      try { return await generate(prompt, controller.signal); }
      finally { clearTimeout(timer); active = undefined; }
    },
    events: (afterSequence = 0) => structuredClone(events.slice(afterSequence)),
    abort: () => active?.abort(),
    async compact(_focus?: string) { throw new Error('Compaction unavailable for text preview'); },
  };
}
