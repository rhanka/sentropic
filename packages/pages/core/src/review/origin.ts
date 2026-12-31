// One definition of a comment origin, shared by the server, the MCP list, the
// export and the reader shell (no node builtins: the shell bundles this file).
// The origin is read from the latest revision's attribution, which the server
// alone chooses; no client input carries one. Anything that is not exactly one
// of the stored values below is 'unknown', never page or approved.
export type CommentOrigin = 'page' | 'ai' | 'ai_approved' | 'unknown';
export interface CommentApproval { by: string; at: string; sameText: boolean }

export const PAGE_ATTRIBUTION = { variant: 'human', assertionClass: 'self-declared', evidence: 'user-account' } as const;
export const AI_ATTRIBUTION = { variant: 'ai', assertionClass: 'self-declared', evidence: 'mcp-access-token' } as const;
export const AI_APPROVED_SAME_TEXT_ATTRIBUTION = { variant: 'ai', assertionClass: 'human-approved', evidence: 'site-session-same-text' } as const;
export const AI_APPROVED_NEW_TEXT_ATTRIBUTION = { variant: 'ai', assertionClass: 'human-approved', evidence: 'site-session-new-text' } as const;

export function sameCommentText(first: string, second: string): boolean {
  return first.replace(/\r\n?/g, '\n') === second.replace(/\r\n?/g, '\n');
}

function exact(attribution: unknown, value: Record<string, string>): boolean {
  if (typeof attribution !== 'object' || attribution === null || Array.isArray(attribution)) return false;
  const found = attribution as Record<string, unknown>;
  return Object.keys(found).length === Object.keys(value).length &&
    Object.entries(value).every(([key, expected]) => found[key] === expected);
}

export function originOf(attribution: unknown): CommentOrigin {
  if (exact(attribution, PAGE_ATTRIBUTION)) return 'page';
  if (exact(attribution, AI_ATTRIBUTION)) return 'ai';
  if (exact(attribution, AI_APPROVED_SAME_TEXT_ATTRIBUTION) ||
      exact(attribution, AI_APPROVED_NEW_TEXT_ATTRIBUTION)) return 'ai_approved';
  return 'unknown';
}

// by/at name the genesis author because only that account can approve today;
// if approval ever widens, derive both from the head revision's registration.
export function approvalOf(attribution: unknown, by: string, at: string | null): CommentApproval | null {
  if (at === null) return null;
  if (exact(attribution, AI_APPROVED_SAME_TEXT_ATTRIBUTION)) return { by, at, sameText: true };
  if (exact(attribution, AI_APPROVED_NEW_TEXT_ATTRIBUTION)) return { by, at, sameText: false };
  return null;
}
