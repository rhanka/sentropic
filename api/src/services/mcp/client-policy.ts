import { ARTIFACTS_TOOL_SPECS } from '@sentropic/artifacts/mcp-core';
import { MEMORY_PROVIDER_ID, MEMORY_TOOL_NAMES, MUTATING_MEMORY_TOOL_NAMES,
  PRODUCT_PROVIDER_ID } from './cluster-registry';

/**
 * Static claude.ai MCP connector client (public, PKCE, refresh). It replaces the retired
 * hosted h2a MCP role and is read-only: DEC-116 parity. `mcp:tools:invoke` alone cannot
 * express "read-only", so the restriction is a per-client tool allowlist enforced by the
 * resource server, never by the client.
 */
export const SENTROPIC_MCP_CLIENT_ID = 'sentropic-mcp';

/**
 * Owner-delegated h2a CLI (public, PKCE S256, RFC 8252 loopback redirect, rotating refresh). It is
 * NOT read-only: it publishes artifacts. Its restriction is the AS subject allowlist
 * (`allowed_user_ids` = the owner), never a service principal.
 */
export const H2A_CLI_CLIENT_ID = 'h2a-cli';

/** Clients bound to the read-only allowlist. Every other client keeps the full surface. */
export const READ_ONLY_CLIENT_IDS: ReadonlySet<string> = new Set([SENTROPIC_MCP_CLIENT_ID]);

/**
 * The ten read-only `sentropic.product` tools (CLI5 r3 §2.4). Allowed here ahead of their own lot
 * because the policy is a static fact of the tool, not of its implementation: a name that is not
 * compiled into the plan simply never appears. The three mutating `git_live_{declare,revise,
 * withdraw}` tools are deliberately absent.
 */
export const PRODUCT_READ_ONLY_TOOL_NAMES: readonly string[] = Object.freeze([
  'product_doctor_status', 'product_apps_list', 'git_live_declarations_list', 'git_live_status',
  'git_live_sloc_summary', 'git_live_sloc_series', 'git_live_sloc_prs', 'git_live_sloc_pr_detail',
  'git_live_log', 'git_live_query', 'git_live_watch_status', 'remote_status', 'pages_list',
  'pages_open',
]);

/**
 * Explicit allowlist (a new read-only tool is NOT exposed until added here). The test suite pins
 * every entry to a `read-only` tool definition. The two memory reads enter it (spec 6A §3.3.3);
 * the four mutating memory tools never do.
 */
export const READ_ONLY_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  'artifacts_list', 'artifacts_get', 'artifacts_list_app_sources', 'artifacts_fetch_app_source',
  'artifacts_live_read', 'artifacts_live_status', 'artifacts_get_template', 'artifacts_get_api_guide',
  'artifacts_get_source', 'artifacts_list_versions', 'artifacts_lookup_people', 'artifacts_list_access',
  'artifacts_list_assets',
  ...MEMORY_TOOL_NAMES.filter(name => !(MUTATING_MEMORY_TOOL_NAMES as readonly string[]).includes(name)),
  ...PRODUCT_READ_ONLY_TOOL_NAMES,
]);

/** Connector capabilities (gmail/drive) a read-only client may call: the P1 get/list set. */
export const READ_ONLY_CONNECTOR_CAPABILITIES: readonly string[] = Object.freeze([
  'messages.get', 'threads.get', 'messages.list', 'labels.list',
  'about.get', 'files.get', 'files.list', 'files.export', 'permissions.list',
]);

export const isReadOnlyClient = (clientId: string): boolean => READ_ONLY_CLIENT_IDS.has(clientId);

export const isToolPermitted = (clientId: string, tool: string): boolean =>
  !isReadOnlyClient(clientId) || READ_ONLY_TOOL_ALLOWLIST.includes(tool);

export const isConnectorCapabilityPermitted = (clientId: string, capability: string): boolean =>
  !isReadOnlyClient(clientId) || READ_ONLY_CONNECTOR_CAPABILITIES.includes(capability);

/**
 * Code-mode read policy. The tool-owning providers (artifacts, engram memory) are granted through
 * the one exact-name read-only allowlist, exactly as discovery grants them; the gmail/drive
 * connectors keep their capability set (DEC-116 parity, spec 6A §3.3.3).
 */
