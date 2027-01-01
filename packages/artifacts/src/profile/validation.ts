import { isArtifactId, type JsonValue } from '../contracts.js';
import { ArtifactProfileInputError, type EffectiveArtifactProfile, type ArtifactSchema } from './contracts.js';
import { contentSize, copyJson, freezeDeep, isPackageBytes, isRecord, utf8Bytes } from './json.js';
import { operationProfile } from './schemas.js';
import { mimeTypeForPath } from '../server/mime.js';
import { SERVER_MAX_FILE_BYTES, SERVER_MAX_FILES_PER_RELEASE, SERVER_MAX_TOTAL_BYTES } from '../server/publication-limits.js';

/** Release budget of a bundle publication: the publish operation's release* keys
 *  override its inline values; absent keys default to the inline values, and the
 *  server maxima are hard ceilings either way (profile/index.ts enforces them).
 *  Exported for the HTTP layer (create_upload/commit_upload/publish_bundle). */
export function releaseBudget(profile: EffectiveArtifactProfile): { filesMax: number; fileBytesMax: number; totalBytesMax: number;
  inlineFileBytesMax: number; inlineTotalBytesMax: number } {
  const publishLimits = profile.operations.find((entry) => entry.operation === 'publish')?.limits;
  return {
    filesMax: publishLimits?.releaseFilesMax ?? publishLimits?.publishFilesMax ?? SERVER_MAX_FILES_PER_RELEASE,
    fileBytesMax: publishLimits?.releaseFileBytesMax ?? publishLimits?.maxDecodedFileBytes ?? SERVER_MAX_FILE_BYTES,
    totalBytesMax: publishLimits?.releaseTotalBytesMax ?? publishLimits?.maxDecodedTotalBytes ?? SERVER_MAX_TOTAL_BYTES,
    inlineFileBytesMax: publishLimits?.maxDecodedFileBytes ?? SERVER_MAX_FILE_BYTES,
    inlineTotalBytesMax: publishLimits?.maxDecodedTotalBytes ?? SERVER_MAX_TOTAL_BYTES,
  };
}

/** Input refusal naming the field path and the rule only; values are never echoed. */
function failInput(field: string, reason: string): never {
  throw new ArtifactProfileInputError(false, false, { field, reason });
}
function requireField(condition: unknown, field: string, reason: string): asserts condition {
  if (!condition) failInput(field, reason);
}

/** The generated schema vocabulary, evaluated without a platform dependency. */
export function matchesSchema(value: unknown, schema: ArtifactSchema): boolean {
  const type = schema.type;
  if (Array.isArray(type)) return type.some((entry) => matchesSchema(value, { ...schema, type: entry }));
  if (type === 'object' && !isRecord(value)) return false;
  if (type === 'array' && !Array.isArray(value) && !isPackageBytes(value)) return false;
  if (type === 'string' && typeof value !== 'string') return false;
  if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  if (type === 'integer' && !Number.isSafeInteger(value)) return false;
  if (type === 'boolean' && typeof value !== 'boolean') return false;
  if (type === 'null' && value !== null) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (schema.not && matchesSchema(value, schema.not as ArtifactSchema)) return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((s) => matchesSchema(value, s))) return false;
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((s) => matchesSchema(value, s)).length !== 1) return false;
  if (typeof value === 'number' &&
    ((typeof schema.minimum === 'number' && value < schema.minimum) ||
     (typeof schema.maximum === 'number' && value > schema.maximum))) return false;
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return false;
  }
  if (Array.isArray(value) || isPackageBytes(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
    // Bytes are integers from 0 to 255 by construction: both ends of the range stand for all of them.
    const entries: readonly unknown[] = Array.isArray(value) ? value : [0, 255];
    if (schema.items && !entries.every((v) => matchesSchema(v, schema.items as ArtifactSchema))) return false;
    return true;
  }
  if (isRecord(value)) {
    if (Array.isArray(schema.required) && schema.required.some((key) => !Object.hasOwn(value, key))) return false;
    const properties = (schema.properties ?? {}) as Record<string, ArtifactSchema>;
    for (const [key, entry] of Object.entries(value)) {
      if (schema.propertyNames && !matchesSchema(key, schema.propertyNames as ArtifactSchema)) return false;
      if (Object.hasOwn(properties, key)) { if (!matchesSchema(entry, properties[key])) return false; }
      else if (schema.additionalProperties === false) return false;
      else if (isRecord(schema.additionalProperties) && !matchesSchema(entry, schema.additionalProperties)) return false;
    }
  }
  return true;
}

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const shownKey = (key: string): string => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) ? key : 'arguments';
const joinPath = (prefix: string, key: string): string => {
  const safe = shownKey(key);
  if (safe === 'arguments') return prefix || 'arguments';
  return prefix ? `${prefix}.${safe}` : safe;
};

