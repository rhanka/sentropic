import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import type { PageVisibility } from '../../core/src/ports/pages.ts';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { SiteActor } from '../ports.ts';
import { RequestError } from '../request-error.ts';
import { createDownloadPlaces } from '../stream.ts';
import type { PagesArtifactsReaderHost } from './artifacts.ts';
import { type AccountState, administratorReason, closedByAdministrator, createPublicChecks, decide, lastDecision, type NextSuspension,
  type PublicChecksOptions, type Refusal, showAccepted, type Version } from './public-checks.ts';
import { type Reason, rulesRevision, type Verdict } from './public-rules.ts';
import { auditAccess, finalizeClient, principalOf, transaction } from './sharing.ts';

/** `private`: the named people. `public`: everyone, with the Sentropic header. `neutral`: everyone, the page alone. */
export type Visibility = PageVisibility['visibility'];
export type OpenVisibility = Exclude<Visibility, 'private'>;
export type PublicPage = { artifactId: string; releaseId: string; ownerId: string; visibility: OpenVisibility };
/** What everyone sees of a page that its owner opened. `waiting`: its present version has no verdict yet. */
export type PublicState = { visibility: OpenVisibility; publicState: 'open' | 'waiting' | 'refused';
  /** The version that visitors see now. */ publicReleaseId: string | null;
  /** Why the present version is refused. */ reasons: readonly Reason[];
  /** The owner, when the state was read with it. */ ownerId?: string };
export type WindowState = 'private' | 'checking' | 'open' | 'refused' | 'suspended';
export type OpenEligibility = 'allowed' | 'limit_exceeded' | 'suspended';
export const windowState = (check: PublicState['publicState'] | 'private'): WindowState => check === 'waiting' ? 'checking' : check;
export type VisibilityChange = { status: 'changed' | 'unchanged' | 'confirmation_required'; visibility: Visibility };

/** The present version was checked and stays closed. Nothing has changed. */
export class CheckRefused extends RequestError {
  readonly reasons: readonly Reason[];
  readonly counts: boolean;
  readonly next?: NextSuspension;
  constructor(reasons: readonly Reason[], counts = false, next?: NextSuspension) {
    super(409, 'check_refused');
    this.reasons = reasons;
    this.counts = counts;
    this.next = next;
  }
}

export class AccountRefused extends RequestError {
  readonly refusal: Refusal;
  readonly next?: NextSuspension;
  readonly counts: boolean;
  constructor(refusal: Refusal, next?: NextSuspension, releaseId?: string) {
    super(refusal.code === 'rate_limited' ? 429 : 403, refusal.code, { retryAfter: refusal.retryAfterSeconds ?? undefined });
    this.refusal = refusal;
    this.next = next;
    this.counts = Boolean(releaseId && refusal.reasons.some((reason) => reason.releaseId === releaseId));
  }
}

const missing = () => new RequestError(404, 'page_not_found');

/** Who may choose: the owner of the page. An administrator can only close it. */
const mayChange = (ownerId: string, principal: string, actor: SiteActor, wanted: Visibility) =>
  ownerId === principal || (wanted === 'private' && actor.admin && actor.emailVerified);

export type PublicPagesOptions = PublicChecksOptions & Partial<Pick<PagesArtifactsReaderHost, 'publications'>> & {
  site: string;
  /** The host name under which public pages live. */
  base: string;
  /** The deadline of each question of a visitor to the database. Absent: that of the pool. */
  lookupTimeoutMs?: number;
};

/** The pages open now, for the storage scope $2: active, with an accepted version and an owner who is not blocked. */
const openPages = `FROM pages_app.public_pages v
  JOIN artifacts.artifacts a ON a.id=v.artifact_id
  JOIN pages_app.public_checks k ON k.release_id=v.release_id AND k.verdict='ok'
  JOIN artifacts.releases r ON r.id=v.release_id AND r.artifact_id=a.id AND r.state='ready'
  JOIN pages_app.artifact_principals p ON p.storage_scope_id=a.storage_scope_id AND p.actor_id=a.owner_id AND p.approved
  WHERE a.storage_scope_id=$2 AND a.lifecycle_state='active' AND a.terminal_deleted_at IS NULL
    AND 'bad' IS DISTINCT FROM (${lastDecision('a.id')})`;

