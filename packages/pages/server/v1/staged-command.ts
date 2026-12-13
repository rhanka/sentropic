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

export function stagedCommandIdentity(input: StagedCommandInput): StagedCommandIdentity {
  const hash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const entries = input.files
    .map(({ path, mimeType, digest, byteLength }): [string, string, string, number] =>
      [path, mimeType, digest, byteLength])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return {
    internalKey: hash(['pages-staged-publish/v1', input.storageScopeId, input.actorId,
      input.operation, input.artifactId, input.idempotencyKey]),
    commandHash: hash([input.expectedCurrentReleaseId, input.profile, input.metadata ?? null, entries]),
    codecVersion: 'artifacts-command/v1',
  };
}
