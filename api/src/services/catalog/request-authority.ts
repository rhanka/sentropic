import { createHash } from 'node:crypto';
import type { AuthUser } from '../../middleware/auth';
import { createFreshDecisionProducer } from '@sentropic/cluster-mesh';
import { runCmIdentityRead } from '../identity/cm-transaction';
import { compositeCatalogRegistry, prepareHostRegistryCatalog } from '../skills/catalog';
import { createCatalogContextResolver, type CatalogContextInput } from './request-context';

/** F15: the fresh per-request decision producer (A2.3) is the ONLY authority for
 * catalog/tool access. The legacy SQL join over `user_sessions`/`users`/
 * `workspace_memberships`/`tenant_memberships`/`tenants` is gone — those tables
 * are dropped by control migration 0015; every input is read from the CM stores.
 *
 * A refusal yields an EMPTY tool set (never a partial catalogue): the producer
 * owns that rule, and this module denies the context outright on refusal.
 * W4.a intentionally binds turns to conversation + current account/memberships, not
 * login liveness: logout or login expiry does not stop a running turn;
 * conversation/account/membership revocation does.
 */

const baseToolNames = (): string[] => {
  const names = compositeCatalogRegistry.list().flatMap(entry =>
    entry.kind === 'skill' ? entry.skill.tools.map(tool => tool.name)
      : entry.kind === 'tool' ? [entry.metadata.name] : []);
  return [...new Set(['search_skills', 'search_catalog', 'batch_create_organizations', ...names])];
};

const resolve = createCatalogContextResolver(async input => {
  // Resolve filesystem assets before the replayable database callback. Every public
  // identifier, including artifact tools, passes through the F15 catalog mapping.
  const registry = process.env.APP_ARTIFACT_HOST_ENABLED === '1' ? await prepareHostRegistryCatalog() : null;
  // The first-party catalog invokes the artifact transport directly. Only the OAuth
  // MCP dispatcher has a product runner, even though both share the compiled plan.
  const hostTools = registry ? [...registry.tools].flatMap(([name, tool]) =>
    tool.providerId === 'sentropic.artifacts' ? [name] : []) : [];
  const toolNames = Object.freeze([...new Set([...baseToolNames(), ...hostTools])]);
  return runCmIdentityRead(async tx => {
  const producer = createFreshDecisionProducer({ accounts: tx.stores.accounts, sessions: tx.stores.sessions,
    tenants: tx.stores.tenants, memberships: tx.stores.memberships, workspaces: tx.stores.workspaces,
    workspaceMembers: tx.stores.workspaceMembers, conversations: tx.conversations,
    catalog: { toolsForDecision: decision => toolNames.filter(name =>
      name !== 'batch_create_organizations' || ['editor', 'admin'].includes(decision.workspaceRole)) } });
  const now = new Date().toISOString();
  let conversationSessionId: string | undefined;
  if (input.kind === 'turn') {
    const result = await tx.hostTransaction.query<{ cm_conversation_session_id: string | null }>(
      `SELECT cm_conversation_session_id FROM public.chat_sessions WHERE id = $1 AND user_id = $2 AND workspace_id = $3`,
      [input.sessionId, input.userId, input.workspaceId]);
    conversationSessionId = result.rows[0]?.cm_conversation_session_id ?? undefined;
    if (!conversationSessionId) throw new Error('catalog_access_denied');
  }
  const fresh = await producer.decide(
    input.kind === 'http'
      ? { inputKind: 'first_party_http', userId: input.userId, workspaceId: input.workspaceId, sessionId: input.sessionId }
      : { inputKind: 'conversation_turn', userId: input.userId, workspaceId: input.workspaceId, conversationSessionId: conversationSessionId! },
    now,
  );
  if (!fresh.decision.allow) throw new Error('catalog_access_denied');
  const { decision } = fresh;

  const membership = await tx.stores.memberships.findApprovedMembership(input.userId, decision.tenantId);
  if (!membership) throw new Error('catalog_access_denied');
  const { rows: [wsRow] } = await tx.hostTransaction.query<{ type: string }>(
    'SELECT type FROM public.workspaces WHERE id = $1 AND hidden_at IS NULL', [input.workspaceId]);
  if (!wsRow) throw new Error('catalog_access_denied');

  const policyVersion = createHash('sha256').update(
    [decision.tid, decision.tenantRole, decision.workspaceRole, membership.updatedAt, decision.scopes.join(',')].join('|'),
  ).digest('hex');

  return { tenantId: decision.tenantId, membershipRef: `${input.workspaceId}:${input.userId}:${decision.workspaceRole}`,
    consentRef: `first-party:${input.kind}:${conversationSessionId ?? input.sessionId}`,
    policyVersion,
    roles: [decision.workspaceRole], workspaceType: wsRow?.type, readOnly: !['editor', 'admin'].includes(decision.workspaceRole),
    allowedTools: [...new Set(fresh.allowedTools)] };
  });
});

export const resolveHttpCatalogContext = (user: AuthUser) => resolve({ kind: 'http',
  userId: user?.userId, sessionId: user?.sessionId, workspaceId: user?.workspaceId });

export const resolveTurnCatalogContext = (turn: Omit<CatalogContextInput, 'kind'>) =>
  resolve({ ...turn, kind: 'turn' });
