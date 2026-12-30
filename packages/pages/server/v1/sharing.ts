import type { Pool, PoolClient } from 'pg';
import { audienceOf, canManageAccess } from '@sentropic/artifacts/server/access';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { ArtifactOperationError } from '@sentropic/artifacts/server/outcome-contract';
import { maskEmailHint, type PrincipalDirectoryPort } from '@sentropic/artifacts/server/ports';
import { normalizeEmail } from '../../core/src/email.ts';
import type { PageAccessChange, PageAccessEntry, PeopleLookup, ShareRole } from '../../core/src/ports/pages.ts';
import { userKeyFor } from '../adapters/s3.ts';
import type { SiteActor, SiteSession } from '../ports.ts';
import { RequestError } from '../request-error.ts';

export type PagesSharingOptions = {
  pool: Pool;
  storageScopeId: 'pages-preprod' | 'pages-prod';
  directory: PrincipalDirectoryPort;
  approved(principalId: string, tx?: FinalizeTxClient): Promise<boolean>;
  // Exact, normalized, approved matches, up to two. The directory must serialize
  // this lookup with verified-email updates on the supplied transaction.
  verifiedEmailMatches(email: string, tx: FinalizeTxClient): Promise<readonly string[]>;
  countLookup(actorId: string): Promise<void>;
  policyRevision(tx?: FinalizeTxClient): Promise<string>;
};

export const principalOf = (actor: SiteSession) => userKeyFor(actor.iss, actor.sub);
const denied = () => new RequestError(403, 'forbidden');
const missing = () => new RequestError(404, 'page_not_found');
const notShareable = () => new RequestError(400, 'person_not_shareable');

/** `call`: a change through MCP. A grant then sets the role, and the receipt carries the role of each person. */
export function createPagesManagementUnit(tx: FinalizeTxClient, call?: { actorId: string; role?: ShareRole }) {
  const unit = createPostgresManagementUnit(tx);
  return {
    ...unit,
    async setAccess(...args: Parameters<typeof unit.setAccess>) {
      if (audienceOf(args[1]) !== 'user') {
        throw new ArtifactOperationError('unauthorized_at_commit', { refusal: {
          allowed: false, reason: 'denied', publicCode: 'access_denied', status: 403, retriable: false,
        } });
      }
      const output = await unit.setAccess(...args);
      if (!call) return output;
      const [id, principal, action] = args;
      const role = action === 'grant' ? call.role : undefined;
      const moved = role ? (await tx.query(`UPDATE pages_app.access_roles SET role=$3
        WHERE artifact_id=$1 AND principal_id=$2 AND role<>$3`, [id, principal, role])).rowCount : 0;
      const changed = output.changed || moved > 0;
      const { rows } = await tx.query<RoleRow>('SELECT * FROM pages_app.access_roles WHERE artifact_id=$1', [id]);
      const roles = new Map(rows.map((row) => [row.principal_id, row]));
      if (role && changed) await auditAccess(tx, id, call.actorId, role, roles.get(principal)?.grant_id);
      return { ...output, changed, grants: output.grants.map((grant) => ({ ...grant, role: roles.get(grant.principalId)?.role })) };
    },
  };
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    const value = await work(client);
    destroy = true;
    await client.query('COMMIT');
    destroy = false;
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    throw error;
  } finally {
    client.release(destroy);
  }
}

// pg uses a nullable row count for statements without results.
export const finalizeClient = (client: Pick<PoolClient, 'query'>): FinalizeTxClient => ({
  async query<T>(sql: string, params: readonly unknown[]) {
    const result = await client.query(sql, [...params]);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  },
});

export function auditAccess(client: FinalizeTxClient, id: string, actor: string,
  action: 'invite' | 'redeem' | 'revoke' | 'withdraw' | 'public' | 'neutral' | 'private' | 'block' | 'unblock' |
    'accept' | 'refuse' | 'lift' | ShareRole, grantId: string | null = null) {
  return client.query('INSERT INTO pages_app.access_audit (artifact_id, actor_id, action, grant_id) VALUES ($1,$2,$3,$4)',
    [id, actor, action, grantId]);
}

type RoleRow = { grant_id: string; principal_id: string; role: ShareRole };
type Invitation = { grant_id: string; email: string; role: ShareRole; grantor_id: string; expires_at: Date };
type AccessStatus = 'invited' | 'access_given' | 'role_changed' | 'unchanged';
/** No `grantId`: the address of the owner, who needs no access. `expiresAt`: only for an invitation. */
export type InviteResult = { status: AccessStatus; registered: boolean; role: ShareRole; grantId?: string; expiresAt?: string };

