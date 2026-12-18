import { expect, it } from 'vitest';
import { runAssistantRounds } from '../../src/assistant-rounds.js';
import { ChatRuntime } from '../../src/runtime.js';
import { InMemoryStreamBuffer, InMemoryStreamSequencer, InMemoryMeshDispatch,
  InMemoryCheckpointStore, InMemorySessionStore, InMemoryMessageStore } from '../../src/in-memory/index.js';

// Reference boundary from ChatService before extraction, with the same injected round body.
const original: typeof runAssistantRounds = async (state, round, extend) => {
  let { iteration, maxIterations, continueGenerationLoop } = state;
  while (continueGenerationLoop) {
    if (iteration >= maxIterations) {
      const next = extend?.(maxIterations);
      if (!next) break;
      maxIterations = next;
    }
    iteration++;
    state.toolCalls.length = 0;
    state.contentParts.length = 0;
    state.reasoningParts.length = 0;
    const result = await round(iteration, maxIterations);
    if (result === 'return') return 'return';
    if (result === 'stop') break;
    continueGenerationLoop = state.continueGenerationLoop;
  }
  return 'stop';
};

async function trace(driver: typeof original, park: boolean) {
  const mesh = new InMemoryMeshDispatch();
  const streamBuffer = new InMemoryStreamBuffer();
  const streamSequencer = new InMemoryStreamSequencer();
  const checkpoints = new InMemoryCheckpointStore<string[]>();
  const streamId = 'assistant';
  const calls: unknown[] = [];
  const runtime = new ChatRuntime({ mesh, streamBuffer, streamSequencer,
    messageStore: new InMemoryMessageStore(), sessionStore: new InMemorySessionStore(),
    checkpointStore: new InMemoryCheckpointStore(),
    normalizeVsCodeCodeAgent: () => null, normalizeMessageContexts: () => [], isChatContextType: () => false,
    resolveSessionWorkspaceId: async () => 'ws', listSessionDocuments: async () => [],
    listAssistantDetailsByMessageId: async () => ({}),
    resolveWorkspaceAccess: async () => ({ readOnly: true, canWrite: false, currentUserRole: null }),
    resolveModelSelection: async () => ({ provider_id: 'anthropic', model_id: 'm' }),
    executeServerTool: async ({ toolCall, streamSeq }) => {
      calls.push({ ...toolCall, args: JSON.parse(toolCall.args) });
      return { result: 42, streamSeq, output: 42, outputForModel: '42', success: true };
    },
  });
  const loopState = await runtime.beginAssistantRunLoop({ assistantMessageId: streamId,
    conversation: [], systemPrompt: '', baseMaxIterations: 2, enforceTodoUpdateMode: false,
    todoProgressionFocusMode: false, hasActiveSessionTodo: false });
  mesh.enqueueStream([{ type: 'content_delta', data: { delta: 'interrupted' } }]);
  mesh.enqueueStream([{ type: 'status', data: { response_id: 'response' } },
    { type: 'tool_call_start', data: { tool_call_id: 'wire', name: 'lookup', args: '{}' } }]);
  mesh.enqueueStream([{ type: 'content_delta', data: { delta: 'answer' } }]);
  const rounds: unknown[] = [];
  const result = await driver(loopState, async (iteration, limit) => {
    rounds.push([iteration, limit]);
    if (iteration === 1) await streamBuffer.append(streamId, 'status',
      { state: 'steer_received', message: '  change  direction ' }, await streamSequencer.allocate(streamId));
    const consumed = await runtime.consumeAssistantStream({ streamId, loopState,
      request: { messages: loopState.currentMessages } });
    await checkpoints.save(streamId, [...loopState.contentParts]);
    if (consumed.doneReason === 'steer_interrupted') return 'continue';
    if (!loopState.toolCalls.length) return 'stop';
    const identity = { sessionId: 's', userId: 'u', workspaceId: 'ws', providerId: 'anthropic',
      modelId: 'm', tools: null, enforceTodoUpdateMode: false, readOnly: true,
      todoAutonomousExtensionEnabled: false, contextBudgetReplanAttempts: 0 };
    const tools = await runtime.consumeToolCalls({ ...identity, streamId, loopState,
      currentMessages: loopState.currentMessages, localToolNames: new Set(park ? ['lookup'] : []),
      maxReplanAttempts: 0, softZoneCode: 'soft', hardZoneCode: 'hard',
      estimateContextBudget: () => ({ zone: 'normal', occupancyPct: 1, estimatedTokens: 1, maxTokens: 100 }),
      estimateToolResultProjectionChars: () => 2, writeContextBudgetStatus: async () => {},
      resolveBudgetZone: () => 'normal', estimateTokenCountFromChars: () => 1,
      compactContextIfNeeded: async (_, snapshot) => snapshot, markTodoIterationState: () => {},
      buildExecuteServerToolInput: context => ({ ...context, ...identity, assistantMessageId: streamId }),
    });
    calls.push(...tools.pendingLocalToolCalls);
    const finalized = await runtime.finalizeAssistantIteration({
      streamId, sessionId: 's', userId: 'u', workspaceId: 'ws', assistantMessageId: streamId,
      traceEnabled: false, iteration, modelId: 'm', providerId: 'anthropic', toolChoice: 'auto',
      tools: null, localTools: [], vscodeCodeAgentPayload: null, currentUserRole: null,
      currentMessages: loopState.currentMessages, previousResponseId: loopState.previousResponseId,
      toolCalls: loopState.toolCalls, executedTools: tools.executedTools, streamSeq: tools.streamSeq,
      pendingLocalToolCalls: tools.pendingLocalToolCalls, responseToolOutputs: tools.responseToolOutputs,
      todoAutonomousExtensionEnabled: false, todoAwaitingUserInput: false, useCodexTransport: false,
      contentParts: loopState.contentParts,
    });
    return finalized.shouldExitGeneration ? 'return' : 'continue';
  }, n => n + 1);
  return { result, rounds, calls, steer: loopState.steerHistoryMessages,
    checkpoint: await checkpoints.load(streamId),
    events: streamBuffer.snapshot(streamId).map(({ sequence, eventType, data }) => [sequence, eventType, data]) };
}

