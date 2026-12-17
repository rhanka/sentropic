import { expect, it } from 'vitest';
import { runAssistantRounds } from '../../src/assistant-rounds.js';
import { ChatRuntime, type ChatRuntimeDeps, type ConsumeToolCallsInput } from '../../src/runtime.js';
import { InMemoryStreamBuffer, InMemoryStreamSequencer, InMemoryMeshDispatch,
  InMemoryCheckpointStore } from '../../src/in-memory/index.js';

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
  const runtime = new ChatRuntime({ mesh, streamBuffer, streamSequencer } as ChatRuntimeDeps);
  const loopState = await runtime.beginAssistantRunLoop({ assistantMessageId: streamId,
    conversation: [], systemPrompt: '', baseMaxIterations: 2, enforceTodoUpdateMode: false,
    todoProgressionFocusMode: false, hasActiveSessionTodo: false });
  mesh.enqueueStream([{ type: 'content_delta', data: { delta: 'interrupted' } }]);
  mesh.enqueueStream([{ type: 'status', data: { response_id: 'response' } },
    { type: 'tool_call_start', data: { tool_call_id: 'wire', name: 'lookup', args: '{}' } }]);
  mesh.enqueueStream([{ type: 'content_delta', data: { delta: 'answer' } }]);
  const calls: unknown[] = [];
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
    const tools = await runtime.consumeToolCalls({ streamId, loopState, localToolNames: new Set(['lookup']),
      contextBudgetReplanAttempts: 0 } as ConsumeToolCallsInput);
    calls.push(...tools.pendingLocalToolCalls);
    return park ? 'return' : 'continue';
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
