import { Hono, type Context } from 'hono';
import type { ArtifactHostIdentity } from '../artifacts/authorization';
import { invokeHostTool, type HostToolDispatchPort } from '../artifacts/transport';
import { WORKSPACES_LIST_TOOL, type WorkspaceDirectory } from '../artifacts/workspace-directory';
import { PRODUCT_HEADERS } from '../product/envelope';
import { PRODUCT_TOOL_NAMES } from './product-provider';
import { isToolPermitted } from './client-policy';
import { CODE_MODE_SEARCH_TOOL, codeModeSearchInput, searchCodeMode } from './code-mode-search';
import { MEMORY_CONNECTOR_ID, MEMORY_PROVIDER_ID, type MemoryOptIn } from './cluster-registry';

/**
 * Every connector the one dispatcher routes, mapped to the providerId its compiled tools must
 * resolve to (spec 6A §3.4). A call whose capability resolves to another provider is refused with
 * `source_binding_mismatch` before any effect, so a connector can never reach a foreign tool.
 * A `Map`, never an object literal: an arbitrary connector id must not resolve through the
 * prototype chain (`'toString'`, `'constructor'`), which would turn `next()` into a refusal.
 */
const CONNECTOR_PROVIDERS: ReadonlyMap<string, string> = new Map([
  ['sentropic.artifacts', 'sentropic.artifacts'],
  [MEMORY_CONNECTOR_ID, MEMORY_PROVIDER_ID],
  [MEMORY_PROVIDER_ID, MEMORY_PROVIDER_ID],
  ['h2a-coordination', 'sentropic.h2a'],
  ['track-read', 'sentropic.track'],
]);

/** Both accepted REST spellings of the memory connector (canonical alias = the provider id). */
const coversMemory = (connector: string | undefined): boolean =>
  connector === MEMORY_CONNECTOR_ID || connector === MEMORY_PROVIDER_ID;

/**
 * Tools whose answer does not require a workspace (CLI5 r3 §2.4): with no `workspace_id` supplied
 * they run against the tenant, and only a *supplied* workspace is membership-checked.
 */
const WORKSPACE_OPTIONAL_TOOLS: ReadonlySet<string> = new Set([
  'product_doctor_status', 'product_apps_list', 'remote_status',
]);

export interface RegistryDispatchPorts {
  transport(): Promise<HostToolDispatchPort>;
  enabled(): boolean;
  authenticate(context: Context, scopes: string[], workspace?: string,
    options?: { readonly allowNoWorkspace?: boolean }): Promise<Response | {
    identity: ArtifactHostIdentity; workspaceId: string; scopes: readonly string[];
    claims?: readonly string[]; grantableScopes?: readonly string[];
  }>;
  authorize(): Promise<{ allowed: true } | { allowed: false; reason: string; status?: 403 | 409 | 503 }>;
  /** Host tool workspaces_list; null when the current credential is denied. */
  workspaces(identity: ArtifactHostIdentity): Promise<WorkspaceDirectory | null>;
  /**
   * Persisted tenant **and** agent memory opt-in for this request. Absent hides every memory tool:
   * an unwired host never discloses the connector (spec 6A §3.3.4, BRANCH.md BR24-N3).
   */
  memoryOptIn?(identity: ArtifactHostIdentity, workspaceId: string): Promise<MemoryOptIn | undefined>;
}

const noArguments = (value: unknown) => value === undefined || (!!value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === 0);

