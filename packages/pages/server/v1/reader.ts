import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  ACTIVATION_MAX_TTL_SECONDS, createPostgresActivationStore, type BrowserFlowBinding,
} from '@sentropic/artifacts/adapters/postgres-activation';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import { createPostgresReaderConsentStore } from '@sentropic/artifacts/adapters/postgres-reader-consent';
import { CONTENT_GRANT_TTL_SECONDS, createHmacGrantSigner, createTicketService } from '@sentropic/artifacts/content/grants';
import { createContentHandler, type ContentHandlerDeps, type ContentResponse } from '@sentropic/artifacts/content/handler';
import { accessModeOf, evaluateAccess } from '@sentropic/artifacts/server/access';
import { createReaderConsentService } from '@sentropic/artifacts/server/consent-grant';
import { decideGateB, type ReaderConsentRecord } from '@sentropic/artifacts/server/consent';
import { maskEmailHint } from '@sentropic/artifacts/server/ports';
import type { ReaderActivation, ReaderGate } from '../../core/src/ports/pages.ts';
import type { SiteActor, SiteSession } from '../ports.ts';
import { noncePattern } from '../reader-grant.ts';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import { closeIconStream, collectIconBytes, type IconFileReader, publishedIcon } from '../favicon.ts';
import { GRANT_COOKIE_NAME } from '@sentropic/artifacts/content/headers';
import { approvedImportQuery, type ImportApproval } from './cutover.ts';
import { finalizeClient, principalOf, type PagesSharingOptions } from './sharing.ts';

export const readerScope = 'pages.read';

/**
 * One bounded icon read over the content handler. Only a `206` naming exactly
 * the requested prefix is trusted; its total is the only size proof, so an
 * unpinned or short read yields no icon.
 */
export const pinnedIconBytes = (handle: (path: string, range: string) => Promise<ContentResponse>): IconFileReader =>
  async (path, { cap, truncate }) => {
    const result = await handle(path, `bytes=0-${cap - 1}`);
    const stream = result.stream;
    // Every answer this reader refuses still closes its pinned body: an
    // abandoned S3 response keeps the connection busy for the icon budget.
    const refuse = async () => {
      if (stream) await closeIconStream(stream);
      return null;
    };
    if (result.status !== 206) return refuse();
    const prefix = /^bytes 0-(\d+)\/(\d+)$/.exec(result.headers['content-range'] ?? '');
    const total = Number(prefix?.[2]);
    if (!prefix || !Number.isSafeInteger(total)) return refuse();
    const expected = Math.min(cap, total);
    if (Number(prefix[1]) !== expected - 1) return refuse();
    if (!truncate && total > cap) return refuse();
    // Only the pinned 206 body carries the bytes: a whole-object field on the
    // same answer is the wrong version, so it is never a substitute.
    if (!stream) return null;
    const bytes = await collectIconBytes(stream, expected);
    return bytes.byteLength === expected ? bytes : null;
  };

// The consent contract (design §3.1/§3.2, decideGateB) keys a consent row on the
// host scope's own version, never on a release: one grant covers every release
// of the same artifact until revoked. Bump this only when the pages.read data
// class widens; a new artifact still requires its own consent.
export const readerScopeVersion = '1';

/** Machine-readable outcome of a consent grant, mapped to status+code by the router. */
export type ReaderGrantResult = 'granted' | 'page_not_found' | 'release_not_visible' | 'release_mismatch';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export async function revokeReaderSession(db: Pick<PoolClient, 'query'>, storageScopeId: string, policyRevision: string,
  approval: ImportApproval, id: string) {
  // Retain proof of revocation until expiry so a lost logout response can be retried.
  const { rowCount } = await db.query(`UPDATE pages_app.reader_sessions
    SET revoked_at=COALESCE(revoked_at, statement_timestamp())
    WHERE storage_scope_id=$1 AND session_id=$5 AND EXISTS (${approvedImportQuery})`,
  [storageScopeId, policyRevision, approval.digest, approval.completionId, id]);
  if (rowCount !== 1) throw new Error('Pages session registry could not confirm revocation');
}

export function pageDisplayTitle(title: string, importedTitle?: string | null) {
  return importedTitle?.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '') === title ? importedTitle : title;
}

export type PagesReaderOptions = PagesSharingOptions & {
  content: Pick<ContentHandlerDeps, 'acls' | 'publication' | 'lifecycle' | 'versions' | 'references' | 'allowLegacyReads'> & {
    blobs: Pick<ContentHandlerDeps['blobs'], 'getBlob' | 'getBlobRange' | 'openBlobBody'>;
  };
  profileDigest: string;
};