/** The invitations still open. `registered`: Pages knows the address, whatever the age of its last sign-in. */
export async function pendingInvitations(tx: FinalizeTxClient, id: string, storageScopeId: string) {
  return (await tx.query<Invitation & { registered: boolean }>(`SELECT i.*, EXISTS (SELECT 1 FROM pages_app.artifact_principals p
      WHERE p.storage_scope_id=$2 AND p.email=i.email) AS registered FROM pages_app.invitations i
    WHERE i.artifact_id=$1 AND i.expires_at>clock_timestamp() ORDER BY i.grant_id`, [id, storageScopeId])).rows;
}

export function createPagesSharing({ pool, storageScopeId, directory, approved, verifiedEmailMatches,
  countLookup, policyRevision }: PagesSharingOptions) {
  async function manager(tx: FinalizeTxClient, id: string, actor: SiteActor, lock = false, proven = actor.emailVerified) {
    const unit = createPagesManagementUnit(tx);
    if (lock) await unit.lock(id);
    const target = await unit.read(id);
    const principal = principalOf(actor);
    if (!target || target.acl.storageScopeId !== storageScopeId || target.terminal ||
        target.state !== 'active' || !proven || !await approved(principal, tx) ||
        (target.acl.ownerId !== principal && !actor.admin)) throw missing();
    return { unit, target, principal, owner: target.acl.ownerId === principal };
  }

  async function namedGrant(tx: FinalizeTxClient, unit: ReturnType<typeof createPostgresManagementUnit>,
    id: string, actor: string, principal: string, action: 'grant' | 'revoke') {
    const result = await unit.setAccess(id, principal, action, new Date().toISOString());
    if (result.changed) await unit.recordEvent({ artifactId: id, actorId: actor, action, audience: 'user',
      principalId: principal, policyRevision: await policyRevision(tx) });
    return result.changed;
  }

  async function setBoundRole(tx: FinalizeTxClient, id: string, principal: string, role: ShareRole, grantId?: string) {
    return (await tx.query<{ grant_id: string }>(`UPDATE pages_app.access_roles SET role=$3,
      grant_id=COALESCE($4,grant_id) WHERE artifact_id=$1 AND principal_id=$2 RETURNING grant_id`,
    [id, principal, role, grantId ?? null])).rows[0].grant_id;
  }

  /** Gives access, or moves the role of an existing one. Without a role: `commenter`, and an existing role stays. */
  async function giveAccess(tx: FinalizeTxClient, unit: ReturnType<typeof createPostgresManagementUnit>,
    id: string, actor: string, principal: string, wanted?: ShareRole) {
    const given = await namedGrant(tx, unit, id, actor, principal, 'grant');
    const { rows: [bound] } = await tx.query<RoleRow>(
      'SELECT * FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2', [id, principal]);
    const role = wanted ?? (given ? 'commenter' : bound.role);
    const status: AccessStatus = given ? 'access_given' : role === bound.role ? 'unchanged' : 'role_changed';
    if (status !== 'unchanged') {
      await setBoundRole(tx, id, principal, role);
      await auditAccess(tx, id, actor, role, bound.grant_id);
    }
    return { status, role, grantId: bound.grant_id };
  }

  /** Known to Pages: a line of the directory has this address, whatever its age. */
  async function isRegistered(tx: FinalizeTxClient, email: string) {
    return (await tx.query(`SELECT 1 FROM pages_app.artifact_principals
      WHERE storage_scope_id=$1 AND email=$2 LIMIT 1`, [storageScopeId, email])).rowCount > 0;
  }

  /** The owner of the page, with a proven address. An MCP token carries no such proof: the directory does. */
  async function sender(tx: FinalizeTxClient, id: string, actor: SiteActor, via: 'site' | 'mcp', lock = false) {
    const access = await manager(tx, id, actor, lock, via === 'mcp' || actor.emailVerified);
    if (!access.owner) throw via === 'mcp' ? missing() : denied();
    if (via === 'mcp' && !(await tx.query(`SELECT 1 FROM pages_app.artifact_principals WHERE storage_scope_id=$1
      AND actor_id=$2 AND approved AND verified_email_at IS NOT NULL`, [storageScopeId, access.principal])).rowCount) {
      throw new RequestError(403, 'access_denied');
    }
    return access;
  }

  /** The only place that gives access by address, for the Share window and for MCP. */
  async function invite(id: string, actor: SiteActor, person: { email: string; role?: ShareRole },
    via: 'site' | 'mcp'): Promise<InviteResult> {
    const email = normalizeEmail(person.email);
    await transaction(pool, (client) => sender(finalizeClient(client), id, actor, via));
    if (!email) throw new RequestError(400, 'invalid_email');
    await countLookup(principalOf(actor));
    return transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      const matches = await verifiedEmailMatches(email, tx);
      const { unit, principal } = await sender(tx, id, actor, via, true);
      if (matches.length > 1) throw notShareable();
      const [recipient] = matches;
      if (recipient) {
        if (recipient === principal) return { status: 'unchanged', registered: true, role: person.role ?? 'commenter' };
        const given = await giveAccess(tx, unit, id, principal, recipient, person.role);
        await client.query('DELETE FROM pages_app.invitations WHERE artifact_id=$1 AND email=$2', [id, email]);
        return { ...given, registered: true };
      }
      const registered = await isRegistered(tx, email);
      const answer = (status: AccessStatus, { role, grant_id, expires_at }: Invitation): InviteResult =>
        ({ status, registered, role, grantId: grant_id, expiresAt: expires_at.toISOString() });
      const { rows: [invited] } = await client.query<Invitation>(`INSERT INTO pages_app.invitations
        (artifact_id,email,grantor_id,role,expires_at) VALUES ($1,$2,$3,$4,clock_timestamp()+interval '30 days')
        ON CONFLICT (artifact_id,email) DO UPDATE SET grant_id=EXCLUDED.grant_id,
          grantor_id=EXCLUDED.grantor_id,role=EXCLUDED.role,expires_at=EXCLUDED.expires_at
        WHERE invitations.expires_at<=clock_timestamp() RETURNING *`,
      [id, email, principal, person.role ?? 'commenter']);
      if (invited) {
        await auditAccess(tx, id, principal, 'invite', invited.grant_id);
        return answer('invited', invited);
      }
      const { rows: [moved] } = await client.query<Invitation>(`UPDATE pages_app.invitations SET role=$3
        WHERE artifact_id=$1 AND email=$2 AND role<>$3 RETURNING *`, [id, email, person.role ?? null]);
      if (moved) {
        await auditAccess(tx, id, principal, moved.role, moved.grant_id);
        return answer('role_changed', moved);
      }
      const { rows: [current] } = await client.query<Invitation>(
        'SELECT * FROM pages_app.invitations WHERE artifact_id=$1 AND email=$2', [id, email]);
      return answer('unchanged', current);
    });
  }

  /** Ends an invitation that nobody accepted yet. */
  async function cancelInvitation(id: string, actor: SiteActor, invitationId: string) {
    await transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      const { principal, owner } = await manager(tx, id, actor, true, true);
      if (!owner) throw missing();
      const { rowCount } = await tx.query(`DELETE FROM pages_app.invitations
        WHERE artifact_id=$1 AND grant_id=$2 AND expires_at>clock_timestamp()`, [id, invitationId]);
      if (rowCount) {
        await auditAccess(tx, id, principal, 'revoke', invitationId);
        return;
      }
      // An accepted invitation gives its identifier to the access.
      const accepted = await tx.query('SELECT 1 FROM pages_app.access_roles WHERE artifact_id=$1 AND grant_id=$2', [id, invitationId]);
      throw accepted.rowCount ? new RequestError(409, 'conflict',
        { message: 'Already accepted: use artifacts_set_access with action=revoke.' }) : missing();
    });
  }

  return {
    invite, cancelInvitation,
    async lookup(id: string, actor: SiteActor, query: string): Promise<PeopleLookup> {
      await transaction(pool, (client) => manager(finalizeClient(client), id, actor));
      await countLookup(principalOf(actor));
      const search = query.trim();
      const exactEmail = normalizeEmail(search);
      if (!exactEmail && (search.length < 2 || search.length > 120 || search.includes('@'))) return { people: [] };
      const candidates = await directory.searchPeople(storageScopeId, exactEmail ?? search, 10);
      const rows = exactEmail ? candidates.filter(({ email }) => normalizeEmail(email) === exactEmail) : candidates;
      const projected = rows.map(({ userRef, displayName, email }) =>
        ({ userRef, displayName, emailHint: email ? maskEmailHint(email) : '' }));
      const people = projected.map((person) => ({
        ...person,
        ...(projected.some((other) => other !== person && other.displayName === person.displayName &&
          other.emailHint === person.emailHint) && { requiresEmail: true as const }),
      }));
      return exactEmail ? { people, registered: await isRegistered(finalizeClient(pool), exactEmail) } : { people };
    },
    async list(id: string, actor: SiteActor): Promise<PageAccessEntry[]> {
      const { roles, pending } = await transaction(pool, async (client) => {
        const tx = finalizeClient(client);
        await manager(tx, id, actor, true);
        const roles = await client.query<RoleRow>('SELECT * FROM pages_app.access_roles WHERE artifact_id=$1 ORDER BY grant_id', [id]);
        return { roles: roles.rows, pending: await pendingInvitations(tx, id, storageScopeId) };
      });
      const bound = await Promise.all(roles.map(async ({ grant_id, principal_id, role }) => {
        const person = await directory.describePrincipal(storageScopeId, principal_id);
        return { grantId: grant_id, role, pending: false, displayName: person?.displayName ?? 'Membre',
          emailHint: person?.email ? maskEmailHint(person.email) : '' };
      }));
      return [...bound, ...pending.map(({ grant_id, role, email, registered }) =>
        ({ grantId: grant_id, role, displayName: '', emailHint: maskEmailHint(email), pending: true, registered }))];
    },
    async change(id: string, actor: SiteActor, change: PageAccessChange) {
      if ('email' in change) {
        await invite(id, actor, change, 'site');
        return;
      }
      let directoryRecipient: string | undefined;
      if ('userRef' in change) {
        await transaction(pool, (client) => manager(finalizeClient(client), id, actor));
        // The directory's opaque reference is stable. Release the connection
        // before the directory lookup, then recheck approval in the write unit.
        directoryRecipient = await directory.resolvePrincipal(storageScopeId, change.userRef);
      }
      await transaction(pool, async (client) => {
        const tx = finalizeClient(client);
        const { unit, target, principal, owner } = await manager(tx, id, actor, true);
        if ('userRef' in change) {
          if (!owner) throw denied();
          const recipient = directoryRecipient;
          if (!recipient || !/^[0-9a-f]{64}$/.test(recipient) || !await approved(recipient, tx)) throw notShareable();
          if (recipient !== principal) await giveAccess(tx, unit, id, principal, recipient, change.role);
          return;
        }
        const grantId = 'revoke' in change ? change.revoke : change.grantId;
        const { rows: [bound] } = await client.query<RoleRow>(
          'SELECT * FROM pages_app.access_roles WHERE artifact_id=$1 AND grant_id=$2', [id, grantId]);
        const { rows: [pending] } = await client.query<Invitation>(`SELECT * FROM pages_app.invitations
          WHERE artifact_id=$1 AND grant_id=$2 AND expires_at>clock_timestamp()`, [id, grantId]);
        if (!bound && !pending) throw missing();
        if ('revoke' in change) {
          if (!canManageAccess({ acl: target.acl, actorId: principal, action: 'revoke',
            principalId: bound?.principal_id ?? 'pending', actorIsAdmin: actor.admin })) throw denied();
          if (bound) await namedGrant(tx, unit, id, principal, bound.principal_id, 'revoke');
          if (pending) await client.query('DELETE FROM pages_app.invitations WHERE grant_id=$1', [grantId]);
          await auditAccess(tx, id, principal, 'revoke', grantId);
          return;
        }
        if (!owner && change.role !== 'viewer') throw denied();
        if (bound) await setBoundRole(tx, id, bound.principal_id, change.role);
        if (pending) await client.query('UPDATE pages_app.invitations SET role=$2 WHERE grant_id=$1', [grantId, change.role]);
        await auditAccess(tx, id, principal, change.role, grantId);
      });
    },
    async redeem(session: SiteSession) {
      const email = session.emailVerified ? normalizeEmail(session.email) : undefined;
      if (!email) return;
      const principal = principalOf(session);
      const { rows } = await pool.query<{ artifact_id: string }>(`SELECT i.artifact_id FROM pages_app.invitations i
        JOIN artifacts.artifacts a ON a.id=i.artifact_id
        WHERE i.email=$1 AND i.expires_at>clock_timestamp() AND a.storage_scope_id=$2 ORDER BY i.artifact_id`, [email, storageScopeId]);
      for (const { artifact_id: id } of rows) {
        await transaction(pool, async (client) => {
          const tx = finalizeClient(client);
          const matches = await verifiedEmailMatches(email, tx);
          if (matches.length !== 1 || matches[0] !== principal) return;
          const unit = createPagesManagementUnit(tx);
          await unit.lock(id);
          const target = await unit.read(id);
          if (!target || target.acl.storageScopeId !== storageScopeId || target.terminal || target.state !== 'active') return;
          if (!await approved(principal, tx) || principal === target.acl.ownerId ||
              !await approved(target.acl.ownerId, tx)) return;
          const { rows: [invite] } = await client.query<Invitation>(`DELETE FROM pages_app.invitations
            WHERE artifact_id=$1 AND email=$2 AND grantor_id=$3 AND expires_at>clock_timestamp() RETURNING *`,
          [id, email, target.acl.ownerId]);
          if (!invite) return;
          // Somebody who had access all along keeps its identifier, and takes the role of the invitation.
          const given = await namedGrant(tx, unit, id, invite.grantor_id, principal, 'grant');
          await setBoundRole(tx, id, principal, invite.role, given ? invite.grant_id : undefined);
          await auditAccess(tx, id, principal, 'redeem', invite.grant_id);
        });
      }
    },
  };
}