it.each([true, false])('same-round-trace matches the original API boundary (park=%s)', async park => {
  const baseline = await trace(original, park);
  expect(baseline.calls).toEqual([{ id: 'wire', name: 'lookup', args: {} }]);
  expect(baseline.steer).toEqual(['change direction']);
  expect(baseline.result).toBe(park ? 'return' : 'stop');
  expect(baseline.checkpoint).toEqual(park ? { version: 2, state: [] } : { version: 3, state: ['answer'] });
  expect(await trace(runAssistantRounds, park)).toEqual(baseline);
});

it('preserves exceptions and never invokes another round after exhausting a limit', async () => {
  const state = { iteration: 0, maxIterations: 1, continueGenerationLoop: true,
    contentParts: [], toolCalls: [], reasoningParts: [] };
  const failure = new Error('transport');
  await expect(runAssistantRounds({ ...state }, async () => { throw failure; })).rejects.toBe(failure);
  let count = 0;
  await expect(runAssistantRounds(state, async () => { count++; return 'continue'; })).resolves.toBe('stop');
  expect(count).toBe(1);
});

it('honors a stop from tool dispatch before attempting the next extension', async () => {
  const state = { iteration: 2, maxIterations: 3, continueGenerationLoop: true,
    contentParts: ['old'], toolCalls: [], reasoningParts: ['reason'] };
  await expect(runAssistantRounds(state, async iteration => {
    expect(iteration).toBe(3);
    expect([state.contentParts, state.reasoningParts]).toEqual([[], []]);
    state.continueGenerationLoop = false;
    return 'continue';
  }, () => { throw new Error('unexpected extension'); })).resolves.toBe('stop');
});

it('extends local counters exactly as in the original loop', async () => {
  async function run(driver: typeof original) {
    const state = { iteration: 0, maxIterations: 1, continueGenerationLoop: true,
      contentParts: [], toolCalls: [], reasoningParts: [] };
    const rounds: number[][] = [];
    await driver(state, async (i, limit) => {
      rounds.push([i, limit]);
      return i === 3 ? 'stop' : 'continue';
    }, n => n + 2);
    return { rounds, state };
  }
  const expected = await run(original);
  expect(expected.rounds).toEqual([[1, 1], [2, 3], [3, 3]]);
  expect(await run(runAssistantRounds)).toEqual(expected);
});
