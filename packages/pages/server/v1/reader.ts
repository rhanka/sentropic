import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  ACTIVATION_MAX_TTL_SECONDS, createPostgresActivationStore, type BrowserFlowBinding,
} from '@sentropic/artifacts/adapters/postgres-activation';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import { createPostgresReaderConsentStore } from '@sentropic/artifacts/adapters/postgres-reader-consent';
import { CONTENT_GRANT_TTL_SECONDS, createHmacGrantSigner, createTicketService } from '@sentropic/artifacts/content/grants';
import { createContentHandler, type ContentHandlerDeps, type ContentRequest } from '@sentropic/artifacts/content/handler';
import { accessModeOf, evaluateAccess } from '@sentropic/artifacts/server/access';
import { createReaderConsentService } from '@sentropic/artifacts/server/consent-grant';
import { decideGateB, type ReaderConsentRecord } from '@sentropic/artifacts/server/consent';
import { maskEmailHint } from '@sentropic/artifacts/server/ports';
import type { ReaderActivation, ReaderDestinations, ReaderGate } from '../../core/src/ports/pages.ts';
import type { FilesReport } from '../app.ts';
import type { InsertionMark } from '../insertion-mark.ts';
import type { SiteActor, SiteSession } from '../ports.ts';
import { noncePattern } from '../reader-grant.ts';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import { createIconCache, maxIconBytes, publishedIcon } from '../favicon.ts';
import { RequestError } from '../request-error.ts';
import { type Body, createByteBudget, createDownloadPlaces, type DownloadLimits, pacedBody, permittedBody, readBody,
  releasingBody, SMALL_FILE_BYTES, wholeBody } from '../stream.ts';
import { GRANT_COOKIE_NAME, isPageType } from '@sentropic/artifacts/content/headers';
import { approvedImportQuery, type ImportApproval } from './cutover.ts';
import { createFileCheck } from './file-check.ts';
import type { PublicPage } from './public-pages.ts';
import { finalizeClient, principalOf, type PagesSharingOptions } from './sharing.ts';

export const readerScope = 'pages.read';
// The consent contract (design §3.1/§3.2, decideGateB) keys a consent row on the
// host scope's own version, never on a release: one grant covers every release
// of the same artifact until revoked. Bump this only when the pages.read data
// class widens; a new artifact still requires its own consent.
export const readerScopeVersion = '1';

/** Machine-readable outcome of a consent grant, mapped to status+code by the router. */
export type ReaderGrantResult = 'granted' | 'page_not_found' | 'release_not_visible' | 'release_mismatch';

/** Signs the address of one stored file, or of one range of it, for 60 seconds. Only the door of nginx has it. */
export type SignGet = (input: { key: string; range?: string; versionId?: string }) => Promise<string>;

/** What the door of nginx sends for one file: see `address`. */
export type FileAddress = { status: number; headers: Record<string, string>; body?: unknown;
  /** The streaming handler can answer this request. */ useHandle?: true;
  /** A page without a byte: the caller sends the scripts alone. */ empty?: boolean;
  /** A page whose scripts have no place: the caller refuses it. */ noPlace?: boolean;
  file?: { object: string; account: string; range?: string; mark?: InsertionMark } };

/** The object does not exist for this reader: 404, where a storage failure is 503. */
export class MissingBlobError extends Error {}

