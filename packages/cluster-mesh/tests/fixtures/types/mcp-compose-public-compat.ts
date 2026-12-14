// Compile-only fixture: the pre-row-23 public surface of
// `@sentropic/cluster-mesh/compose/mcp` keeps its signature. The policy
// input accepts the pre-branch `{ tool, principal }` call, pre-branch
// policy implementations remain assignable, pre-branch guarded-runner
// options compose (no verdict, no claim authority, plain three-argument
// runner), and pre-branch namespace options (no connector-context hook)
// still type-check against the composition entry point. Nothing here
// executes; `make typecheck-cluster-mesh` compiles this file.
import type { CompiledMcpRegistry } from '@sentropic/mcp-platform/registry';
import type { BridgeRunner, BridgeTool, RequestIdentity } from '@sentropic/mcp-platform/transport/bridge';
import type { McpHonoOptions, McpPrincipal } from '@sentropic/mcp-platform/hono';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  createGuardedRunner,
  createRegistryPolicy,
  type GuardedRunnerOptions,
  type GuardedRunnerPolicy,
  type McpNamespaceOptions,
} from '../../../src/compose/mcp.js';

declare const registry: CompiledMcpRegistry;
declare const auth: McpHonoOptions['auth'];
declare const transport: WebStandardStreamableHTTPServerTransport;
declare const invocation: GuardedRunnerOptions['invocation'];

const principal: McpPrincipal = { sub: 'user-1', clientId: 'c-1', tid: 't-1', scopes: ['probe:use'] };

// Pre-branch policy implementation: reads only the pre-branch input fields.
const legacyPolicy: GuardedRunnerPolicy = {
  authorize: async ({ tool, principal: caller }) =>
    tool === 'immo_search' && caller.scopes.includes('probe:use')
      ? { allowed: true as const }
      : { allowed: false as const, reason: 'legacy-refused' },
};

// Pre-branch direct authorize calls keep compiling: the fields the branch
// added to the input are optional, so no direct caller is forced to migrate.
void legacyPolicy.authorize({ tool: 'immo_search', principal });
void createRegistryPolicy(registry).authorize({ tool: 'immo_search', principal });

// Pre-branch guarded-runner options and a plain three-argument runner
// still compose; the chain supplies every added input field itself.
const plainRunner: BridgeRunner = {
  run: async (_tool, args, identity: RequestIdentity | undefined) => ({
    ok: true as const,
    output: { args, identity },
    auditId: 'fixture-audit',
    redactionClass: 'low' as const,
  }),
};
const legacyOptions: GuardedRunnerOptions = {
  contextResolver: async (identity: RequestIdentity | undefined) => ({
    sub: identity?.clientId ?? 'anonymous',
    clientId: identity?.clientId ?? 'anonymous',
    tid: identity?.tenantRef ?? null,
    scopes: [...(identity?.scopes ?? [])],
  }),
  invocation,
  runner: plainRunner,
  policy: legacyPolicy,
};
void createGuardedRunner(legacyOptions).run('immo_search', {}, {
  clientId: 'c-1',
  tenantRef: 't-1',
  scopes: ['probe:use'],
  hasBearer: true,
});

// Pre-branch namespace options (no connector-context hook, plain runner)
// still type-check against the composition entry point.
const legacyNamespaceOptions: McpNamespaceOptions = {
  registry,
  tools: [] as readonly BridgeTool[],
  runner: plainRunner,
  auth,
  contextResolver: legacyOptions.contextResolver,
  invocation,
  createTransport: () => transport,
  generationId: 'fixture-generation',
};
void legacyNamespaceOptions;
