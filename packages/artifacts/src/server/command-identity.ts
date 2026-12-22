import { createHash } from 'node:crypto';
import { isArtifactId, type JsonValue } from '../contracts.js';
import { assertCompiledArtifactsProfile, ArtifactProfileInputError,
  type CompiledArtifactsProfile } from '../profile/index.js';
import { assertWellFormed, freezeDeep, orderedDigest, ownedDigest } from '../profile/json.js';

export const COMMAND_CODEC_VERSION = 'artifacts-command/v1' as const;
export type CallerIdempotencyKey = string & { readonly __brand: 'caller-key' };
export type InternalIdempotencyKey = string & { readonly __brand: 'internal-key' };
export type ArtifactCommandOperation = 'ensure' | 'publish' | 'set_access' | 'delete' | 'revert' | 'commit_upload' | 'publish_bundle' | 'publish_bundle_v2';
export interface CommandIdentity {
  readonly internalKey: InternalIdempotencyKey;
  readonly commandHash: string;
  readonly codecVersion: typeof COMMAND_CODEC_VERSION;
}
/**
 * Frozen, except the bytes at `payload.files[].bytes` (`Uint8Array`): they are a copy that the
 * package made before the hash, never the array of the caller. Whoever receives a command must
 * treat them as read-only, and must not clone or serialize the command: it lives in one process. Only
 * `text` and lists of integers cross a boundary.
 */
export interface EffectiveArtifactCommand {
  readonly operation: ArtifactCommandOperation;
  readonly scopeBinding: string;
  readonly payload: Readonly<Record<string, JsonValue>>;
  readonly provenance: { readonly kind: 'inline-original' };
  readonly identity: CommandIdentity;
}
export interface ArtifactCommandAuthority { readonly storageScopeId: string; readonly actorId: string }
export interface ArtifactKeyDerivationBinding {
  readonly algorithm: string;
  derive(input: ArtifactCommandAuthority & { readonly operation: ArtifactCommandOperation;
    readonly objectId: string; readonly callerKey: CallerIdempotencyKey }): InternalIdempotencyKey;
}
/** Trusted server input for the compiled command normalizer, never tool arguments. */
export interface ArtifactCommandInput {
  readonly capability: string;
  readonly args: unknown;
  readonly authority: ArtifactCommandAuthority;
  readonly derivation: ArtifactKeyDerivationBinding;
  readonly envelopeKey?: string;
}

/** Preserve Radar's durable bytes only within an explicitly qualified domain. */
export function createRadarKeyDerivation(config: { readonly storageScopeId: string;
  readonly actorIds: readonly string[] }): ArtifactKeyDerivationBinding {
  if (typeof config.storageScopeId !== 'string' || config.storageScopeId.trim() !== config.storageScopeId ||
    !/^[A-Za-z0-9_-]+$/.test(config.storageScopeId) ||
    !Array.isArray(config.actorIds) || !config.actorIds.length) {
    throw new Error('unqualified Radar key domain');
  }
  const scope = config.storageScopeId;
  const actors = new Set(config.actorIds);
  for (const actor of actors) {
    if (typeof actor !== 'string' || !actor.length) throw new Error('invalid Radar actor domain');
    assertWellFormed(actor);
    for (const other of actors) {
      if (other === actor || !other.startsWith(`${actor}|`)) continue;
      const [operation, objectId] = other.slice(actor.length + 1).split('|');
      if ((operation === 'ensure' && objectId === '') ||
        (['publish', 'set_access', 'delete', 'revert', 'commit_upload', 'publish_bundle', 'publish_bundle_v2'].includes(operation) && isArtifactId(objectId))) {
        throw new Error('ambiguous Radar actor domain');
      }
    }
  }
  return Object.freeze({
    algorithm: 'radar-derive-idempotency-v1',
    derive(input) {
      const { storageScopeId, actorId, operation, objectId, callerKey } = input;
      if (storageScopeId !== scope || !actors.has(actorId) ||
        !['ensure', 'publish', 'set_access', 'delete', 'revert', 'commit_upload', 'publish_bundle', 'publish_bundle_v2'].includes(operation) ||
        (operation === 'ensure' ? objectId !== '' : !isArtifactId(objectId))) throw new ArtifactProfileInputError();
      assertWellFormed(callerKey);
      if (!callerKey.trim() || callerKey.length > 256) throw new ArtifactProfileInputError();
      return createHash('sha256').update([scope, actorId, operation, objectId, callerKey].join('|'), 'utf8')
        .digest('hex') as InternalIdempotencyKey;
    },
  } satisfies ArtifactKeyDerivationBinding);
}

export const commandDigest = orderedDigest;

/** A host that is wired to another derivation is reported before any fault of the caller. */
function requireDerivation(profile: CompiledArtifactsProfile, derivation: ArtifactKeyDerivationBinding): void {
  if (derivation.algorithm !== profile.profile.rules.keyDerivationAlgorithm) throw new Error('profile/derivation mismatch');
}

/** No caller hash, actor, scope, transport or audit identifier enters this API through arguments. */
export function createArtifactCommand(profile: CompiledArtifactsProfile, name: string, args: unknown,
  authority: ArtifactCommandAuthority, derivation: ArtifactKeyDerivationBinding,
  envelopeKey?: string, options?: { deferPrecondition: true }): EffectiveArtifactCommand {
  assertCompiledArtifactsProfile(profile);
  requireDerivation(profile, derivation);
  return commandFromNormalized(profile, name, profile.validate(name, args, envelopeKey, options), authority, derivation);
}

/**
 * `normalized` must be the value that `profile.validate` returned for `name`: it is a frozen copy
 * this package owns, so the command and its hash use it as it is, without another copy.
 */
export function commandFromNormalized(profile: CompiledArtifactsProfile, name: string,
  normalized: Readonly<Record<string, JsonValue>>, authority: ArtifactCommandAuthority,
  derivation: ArtifactKeyDerivationBinding): EffectiveArtifactCommand {
  assertCompiledArtifactsProfile(profile);
  requireDerivation(profile, derivation);
  if (!['artifacts_ensure', 'artifacts_publish', 'artifacts_set_access', 'artifacts_delete', 'artifacts_revert',
    'artifacts_commit_upload', 'artifacts_publish_bundle',
    'artifacts_publish_bundle_v2'].includes(name)) throw new ArtifactProfileInputError(true);
  const operation = name.slice('artifacts_'.length) as ArtifactCommandOperation;
  const { idempotencyKey, confirmationRef: _proof, ...payload } = normalized;
  const scopeBinding = authority.storageScopeId;
  if (typeof scopeBinding !== 'string' || typeof authority.actorId !== 'string') throw new ArtifactProfileInputError();
  assertWellFormed(scopeBinding);
  assertWellFormed(authority.actorId);
  if (!scopeBinding || !authority.actorId) throw new ArtifactProfileInputError();
  const provenance = { kind: 'inline-original' } as const;
  const effective = { operation, scopeBinding, payload: { ...payload, provenance } };
  const internalKey = derivation.derive({ storageScopeId: scopeBinding, actorId: authority.actorId, operation,
    objectId: operation === 'ensure' ? '' : normalized.artifactId as string,
    callerKey: idempotencyKey as CallerIdempotencyKey });
  if (!/^[0-9a-f]{64}$/.test(internalKey) || !derivation.algorithm) throw new Error('invalid key derivation binding');
  return freezeDeep({ ...effective, provenance, identity: { internalKey,
    commandHash: ownedDigest(effective), codecVersion: COMMAND_CODEC_VERSION } });
}
