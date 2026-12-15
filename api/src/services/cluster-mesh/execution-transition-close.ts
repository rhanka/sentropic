import { PostgresExecutionSessionTransitionBase, type ExecutionSessionReadScope, type ExecutionSessionTransitionInput, type ExecutionSessionTransitionResult } from './postgres-runtime-transitions';

export type ExecutionSessionCloseInput = Pick<ExecutionSessionTransitionInput,
  'fromStatus' | 'expectedGenerationId' | 'expectedExecutionGeneration' | 'expectedTransitionRevision'>;

export class PostgresExecutionSessionTransitions extends PostgresExecutionSessionTransitionBase {
  override forExecutionSessionScope(scope: ExecutionSessionReadScope) {
    const bound = super.forExecutionSessionScope(scope);
    return {
      ...bound,
      closeSession: (sessionId: string, input: ExecutionSessionCloseInput) => bound.transitionSession(sessionId, {
        fromStatus: input?.fromStatus, toStatus: 'closed', expectedGenerationId: input?.expectedGenerationId,
        expectedExecutionGeneration: input?.expectedExecutionGeneration, expectedTransitionRevision: input?.expectedTransitionRevision,
      }),
    };
  }

  async closeSession(sessionId: string, input: ExecutionSessionCloseInput, scope: ExecutionSessionReadScope): Promise<ExecutionSessionTransitionResult> {
    return this.forExecutionSessionScope(scope).closeSession(sessionId, input);
  }
}
