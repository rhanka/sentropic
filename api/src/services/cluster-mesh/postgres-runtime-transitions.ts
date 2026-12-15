import { applyExecutionSessionTransitionCas } from './execution-transition-cas';
import { validateExecutionSessionTransition, type ExecutionSessionTransitionInput, type ExecutionSessionTransitionResult } from './execution-transition-policy';
import { ExecutionSessionAccessError, type ExecutionSessionReadScope } from './postgres-runtime-store';

export type { ExecutionSessionTransitionInput, ExecutionSessionTransitionRefusalReason, ExecutionSessionTransitionResult } from './execution-transition-policy';
export { ExecutionSessionAccessError, isExecutionSessionAccessError, type ExecutionSessionReadScope } from './postgres-runtime-store';

export interface ScopedExecutionSessionTransitions {
  transitionSession(sessionId: string, input: ExecutionSessionTransitionInput): Promise<ExecutionSessionTransitionResult>;
}

export class PostgresExecutionSessionTransitionBase {
  protected requireScope(scope?: ExecutionSessionReadScope): ExecutionSessionReadScope {
    const copy = scope && { tenantId: scope.tenantId, workspaceId: scope.workspaceId, principalId: scope.principalId };
    if (!copy || !Object.values(copy).every((value) => typeof value === 'string' && value.trim().length > 0)) {
      throw new ExecutionSessionAccessError('scope_required');
    }
    return copy;
  }

  forExecutionSessionScope(scope: ExecutionSessionReadScope): ScopedExecutionSessionTransitions {
    const boundScope = this.requireScope(scope);
    return { transitionSession: (sessionId, input) => this.transitionSession(sessionId, input, boundScope) };
  }

  async transitionSession(
    sessionId: string, input: ExecutionSessionTransitionInput, scope: ExecutionSessionReadScope,
  ): Promise<ExecutionSessionTransitionResult> {
    const validScope = this.requireScope(scope);
    const request = input && typeof input === 'object' ? { ...input } : input;
    return validateExecutionSessionTransition(request)
      ?? applyExecutionSessionTransitionCas({ ...request, sessionId, scope: validScope });
  }
}