export type PageCheckRow = {
  owner_id?: string;
  visibility: OpenVisibility | null; present: string | null; shown: string | null;
  verdict: Verdict | null; reasons?: Reason[] | null; admin_closed: boolean;
};

// Shared with the lists, where a and c are the page and its current release pointer.
export const pageCheckColumns = `v.visibility, c.release_id AS present, visible.id AS shown, k.verdict,
  ('bad' IS NOT DISTINCT FROM (${lastDecision('a.id')})) AS admin_closed`;
export const pageCheckJoins = `LEFT JOIN pages_app.artifact_principals page_owner ON page_owner.storage_scope_id=a.storage_scope_id
    AND page_owner.actor_id=a.owner_id AND page_owner.approved AND a.lifecycle_state='active' AND a.terminal_deleted_at IS NULL
  LEFT JOIN pages_app.public_pages v ON v.artifact_id=a.id AND page_owner.actor_id IS NOT NULL
  LEFT JOIN pages_app.public_checks k ON k.release_id=c.release_id AND page_owner.actor_id IS NOT NULL
    AND (k.decided_by IS NOT NULL OR k.rules >= $3)
  LEFT JOIN pages_app.public_checks s ON s.release_id=v.release_id AND s.verdict='ok'
  LEFT JOIN artifacts.releases visible ON visible.id=s.release_id AND visible.artifact_id=a.id AND visible.state='ready'`;

function checkedState({ verdict, reasons, admin_closed }: PageCheckRow) {
  if (admin_closed && verdict === 'ok') return { verdict: 'refused' as const, reasons: [administratorReason] };
  return verdict ? { verdict, reasons: reasons ?? [] } : undefined;
}
function publicState(row: PageCheckRow): PublicState | undefined {
  const { visibility, present, shown, admin_closed, owner_id } = row;
  if (!visibility) return;
  const checked = checkedState(row);
  const refused = checked?.verdict === 'refused' || checked?.verdict === 'bad';
  return { visibility, publicState: refused ? 'refused' : shown && shown === present ? 'open' : 'waiting',
    publicReleaseId: admin_closed ? null : shown, reasons: refused ? checked?.reasons ?? [] : [],
    ...(owner_id ? { ownerId: owner_id } : {}) };
}

export function pageVisibility(visibility: Visibility, state?: PublicState, verdict?: Verdict): PageVisibility {
  return {
    visibility,
    publicState: state?.publicState ?? (verdict === 'bad' || verdict === 'refused' ? 'refused' : 'private'),
    olderVersionVisible: Boolean(state?.publicReleaseId && state.publicState !== 'open'),
  };
}

export function listedVisibility(row: PageCheckRow, includePrivateRefusal = true): PageVisibility {
  const access = pageVisibility(row.visibility ?? 'private', publicState(row), includePrivateRefusal ? checkedState(row)?.verdict : undefined);
  return row.admin_closed && access.publicState === 'refused' ? { ...access, publicClosed: true } : access;
}

