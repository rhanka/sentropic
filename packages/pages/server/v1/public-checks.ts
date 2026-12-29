// Checks a version before everyone can open it, and shows it when the answer is `ok`.
import type { Pool } from 'pg';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import { parseManifest } from '@sentropic/artifacts/codecs';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { RequestError } from '../request-error.ts';
import { createDownloadPlaces, DownloadError, pacedBody, readBody } from '../stream.ts';
import { checkVersion, type Reason, rulesRevision, type Verdict } from './public-rules.ts';
import { isMissing, type PagesReaderOptions } from './reader.ts';
import { finalizeClient, transaction } from './sharing.ts';

export type Refusal = { code: 'rate_limited' | 'suspended' | 'administrator_required'; reasons: { code: string; [detail: string]: string | number }[];
  retryAt: string | null; retryAfterSeconds: number | null; limit?: { action: string; uses: number; per: 'minute' | 'day' } };
export type NextSuspension = { minutes: number } | { administrator: true };
export type AccountState = { suspension: Refusal | undefined; next: NextSuspension };

/** The settings of public pages, with the limits and the suspension of the accounts. */
export type Protection = {
  /** The address to which a person writes about a page. */
  contact?: string;
  maxOpenPages: number;
  check: { maxTextMiB: number; maxSeconds: number; atOnce: number };
  /** Absent: no limit and no suspension. */
  accounts?: {
    admit(action: 'publish' | 'open', account: string): Promise<Refusal | undefined>;
    status(account: string): Promise<Refusal | undefined>;
    state(account: string): Promise<AccountState>;
    strike(account: string, bad: { ref: string; reasons: Refusal['reasons'] }): Promise<Refusal | undefined>;
    cancel(account: string, ref: string, by: string): Promise<void>;
    lift(account: string, by: string): Promise<void>;
    /** What an assistant reads. */
    message(refusal: Refusal, managementUrl?: string): string;
  };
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

const maxTries = 3;
/** The storage or the database did not answer: this says nothing about the version. */
class NoAnswer extends Error {}
const answered = <T>(work: Promise<T>) => work.catch((cause: unknown) => {
  if (isMissing(cause) || (cause instanceof DownloadError && !cause.storage)) throw cause;
  throw new NoAnswer('No answer', { cause });
});

/** A declaration, not a constant: public-pages.ts uses it while the two modules load. */
export function lastDecision(artifactId: '$1' | 'a.id') {
  return `SELECT verdict FROM pages_app.public_checks WHERE artifact_id=${artifactId} AND decided_by IS NOT NULL ORDER BY checked_at DESC LIMIT 1`;
}
/** Shows the present version of a page if it was accepted. Any other one, even a later answer, stays hidden. */
export const showAccepted = (tx: FinalizeTxClient, artifactId: string) => tx.query(`UPDATE pages_app.public_pages v
  SET release_id=c.release_id FROM artifacts.artifact_current c JOIN pages_app.public_checks k ON k.release_id=c.release_id AND k.verdict='ok'
  WHERE v.artifact_id=$1 AND c.artifact_id=$1 AND v.release_id IS DISTINCT FROM c.release_id
    AND (k.decided_by IS NOT NULL OR k.rules >= $2)
    AND 'bad' IS DISTINCT FROM (${lastDecision('$1')})`, [artifactId, rulesRevision]);

export const administratorReason: Reason = { code: 'administrator' };
export const closedByAdministrator = async (tx: FinalizeTxClient, artifactId: string) =>
  (await tx.query<{ verdict: Verdict }>(lastDecision('$1'), [artifactId])).rows[0]?.verdict === 'bad';
/**
 * The decision of a person on a version, inside the change of the page. It holds whatever the rules say later. After a refusal
 * the other versions of the page stay closed too, else the same files would come back at once: until a person accepts one.
 * The caller holds the artifact management lock.
 */
export async function decide(tx: FinalizeTxClient, { artifactId, releaseId }: Omit<Version, 'ownerId'>, by: string, accepted: boolean) {
  await tx.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id, verdict, reasons, decided_by) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (release_id) DO UPDATE SET verdict=excluded.verdict, reasons=excluded.reasons, decided_by=excluded.decided_by, tries=0, checked_at=clock_timestamp()`,
  [releaseId, artifactId, accepted ? 'ok' : 'bad', JSON.stringify(accepted ? [] : [administratorReason]), by]);
  if (accepted) await tx.query(`UPDATE pages_app.public_checks SET verdict=NULL, reasons='[]' WHERE artifact_id=$1 AND decided_by IS NULL AND reasons @> $2`,
    [artifactId, JSON.stringify([administratorReason])]);
  else {
    await tx.query(`UPDATE pages_app.public_checks SET verdict='refused', reasons=$2 WHERE artifact_id=$1 AND decided_by IS NULL AND verdict='ok'`,
      [artifactId, JSON.stringify([administratorReason])]);
    await tx.query('UPDATE pages_app.public_pages SET release_id=NULL WHERE artifact_id=$1', [artifactId]);
  }
  await showAccepted(tx, artifactId);
}

export function createPublicChecks({ pool, storageScopeId, content, protection = defaultProtection, log = console.error }: PublicChecksOptions) {
  const { maxTextMiB, maxSeconds, atOnce } = protection.check;
  const { accounts } = protection;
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

  async function read({ artifactId, releaseId }: Version, signal: AbortSignal): Promise<Checked> {
    const release = await answered(content.publication.getRelease(releaseId));
    signal.throwIfAborted();
    if (release?.artifactId !== artifactId) throw new Error('Unknown version');
    const { files } = parseManifest(release.manifest) as unknown as { files: { path: string; mimeType: string; digest: string; size?: number }[] };
    return checkVersion(files.map(({ path, mimeType, digest, size = Infinity }) => ({ path, mimeType, size, read() {
      const hex = digest.replace(/^sha256:/, '');
      return answered((async () => {
        signal.throwIfAborted();
        const opened = pacedBody(await content.blobs.openBlobBody(`artifacts/${storageScopeId}/blobs/sha256/${hex}`), hex);
        if (signal.aborted) {
          void opened.cancel().catch(() => undefined);
          signal.throwIfAborted();
        }
        return readBody(Object.assign(opened.stream, { cancel: opened.cancel }), Math.min(size, maxTextMiB * 1024 * 1024), signal);
      })());
    } })), { maxTextMiB, signal });
  }

  /** A check can keep reading after the caller leaves, up to its own deadline. */
  async function readWithinDeadline(version: Version) {
    const deadline = new AbortController();
    const signal = AbortSignal.any([stopping.signal, deadline.signal]);
    signal.throwIfAborted();
    const timer = setTimeout(() => deadline.abort(new Error('Pages check reached its time limit')), Math.max(1000, maxSeconds * 3000));
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([read(version, signal), interrupted]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  async function settle({ artifactId, releaseId, ownerId }: Version, found: Checked) {
    const struck = await transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      // One change of the page at a time, a publication included.
      await createPostgresManagementUnit(tx).lock(artifactId);
      const closed = await closedByAdministrator(tx, artifactId);
      const heldClosed = closed && found.verdict === 'ok';
      const verdict = heldClosed ? 'refused' : found.verdict;
      const reasons = heldClosed ? [administratorReason, ...found.reasons] : found.reasons;
      const { rows: [before] } = accounts && verdict === 'bad'
        ? await tx.query<{ verdict: Verdict | null }>('SELECT verdict FROM pages_app.public_checks WHERE release_id=$1', [releaseId])
        : { rows: [] };
      const { rowCount } = await tx.query(`UPDATE pages_app.public_checks SET verdict=$2, reasons=$3, rules=$4, tries=0, checked_at=clock_timestamp()
        WHERE release_id=$1 AND decided_by IS NULL`, [releaseId, verdict, JSON.stringify(reasons), rulesRevision]);
      await showAccepted(tx, artifactId);
      return verdict === 'bad' && rowCount && before && before.verdict !== 'bad';
    });
    if (struck && accounts) await strike(ownerId, releaseId, found.reasons);
    return known(releaseId);
  }

  async function strike(ownerId: string, releaseId: string, reasons: Reason[]) {
    if (!accounts) return;
    await accounts.strike(ownerId, { ref: releaseId, reasons: reasons.map((reason) => ({ ...reason, releaseId })) });
    // A human acceptance can commit between the verdict and the strike.
    const { rows: [accepted] } = await pool.query<{ decided_by: string }>(
      "SELECT decided_by FROM pages_app.public_checks WHERE release_id=$1 AND verdict='ok' AND decided_by IS NOT NULL", [releaseId]);
    if (accepted) await accounts.cancel(ownerId, releaseId, accepted.decided_by);
  }

  async function scan(version: Version): Promise<Checked | undefined> {
    const { artifactId, releaseId } = version;
    const { rows: [row] } = await transaction(pool, async (client) => {
      await client.query("SET LOCAL statement_timeout = '30s'");
      return client.query<{ tries: number }>(`INSERT INTO pages_app.public_checks AS k (release_id, artifact_id, tries) VALUES ($1,$2,1)
        ON CONFLICT (release_id) DO UPDATE SET tries=k.tries+1, checked_at=clock_timestamp() WHERE k.decided_by IS NULL RETURNING tries`,
      [releaseId, artifactId]);
    });
    if (!row) return;
    if (row.tries > maxTries) return { verdict: 'refused', reasons: [{ code: 'not_checked' }] };
    return readWithinDeadline(version);
  }

  async function run(version: Version) {
    const place = await takePlace(version.ownerId, stopping.signal);
    if (!place) return;
    const found = await scan(version).finally(place.release).catch(async (cause: unknown) => {
      if (cause instanceof NoAnswer || (stopping.signal.aborted && cause === stopping.signal.reason)) {
        await pool.query('UPDATE pages_app.public_checks SET tries=greatest(tries-1, 0) WHERE release_id=$1 AND decided_by IS NULL', [version.releaseId]);
      }
      throw cause;
    });
    return found ? settle(version, found) : known(version.releaseId);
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

  /** Bounds the caller's wait independently of the check deadline. */
  async function waitFor<T>(work: Promise<T>, lateFailure?: () => void): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    let elapsed = false;
    try {
      return await Promise.race([work.catch((cause: unknown) => {
        if (elapsed) lateFailure?.();
        throw cause;
      }), new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { elapsed = true; resolve(undefined); }, maxSeconds * 1000);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    protection,
    strike,
    waitFor,
    /** The verdict of a version. Undefined after `maxSeconds`, or when it is not its turn: the work goes on. */
    async check(version: Version): Promise<Checked | undefined> {
      try {
        return await waitFor((async () => await known(version.releaseId) ?? await start(version))());
      } catch (cause) {
        throw cause instanceof RequestError ? cause : new RequestError(503, 'provider_unavailable');
      }
    },
    /** The present version of a page, if it was accepted. */
    show: (artifactId: string) => transaction(pool, async (client) => {
      const tx = finalizeClient(client);
      await createPostgresManagementUnit(tx).lock(artifactId);
      await showAccepted(tx, artifactId);
    }),
    async stop() {
      stopping.abort();
      await Promise.allSettled(running.values());
    },
  };
}

export type PublicChecks = ReturnType<typeof createPublicChecks>;
