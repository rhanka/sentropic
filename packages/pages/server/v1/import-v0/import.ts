import { isDeepStrictEqual } from 'node:util';
import { canonicalManifest, manifestDigest } from '@sentropic/artifacts/codecs';
import { createPostgresPublicationUnitWriter, type PublicationBlobStore } from '@sentropic/artifacts/server/publication';
import type { Pool, PoolClient } from 'pg';
import { pageIdPattern } from '../../../shell/svelte/host.ts';
import { policyRevision } from '../artifacts.ts';
import { deleteConfirmationInstallScript } from '../delete-confirmation.ts';
import { applyPagesArtifactsMigrations } from '../migrations/artifacts.ts';
import { sharingReaderInstallScripts } from '../migrations/sharing-reader.ts';
import { v0ImportInstallScript } from '../migrations/v0-import.ts';
import { readerScopeVersion } from '../reader.ts';
import { finalizeClient, transaction } from '../sharing.ts';
import { inventoryV0Pages, isoDate, readReleaseFile, record, sha256, type V0Inventory, type V0Page, type V0Source } from './inventory.ts';

export type PagesScope = 'pages-preprod' | 'pages-prod';
type BlobTarget = Pick<PublicationBlobStore, 'getBlob' | 'putBlob'>;
type Db = Pick<PoolClient, 'query'>;
const bindingFor = (id: string) => `v0/${id}`;
const dateOrder = (a: { createdAt: string }, b: { createdAt: string }) => a.createdAt.localeCompare(b.createdAt);