/** First violated rule at `path`: argument path and fixed expectation only, never a value. */
function valueViolation(value: unknown, schema: ArtifactSchema, path: string): { field: string; reason: string } {
  const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === 'string' ? [schema.type] : [];
  const typeOk = types.length === 0 || types.some((entry) =>
    entry === 'string' ? typeof value === 'string'
    : entry === 'number' ? typeof value === 'number' && Number.isFinite(value)
    : entry === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value)
    : entry === 'boolean' ? typeof value === 'boolean'
    : entry === 'null' ? value === null
    : entry === 'array' ? Array.isArray(value) || isPackageBytes(value)
    : entry === 'object' ? isRecord(value) : true);
  if (!typeOk) return { field: path || 'arguments', reason: `must be of type ${types.join(' or ')}` };
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return { field: path || 'arguments', reason: 'must be one of the allowed values' };
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return { field: path || 'arguments', reason: 'is below the minimum' };
    if (typeof schema.maximum === 'number' && value > schema.maximum) return { field: path || 'arguments', reason: 'is above the maximum' };
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return { field: path || 'arguments', reason: 'is too short' };
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return { field: path || 'arguments', reason: 'is too long' };
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      return { field: path || 'arguments', reason: schema.pattern === UUID_PATTERN ? 'must be a valid UUID' : 'has an invalid format' };
    }
    if (Array.isArray(schema.allOf) && !schema.allOf.every((s) => matchesSchema(value, s as ArtifactSchema))) {
      return { field: path || 'arguments', reason: 'has an invalid format' };
    }
  }
  if (Array.isArray(value) || isPackageBytes(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return { field: path || 'arguments', reason: 'has too few items' };
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return { field: path || 'arguments', reason: 'has too many items' };
    if (Array.isArray(value) && schema.items) {
      const itemSchema = schema.items as ArtifactSchema;
      const badIndex = value.findIndex((entry) => !matchesSchema(entry, itemSchema));
      if (badIndex !== -1) {
        const itemPath = `${path || 'arguments'}[${badIndex}]`;
        return valueViolation(value[badIndex], itemSchema, itemPath);
      }
    }
  }
  if (isRecord(value)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    const missing = required.find((key) => !Object.hasOwn(value, key));
    if (missing !== undefined) {
      if (missing === 'mimeType' && /^files\[\d+\]$/.test(path)) {
        return { field: `${path}.mimeType`, reason: 'is required when the path extension is not recognized by the profile' };
      }
      return { field: joinPath(path, missing), reason: 'is required' };
    }
    const properties = (schema.properties ?? {}) as Record<string, ArtifactSchema>;
    if (schema.additionalProperties === false) {
      const unknownKey = Object.keys(value).find((key) => !Object.hasOwn(properties, key));
      if (unknownKey !== undefined) return { field: joinPath(path, unknownKey), reason: 'is not an allowed property' };
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key) && !matchesSchema(value[key], propertySchema)) {
        return valueViolation(value[key], propertySchema, joinPath(path, key));
      }
    }
    if (Array.isArray(schema.oneOf)) {
      if (Object.hasOwn(properties, 'edits')) {
        return { field: Object.hasOwn(value, 'edits') ? 'edits' : 'files', reason: 'send exactly one of files or edits' };
      }
      if (Object.hasOwn(properties, 'grant')) {
        return { field: 'grant', reason: value.action === 'revoke' ? 'must be omitted when action is revoke' : 'is required when action is grant' };
      }
      if (Object.hasOwn(properties, 'text') && Object.hasOwn(properties, 'bytes')) {
        return { field: path || 'arguments', reason: 'must provide exactly one of text or bytes' };
      }
      return { field: path || 'arguments', reason: 'must match exactly one allowed form' };
    }
    if (Array.isArray(schema.anyOf)) {
      if (Object.hasOwn(properties, 'assets')) return { field: 'files', reason: 'send at least one of files or assets' };
      return { field: path || 'arguments', reason: 'must match at least one allowed form' };
    }
  }
  if (Array.isArray(schema.oneOf)) return { field: path || 'arguments', reason: 'must match exactly one allowed form' };
  if (Array.isArray(schema.anyOf)) return { field: path || 'arguments', reason: 'must match at least one allowed form' };
  return { field: path || 'arguments', reason: 'does not match the required shape' };
}