/** The only place that decides whether everyone can open a page. */
export function createPublicPages({ pool, storageScopeId, content, protection, publications, site, base, lookupTimeoutMs,
  log = console.error }: PublicPagesOptions) {
  const checks = createPublicChecks({ pool, storageScopeId, content, protection, log });
  const { accounts } = checks.protection;
  // A step of the release creates the table (migrations/deploy.ts). Without it every page stays private, every
  // change fails, and this line tells the operator why.
  void pool.query('SELECT 1 FROM pages_app.public_pages LIMIT 0')
    .catch(() => log('Pages public pages are not available: their table cannot be read'));

  // Visitors ask in turn, with 3 of the 8 connections of the pool. A turn that does not come in 2 s, the wait
  // of the pool itself, is an error of the database: not public.
  const takeTurn = createDownloadPlaces({ max: 3, perAccount: 3, waitMs: 2000 });

  const lookup = `SELECT v.artifact_id AS "artifactId", r.id AS "releaseId",
    a.owner_id AS "ownerId", v.visibility ${openPages} AND v.artifact_id=$1`;

  /** What everyone may open now. Asked again at each request; undefined: not public. */
  async function publicPage(artifactId: string): Promise<PublicPage | undefined> {
    if (!pageIdPattern.test(artifactId)) return;
    const turn = await takeTurn(artifactId);
    if (!turn) return;
    try {
      const values = [artifactId, storageScopeId];
      // pg reads query_timeout but its types leave it out of a literal: hence the constant.
      const timed = { text: lookup, values, query_timeout: lookupTimeoutMs };
      const { rows } = await (lookupTimeoutMs === undefined ? pool.query<PublicPage>(lookup, values) : pool.query<PublicPage>(timed));
      return rows[0];
    } catch {
      return;
    } finally {
      turn.release();
    }
  }

  async function openLimitReached(tx: FinalizeTxClient, principal: string) {
    const { rows: [open] } = await tx.query<{ count: number }>(`SELECT count(*)::integer AS count FROM pages_app.public_pages v
      JOIN artifacts.artifacts a ON a.id=v.artifact_id WHERE a.storage_scope_id=$1 AND a.owner_id=$2
        AND a.lifecycle_state='active' AND a.terminal_deleted_at IS NULL`, [storageScopeId, principal]);
    return open.count >= checks.protection.maxOpenPages;
  }

  /** Refuses, or gives the present state. To open a private page, all that opening needs is checked here. */
  async function admit(tx: FinalizeTxClient, id: string, actor: SiteActor, wanted: Visibility, via: 'mcp' | 'site', lock: boolean) {
    const principal = principalOf(actor);
    const unit = createPostgresManagementUnit(tx);
    if (lock) await unit.lock(id);
    // One change at a time for an account: the count below stays true until the commit.
    const { rows: [account] } = await tx.query<{ approved: boolean }>(`SELECT approved FROM pages_app.artifact_principals
      WHERE storage_scope_id=$1 AND actor_id=$2 ${lock ? 'FOR UPDATE' : ''}`, [storageScopeId, principal]);
    if (!account?.approved) throw via === 'mcp' ? new RequestError(403, 'access_denied') : missing();
    const page = await unit.read(id);
    if (!page || page.acl.storageScopeId !== storageScopeId || page.terminal || page.state !== 'active' ||
        !mayChange(page.acl.ownerId, principal, actor, wanted)) throw missing();
    const { rows: [row] } = await tx.query<{ visibility: Visibility }>(
      'SELECT visibility FROM pages_app.public_pages WHERE artifact_id=$1', [id]);
    const visibility: Visibility = row ? row.visibility : 'private';
    const present = { artifactId: id, releaseId: page.currentReleaseId!, ownerId: page.acl.ownerId };
    if (wanted === 'private' || row) return { principal, visibility, present };
    if (via === 'site' && !actor.emailVerified) throw new RequestError(403, 'email_not_verified');
    if (via === 'site' && await closedByAdministrator(tx, id)) throw new CheckRefused([administratorReason]);
    const { rowCount: published } = await tx.query(
      `SELECT 1 FROM artifacts.releases WHERE artifact_id=$1 AND id=$2 AND state='ready'`, [id, page.currentReleaseId]);
    if (!published) throw new RequestError(409, 'not_published');
    if (await openLimitReached(tx, principal)) throw new RequestError(409, 'limit_exceeded');
    return { principal, visibility, present };
  }

  /** Before a page opens, and outside of the transaction that opens it: a check takes seconds. */
  async function checkFirst(artifactId: string, actor: SiteActor, wanted: Visibility) {
    const { present } = await transaction(pool, (client) => admit(finalizeClient(client), artifactId, actor, wanted, 'site', false));
    if (accounts) {
      const { suspension, next } = await accounts.state(present.ownerId);
      if (suspension) throw new AccountRefused(suspension, next, present.releaseId);
      const refused = await accounts.admit('open', present.ownerId);
      if (refused) throw new AccountRefused(refused, next);
    }
    const checked = await checks.check(present);
    if (checked?.verdict === 'refused' || checked?.verdict === 'bad') {
      const account = await accounts?.state(present.ownerId);
      if (account?.suspension) throw new AccountRefused(account.suspension, account.next, present.releaseId);
      throw new CheckRefused(checked.reasons, Boolean(accounts && checked.verdict === 'bad'), account?.next);
    }
    return present.releaseId;
  }

  /** `via`: a call through MCP cannot open a private page, its owner does it in a browser. */
  async function setVisibility(artifactId: string, actor: SiteActor, wanted: Visibility, via: 'mcp' | 'site'): Promise<VisibilityChange> {
    const checkedRelease = wanted !== 'private' && via === 'site' ? await checkFirst(artifactId, actor, wanted) : undefined;
    let newer: Version | undefined;
    const change = await transaction<VisibilityChange>(pool, async (client) => {
      const tx = finalizeClient(client);
      const { principal, visibility, present } = await admit(tx, artifactId, actor, wanted, via, true);
      if (checkedRelease && present.releaseId && present.releaseId !== checkedRelease) newer = present;
      if (visibility === wanted) {
        if (wanted !== 'private' && via === 'site') await showAccepted(tx, artifactId);
        return { status: 'unchanged', visibility };
      }
      if (visibility === 'private' && via === 'mcp') return { status: 'confirmation_required', visibility };
      if (wanted === 'private') await tx.query('DELETE FROM pages_app.public_pages WHERE artifact_id=$1', [artifactId]);
      else await tx.query(`INSERT INTO pages_app.public_pages (artifact_id, visibility, actor_id) VALUES ($1,$2,$3)
        ON CONFLICT (artifact_id) DO UPDATE SET visibility=excluded.visibility, actor_id=excluded.actor_id,
          changed_at=clock_timestamp()`, [artifactId, wanted, principal]);
      // A version published since the check has no verdict: visitors wait for its own.
      if (wanted !== 'private') await showAccepted(tx, artifactId);
      await auditAccess(tx, artifactId, principal, wanted);
      return { status: 'changed', visibility: wanted };
    });
    if (newer) {
      const failed = () => log('Pages check after opening failed');
      await checks.waitFor(follow(newer), failed).catch(failed);
    }
    return change;
  }

  /** The page as shown to somebody who may make this change. */
  async function look(artifactId: string, actor: SiteActor, wanted: Visibility, forShare = false) {
    const page = await transaction(pool, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tx = finalizeClient(client);
      const { principal, visibility, present } = await admit(tx, artifactId, actor, wanted, 'site', false);
      const { rows: [page] } = await tx.query<{ title: string | null; owner_id: string; blocked: boolean }>(
        `SELECT metadata->>'title' AS title, owner_id, NOT EXISTS (SELECT 1 FROM pages_app.artifact_principals p
          WHERE p.storage_scope_id=a.storage_scope_id AND p.actor_id=a.owner_id AND p.approved) AS blocked
        FROM artifacts.artifacts a WHERE id=$1`, [artifactId]);
      // What an administrator decides on: the present version, with what was found in it.
      const [row] = await readStates([artifactId], tx);
      const currentCheck = row && checkedState(row);
      const review = actor.admin && actor.emailVerified && present.releaseId && row
        ? { verdict: null, reasons: [], ...currentCheck, releaseId: present.releaseId } : undefined;
      const isOwner = page.owner_id === principal;
      const limitReached = forShare && isOwner ? await openLimitReached(tx, principal) : undefined;
      return { visibility, title: page.title ?? '', isOwner, blocked: page.blocked, review, limitReached,
        ownerId: page.owner_id, version: present.releaseId,
        state: row && publicState(row), currentCheck };
    });
    // Without a state: private, or closed by a block.
    const { ownerId, version, limitReached, ...details } = page;
    const account: AccountState | undefined = page.blocked || (forShare && !page.isOwner) ? undefined : await accounts?.state(ownerId);
    const causedSuspension = Boolean(version && account?.suspension?.reasons.some((reason) => reason.releaseId === version));
    const openEligibility: OpenEligibility | undefined = limitReached === undefined ? undefined
      : limitReached ? 'limit_exceeded' : account?.suspension ? 'suspended' : 'allowed';
    return { ...details, checkedReleaseId: version ?? null, account, causedSuspension, openEligibility };
  }

  /** An administrator accepts or refuses a version, on their own account too. */
  async function setAccepted(artifactId: string, releaseId: string, actor: SiteActor, accepted: boolean) {
    const { principal, ownerId, changed } = await transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      const { principal, present, visibility } = await admit(tx, artifactId, actor, 'private', 'site', true);
      if (!actor.admin || !actor.emailVerified || releaseId !== present.releaseId || (!accepted && visibility === 'private')) throw missing();
      const { rows: [check] } = await tx.query<{ verdict: Verdict | null; decided_by: string | null }>(
        'SELECT verdict, decided_by FROM pages_app.public_checks WHERE release_id=$1 AND (decided_by IS NOT NULL OR rules >= $2)', [releaseId, rulesRevision]);
      if (!check?.verdict) throw missing();
      const closed = await closedByAdministrator(tx, artifactId);
      const refused = closed || check?.verdict === 'refused' || check?.verdict === 'bad';
      const ownerId = present.ownerId;
      if (check?.decided_by && check.verdict === (accepted ? 'ok' : 'bad') && !(accepted && closed)) return { principal, ownerId, changed: false };
      if (refused !== accepted) throw missing();
      await decide(tx, { artifactId, releaseId }, principal, accepted);
      await auditAccess(tx, artifactId, principal, accepted ? 'accept' : 'refuse');
      return { principal, ownerId, changed: true };
    });
    if (accepted) await accounts?.cancel(ownerId, releaseId, principal);
    else if (changed) await checks.strike(ownerId, releaseId, [administratorReason]);
  }

  async function liftSuspension(artifactId: string, actor: SiteActor) {
    if (!accounts || !actor.admin || !actor.emailVerified) throw missing();
    const { principal, present } = await transaction(pool, (client) => admit(finalizeClient(client), artifactId, actor, 'private', 'site', false));
    if (!await accounts.status(present.ownerId)) return;
    await accounts.lift(present.ownerId, principal);
    await auditAccess(finalizeClient(pool), artifactId, principal, 'lift');
  }

  /** For an administrator: the account that owns a page, deleted or not. */
  async function ownerOf(tx: FinalizeTxClient, artifactId: string, actor: SiteActor, lock = false) {
    const principal = principalOf(actor);
    const { rows: [account] } = await tx.query<{ owner_id: string; approved: boolean; title: string | null }>(`SELECT p.actor_id AS owner_id, p.approved,
        a.metadata->>'title' AS title
      FROM artifacts.artifacts a JOIN pages_app.artifact_principals p ON p.storage_scope_id=a.storage_scope_id AND p.actor_id=a.owner_id
      WHERE a.id=$1 AND a.storage_scope_id=$2 AND EXISTS (SELECT 1 FROM pages_app.artifact_principals me
        WHERE me.storage_scope_id=$2 AND me.actor_id=$3 AND me.approved) ${lock ? 'FOR UPDATE OF p' : ''}`,
    [artifactId, storageScopeId, principal]);
    if (!account || !actor.admin || !actor.emailVerified) throw missing();
    if (account.owner_id === principal) throw new RequestError(409, 'own_account');
    return { principal, ownerId: account.owner_id, blocked: !account.approved, title: account.title ?? '' };
  }

  /** A blocked account reads and publishes nothing, and its public pages close. A new sign-in does not change that. */
  async function setBlocked(artifactId: string, actor: SiteActor, wanted: boolean) {
    await transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      const { principal, ownerId, blocked } = await ownerOf(tx, artifactId, actor, true);
      // Unblocking also clears rows left by servers that only changed the account flag.
      if (wanted || blocked) await tx.query(`DELETE FROM pages_app.public_pages v USING artifacts.artifacts a
        WHERE v.artifact_id=a.id AND a.storage_scope_id=$1 AND a.owner_id=$2`, [storageScopeId, ownerId]);
      if (blocked === wanted) return;
      await tx.query('UPDATE pages_app.artifact_principals SET approved=$3 WHERE storage_scope_id=$1 AND actor_id=$2',
        [storageScopeId, ownerId, !wanted]);
      await auditAccess(tx, artifactId, principal, wanted ? 'block' : 'unblock');
    });
  }

  async function readStates(ids: readonly string[], tx = finalizeClient(pool)) {
    if (!ids.length) return [];
    const { rows } = await tx.query<PageCheckRow & { artifact_id: string }>(
      `SELECT a.id AS artifact_id, a.owner_id AS owner_id, ${pageCheckColumns}, k.reasons FROM artifacts.artifacts a
      LEFT JOIN artifacts.artifact_current c ON c.artifact_id=a.id
      ${pageCheckJoins}
      WHERE a.storage_scope_id=$2 AND page_owner.actor_id IS NOT NULL AND a.terminal_deleted_at IS NULL
        AND a.id = ANY($1::uuid[])`, [ids, storageScopeId, rulesRevision]);
    return rows;
  }

  /** The state of each page that its owner opened, and that no block or deletion closes. */
  async function openAmong(ids: readonly string[]): Promise<Map<string, PublicState>> {
    const result = new Map<string, PublicState>();
    for (const row of await readStates(ids)) {
      const state = publicState(row);
      if (state) result.set(row.artifact_id, state);
    }
    return result;
  }

  /** Checks a version of a page already open, and shows it when it is accepted. */
  async function follow(version: Version) {
    if ((await checks.check(version))?.verdict === 'ok') await checks.show(version.artifactId);
  }

  publications?.({
    async after(artifactId) {
      await checks.waitFor((async () => {
        const { rows: [version] } = await pool.query<Version>(`SELECT a.id AS "artifactId", c.release_id AS "releaseId", a.owner_id AS "ownerId"
          FROM pages_app.public_pages v JOIN artifacts.artifacts a ON a.id=v.artifact_id JOIN artifacts.artifact_current c ON c.artifact_id=a.id
          WHERE a.id=$1 AND a.storage_scope_id=$2`, [artifactId, storageScopeId]);
        if (version) await follow(version);
      })(), () => log('Pages check after a publication failed'));
    },
    /** What a stop, a new rule or a silent storage left behind, the oldest first. */
    async everyMinute() {
      const { rows } = await pool.query<Version>(`SELECT DISTINCT a.id AS "artifactId", x.release_id AS "releaseId", a.owner_id AS "ownerId", k.checked_at
        FROM pages_app.public_pages v JOIN artifacts.artifacts a ON a.id=v.artifact_id JOIN artifacts.artifact_current c ON c.artifact_id=a.id
        JOIN pages_app.artifact_principals p ON p.storage_scope_id=a.storage_scope_id AND p.actor_id=a.owner_id AND p.approved
        CROSS JOIN LATERAL (VALUES (c.release_id), (v.release_id)) AS x (release_id)
        LEFT JOIN pages_app.public_checks k ON k.release_id=x.release_id
        WHERE a.storage_scope_id=$1 AND a.lifecycle_state='active' AND a.terminal_deleted_at IS NULL AND x.release_id IS NOT NULL
          AND (k.verdict IS NULL OR (k.decided_by IS NULL AND k.rules < $2)
            OR (k.verdict='ok' AND x.release_id=c.release_id AND v.release_id IS DISTINCT FROM c.release_id
              AND 'bad' IS DISTINCT FROM (${lastDecision('a.id')})))
        ORDER BY k.checked_at NULLS FIRST LIMIT 20`, [storageScopeId, rulesRevision]);
      for (const version of rows) await follow(version).catch(() => log('Pages check of an open page failed'));
    },
    stop: checks.stop,
  });

  return {
    publicPage, setVisibility, look, openAmong, setBlocked, setAccepted, liftSuspension,
    /** What the owner may be told: the number of open pages, and where to write. */
    settings: { maxOpenPages: checks.protection.maxOpenPages, contact: checks.protection.contact },
    /** For an administrator: the title of the page, and whether the account of its owner is blocked. */
    async lookAtOwner(artifactId: string, actor: SiteActor) {
      const { title, blocked } = await ownerOf(finalizeClient(pool), artifactId, actor);
      return { title, blocked };
    },
    publicUrl: (artifactId: string, visibility: OpenVisibility) =>
      visibility === 'neutral' ? `https://${artifactId}.${base}/` : `${site}/p/${artifactId}`,
  };
}

export type PublicPages = ReturnType<typeof createPublicPages>;
