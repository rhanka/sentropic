import type { AssistantRunLoopState } from './runtime.js';

export type RoundDisposition = 'continue' | 'stop' | 'return';
type RoundState = Pick<AssistantRunLoopState, 'iteration' | 'maxIterations' | 'continueGenerationLoop'
  | 'toolCalls' | 'contentParts' | 'reasoningParts'>;

/** Stop proceeds to host finalization. Return parks the generation without a terminal event.
 * A rejected round propagates to the host without another request or a success event. */
export async function runAssistantRounds(
  state: RoundState,
  round: (iteration: number, maxIterations: number) => Promise<RoundDisposition>,
  extend?: (limit: number) => number | undefined,
): Promise<'stop' | 'return'> {
  // Match ChatService's local counters. The callback receives live values, state keeps its starting limits.
  let { iteration, maxIterations } = state;
  while (state.continueGenerationLoop) {
    if (iteration >= maxIterations) {
      const next = extend?.(maxIterations);
      if (next === undefined) break;
      if (!Number.isSafeInteger(next) || next <= iteration) throw new Error('Invalid round extension');
      maxIterations = next;
    }
    iteration++;
    state.toolCalls.length = 0;
    state.contentParts.length = 0;
    state.reasoningParts.length = 0;
    const disposition = await round(iteration, maxIterations);
    if (disposition !== 'continue') return disposition;
  }
  return 'stop';
}