export const isCodeModeReadPermitted = (clientId: string, providerId: string, name: string): boolean =>
  providerId === 'sentropic.artifacts' || providerId === MEMORY_PROVIDER_ID
    || providerId === PRODUCT_PROVIDER_ID
    ? isToolPermitted(clientId, name)
    : isConnectorCapabilityPermitted(clientId, name);

/** Compiled tool definition fact the read-only guard reads: exact name and closed mutability. */
export interface ToolMutabilitySpec {
  readonly name: string;
  readonly mutability: string;
}

/** Static mutability facts of the six memory tools: the two reads and the four mutations. */
const MEMORY_TOOL_SPECS: readonly ToolMutabilitySpec[] = MEMORY_TOOL_NAMES.map(name => ({
  name, mutability: (MUTATING_MEMORY_TOOL_NAMES as readonly string[]).includes(name)
    ? 'state-transition' : 'read-only',
}));

/** Static mutability facts of the ten read-only product tools: every one of them reads. */
const PRODUCT_TOOL_SPECS: readonly ToolMutabilitySpec[] = PRODUCT_READ_ONLY_TOOL_NAMES.map(name => ({
  name, mutability: 'read-only',
}));

/**
 * Allowlist members whose definition is not read-only (must be empty; used by the tests).
 * Mutability resolves from the union of the artifacts specs, the memory contract and the compiled
 * specs of the live plan — never from `ARTIFACTS_TOOL_SPECS` alone, which would flag every memory
 * read as a violation (spec 6A §3.3.3). The compiled plan is authoritative when supplied.
 */
export const nonReadOnlyAllowlistEntries = (compiled: readonly ToolMutabilitySpec[] = []): string[] => {
  const readOnly = new Map<string, boolean>();
  for (const spec of [...ARTIFACTS_TOOL_SPECS, ...MEMORY_TOOL_SPECS, ...PRODUCT_TOOL_SPECS, ...compiled]) {
    readOnly.set(spec.name, spec.mutability === 'read-only');
  }
  return READ_ONLY_TOOL_ALLOWLIST.filter(tool => readOnly.get(tool) !== true);
};

export interface WorkspaceMembershipPorts {
  defaultWorkspaceId(sub: string): Promise<string | null | undefined>;
  role(sub: string, workspaceId: string): Promise<string | null>;
}

/**
 * Server-side workspace resolution: the requested (or default) workspace is honoured only
 * when the verified subject is a member. Never trusts a caller-supplied workspace id.
 */
export async function resolveMemberWorkspace(
  sub: string,
  requested: string | undefined,
  ports: WorkspaceMembershipPorts,
): Promise<{ ok: true; workspaceId: string } | { ok: false }> {
  const workspaceId = requested?.trim() || await ports.defaultWorkspaceId(sub) || '';
  if (!workspaceId) return { ok: false };
  return (await ports.role(sub, workspaceId)) ? { ok: true, workspaceId } : { ok: false };
}

export type ConnectorAdmissionDecision =
  | { allowed: true }
  | { allowed: false; reason: string; status: 403 | 409 | 503 };

export interface ConnectorAdmissionInput {
  operation: 'invoke' | 'read';
  request: {
    capabilityRef: string;
    workspaceRef?: string;
    principal: { sub: string; clientId: string; tid: string | null };
  };
}

/**
 * Connector admission shared by gmail/drive invoke and read: tid required (A4), per-client
 * read-only capability allowlist, server-side workspace membership, then the cluster-mesh
 * author/supervisor admission supplied by the host.
 */
export const createConnectorAdmission = (
  membership: WorkspaceMembershipPorts,
  admit: () => Promise<ConnectorAdmissionDecision>,
) => async (input: ConnectorAdmissionInput): Promise<ConnectorAdmissionDecision> => {
  const { principal, capabilityRef, workspaceRef } = input.request;
  if (!principal.sub || !principal.tid) return { allowed: false, reason: 'access_denied', status: 403 };
  if (input.operation === 'invoke' && !isConnectorCapabilityPermitted(principal.clientId, capabilityRef)) {
    return { allowed: false, reason: 'tool_not_permitted', status: 403 };
  }
  const member = await resolveMemberWorkspace(principal.sub, workspaceRef, membership);
  if (!member.ok) return { allowed: false, reason: 'workspace_forbidden', status: 403 };
  return admit();
};
