// Checks a version before everyone can open it, and shows it when the answer is `ok`.
import type { Pool } from 'pg';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import { parseManifest } from '@sentropic/artifacts/codecs';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { RequestError } from '../router.ts';
import { createDownloadPlaces, pacedBody, readBody } from '../stream.ts';
import { checkVersion, type Reason, rulesRevision, type Verdict } from './public-rules.ts';
import type { PagesReaderOptions } from './reader.ts';
import { finalizeClient, transaction } from './sharing.ts';

/** The settings of public pages. */
export type Protection = {
  /** The address to which a person writes about a page. */
  contact?: string;
  maxOpenPages: number;
  check: { maxTextMiB: number; maxSeconds: number; atOnce: number };
};
export const defaultProtection: Protection = { maxOpenPages: 10, check: { maxTextMiB: 4, maxSeconds: 10, atOnce: 2 } };

export type Checked = { verdict: Verdict; reasons: Reason[] };
export type Version = { artifactId: string; releaseId: string; ownerId: string };
export type PublicChecksOptions = Pick<PagesReaderOptions, 'storageScopeId'> & {
  pool: Pool;
  content: Pick<PagesReaderOptions['content'], 'publication' | 'blobs'>;
  protection?: Protection;
  log?(message: string): void;
};

/** Shows the present version of a page if it was accepted. Any other one, even a later answer, stays hidden. */
export const showAccepted = (tx: FinalizeTxClient, artifactId: string) => tx.query(`UPDATE pages_app.public_pages v
  SET release_id=c.release_id FROM artifacts.artifact_current c JOIN pages_app.public_checks k ON k.release_id=c.release_id AND k.verdict='ok'
  WHERE v.artifact_id=$1 AND c.artifact_id=$1 AND v.release_id IS DISTINCT FROM c.release_id`, [artifactId]);

export function createPublicChecks({ pool, storageScopeId, content, protection = defaultProtection, log = console.error }: PublicChecksOptions) {
  const { maxTextMiB, maxSeconds, atOnce } = protection.check;
  const takePlace = createDownloadPlaces({ max: atOnce, perAccount: 1, waitMs: 60_000 });
  const running = new Map<string, Promise<Checked | undefined>>();
  const asked = new Map<string, number>();
  const stopping = new AbortController();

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
      stopping.signal.throwIfAborted();
      const opened = pacedBody(await content.blobs.openBlobBody(`artifacts/${storageScopeId}/blobs/sha256/${hex}`), hex);
      return readBody(Object.assign(opened.stream, { cancel: opened.cancel }), size, stopping.signal);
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
    const { artifactId, releaseId, ownerId } = version;
    const place = await takePlace(ownerId, stopping.signal);
    if (!place) return;
    try {
      await pool.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [releaseId, artifactId]);
      return await settle(version, await read(version));
    } finally {
      place.release();
    }
  }

  /** One check for a version. An account has one running and one waiting: the others are left to the timer. */
  function start(version: Version) {
    const { releaseId, ownerId } = version;
    const already = running.get(releaseId);
    if (already) return already;
    const before = asked.get(ownerId) ?? 0;
    if (before >= 2 || stopping.signal.aborted) return Promise.resolve(undefined);
    asked.set(ownerId, before + 1);
    const work = run(version).finally(() => {
      running.delete(releaseId);
      const left = asked.get(ownerId)! - 1;
      if (left) asked.set(ownerId, left);
      else asked.delete(ownerId);
    });
    // Nobody may be waiting any more.
    work.catch(() => log('Pages check of a version failed'));
    running.set(releaseId, work);
    return work;
  }

  return {
    protection,
    /** The verdict of a version. Undefined after `maxSeconds`, or when it is not its turn: the work goes on. */
    async check(version: Version): Promise<Checked | undefined> {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await known(version.releaseId) ?? await Promise.race([start(version),
          new Promise<undefined>((resolve) => { timer = setTimeout(resolve, maxSeconds * 1000); })]);
      } catch (cause) {
        throw cause instanceof RequestError ? cause : new RequestError(503, 'provider_unavailable');
      } finally {
        clearTimeout(timer);
      }
    },
    async stop() {
      stopping.abort();
      await Promise.allSettled(running.values());
    },
  };
}

export type PublicChecks = ReturnType<typeof createPublicChecks>;