export async function prepareV0Import(pool: Pool) {
  await applyPagesArtifactsMigrations(pool);
  const client = await pool.connect();
  try {
    for (const script of [deleteConfirmationInstallScript(), ...sharingReaderInstallScripts(), v0ImportInstallScript()]) {
      await client.query(script);
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function unique(values: Set<string>, value: string, kind: string) {
  if (values.has(value)) throw new Error(`Duplicate v0 ${kind}: ${value}`);
  values.add(value);
}

function planPages(inventory: V0Inventory, history: unknown, scope: PagesScope) {
  const proofs = new Map(Object.entries(record(history, 'release evidence')));
  const ids = new Set(inventory.pages.map(({ meta }) => meta.id));
  const grantIds = new Set<string>();
  const userRefs = new Set<string>();
  for (const { userRef } of inventory.directory) unique(userRefs, userRef, 'directory reference');
  const plans = inventory.pages.map((page) => {
    const { id, createdAt, releaseId } = page.meta;
    const subjects = new Set<string>();
    for (const grant of page.grants) {
      unique(grantIds, grant.id, 'grant ID');
      unique(subjects, grant.kind === 'bound' ? grant.principalId : grant.email, 'grantee on page ' + id);
    }
    const releases = page.releases.map(({ id: version, files }) => {
      unique(ids, version, 'page or release ID');
      const existing = proofs.get(version);
      proofs.delete(version);
      if (existing === undefined && page.releases.length !== 1) {
        throw new Error(`Publication evidence required for page ${id} release ${version}`);
      }
      const proof = existing === undefined ? undefined : record(existing, version);
      const publishedAt = proof ? isoDate(proof.publishedAt, version) : createdAt;
      const parent = proof?.parentReleaseId ?? null;
      let source: string | null = null;
      if (proof) {
        const digests = record(proof.files, version);
        if (typeof proof.source !== 'string' || !proof.source.trim() || Object.keys(digests).length !== files.length ||
            files.some((file) => digests[file.path] !== file.sha256) ||
            (parent !== null && (typeof parent !== 'string' || !pageIdPattern.test(parent)))) {
          throw new Error(`Unverified publication evidence for release ${version}`);
        }
        source = proof.source;
      }
      const body = {
        schemaVersion: 'artifacts/v1', artifactId: id, ownerId: page.ownerId, storageScopeId: scope, profile: {},
        files: files.map(({ path, size, mime, sha256 }) => ({ path, size, mimeType: mime, digest: `sha256:${sha256}` })),
      };
      const digest = manifestDigest(body);
      return { id: version, files, createdAt: publishedAt, parentReleaseId: parent as string | null,
        source, digest, manifest: canonicalManifest({ ...body, digest }) };
    }).sort(dateOrder);
    if (releases.at(-1)?.id !== releaseId) throw new Error(`Unverified current release for page ${id}`);
    for (const [index, release] of releases.entries()) {
      const previous = releases[index - 1];
      if (release.createdAt < createdAt || previous?.createdAt === release.createdAt ||
          (release.parentReleaseId !== null && release.parentReleaseId !== previous?.id)) {
        throw new Error(`Unverified publication order or lineage for release ${release.id}`);
      }
    }
    const sourceDigest = sha256(JSON.stringify([page, releases.map(({ id, createdAt, parentReleaseId, source, digest }) =>
      ({ id, createdAt, parentReleaseId, source, digest }))]));
    return { page, releases, sourceDigest };
  });
  if (proofs.size) throw new Error(`Publication evidence references unknown release ${proofs.keys().next().value}`);
  return plans;
}

type Plan = ReturnType<typeof planPages>[number];
type Destination =
  | { dryRun: true; blobs?: never }
  | { dryRun: false; blobs: BlobTarget };

function importTransaction<T>(pool: Pool, readOnly: boolean, work: (db: Db) => Promise<T>) {
  return transaction(pool, async (db) => {
    if (readOnly) await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    return work(db);
  });
}

async function installDirectory(db: Db, inventory: V0Inventory, scope: PagesScope, dryRun: boolean) {
  const { rows: [scopeRow] } = await db.query<{ org_id: string; revision: string | null }>(`
    SELECT s.org_id, p.revision FROM artifacts.storage_scopes s
    LEFT JOIN pages_app.artifact_policy p ON p.storage_scope_id=s.id WHERE s.id=$1`, [scope]);
  if (scopeRow && (scopeRow.org_id !== scope || (scopeRow.revision !== null && scopeRow.revision !== policyRevision))) {
    throw new Error(`Destination storage scope or policy conflicts: ${scope}`);
  }
  if (!dryRun && !scopeRow) await db.query('INSERT INTO artifacts.storage_scopes (id, org_id) VALUES ($1,$1)', [scope]);
  if (!dryRun && !scopeRow?.revision) {
    await db.query('INSERT INTO pages_app.artifact_policy (storage_scope_id, revision) VALUES ($1,$2)', [scope, policyRevision]);
  }
  for (const person of inventory.directory) {
    const { principalId, userRef, displayName, verifiedEmailAt } = person;
    const email = verifiedEmailAt === null ? '' : person.email;
    const verifiedAt = email && verifiedEmailAt !== null ? new Date(verifiedEmailAt) : null;
    const { rows } = await db.query<{ actor_id: string; user_ref: string; display_name: string; email: string; verified_email_at: Date | null }>(`
      SELECT actor_id, user_ref, display_name, email, verified_email_at FROM pages_app.artifact_principals
      WHERE storage_scope_id=$1 AND (actor_id=$2 OR user_ref=$3)`, [scope, principalId, userRef]);
    if (rows.length) {
      if (rows.length !== 1 || rows[0].actor_id !== principalId || rows[0].user_ref !== userRef ||
          rows[0].display_name !== displayName || rows[0].email !== email ||
          (rows[0].verified_email_at !== null && !isDeepStrictEqual(rows[0].verified_email_at, verifiedAt))) {
        throw new Error(`Destination directory conflicts for principal ${principalId}`);
      }
      // Earlier importer runs preserved the verified address without its date.
      if (!dryRun && rows[0].verified_email_at === null && verifiedAt !== null) {
        await db.query(`UPDATE pages_app.artifact_principals SET verified_email_at=$3
          WHERE storage_scope_id=$1 AND actor_id=$2 AND verified_email_at IS NULL`, [scope, principalId, verifiedAt]);
      }
    } else if (!dryRun) {
      // v0 directory rows came from admitted OIDC logins. Preserve only verified email values.
      await db.query(`INSERT INTO pages_app.artifact_principals
        (storage_scope_id, actor_id, user_ref, display_name, email, verified_email_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [scope, principalId, userRef, displayName, email, verifiedAt]);
    }
  }
  if (dryRun) return;
  // Legacy owners and bound readers could predate the directory. Their existing
  // grants establish the principal ID, but supply no verified email claim.
  const missing = new Map<string, string>();
  for (const page of inventory.pages) {
    const name = page.meta.ownerName;
    missing.set(page.ownerId, name && !name.includes('@') ? name : 'Membre');
  }
  for (const page of inventory.pages) {
    for (const grant of page.grants) {
      if (grant.kind === 'bound' && !missing.has(grant.principalId)) missing.set(grant.principalId, 'Membre');
    }
  }
  await db.query(`INSERT INTO pages_app.artifact_principals (storage_scope_id, actor_id, display_name, email)
    SELECT $1, actor_id, display_name, '' FROM unnest($2::text[], $3::text[]) AS p(actor_id, display_name)
    ON CONFLICT (storage_scope_id, actor_id) DO NOTHING`, [scope, [...missing.keys()], [...missing.values()]]);
}

async function checkCompletion(db: Db, scope: PagesScope, digest: string, lock: boolean) {
  if (lock) await db.query("SELECT pg_advisory_xact_lock(hashtext('pages/v0-import-scope'), hashtext($1))", [scope]);
  const { rows: [completion] } = await db.query<{ manifest_digest: string; completion_id: string | null }>(`
    SELECT manifest_digest, completion_id FROM pages_app.v0_import_completions WHERE storage_scope_id=$1`, [scope]);
  if (completion && completion.manifest_digest !== digest) throw new Error(`A different manifest completed import for ${scope}`);
  return completion?.completion_id;
}

async function targetDigest(db: Db, id: string) {
  const { rows: [row] } = await db.query(`
    SELECT to_jsonb(a) AS artifact, c.release_id AS head,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM artifacts.releases r WHERE r.artifact_id=a.id) AS releases,
      (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.principal_id) FROM artifacts.artifact_access g WHERE g.artifact_id=a.id) AS acl,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.principal_id) FROM pages_app.access_roles r WHERE r.artifact_id=a.id) AS roles,
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.grant_id) FROM pages_app.invitations i WHERE i.artifact_id=a.id) AS invitations,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM pages_app.access_audit x WHERE x.artifact_id=a.id) AS access_audit,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.consent_id) FROM artifacts.reader_consents x WHERE x.artifact_id=a.id) AS consents,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM artifacts.reader_consent_events x WHERE x.artifact_id=a.id) AS consent_audit,
      (SELECT jsonb_agg(jsonb_build_array(h.holder,h.digest,b.size,b.placement) ORDER BY h.holder,h.digest)
       FROM artifacts.releases r JOIN artifacts.blob_ref_holders h ON h.holder=r.id::text
       LEFT JOIN artifacts.blobs b ON b.digest=h.digest AND b.storage_scope_id=a.storage_scope_id
       WHERE r.artifact_id=a.id) AS objects
    FROM artifacts.artifacts a LEFT JOIN artifacts.artifact_current c ON c.artifact_id=a.id WHERE a.id=$1`, [id]);
  return row === undefined ? null : sha256(JSON.stringify(row));
}

async function pageStatus(db: Db, { page, releases, sourceDigest }: Plan, scope: PagesScope) {
  const { id } = page.meta;
  const { rows: [journal] } = await db.query<{ source_digest: string; target_digest: string; storage_scope_id: string }>(
    'SELECT source_digest, target_digest, storage_scope_id FROM pages_app.v0_imports WHERE artifact_id=$1', [id]);
  if (journal) {
    if (journal.storage_scope_id !== scope || journal.source_digest !== sourceDigest ||
        journal.target_digest !== await targetDigest(db, id)) throw new Error(`Destination import conflict for page ${id}`);
    return 'skipped';
  }
  const versionIds = releases.map((release) => release.id);
  const { rows } = await db.query(`SELECT id FROM artifacts.artifacts WHERE id=ANY($1::uuid[])
      OR (storage_scope_id=$3 AND owner_id=$4 AND binding_name=$5)
    UNION ALL SELECT id FROM artifacts.releases WHERE id=ANY($1::uuid[])
    UNION ALL SELECT grant_id FROM pages_app.access_roles WHERE grant_id=ANY($2::uuid[])
    UNION ALL SELECT grant_id FROM pages_app.invitations WHERE grant_id=ANY($2::uuid[])`,
  [[id, ...versionIds], page.grants.map((grant) => grant.id), scope, page.ownerId, bindingFor(id)]);
  if (rows.length) throw new Error(`Destination ID or binding conflict for page ${id}`);
  return 'planned';
}

async function importGrants(db: Db, page: V0Page) {
  const { id } = page.meta;
  for (const grant of page.grants) {
    if (grant.kind === 'bound') {
      await db.query(`INSERT INTO artifacts.artifact_access (artifact_id, principal_id, permission, created_at)
        VALUES ($1,$2,'read',COALESCE($3::timestamptz,clock_timestamp()))`, [id, grant.principalId, grant.createdAt]);
      const role = await db.query('UPDATE pages_app.access_roles SET grant_id=$3, role=$4 WHERE artifact_id=$1 AND principal_id=$2',
        [id, grant.principalId, grant.id, grant.role]);
      if (role.rowCount !== 1) throw new Error(`Missing Pages role for grant ${grant.id}`);
    } else {
      await db.query(`INSERT INTO pages_app.invitations (grant_id, artifact_id, email, grantor_id, role, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6)`, [grant.id, id, grant.email, grant.grantedBy, grant.role, grant.expiresAt]);
    }
    if (grant.grantedBy && grant.createdAt) {
      await db.query(`INSERT INTO pages_app.access_audit (artifact_id,actor_id,grant_id,action,created_at)
        VALUES ($1,$2,$3,$4,$5)`, [id, grant.grantedBy, grant.id, grant.kind === 'bound' ? grant.role : 'invite', grant.createdAt]);
    }
  }
}

async function importConsents(db: Db, page: V0Page, scope: PagesScope) {
  const readers = new Set(page.grants.flatMap((grant) => grant.kind === 'bound' ? [grant.principalId] : []));
  readers.add(page.ownerId);
  const releases = new Set(page.releases.map(({ id }) => id));
  // Legacy v0 consents were keyed per release; the consent contract keys them on
  // the pages.read scope version, so one imported row covers every release.
  const consented = new Set(page.consents
    .filter(({ releaseId, principalId }) => readers.has(principalId) && releases.has(releaseId))
    .map(({ principalId }) => principalId));
  for (const principalId of consented) {
    await db.query(`WITH imported AS (
      INSERT INTO artifacts.reader_consents (consent_id, storage_scope_id, reader_account_id, artifact_id, scope_id, scope_version)
      VALUES (gen_random_uuid(),$1,$2,$3,'pages.read',$4) RETURNING consent_id, granted_at
    ) INSERT INTO artifacts.reader_consent_events (consent_id, storage_scope_id, reader_account_id, artifact_id,
      scope_id, scope_version, action, actor, surface, created_at)
    SELECT consent_id,$1,$2,$3,'pages.read',$4,'grant',$2,'screen',granted_at FROM imported`,
    [scope, principalId, page.meta.id, readerScopeVersion]);
  }
}

async function verifyBlob(blobs: BlobTarget, key: string, size: number, digest: string) {
  const stored = await blobs.getBlob(key);
  if (stored === undefined || stored.byteLength !== size || sha256(stored) !== digest) {
    throw new Error(`Destination blob differs or is missing: ${key}`);
  }
}

async function writePage(db: Db, { page, releases, sourceDigest }: Plan, scope: PagesScope,
  blobs: BlobTarget, source: V0Source, prefix: string) {
  const { id, title, createdAt, releaseId } = page.meta;
  const unit = createPostgresPublicationUnitWriter(finalizeClient(db));
  await db.query(`INSERT INTO artifacts.artifacts (id,storage_scope_id,owner_id,binding_name,created_at,updated_at,metadata)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, scope, page.ownerId, bindingFor(id), createdAt, releases.at(-1)!.createdAt,
    JSON.stringify({ title: title.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '') })]);
  const files = releases.flatMap((release) => release.files.map((file) => ({ release, file })))
    .sort((a, b) => a.file.sha256.localeCompare(b.file.sha256));
  const staged = new Set<string>();
  for (const { release, file } of files) {
    const digest = `sha256:${file.sha256}`;
    // The unit holds the package's digest lock to commit, including across object staging.
    await unit.addReleaseRef(digest, release.id);
    if (staged.has(digest)) continue;
    const { asset, bytes } = await readReleaseFile(source, prefix, id, release.id, file.path);
    if (asset.sha256 !== file.sha256 || asset.size !== file.size || asset.mime !== file.mime) {
      throw new Error(`Source blob changed for release ${release.id}: ${file.path}`);
    }
    const key = `artifacts/${scope}/blobs/sha256/${file.sha256}`;
    await unit.registerBlob(scope, digest, file.size, 'object');
    const { rows: [blob] } = await db.query<{ size: number; placement: string }>(
      'SELECT size,placement FROM artifacts.blobs WHERE storage_scope_id=$1 AND digest=$2', [scope, digest]);
    if (blob?.size !== file.size || blob.placement !== 'object') throw new Error(`Destination blob registration conflicts: ${key}`);
    if (await blobs.getBlob(key) === undefined) await blobs.putBlob(key, bytes);
    await verifyBlob(blobs, key, file.size, file.sha256);
    staged.add(digest);
  }
  for (const release of releases) {
    await unit.putRelease({ artifactId: id, releaseId: release.id, state: 'ready', createdAt: release.createdAt,
      authorPrincipalId: page.ownerId, parentReleaseId: release.parentReleaseId,
      manifest: release.manifest, manifestDigest: release.digest });
  }
  await importGrants(db, page);
  await importConsents(db, page, scope);
  await unit.promoteCurrentLatestWins(id, releaseId);
  await db.query(`INSERT INTO pages_app.v0_imports
    (artifact_id,storage_scope_id,source_digest,target_digest,display_title,releases,grant_audit)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, scope, sourceDigest, await targetDigest(db, id), title,
    JSON.stringify(releases.map(({ id, digest, source }) => ({ id, digest, source }))),
    JSON.stringify(page.grants.map(({ id, role, createdAt, grantedBy, grantedVia }) => ({ id, role, createdAt, grantedBy, grantedVia })))]);
}

export async function importV0Pages(options: Destination & {
  pool: Pool; scope: PagesScope; source: V0Source; prefix: string; manifest: unknown; history?: unknown;
}) {
  const { pool, scope, source, prefix, dryRun } = options;
  const inventory = await inventoryV0Pages(source, prefix);
  if (!isDeepStrictEqual(options.manifest, inventory)) throw new Error('V0 inventory differs from the source snapshot');
  if (inventory.issues.length) throw new Error(`V0 inventory has unresolved issues: ${inventory.issues.join('; ')}`);
  const plans = planPages(inventory, options.history === undefined ? {} : options.history, scope);
  const digest = sha256(JSON.stringify([inventory, plans.map((plan) => plan.sourceDigest)]));
  const preview = await importTransaction(pool, true, async (db) => {
    await checkCompletion(db, scope, digest, false);
    await installDirectory(db, inventory, scope, true);
    const result = [];
    for (const plan of plans) result.push({ pageId: plan.page.meta.id, status: await pageStatus(db, plan, scope) });
    return result;
  });
  if (dryRun) return preview;
  await importTransaction(pool, false, async (db) => {
    await checkCompletion(db, scope, digest, true);
    await installDirectory(db, inventory, scope, false);
  });
  const result = [];
  for (const plan of plans) {
    const id = plan.page.meta.id;
    const status = await importTransaction(pool, false, async (db) => {
      await checkCompletion(db, scope, digest, true);
      await db.query("SELECT pg_advisory_xact_lock(hashtext('pages/v0-import-page'), hashtext($1))", [id]);
      if (await pageStatus(db, plan, scope) === 'skipped') {
        for (const { files } of plan.releases) {
          for (const file of files) {
            await verifyBlob(options.blobs, `artifacts/${scope}/blobs/sha256/${file.sha256}`, file.size, file.sha256);
          }
        }
        return 'skipped';
      }
      await writePage(db, plan, scope, options.blobs, source, inventory.prefix);
      return 'imported';
    });
    result.push({ pageId: id, status });
  }
  const completionId = await importTransaction(pool, false, async (db) => {
    const existingId = await checkCompletion(db, scope, digest, true);
    if (!isDeepStrictEqual(inventory, await inventoryV0Pages(source, prefix))) {
      throw new Error('V0 inventory changed before import completion');
    }
    const { rows: [{ count }] } = await db.query<{ count: number }>(`
      SELECT count(*)::int AS count FROM pages_app.v0_imports WHERE storage_scope_id=$1`, [scope]);
    if (count !== plans.length) throw new Error(`Destination journal does not match the final manifest for ${scope}`);
    for (const plan of plans) {
      if (await pageStatus(db, plan, scope) !== 'skipped') throw new Error('Destination import is incomplete');
    }
    if (existingId) return existingId;
    const { rows: [completion] } = await db.query<{ completion_id: string }>(`
      INSERT INTO pages_app.v0_import_completions (storage_scope_id, manifest_digest, page_count, completion_id)
      VALUES ($1,$2,$3,gen_random_uuid()) ON CONFLICT (storage_scope_id)
      DO UPDATE SET completion_id=excluded.completion_id, completed_at=excluded.completed_at
      RETURNING completion_id`, [scope, digest, plans.length]);
    return completion.completion_id;
  });
  return { pages: result, completion: { manifestDigest: digest, completionId } };
}
