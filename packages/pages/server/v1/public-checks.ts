// Checks a version before everyone can open it, and shows it when the answer is `ok`.
import type { Pool } from 'pg';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import { parseManifest } from '@sentropic/artifacts/codecs';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { RequestError } from '../router.ts';
import { pacedBody, readBody } from '../stream.ts';
import { checkVersion, type Reason, rulesRevision, type Verdict } from './public-rules.ts';
import type { PagesReaderOptions } from './reader.ts';
import { finalizeClient, transaction } from './sharing.ts';

/** The settings of public pages. */
export type Protection = {
  /** The address to which a person writes about a page. */
  contact?: string;
  maxOpenPages: number;
  check: { maxTextMiB: number };
};
export const defaultProtection: Protection = { maxOpenPages: 10, check: { maxTextMiB: 4 } };

export type Checked = { verdict: Verdict; reasons: Reason[] };
export type Version = { artifactId: string; releaseId: string; ownerId: string };
export type PublicChecksOptions = Pick<PagesReaderOptions, 'storageScopeId'> & {
  pool: Pool;
  content: Pick<PagesReaderOptions['content'], 'publication' | 'blobs'>;
  protection?: Protection;
};

/** Shows the present version of a page if it was accepted. Any other one, even a later answer, stays hidden. */
export const showAccepted = (tx: FinalizeTxClient, artifactId: string) => tx.query(`UPDATE pages_app.public_pages v
  SET release_id=c.release_id FROM artifacts.artifact_current c JOIN pages_app.public_checks k ON k.release_id=c.release_id AND k.verdict='ok'
  WHERE v.artifact_id=$1 AND c.artifact_id=$1 AND v.release_id IS DISTINCT FROM c.release_id`, [artifactId]);

export function createPublicChecks({ pool, storageScopeId, content, protection = defaultProtection }: PublicChecksOptions) {
  const { maxTextMiB } = protection.check;

  /** What is already decided, by a person or by the present rules. */
  async function known(releaseId: string): Promise<Checked | undefined> {
    const { rows: [row] } = await pool.query<Checked>(`SELECT verdict, reasons FROM pages_app.public_checks
      WHERE release_id=$1 AND verdict IS NOT NULL AND (decided_by IS NOT NULL OR rules >= $2)`, [releaseId, rulesRevision]);
    return row && { verdict: row.verdict, reasons: row.reasons };
  }

  async function read({ artifactId, releaseId }: Version): Promise<Checked> {
    const release = await content.publication.getRelease(releaseId);
    if (release?.artifactId !== artifactId) throw new Error('Unknown version');
    const { files } = parseManifest(release.manifest) as unknown as { files: { path: string; mimeType: string; digest: string; size?: number }[] };
    return checkVersion(files.map(({ path, mimeType, digest, size = Infinity }) => ({ path, mimeType, size, async read() {
      const hex = digest.replace(/^sha256:/, '');
      const opened = pacedBody(await content.blobs.openBlobBody(`artifacts/${storageScopeId}/blobs/sha256/${hex}`), hex);
      return readBody(Object.assign(opened.stream, { cancel: opened.cancel }), size);
    } })), { maxTextMiB });
  }

  async function settle({ artifactId, releaseId }: Version, { verdict, reasons }: Checked) {
    await transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      // One change of the page at a time, a publication included.
      await createPostgresManagementUnit(tx).lock(artifactId);
      await tx.query(`UPDATE pages_app.public_checks SET verdict=$2, reasons=$3, rules=$4, tries=0, checked_at=clock_timestamp()
        WHERE release_id=$1 AND decided_by IS NULL`, [releaseId, verdict, JSON.stringify(reasons), rulesRevision]);
      await showAccepted(tx, artifactId);
    });
    return known(releaseId);
  }

  async function run(version: Version) {
    await pool.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [version.releaseId, version.artifactId]);
    return settle(version, await read(version));
  }

  return {
    protection,
    /** The verdict of a version. */
    async check(version: Version): Promise<Checked | undefined> {
      try {
        return await known(version.releaseId) ?? await run(version);
      } catch (cause) {
        throw cause instanceof RequestError ? cause : new RequestError(503, 'provider_unavailable');
      }
    },
  };
}

export type PublicChecks = ReturnType<typeof createPublicChecks>;
