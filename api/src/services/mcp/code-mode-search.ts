import type { CompiledMcpRegistry } from '@sentropic/cluster-mesh/mcp/registry';
import { z } from 'zod';
import { isCodeModeReadPermitted } from './client-policy';

export const codeModeSearchInput = z.strictObject({
  workspaceRef: z.string().min(1).max(128).optional(),
  query: z.string().trim().min(1).max(256),
  provider: z.string().min(1).max(64).optional(),
  kind: z.enum(['tool', 'resource', 'all']).default('all'),
  includeDirectOnly: z.boolean().default(false),
  limit: z.number().int().min(1).max(25).default(10),
});
export const CODE_MODE_SEARCH_TOOL = {
  name: 'search', description: 'Find permitted Bash host commands in a workspace.',
  inputSchema: z.toJSONSchema(codeModeSearchInput, { io: 'input' }),
};

export function searchCodeMode(projections: NonNullable<CompiledMcpRegistry['codeMode']>,
  input: z.output<typeof codeModeSearchInput>, caller: {
    identity: { clientId: string }; workspaceId: string; scopes: readonly string[];
    claims?: readonly string[]; grantableScopes?: readonly string[];
  }) {
  const query = input.query.toLowerCase();
  const scopes = new Set([...caller.scopes, ...(caller.grantableScopes ?? ['mcp:tools:invoke', 'mcp:resources:read'])]);
  const matching = projections.filter(hit => hit.writeClass === 'read'
    && (hit.callableName !== null || (hit.egress !== 'third-party' && input.includeDirectOnly && caller.scopes.includes('mcp:tools:invoke')))
    && isCodeModeReadPermitted(caller.identity.clientId, hit.providerId, hit.publicName)
    && hit.requiredScopes.every(scope => scopes.has(scope))
    && hit.requiredClaims.every(claim => caller.claims?.includes(claim))
    && (!input.provider || hit.providerId === input.provider)
    && (input.kind === 'all' || hit.kind === input.kind)
    && `${hit.publicName} ${hit.description}`.toLowerCase().includes(query));
  const hits = matching.slice(0, input.limit).map(({ providerId, publicName, kind, egress, callableName, inputSchema, outputSchema, description }) => ({
    id: `${providerId}:${publicName}`, providerId, publicName, kind, egress, callableName, inputSchema, outputSchema, description,
    writeClass: 'read', executionMode: callableName === null ? 'direct-only' : 'code-mode',
  }));
  return { workspaceId: caller.workspaceId, writePolicy: 'read-only', hits, totalMatched: matching.length };
}