// The package's S3 adapter tells a missing object from a failure by this message alone.
export const isMissing = (error: unknown) => error instanceof MissingBlobError ||
  (error instanceof Error && / is missing for a compatibility read$/.test(error.message));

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
  content: Pick<ContentHandlerDeps, 'acls' | 'publication' | 'lifecycle'> & {
    blobs: Required<Pick<ContentHandlerDeps['blobs'], 'openBlobBody'>>;
  };
  profileDigest: string;
  report?: (event: FilesReport) => void;
  /** Lowers the limits of the open downloads in tests. */
  downloads?: DownloadLimits;
  /** Says whether a page is open to everyone. Absent: no page is. */
  publicPage?: (artifactId: string) => Promise<PublicPage | undefined>;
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

  async function titleOf({ artifactId, acl }: NonNullable<Awaited<ReturnType<typeof select>>>) {
    const imported = acl.bindingName === 'v0/' + artifactId ? await pool.query<{ display_title: string }>(
      'SELECT display_title FROM pages_app.v0_imports WHERE artifact_id=$1 AND storage_scope_id=$2',
      [artifactId, storageScopeId]) : undefined;
    return pageDisplayTitle(acl.metadata?.title ?? acl.title ?? '', imported?.rows[0]?.display_title);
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

  const denied = async () => { throw new Error('The Pages reader only streams published files'); };

  /** The package's content handler, which checks the grant and the live rights and finds the file. */
  const contentHandler = (onFailure: (error: unknown) => void = () => undefined) =>
    createContentHandler({ ...content, baseDomain, grants, tickets, isApprovedAccount: approved,
      // Pages publishes no pinned release: every read is the package's bounded streamed read. A pinned
      // release would answer 404 without a request to S3.
      versions: { openVersionStream() { throw new Error('Pages has no pinned release'); } },
      references: { read: async () => undefined, readCutover: async () => ({ cutoverAt: '9999-12-31T23:59:59.999Z' }) },
      allowLegacyReads: true,
      blobs: { getBlob: denied, putBlob: denied, deleteBlob: denied, listKeys: denied,
        async openBlobBody(key, range) {
          try {
            const opened = await content.blobs.openBlobBody(key, range);
            // A range cannot be checked against the digest of the whole file, only its length can.
            return pacedBody(opened, range ? undefined : key.slice(key.lastIndexOf('/') + 1));
          } catch (error) {
            if (!isMissing(error)) onFailure(error);
            throw error;
          }
        } } });

  /**
   * One request through the content handler, which opens S3 without reading it. The handler answers 404 to
   * every S3 failure, so the failure is kept aside: the caller answers 503 after its own last access check.
   */
  async function open(request: ContentRequest) {
    let failure: unknown;
    const handler = contentHandler((error) => { failure = error; });
    return { ...await handler.handle(request), failed: failure !== undefined };
  }
  // Every S3 read of this reader takes a place first: files, HEAD and icons.
  const takePlace = createDownloadPlaces(options.downloads);
  const holdBytes = createByteBudget(options.downloads?.heldBytes);
  const iconCache = createIconCache();
  const { check: checkFile } = createFileCheck({ open: (key) => content.blobs.openBlobBody(key), takePlace, report: options.report });
  /** The pages already reported without a place for the scripts, by content. */
  const placeless = new Set<string>();

  /** The shared access checks for a reader grant on both delivery paths. */
  function readingOf(selector: string, token: string) {
    const claims = claimsOf(token);
    if (!claims) return;
    const { artifactId, releaseId = '', subjectId } = claims;
    const consented = async () => (await evaluateGate(artifactId, subjectId)).allowed;
    return { artifactId, releaseId, subjectId,
      async permitted() {
        const page = await select(selector, subjectId);
        return page?.artifactId === artifactId && page.releaseId === releaseId && await consented();
      },
      // During a download: the live right of the claims verified above. The grant, valid for 55 s, and the
      // session are not checked again; a new release does not cut the download of this one. All as before.
      entitled: async () => await content.lifecycle.getReleaseState(releaseId) === 'ready' &&
        !!await readable(artifactId, subjectId) && await consented(),
    };
  }

  /**
   * The common end of every read of a file: a place, S3, then the rights again. `permitted` is asked before
   * the answer has a status, `entitled` during a long download.
   */
  async function deliver(request: ContentRequest, { account, takePlace, holdBytes, permitted, entitled }: {
    account: string; takePlace: ReturnType<typeof createDownloadPlaces>; holdBytes: ReturnType<typeof createByteBudget>;
    permitted: () => Promise<boolean>; entitled: () => Promise<boolean>;
  }, signal?: AbortSignal) {
    const place = await takePlace(account, signal);
    if (!place) {
      if (signal?.aborted) return;
      throw new RequestError(503, 'too_many_downloads', { retryAfter: 5 });
    }
    let body: Body | undefined;
    let handedOver = false;
    try {
      if (place.waited && !await permitted()) return;
      const result = await open(request);
      body = result.stream && releasingBody(result.stream, place.release);
      let failure: unknown;
      let whole = false;
      const length = Number(result.headers['content-length']);
      if (body && length <= SMALL_FILE_BYTES) {
        // Read whole and verified: S3 is closed and the place is free. The bytes count until they are sent.
        const free = holdBytes(length);
        try {
          if (!free) throw new RequestError(503, 'too_many_downloads', { retryAfter: 5 });
          body = releasingBody(wholeBody(await readBody(body, SMALL_FILE_BYTES, signal)), free);
          whole = true;
        } catch (error) {
          free?.();
          failure = error;
        }
        if (signal?.aborted) return;
      }
      // A file read whole has its first chunk ready: the check of the caller follows at once.
      if (!whole && !await permitted()) return;
      if (result.failed) throw new RequestError(503, 'storage_unavailable');
      if (failure) throw failure;
      handedOver = body !== undefined;
      return { ...result, stream: body && permittedBody(body, entitled), permitted };
    } finally {
      if (!handedOver) {
        await body?.cancel?.();
        place.release();
      }
    }
  }

  // Visitors without an account never use the places above. 48 answers at once hold 12 MiB of small files at most.
  const takeVisitorPlace = createDownloadPlaces({ max: 20, perAccount: 5 });
  // One page takes 36 of them at most: some are always left for the other pages.
  const takeAnswer = createDownloadPlaces({ max: 48, perAccount: 36, queue: 0 });
  const holdVisitorBytes = createByteBudget(48 * SMALL_FILE_BYTES);

  /** The decision for a visitor without an account. An error means that the page is not open. */
  async function publicPage(artifactId: string) {
    try { return await options.publicPage?.(artifactId); } catch { return; }
  }

  /**
   * Opens one file of the version that `publicPage` returned, by the address of this version: it may not be the
   * present one. The grant is made here for the owner and never leaves. Empty when the page has closed or changed its version meanwhile.
   */
  async function rawPublic({ artifactId, releaseId, ownerId, visibility }: PublicPage,
    request: Omit<ContentRequest, 'host' | 'cookie' | 'actorId' | 'ticket'>, signal?: AbortSignal) {
    const answer = await takeAnswer(artifactId, signal);
    if (!answer) {
      if (signal?.aborted) return;
      throw new RequestError(503, 'too_many_downloads', { retryAfter: 5 });
    }
    let stream: Body | undefined;
    try {
      const grant = grants.issue({ subjectId: ownerId, artifactId, releaseId });
      // Visitors only get the accepted version, under the setting it was opened with: a long download ends with either.
      const permitted = async () => {
        const page = await publicPage(artifactId);
        return page?.releaseId === releaseId && page.visibility === visibility;
      };
      const result = await deliver({ ...request, host: new URL(originFor(releaseId)).host, cookie: `${GRANT_COOKIE_NAME}=${grant}` }, {
        account: artifactId, takePlace: takeVisitorPlace, holdBytes: holdVisitorBytes,
        permitted, entitled: permitted }, signal);
      stream = result?.stream && releasingBody(result.stream, answer.release);
      return result && { ...result, stream };
    } finally {
      if (!stream) answer.release();
    }
  }

  const claimsOf = (token: string) => { try { return grants.verify(token); } catch { return; } };

  return {
    /** Absent when no page can be open to everyone. */
    visitors: options.publicPage && { publicPage, rawPublic, holdsGrant: (token: string) => !!claimsOf(token) },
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
      const [owner, title] = await Promise.all([
        directory.describePrincipal(storageScopeId, acl.ownerId),
        titleOf(page),
      ]);
      const canManage = isYou || actor.admin;
      return {
        artifactId, principal, releaseId, channel, targetOrigin,
        consentRequired: !(await evaluateGate(artifactId, principal)).allowed,
        canShare: canManage,
        ...(canManage && { owner: { isYou, emailHint: owner?.email ? maskEmailHint(owner.email) : '' } }),
        page: { title, author: owner?.displayName ?? '',
          createdAt: acl.createdAt ?? '', canDelete: isYou },
      };
    },
    async destinations(from: string, to: string[], actor: SiteActor): Promise<ReaderDestinations> {
      const result: ReaderDestinations = {};
      if (!actor.emailVerified) return result;
      const principal = principalOf(actor);
      const source = await select(from, principal);
      const openSource = source ? undefined : await publicPage(from);
      const owner = source?.acl.ownerId ?? (openSource?.visibility === 'neutral' ? openSource.ownerId : undefined);
      if (!owner) return result;
      await Promise.all(to.map(async (id) => {
        const page = await select(id, principal);
        if (!page) {
          const publicDestination = await publicPage(id);
          if (publicDestination?.visibility === 'neutral') result[id] = { sameOwner: publicDestination.ownerId === owner };
          return;
        }
        const sameOwner = page.acl.ownerId === owner;
        const [title, author] = await Promise.all([
          titleOf(page),
          sameOwner ? undefined : directory.describePrincipal(storageScopeId, page.acl.ownerId),
        ]);
        result[id] = { title, sameOwner, ...(!sameOwner && { author: author?.displayName ?? '' }) };
      }));
      return result;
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
      // The cache is consulted only after select() and the consent gate, and
      // both run again before the icon is returned: neither a hit nor the load
      // of another caller can serve one who lost access. Immutable releases key the cache.
      const icon = await iconCache.resolve(`${page.artifactId}\0${page.releaseId}`, async () => {
        const cookie = `${GRANT_COOKIE_NAME}=${grants.issue({ subjectId, artifactId: page.artifactId, releaseId: page.releaseId })}`;
        // The same handler, grant, live ACL and manifest checks as a page. The
        // first bytes of index.html carry no digest check (impossible without
        // reading the file); an icon file is read whole and verified.
        const viaRaw = async (path: string, range?: string) => {
          const place = await takePlace(subjectId);
          if (!place) return null;
          const result = await open({ method: 'GET', host: new URL(page.targetOrigin).host,
            path: '/' + path.split('/').map(encodeURIComponent).join('/'), cookie,
            ...(range === undefined ? {} : { range }) }).catch((error) => { place.release(); throw error; });
          if (!result.stream) { place.release(); return null; }
          // Too long, damaged or stalled: the default icon is shown, and nothing is cached.
          const bytes = await readBody(releasingBody(result.stream, place.release), maxIconBytes).catch(() => null);
          return bytes && { bytes, contentType: result.headers['content-type'] };
        };
        return publishedIcon({
          getFile: (_id, _releaseId, path) => viaRaw(path),
          getFileRange: (_id, _releaseId, path, start, endInclusive) =>
            viaRaw(path, `bytes=${start}-${endInclusive}`),
        }, { id: page.artifactId, releaseId: page.releaseId }, page.targetOrigin);
      });
      const still = await select(selector, subjectId);
      if (still?.artifactId === page.artifactId && still.releaseId === page.releaseId &&
          (await evaluateGate(page.artifactId, subjectId)).allowed) return icon;
    },
    /**
     * Opens one published file. With a `stream`, the caller obtains the first chunk it will send, then
     * asks `permitted`, and only then gives the answer a status: S3 may have taken long to send it.
     */
    async raw(selector: string, request: ContentRequest, token: string, signal?: AbortSignal) {
      const reading = readingOf(selector, token);
      if (!reading) return;
      const { subjectId, permitted, entitled } = reading;
      if (!await permitted()) return;
      return deliver(request, { account: subjectId, takePlace, holdBytes, permitted, entitled }, signal);
    },
    /**
     * One published file for the door of nginx: its headers and a signed address, never its bytes. The right
     * is checked before the file and again after the wait, just before the address is signed.
     */
    async address(selector: string, request: ContentRequest, token: string, signGet: SignGet,
      signal?: AbortSignal): Promise<FileAddress | undefined> {
      const reading = readingOf(selector, token);
      if (!reading || !await reading.permitted()) return;
      const file = await contentHandler().describe(request);
      const { status, headers, body, key, digest: sha256, size, range, versionId } = file;
      const described = { status, headers, body };
      if (file.useHandle) return { ...described, useHandle: true };
      if (request.method === 'HEAD' || (status !== 200 && status !== 206)) return described;
      if (!key || !sha256 || size === undefined) throw new Error('Pages cannot describe a published file');
      const page = isPageType(file.mimeType ?? '');
      if (page && !size) return { ...described, empty: true };
      const account = digest(reading.subjectId);
      const checked = await checkFile({ key, digest: sha256, size, account, html: page, signal });
      if (signal?.aborted || !await reading.permitted()) return;
      if (!checked.ok) {
        if (checked.reason === 'busy') throw new RequestError(503, 'too_many_downloads', { retryAfter: 5 });
        throw new RequestError(503, 'storage_unavailable');
      }
      if (checked.noPlace) {
        if (!placeless.has(sha256)) {
          placeless.add(sha256);
          const { artifactId, releaseId } = reading;
          options.report?.({ kind: 'no-place', pageId: artifactId, reason: checked.noPlace,
            current: (await content.publication.getCurrent(artifactId))?.releaseId === releaseId });
        }
        return { ...described, noPlace: true };
      }
      return { ...described, file: { object: await signGet({ key, range, versionId }), account, range, mark: checked.mark } };
    },
  };
}