function schemaViolation(args: Record<string, unknown>, schema: ArtifactSchema): { field: string; reason: string } {
  return valueViolation(args, schema, '');
}

/** Derive `files[].mimeType` from `path` when absent, only among the active profile allowlist. */
function deriveMissingFileMimeTypes(profile: EffectiveArtifactProfile, args: Record<string, unknown>): void {
  if (!Array.isArray(args.files)) return;
  for (const entry of args.files) {
    if (!isRecord(entry) || Object.hasOwn(entry, 'mimeType') || typeof entry.path !== 'string') continue;
    const derived = mimeTypeForPath(entry.path);
    if (derived !== undefined && profile.rules.mimeTypes.includes(derived)) {
      entry.mimeType = derived;
    }
  }
}

/** Whether a strict profile still waits for the caller's compare-and-swap value. */
function lacksPrecondition(profile: EffectiveArtifactProfile, name: string, args: Record<string, unknown>): boolean {
  return profile.requireExpectedCurrentReleaseId === true &&
    ['artifacts_publish', 'artifacts_revert', 'artifacts_delete'].includes(name) &&
    !Object.hasOwn(args, 'expectedCurrentReleaseId');
}

/** The one check that `deferPrecondition` leaves open, on arguments that are already normalized. */
export function requirePrecondition(profile: EffectiveArtifactProfile, name: string, args: Record<string, unknown>): void {
  if (lacksPrecondition(profile, name, args)) throw new ArtifactProfileInputError(false, true, {
    profileRevisionId: profile.profileRevisionId ?? profile.version, resultEnvelopeVersion: profile.resultEnvelopeVersion ?? 1,
    requiredField: 'expectedCurrentReleaseId', readTools: ['artifacts_get', 'artifacts_list'],
  });
}

