import { createHash } from 'node:crypto';

/**
 * M4 — the command identity of a staged publication (design r2 §4.4).
 *
 * The identity of a publication is the canonical hash of what is published,
 * not of how it was spelled: every file enters the hash by its content digest
 * and its byte length, so the same bytes submitted as `text` or as `bytes`, or
 * resolved from an inline reference, an asset, an upload, a copy, a carry or
 * an edit, are one command. The release it expects to replace, the profile and
 * the display metadata are hashed with them, so a caller that changes anything
 * about the publication it asks for changes its command.
 *
 * A submission replays only against an identity of its own kind: the internal
 * key binds the caller's idempotency key to this scope, this actor, this
 * artifact and this operation. Two submissions that agree on all four and on
 * the content are one publication, whichever surface carried them.
 *
 * Owner decision (M4 fix3, M2): this is an M4-defined identity. Pages is not
 * yet in production and has no pre-M4 publication clients, so a replay written
 * under the earlier argument-derived identity is intentionally NOT matched;
 * matching it would mean hashing the submitted spelling as well as the
 * published content, and that is exactly the representation dependence this
 * identity removes. Within M4 the guarantee holds in full: same submission,
 * same identity, one publication.
 *
 * Conductor ruling (r4 R3): the identity is computed over the CANONICAL
 * SUBMISSION — staged references (content-addressed digests), edit
 * operations, and asset descriptors as submitted, with retained paths bound
 * by the expected base-release id — never over freshly resolved bytes. The
 * replay lookup therefore runs before any resolution: a replay whose upload
 * session expired or whose sources retired still returns its recorded
 * outcome, and the same key with a different canonical submission is a
 * different command hash under the same internal key (refused as a conflict).
 */
export type StagedCommandFile = {
  path: string;
  mimeType: string;
  /** Canonical `sha256:<hex>` of the file's content. */
  digest: string;
  byteLength: number;
};

export type StagedCommandInput = {
  storageScopeId: string;
  actorId: string;
  /** `publish`, `publish_bundle` or `publish_bundle_v2`. */
  operation: string;
  artifactId: string;
  idempotencyKey: string;
  expectedCurrentReleaseId: string | null;
  profile: Record<string, unknown>;
  metadata: Record<string, unknown> | undefined;
  files: readonly StagedCommandFile[];
};

export type StagedCommandIdentity = {
  internalKey: string;
  commandHash: string;
  codecVersion: 'artifacts-command/v1';
};

/** Canonical JSON value: object keys sorted recursively, undefined members dropped. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object' && value !== null) {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      const member = (value as Record<string, unknown>)[key];
      if (member !== undefined) {
        Object.defineProperty(out, key, {
          value: canonicalValue(member),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return out;
  }
  return value;
}

function identityOver(input: Omit<StagedCommandInput, 'files'>,
  entries: readonly unknown[]): StagedCommandIdentity {
  const hash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  // N7 — every JSON-valued component is canonicalized before hashing: entry
  // comparison and every hashed part go through recursive key sorting, so
  // semantically identical submissions hash identically whatever property
  // order they were spelled in (profile and metadata included).
  const canonicalEntries = entries.map(canonicalValue);
  const sorted = [...canonicalEntries].sort((left, right) => {
    const a = JSON.stringify(left);
    const b = JSON.stringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return {
    internalKey: hash(['pages-staged-publish/v1', input.storageScopeId, input.actorId,
      input.operation, input.artifactId, input.idempotencyKey]),
    commandHash: hash([input.expectedCurrentReleaseId, canonicalValue(input.profile),
      canonicalValue(input.metadata ?? null), sorted]),
    codecVersion: 'artifacts-command/v1',
  };
}

export function stagedCommandIdentity(input: StagedCommandInput): StagedCommandIdentity {
  return identityOver(input, input.files.map(({ path, mimeType, digest, byteLength }) =>
    ['file', path, mimeType, digest, byteLength]));
}

/** One publication as submitted, before any source is resolved (r4 R3). */
export type CanonicalSubmissionInput = Omit<StagedCommandInput, 'files'> & {
  /** Staged inline references: content digest and length, as staged. */
  files?: readonly StagedCommandFile[];
  /** Asset descriptors exactly as submitted (upload, CAS, copy, carry). */
  assets?: readonly Record<string, unknown>[];
  /** Edit operations exactly as submitted, in application order. */
  edits?: readonly { path: string; oldStr: string; newStr: string }[];
  /** Retained paths of the expected base release, when requested. */
  keepUnmodifiedPaths?: boolean;
};

/**
 * The command identity of a canonical submission (r4 R3). A staged-only
 * submission hashes exactly as `stagedCommandIdentity` hashes its files, so
 * one staged publication is one command on the browser and MCP surfaces.
 */
export function canonicalSubmissionIdentity(input: CanonicalSubmissionInput): StagedCommandIdentity {
  const entries: unknown[] = (input.files ?? []).map(({ path, mimeType, digest, byteLength }) =>
    ['file', path, mimeType, digest, byteLength]);
  for (const asset of input.assets ?? []) entries.push(['asset', canonicalValue(asset)]);
  if (input.edits !== undefined && input.edits.length > 0) {
    entries.push(['edits', input.edits.map(({ path, oldStr, newStr }) => [path, oldStr, newStr])]);
  }
  if (input.keepUnmodifiedPaths === true) entries.push(['keepUnmodifiedPaths', true]);
  return identityOver(input, entries);
}