export function createPagesReader(options: PagesReaderOptions, site: string, secret: Uint8Array, sessionPool = options.pool) {
  const { content, pool, storageScopeId, approved, directory, profileDigest, policyRevision } = options;
  const baseDomain = new URL(site).hostname;
  const originFor = (id: string) => `https://${id}.${baseDomain}`;
  const activation = createPostgresActivationStore({ pool, namespace: storageScopeId });
  const grants = createHmacGrantSigner({ secret });
  const tickets = createTicketService({ store: activation.tickets, ttlSeconds: ACTIVATION_MAX_TTL_SECONDS });
  const readerStore = createPostgresReaderConsentStore(pool);

  async function resolve(id: string) {
    const [head, pinned] = await Promise.all([content.publication.getCurrent(id), content.publication.getRelease(id)]);
    if (head) return { artifactId: id, releaseId: head.releaseId, channel: 'stable' as const, targetOrigin: originFor(id) };
    if (pinned) return { artifactId: pinned.artifactId, releaseId: pinned.releaseId, channel: 'pinned' as const, targetOrigin: originFor(id) };
  }

  async function readable(artifactId: string, principal: string) {
    const [acl, state, isApproved] = await Promise.all([
      content.acls.getArtifactAcl(artifactId), content.lifecycle.stateOf(artifactId), approved(principal),
    ]);
    if (isApproved && acl?.storageScopeId === storageScopeId && state === 'active' &&
        accessModeOf(acl) === 'restricted' && evaluateAccess(acl, principal, 'read', () => isApproved)) return acl;
  }

  const consent = createReaderConsentService({
    store: readerStore, storageScopeId,
    canReadArtifact: async (artifact, principal) => !!await readable(artifact, principal),
    isAdmin: async () => false,
  });
  const evaluateGate = (artifactId: string, readerAccountId: string) =>
    consent.evaluateGate({ artifactId, readerAccountId, scopeId: readerScope, scopeVersion: readerScopeVersion, rights: 'ok' });

  async function select(selector: string, principal: string) {
    const selection = await resolve(selector);
    if (!selection || await content.lifecycle.getReleaseState(selection.releaseId) !== 'ready') return;
    const acl = await readable(selection.artifactId, principal);
    if (acl) return { ...selection, acl };
  }

  // A release of this artifact that is committed (ready), even when the current
  // pointer has already moved on: the gate may have answered from a fresher
  // snapshot than the grant's own re-read.
  const committedRelease = async (artifactId: string, releaseId: string) => {
    const [pinned, state] = await Promise.all([
      content.publication.getRelease(releaseId), content.lifecycle.getReleaseState(releaseId),
    ]);
    return state === 'ready' && !!pinned && pinned.artifactId === artifactId;
  };

  async function liveSession(db: Pick<PoolClient, 'query'>, id: string, principal: string, lock = false) {
    return (await db.query(`SELECT 1 FROM pages_app.reader_sessions
      WHERE storage_scope_id=$1 AND session_id=$2 AND principal_id=$3 AND expires_at>clock_timestamp() AND revoked_at IS NULL
      ${lock ? 'FOR SHARE' : ''}`, [storageScopeId, id, principal])).rows.length === 1;
  }

  async function issue(input: ReaderActivation, actor: SiteActor) {
    if (!actor.sessionId || !actor.emailVerified || !noncePattern.test(input.nonce) ||
        !pageIdPattern.test(input.artifactId) || !pageIdPattern.test(input.releaseId) ||
        (input.channel !== 'stable' && input.channel !== 'pinned')) return;
    const subjectId = principalOf(actor);
    const selection = await select(input.channel === 'stable' ? input.artifactId : input.releaseId, subjectId);
    if (!selection || selection.artifactId !== input.artifactId || selection.releaseId !== input.releaseId ||
        selection.targetOrigin !== input.targetOrigin || selection.channel !== input.channel ||
        !await liveSession(sessionPool, actor.sessionId, subjectId) ||
        !(await evaluateGate(input.artifactId, subjectId)).allowed) return;
    const flow: BrowserFlowBinding = {
      artifactId: input.artifactId, releaseId: input.releaseId, channel: input.channel, subjectId,
      nonceDigest: digest(input.nonce), sessionId: actor.sessionId, targetOrigin: input.targetOrigin,
      profileDigest, policyRevision: await policyRevision(),
    };
    await activation.cleanup();
    const { ticketId, expiresAt } = await tickets.issue(flow);
    const flowId = input.nonce;
    try {
      await activation.flows.put({ ...flow, flowId, ticketId, expiresAt });
    } catch (error) {
      await activation.tickets.remove(ticketId).catch(() => undefined);
      throw error;
    }
    return { flowId, targetOrigin: flow.targetOrigin, ticketId };
  }

  async function redeem(selector: string, flowId: string, ticketId: string) {
    if (!noncePattern.test(flowId) || !pageIdPattern.test(ticketId)) return;
    const flow = await activation.flows.peek(flowId);
    if (!flow || flow.ticketId !== ticketId) return;
    const { subjectId, artifactId, releaseId, channel } = flow;
    if (selector !== (channel === 'stable' ? artifactId : releaseId)) return;
    const consumed = await activation.consume({
      flowId, ticketId, expected: { ...flow, targetOrigin: originFor(selector), nonceDigest: digest(flowId), profileDigest },
    }, async ({ client }) => {
      const tx = finalizeClient(client);
      const sessionDb = sessionPool === pool ? client : sessionPool;
      const unit = createPostgresManagementUnit(tx);
      await unit.lock(artifactId);
      const target = await unit.read(artifactId);
      if (target?.acl.storageScopeId !== storageScopeId || target.state !== 'active' || target.terminal ||
          (channel === 'stable' && target.currentReleaseId !== releaseId) || !await approved(subjectId, tx) ||
          flow.policyRevision !== await policyRevision(tx) ||
          !await liveSession(sessionDb, flow.sessionId, subjectId, true)) return false;
      const release = await client.query(`SELECT 1 FROM artifacts.releases
        WHERE artifact_id=$1 AND id=$2 AND state='ready' FOR SHARE`, [artifactId, releaseId]);
      if (!release.rowCount) return false;
      if (target.acl.ownerId !== subjectId && !(await client.query(
        'SELECT 1 FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2 FOR SHARE',
        [artifactId, subjectId])).rowCount) return false;
      const { rows: [row] } = await client.query<{ consent_id: string; granted_at: Date }>(`SELECT consent_id, granted_at
        FROM artifacts.reader_consents WHERE storage_scope_id=$1 AND reader_account_id=$2 AND artifact_id=$3
        AND scope_id=$4 AND scope_version=$5 AND revoked_at IS NULL FOR SHARE`,
      [storageScopeId, subjectId, artifactId, readerScope, readerScopeVersion]);
      const lockedConsent: ReaderConsentRecord | undefined = row && {
        storageScopeId, readerAccountId: subjectId, artifactId, scopeId: readerScope, scopeVersion: readerScopeVersion,
        grantedAt: row.granted_at.toISOString(), grantedVia: 'reader_screen', consentId: row.consent_id,
      };
      return decideGateB({ consent: lockedConsent, scopeId: readerScope, currentScopeVersion: readerScopeVersion, rights: 'ok' }).allowed;
    });
    if (consumed) return grants.issue({ subjectId, artifactId, releaseId });
  }

  const denyBlobWrite = async () => { throw new Error('The Pages reader has read-only blob access'); };
  const raw = createContentHandler({ ...content, baseDomain, grants, tickets, isApprovedAccount: approved, blobs: {
    getBlob: content.blobs.getBlob.bind(content.blobs),
    getBlobRange: content.blobs.getBlobRange?.bind(content.blobs),
    openBlobBody: content.blobs.openBlobBody?.bind(content.blobs),
    putBlob: denyBlobWrite,
    deleteBlob: denyBlobWrite,
    listKeys: denyBlobWrite,
  } });

  return {
    resolve, select, evaluateGate, issue, redeem, grantAge: CONTENT_GRANT_TTL_SECONDS,
    sessions: {
      async issue(id: string, session: SiteSession) {
        // Use the expiration of the sealed OIDC session itself.
        await sessionPool.query(`INSERT INTO pages_app.reader_sessions (storage_scope_id,session_id,principal_id,expires_at)
          VALUES ($1,$2,$3,to_timestamp($4))`, [storageScopeId, id, principalOf(session), session.exp]);
        await sessionPool.query(`DELETE FROM pages_app.reader_sessions WHERE (storage_scope_id,session_id) IN (
          SELECT storage_scope_id,session_id FROM pages_app.reader_sessions WHERE expires_at<=clock_timestamp()
          ORDER BY expires_at LIMIT 100)`);
      },
      active: (id: string, session: SiteSession) => liveSession(sessionPool, id, principalOf(session)),
    },
    async gate(id: string, actor: SiteActor): Promise<ReaderGate | undefined> {
      if (!actor.emailVerified) return;
      const principal = principalOf(actor);
      const page = await select(id, principal);
      if (!page) return;
      const { acl, artifactId, releaseId, channel, targetOrigin } = page;
      const isYou = acl.ownerId === principal;
      const [owner, imported] = await Promise.all([
        directory.describePrincipal(storageScopeId, acl.ownerId),
        acl.bindingName === 'v0/' + artifactId ? pool.query<{ display_title: string }>(
          'SELECT display_title FROM pages_app.v0_imports WHERE artifact_id=$1 AND storage_scope_id=$2',
          [artifactId, storageScopeId]) : undefined,
      ]);
      const title = acl.metadata?.title ?? acl.title ?? '';
      const displayTitle = pageDisplayTitle(title, imported?.rows[0]?.display_title);
      const canManage = isYou || actor.admin;
      return {
        artifactId, releaseId, channel, targetOrigin,
        consentRequired: !(await evaluateGate(artifactId, principal)).allowed,
        canShare: canManage,
        ...(canManage && { owner: { isYou, emailHint: owner?.email ? maskEmailHint(owner.email) : '' } }),
        page: { title: displayTitle, author: owner?.displayName ?? '',
          createdAt: acl.createdAt ?? '', canDelete: isYou },
      };
    },
    async grant(selector: string, releaseId: string, actor: SiteActor,
      note?: { seenReleaseId?: string }): Promise<ReaderGrantResult> {
      if (!actor.emailVerified) return 'release_mismatch';
      const readerAccountId = principalOf(actor);
      const page = await select(selector, readerAccountId);
      if (page && note) note.seenReleaseId = page.releaseId;
      if (!page) {
        const selection = await resolve(selector);
        if (!selection) return 'page_not_found';
        if (await content.lifecycle.getReleaseState(selection.releaseId) !== 'ready') return 'release_not_visible';
        return 'page_not_found';
      }
      if (page.releaseId !== releaseId && !await committedRelease(page.artifactId, releaseId)) return 'release_mismatch';
      try {
        await consent.grantWithFreshRights({ artifactId: page.artifactId, scopeId: readerScope,
          scopeVersion: readerScopeVersion, readerAccountId }, async () => {
          const fresh = await select(selector, readerAccountId);
          if (!fresh || fresh.artifactId !== page.artifactId) return false;
          return fresh.releaseId === releaseId || await committedRelease(page.artifactId, releaseId);
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'access_denied') return 'release_mismatch';
        throw error;
      }
      return 'granted';
    },
    async revoke(selector: string, actor: SiteActor) {
      if (!actor.emailVerified) return false;
      const readerAccountId = principalOf(actor);
      const page = await select(selector, readerAccountId);
      if (!page) return false;
      await readerStore.revokeAllConsents({ storageScopeId, readerAccountId, artifactId: page.artifactId,
        scopeId: readerScope }, 'self', new Date().toISOString(),
      { actor: readerAccountId, surface: 'api' });
      return true;
    },
    async favicon(selector: string, actor: SiteActor) {
      if (!actor.emailVerified) return;
      const subjectId = principalOf(actor);
      const page = await select(selector, subjectId);
      if (!page || !(await evaluateGate(page.artifactId, subjectId)).allowed) return;
      const cookie = `${GRANT_COOKIE_NAME}=${grants.issue({ subjectId, artifactId: page.artifactId, releaseId: page.releaseId })}`;
      const icon = await publishedIcon(pinnedIconBytes((path, range) => raw.handle({
        method: 'GET', host: new URL(page.targetOrigin).host,
        path: '/' + path.split('/').map(encodeURIComponent).join('/'), cookie, range,
      })), page.targetOrigin);
      if ((await evaluateGate(page.artifactId, subjectId)).allowed) return icon;
    },
    async raw(selector: string, request: Parameters<typeof raw.handle>[0], token: string) {
      let claims;
      try { claims = grants.verify(token); } catch { return; }
      const permitted = async () => {
        const page = await select(selector, claims.subjectId);
        return page?.artifactId === claims.artifactId && page.releaseId === claims.releaseId &&
          (await evaluateGate(page.artifactId, claims.subjectId)).allowed;
      };
      if (!await permitted()) return;
      const result = await raw.handle(request);
      let allowed = false;
      try {
        allowed = await permitted();
        if (allowed) return result;
      } finally {
        if (!allowed && result.stream) await closeIconStream(result.stream);
      }
    },
  };
}