export function normalizeArguments(profile: EffectiveArtifactProfile, name: string, input: unknown,
  schema: ArtifactSchema, envelopeKey?: string,
  options?: { deferPrecondition: true }): Readonly<Record<string, JsonValue>> {
  const operation = name.slice('artifacts_'.length);
  const isBundle = operation === 'publish_bundle' || operation === 'publish_bundle_v2';
  let args: JsonValue;
  try {
    args = copyJson(input, operation === 'publish' || isBundle ? 'arguments' : undefined);
  } catch { failInput('arguments', 'must be valid JSON arguments'); }
  if (isRecord(args) && (operation === 'publish' || isBundle)) deriveMissingFileMimeTypes(profile, args);
  if (isRecord(args) && lacksPrecondition(profile, name, args)) {
    if (!options?.deferPrecondition) requirePrecondition(profile, name, args);
    schema = { ...schema, required: (schema.required as string[]).filter(key => key !== 'expectedCurrentReleaseId') };
  }
  if (!isRecord(args)) failInput('arguments', 'must be an object');
  if (!matchesSchema(args, schema)) {
    const violation = schemaViolation(args, schema);
    failInput(violation.field, violation.reason);
  }
  const { defaults, limits } = operationProfile(profile, operation);
  const normalized = { ...copyJson(defaults) as Record<string, JsonValue>, ...args } as Record<string, JsonValue>;
  if (['ensure', 'publish', 'commit_upload', 'publish_bundle', 'publish_bundle_v2',
    'set_access', 'delete', 'revert', 'git_attach', 'git_commit', 'git_publish', 'git_live',
    'live_write', 'live_reset', 'live_control', 'live_invite', 'live_accept_invitation',
    'live_revoke_invitation'].includes(operation)) {
    const key = args.idempotencyKey;
    requireField(typeof key === 'string' && key.trim().length > 0 && key.length <= limits.idempotencyKeyMaxUnits,
      'idempotencyKey', 'must be a non-blank string within the profile length limit');
    requireField(envelopeKey === undefined || envelopeKey === key,
      'idempotencyKey', 'must equal the envelope idempotency key');
  } else requireField(envelopeKey === undefined, 'idempotencyKey', 'is not allowed for this tool');
  if (Object.hasOwn(args, 'artifactId')) requireField(isArtifactId(args.artifactId), 'artifactId', 'must be a valid UUID');
  if (operation === 'fetch_app_source' && !Object.hasOwn(args, 'artifactId') && !Object.hasOwn(args, 'repoId')) {
    failInput('artifactId', 'send at least one of artifactId or repoId');
  }
  if ((operation === 'git_commit' || operation === 'live_write') &&
    !Object.hasOwn(args, 'edits') && !Object.hasOwn(args, 'files') && !Object.hasOwn(args, 'deletes')) {
    failInput('files', 'send at least one of edits, files or deletes');
  }
  if (operation === 'git_commit') requireField(typeof args.message === 'string' &&
    args.message.trim().length > 0 && args.message.length <= limits.gitMessageMaxUnits,
    'message', 'must be a non-blank string within the profile length limit');
  if (operation === 'get_source' && args.paths !== undefined) {
    const paths = args.paths as string[];
    requireField(new Set(paths).size === paths.length && paths.every((path) =>
      Buffer.byteLength(path, 'utf8') <= profile.rules.pathMaxBytes),
      'paths', 'must be unique paths within the profile path limit');
  }
  if (Object.hasOwn(args, 'releaseId')) requireField(isArtifactId(args.releaseId), 'releaseId', 'must be a valid UUID');
  if (Object.hasOwn(args, 'expectedCurrentReleaseId')) {
    requireField(args.expectedCurrentReleaseId === null || isArtifactId(args.expectedCurrentReleaseId),
      'expectedCurrentReleaseId', 'must be a valid UUID or null');
  }
  if (operation === 'publish' || isBundle) {
    const hasFiles = Object.hasOwn(args, 'files');
    if (operation === 'publish') {
      const hasEdits = Object.hasOwn(args, 'edits');
      // Exactly one content source: a full file set, or small edits on the current release.
      if (!hasFiles && !hasEdits) failInput('files', 'send exactly one of files or edits');
      if (hasFiles && hasEdits) failInput('edits', 'send exactly one of files or edits');
    } else if (!hasFiles && !Object.hasOwn(args, 'assets')) {
      // A bundle needs at least one content source: inline files and/or assets.
      failInput('files', 'send at least one of files or assets');
    }
    if (hasFiles) {
      const paths = new Set<string>();
      let total = 0;
      const inlineFileBytesMax = operation === 'publish' ? limits.maxDecodedFileBytes : releaseBudget(profile).inlineFileBytesMax;
      const inlineTotalBytesMax = operation === 'publish' ? limits.maxDecodedTotalBytes : releaseBudget(profile).inlineTotalBytesMax;
      normalized.files = (args.files as Record<string, JsonValue>[]).map((file, index) => {
        const path = file.path as string;
        requireField(!paths.has(path) && Buffer.byteLength(path, 'utf8') <= profile.rules.pathMaxBytes,
          `files[${index}].path`, 'must be unique and within the profile path limit');
        paths.add(path);
        // The schema accepted `bytes`, so the copy above already packed them.
        const size = contentSize(file);
        total += size;
        requireField(size <= inlineFileBytesMax && total <= inlineTotalBytesMax,
          `files[${index}]`, 'exceeds the profile size limits');
        return { path, mimeType: file.mimeType,
          bytes: Object.hasOwn(file, 'text') ? utf8Bytes(file.text as string) as unknown as JsonValue : file.bytes };
      });
      if (isBundle && Object.hasOwn(args, 'assets')) {
        // Duplicate path refused across the files/assets union.
        (args.assets as Record<string, JsonValue>[]).forEach((asset, index) => {
          requireField(!paths.has(asset.path as string), `assets[${index}].path`, 'must be unique across files and assets');
        });
      }
    }
    if (isBundle && Object.hasOwn(args, 'assets')) {
      const paths = new Set<string>();
      if (hasFiles) for (const file of args.files as Record<string, JsonValue>[]) paths.add(file.path as string);
      normalized.assets = (args.assets as Record<string, JsonValue>[]).map((asset, index) => {
        const path = asset.path as string;
        requireField(!paths.has(path) && Buffer.byteLength(path, 'utf8') <= profile.rules.pathMaxBytes,
          `assets[${index}].path`, 'must be unique and within the profile path limit');
        paths.add(path);
        if (Object.hasOwn(asset, 'uploadId')) {
          requireField(isArtifactId(asset.uploadId as string), `assets[${index}].uploadId`, 'must be a valid UUID');
          return { path, uploadId: asset.uploadId };
        }
        // LOT 2 v2 asset forms: copy from another artifact, or carry from a
        // release of this artifact. The MIME type is taken from the source
        // manifest at resolution time, never from the caller.
        if (Object.hasOwn(asset, 'sourceArtifactId')) {
          requireField(isArtifactId(asset.sourceArtifactId as string), `assets[${index}].sourceArtifactId`, 'must be a valid UUID');
          if (Object.hasOwn(asset, 'sourcePath')) {
            requireField(typeof asset.sourcePath === 'string' &&
              Buffer.byteLength(asset.sourcePath, 'utf8') <= profile.rules.pathMaxBytes,
              `assets[${index}].sourcePath`, 'must be within the profile path limit');
          }
          if (Object.hasOwn(asset, 'sourceReleaseId')) {
            requireField(isArtifactId(asset.sourceReleaseId as string), `assets[${index}].sourceReleaseId`, 'must be a valid UUID');
          }
          return { path, sourceArtifactId: asset.sourceArtifactId,
            ...(Object.hasOwn(asset, 'sourcePath') ? { sourcePath: asset.sourcePath } : {}),
            ...(Object.hasOwn(asset, 'sourceReleaseId') ? { sourceReleaseId: asset.sourceReleaseId } : {}) };
        }
        if (Object.hasOwn(asset, 'carryFromReleaseId')) {
          requireField(isArtifactId(asset.carryFromReleaseId as string), `assets[${index}].carryFromReleaseId`, 'must be a valid UUID');
          if (Object.hasOwn(asset, 'sourcePath')) {
            requireField(typeof asset.sourcePath === 'string' &&
              Buffer.byteLength(asset.sourcePath, 'utf8') <= profile.rules.pathMaxBytes,
              `assets[${index}].sourcePath`, 'must be within the profile path limit');
          }
          return { path, carryFromReleaseId: asset.carryFromReleaseId,
            ...(Object.hasOwn(asset, 'sourcePath') ? { sourcePath: asset.sourcePath } : {}) };
        }
        const digest = asset.digest as string;
        requireField(/^sha256:[0-9a-f]{64}$/.test(digest) && Number.isSafeInteger(asset.size) && (asset.size as number) >= 1 &&
          profile.rules.mimeTypes.includes(asset.mimeType as string),
          `assets[${index}]`, 'must carry a sha256 digest, a positive size and an allowed MIME type');
        return { path, digest, size: asset.size, mimeType: asset.mimeType };
      });
    }
  }
  if (operation === 'create_upload') {
    // MIME must be inside the profile allowlist (itself within the server ceiling).
    requireField(profile.rules.mimeTypes.includes(args.mimeType as string), 'mimeType', 'must be allowed by the active profile');
    if (Object.hasOwn(args, 'maxSize')) {
      requireField(Number.isSafeInteger(args.maxSize) && (args.maxSize as number) >= 1 &&
        (args.maxSize as number) <= releaseBudget(profile).fileBytesMax,
        'maxSize', 'must be a positive integer within the profile file limit');
    }
  }
  if (operation === 'commit_upload') {
    const path = args.path as string;
    requireField(Buffer.byteLength(path, 'utf8') <= profile.rules.pathMaxBytes, 'path', 'must be within the profile path limit');
    requireField(profile.rules.mimeTypes.includes(args.mimeType as string), 'mimeType', 'must be allowed by the active profile');
    requireField(/^sha256:[0-9a-f]{64}$/.test(args.digest as string), 'digest', 'must be a sha256:<hex> digest');
    requireField(Number.isSafeInteger(args.size) && (args.size as number) >= 1 &&
      (args.size as number) <= releaseBudget(profile).fileBytesMax,
      'size', 'must be a positive integer within the profile file limit');
    requireField(isArtifactId(args.uploadId as string), 'uploadId', 'must be a valid UUID');
  }
  return freezeDeep(normalized);
}