/** Add the compiled plan at the existing MCP URL; legacy connector calls continue downstream. */
export function createRegistryDispatchRouter(ports: RegistryDispatchPorts): Hono {
  const router = new Hono();
  const handler = (rpc: boolean) => async (context: Context, next: () => Promise<void>) => {
    const raw = await context.req.raw.clone().json().catch(() => null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return next();
    const body = raw as Record<string, unknown>;
    const id = body.id ?? null;
    const candidate = rpc ? body.params : body;
    const params = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
      ? candidate as Record<string, unknown> : undefined;
    const discover = rpc && body.method === 'tools/list';
    const connector = !rpc && typeof params?.connectorId === 'string' ? params.connectorId : undefined;
    const boundProvider = connector === undefined ? undefined : CONNECTOR_PROVIDERS.get(connector);
    const call = rpc ? body.method === 'tools/call' && typeof params?.name === 'string'
      : boundProvider !== undefined;
    if (!discover && !call) return next();
    // On the RPC path every handled outcome is a terminal JSON-RPC envelope carrying the
    // request id; on the REST path the historical bodies and statuses are kept.
    const refuse = (code: number, rest: { error: string }, status: 400 | 403 | 404 | 409 | 503) =>
      rpc
        ? context.json({ jsonrpc: '2.0', id, error: { code, message: rest.error } }, status)
        : context.json(rest, status);
    try {
      if (!ports.enabled()) return refuse(-32001, { error: 'not_found' }, 404);
      if (rpc && body.jsonrpc !== '2.0') return refuse(-32600, { error: 'invalid_request' }, 400);
      const tool = rpc ? params?.name : params?.capabilityRef;
      if (call && typeof tool !== 'string') return refuse(-32600, { error: 'invalid_request' }, 400);
      // Host tool: its closed, argument-free schema is checked before any authentication or read,
      // and it binds no workspace, so a caller-supplied workspaceRef is ignored.
      const hostTool = rpc && call && tool === WORKSPACES_LIST_TOOL.name;
      if (hostTool && !noArguments(params?.arguments)) return refuse(-32600, { error: 'invalid_request' }, 400);
      const search = rpc && call && tool === CODE_MODE_SEARCH_TOOL.name ? codeModeSearchInput.safeParse(params?.arguments) : undefined;
      if (search && !search.success) return refuse(-32602, { error: 'invalid_input' }, 400);
      let workspace = !hostTool && typeof params?.workspaceRef === 'string' ? params.workspaceRef : undefined;
      const productCall = rpc && call && PRODUCT_TOOL_NAMES.some(name => name === tool);
      if (productCall) {
        for (const [key, value] of Object.entries(PRODUCT_HEADERS)) context.header(key, value);
      }
      const workspaceOptional = rpc && call && typeof tool === 'string' && WORKSPACE_OPTIONAL_TOOLS.has(tool);
      if (rpc && call && !hostTool) {
        const callArguments = params?.arguments && typeof params.arguments === 'object'
          && !Array.isArray(params.arguments) ? params.arguments as Record<string, unknown> : undefined;
        const refs = [params?.workspaceRef, search?.data.workspaceRef, callArguments?.workspaceId,
          ...(context.req.queries('workspace_id') ?? [])].filter(ref => ref !== undefined);
        const ref = refs[0];
        if (search && !refs.length) return refuse(-32602, { error: 'workspace_required' }, 400);
        if (refs.some(value => typeof value !== 'string' || !value.trim() || value.length > 128)) {
          return refuse(-32602, { error: 'invalid_input' }, 400);
        }
        if (refs.some(value => value !== ref)) return refuse(-32602, { error: 'workspace_conflict' }, 400);
        if (typeof ref === 'string') workspace = ref;
      }
      const required = [discover || search ? 'mcp:discover' : 'mcp:tools:invoke'];
      const principal = workspaceOptional
        ? await ports.authenticate(context, required, workspace, { allowNoWorkspace: true })
        : await ports.authenticate(context, required, workspace);
      if (principal instanceof Response) {
        // REST path: historical passthrough of the auth refusal. RPC path: the refusal
        // becomes a terminal JSON-RPC envelope carrying the request id — never a bare
        // HTTP error body — while keeping the challenge status and WWW-Authenticate.
        if (!rpc) return principal;
        const detail: unknown = await principal.clone().json().catch(() => null);
        const error = detail && typeof detail === 'object' ? (detail as { error?: unknown }).error : null;
        const message = typeof error === 'string' ? error
          : error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : 'access_denied';
        const headers = new Headers(principal.headers);
        headers.set('content-type', 'application/json');
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32003, message } }),
          { status: principal.status, headers },
        );
      }
      if (search && (principal.workspaceId !== workspace || !principal.scopes.includes('mcp:discover'))) {
        return refuse(-32003, { error: 'access_denied' }, 403);
      }
      const admission = await ports.authorize();
      if (!admission.allowed) return refuse(-32003, { error: 'invocation_refused' }, admission.status ?? 503);
      if (hostTool) {
        // The per-client read-only allowlist (DEC-116 parity) also gates the host tool.
        if (!isToolPermitted(principal.identity.clientId, WORKSPACES_LIST_TOOL.name)) {
          return refuse(-32003, { error: 'access_denied' }, 403);
        }
        const directory = await ports.workspaces(principal.identity);
        if (!directory) return refuse(-32003, { error: 'access_denied' }, 403);
        return context.json({ jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: JSON.stringify(directory) }], isError: false,
        } });
      }
      const transport = await ports.transport();
      // Consulted only where a memory tool can be reached: the memory REST connector, or any RPC
      // call (there the dispatcher, not the router, resolves the tool's provider). An artifacts
      // REST call must never depend on the memory opt-in port.
      const memoryReachable = rpc || coversMemory(connector);
      const optIn = ports.memoryOptIn === undefined || !memoryReachable ? undefined
        : await ports.memoryOptIn(principal.identity, principal.workspaceId);
      if (search?.success) {
        const projections = (await transport.ready)?.codeMode;
        if (!projections) return refuse(-32001, { error: 'not_found' }, 404);
        // Resolve the live host binding for this request, as ordinary discovery does; nothing is cached.
        const live = new Set((await transport.discover(principal.identity, principal.workspaceId,
          principal.scopes, optIn)).map(tool => tool.name));
        return context.json({ jsonrpc: '2.0', id, result: { isError: false, content: [
          { type: 'text', text: JSON.stringify(searchCodeMode(projections, search.data, { ...principal, live })) },
        ] } });
      }
      if (discover) return context.json({ jsonrpc: '2.0', id, result: { tools: [
        ...await transport.discover(principal.identity, principal.workspaceId, principal.scopes, optIn),
        ...(principal.scopes.includes('mcp:discover') && (await transport.ready)?.codeMode ? [CODE_MODE_SEARCH_TOOL] : []),
        ...(principal.scopes.includes('mcp:discover')
          && isToolPermitted(principal.identity.clientId, WORKSPACES_LIST_TOOL.name) ? [WORKSPACES_LIST_TOOL] : []),
      ] } });
      if (boundProvider !== undefined) {
        // The connector only reaches the tools its own provider compiled; nothing else is reachable
        // through it (spec 6A §3.4, `MemoryDispatchRefusal('source_binding_mismatch')`). A transport
        // that exposes no plan cannot answer the question, so it keeps its historical passthrough.
        const ready = await transport.ready;
        const resolved = typeof ready?.resolveTool === 'function' ? ready.resolveTool(tool as string) : undefined;
        const owned = resolved?.providerId === boundProvider;
        if (!owned && (resolved !== undefined || boundProvider === MEMORY_PROVIDER_ID)) {
          return refuse(-32602, { error: 'source_binding_mismatch' }, 403);
        }
      }
      const result = await invokeHostTool(transport, principal.identity, principal.workspaceId,
        principal.scopes, tool as string, (rpc ? params?.arguments : params?.input) ?? {}, optIn);
      if (!rpc) return context.newResponse(JSON.stringify(result.body), result.status as 200,
        { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return context.json({ jsonrpc: '2.0', id, result: {
        content: [{ type: 'text', text: JSON.stringify(result.body) }], isError: result.status >= 400,
      } });
    } catch {
      // A throw must still answer the request: a JSON-RPC error object with a stable code
      // and the request id on the RPC path, the connector's historical refusal body on the REST path.
      if (rpc) return context.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
      return context.json({ error: coversMemory(connector) ? 'memory_request_refused'
        : 'artifact_request_refused' }, 403);
    }
  };
  router.post('/', handler(true));
  router.post('/invoke', handler(false));
  return router;
}
