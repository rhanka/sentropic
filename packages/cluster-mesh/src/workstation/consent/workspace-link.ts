/**
 * Sentropic workspace-link resolver at `/h2a:rc` (PR-S-CM2).
 *
 * Resolves a verified Sentropic `workspaceId` for a single shared session while
 * keeping the node enrolment itself `workspaceScope: "personal"` (D2).
 */

export interface VerifiedWorkspaceBindingRef {
  readonly workspaceId: string;
  readonly clusterId: string;
  readonly localWorkspaceRoot: string;
  readonly label?: string;
}

export interface ResolveSessionWorkspaceLinkInput {
  readonly nodeWorkspaceScope: string;
  readonly clusterId: string;
  readonly sessionWorkspaceRoot?: string;
  readonly bindings: readonly VerifiedWorkspaceBindingRef[];
}

export type SessionWorkspaceLinkResult =
  | {
      readonly ok: true;
      readonly nodeWorkspaceScope: 'personal';
      readonly workspaceId?: string;
      readonly workspaceLabel?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid-node-scope' | 'ambiguous-workspace-binding' | 'invalid-workspace-id';
    };

const WIRE_WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function normalizeRoot(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/+$/, '');
}

export function resolveSessionWorkspaceLink(
  input: ResolveSessionWorkspaceLinkInput,
): SessionWorkspaceLinkResult {
  if (input.nodeWorkspaceScope !== 'personal') {
    return { ok: false, reason: 'invalid-node-scope' };
  }
  if (!input.sessionWorkspaceRoot) {
    return { ok: true, nodeWorkspaceScope: 'personal' };
  }
  const target = normalizeRoot(input.sessionWorkspaceRoot);
  const matches = input.bindings.filter(
    (b) => b.clusterId === input.clusterId && normalizeRoot(b.localWorkspaceRoot) === target,
  );
  if (matches.length === 0) {
    return { ok: true, nodeWorkspaceScope: 'personal' };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous-workspace-binding' };
  }
  const match = matches[0]!;
  if (!WIRE_WORKSPACE_ID_RE.test(match.workspaceId) || match.workspaceId.startsWith('ws:')) {
    return { ok: false, reason: 'invalid-workspace-id' };
  }
  return {
    ok: true,
    nodeWorkspaceScope: 'personal',
    workspaceId: match.workspaceId,
    ...(match.label ? { workspaceLabel: match.label } : {}),
  };
}
