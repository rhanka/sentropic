/**
 * Publish definitions readable by every MCP client, and input refusals that
 * name the field and the rule. Some clients flatten a top-level oneOf/anyOf
 * into a union of empty objects, so the three publish tools carry their
 * combination rule in the field descriptions only; the profile still
 * refuses every other combination, and the refusal names the field.
 */
import { describe, expect, it } from 'vitest';
import { ARTIFACTS_TOOL_DEFINITIONS, ARTIFACTS_TOOL_NAMES } from '../src/mcp-core.js';
import { ArtifactProfileInputError, compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE,
  type ArtifactProviderProfile } from '../src/profile/index.js';
import { ArtifactOperationError, classifyArtifactFailure } from '../src/server/failures.js';
import { projectArtifactHttpOutcome, projectArtifactMcpOutcome } from '../src/server/outcome-projection.js';

const ARTIFACT = '00000000-0000-4000-8000-000000000001';
const profileInput = (): ArtifactProviderProfile => ({
  ...RADAR_ARTIFACTS_PROFILE,
  selectedCapabilities: ['artifacts_ensure', 'artifacts_publish', 'artifacts_list', 'artifacts_get',
    'artifacts_publish_bundle', 'artifacts_publish_bundle_v2'],
  operations: [...RADAR_ARTIFACTS_PROFILE.operations,
    { operation: 'publish_bundle', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } }],
});
const compiled = compileArtifactsProfile(profileInput());
const file = { path: 'index.html', mimeType: 'text/html', text: '<p>x</p>' };
const edit = { path: 'index.html', oldStr: 'a', newStr: 'b' };
const asset = { path: 'blob.bin', digest: `sha256:${'0'.repeat(64)}`, size: 1, mimeType: 'text/html' };
const publishArgs = { artifactId: ARTIFACT, idempotencyKey: 'publish-1' };
const bundleArgs = { artifactId: ARTIFACT, idempotencyKey: 'bundle-1', expectedCurrentReleaseId: null };

function refusal(run: () => unknown): ArtifactProfileInputError {
  try { run(); } catch (error) {
    if (error instanceof ArtifactProfileInputError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}
const propertiesOf = (name: keyof typeof ARTIFACTS_TOOL_DEFINITIONS) =>
  ARTIFACTS_TOOL_DEFINITIONS[name].inputSchema.properties as Record<string, { description?: string }>;

describe('publish tool definitions for any CLI', () => {
  it.each(['artifacts_publish', 'artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const)
    ('%s has no top-level combinator and keeps visible fields', (name) => {
      const schema = ARTIFACTS_TOOL_DEFINITIONS[name].inputSchema;
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
      for (const key of ['oneOf', 'anyOf', 'allOf', 'not']) expect(schema).not.toHaveProperty(key);
      expect(Object.keys(propertiesOf(name))).toContain('files');
    });
  it('publish states the exact-one rule on files and edits', () => {
    expect(propertiesOf('artifacts_publish').files.description).toContain('exactly one of files or edits');
    expect(propertiesOf('artifacts_publish').edits.description).toContain('exactly one of files or edits');
  });
  it.each(['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const)
    ('%s states the at-least-one rule on files and assets', (name) => {
      expect(propertiesOf(name).files.description).toContain('at least one of files or assets');
      expect(propertiesOf(name).assets.description).toContain('at least one of files or assets');
    });
  it('every catalogue tool has an object schema with visible properties', () => {
    for (const name of ARTIFACTS_TOOL_NAMES) {
      const schema = ARTIFACTS_TOOL_DEFINITIONS[name].inputSchema;
      expect(schema.type, name).toBe('object');
      expect(Object.keys((schema.properties ?? {}) as object).length, name).toBeGreaterThan(0);
    }
  });
});

describe('profile validation refusals', () => {
  it('publish without files or edits names files', () => {
    const error = refusal(() => compiled.validate('artifacts_publish', { ...publishArgs }));
    expect(error.details).toMatchObject({ field: 'files', reason: 'send exactly one of files or edits' });
  });
  it('publish with files and edits names edits', () => {
    const error = refusal(() => compiled.validate('artifacts_publish', { ...publishArgs, files: [file], edits: [edit] }));
    expect(error.details).toMatchObject({ field: 'edits', reason: 'send exactly one of files or edits' });
  });
  it.each(['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const)
    ('%s without files or assets names files', (name) => {
      const error = refusal(() => compiled.validate(name, { ...bundleArgs }));
      expect(error.details).toMatchObject({ field: 'files', reason: 'send at least one of files or assets' });
    });
  it('a missing required field is named, without echoing any value', () => {
    const error = refusal(() => compiled.validate('artifacts_publish', { idempotencyKey: 'sentinel-key-value' }));
    expect(error.details).toMatchObject({ field: 'artifactId', reason: 'is required' });
    expect(JSON.stringify(error.details)).not.toContain('sentinel-key-value');
  });
  it('an unknown property is named, without echoing its value', () => {
    const error = refusal(() => compiled.validate('artifacts_get', { artifactId: ARTIFACT, forged: 'sentinel-value' }));
    expect(error.details).toMatchObject({ field: 'forged', reason: 'is not an allowed property' });
    expect(JSON.stringify(error.details)).not.toContain('sentinel-value');
  });
  it('valid publish forms still validate', () => {
    expect(() => compiled.validate('artifacts_publish', { ...publishArgs, files: [file] })).not.toThrow();
    expect(() => compiled.validate('artifacts_publish', { ...publishArgs, edits: [edit] })).not.toThrow();
  });
  it('valid bundle forms still validate, both together included', () => {
    for (const name of ['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const) {
      expect(() => compiled.validate(name, { ...bundleArgs, files: [file] })).not.toThrow();
      expect(() => compiled.validate(name, { ...bundleArgs, assets: [asset] })).not.toThrow();
      expect(() => compiled.validate(name, { ...bundleArgs, files: [file], assets: [asset] })).not.toThrow();
    }
  });
});

describe('MCP and HTTP answers', () => {
  it('both answers name the field and the rule, and drop every other detail', () => {
    const error = refusal(() => compiled.validate('artifacts_publish',
      { artifactId: ARTIFACT, idempotencyKey: 'sentinel-mcp-value' }));
    const failure = classifyArtifactFailure(
      new ArtifactOperationError(error.category, { publicDetails: { ...error.details, debugValue: 'sentinel-debug-value' } }),
      { invocationId: 'inv-1', operation: 'artifacts_publish', phase: 'entry', commitState: 'not_committed' });
    const projected = projectArtifactMcpOutcome({ ok: false, failure }, 'audit-1', 1);
    expect(projected.ok).toBe(false);
    if (projected.ok) throw new Error('expected a refusal');
    expect(projected.error.code).toBe('invalid_request');
    expect(projected.error.message).toContain('files');
    expect(projected.error.message).toContain('exactly one');
    expect(projected.error.details).toEqual({ field: 'files', reason: 'send exactly one of files or edits' });
    expect(JSON.stringify(projected)).not.toContain('sentinel-debug-value');
    expect(JSON.stringify(projected)).not.toContain('sentinel-mcp-value');
    const http = projectArtifactHttpOutcome({ ok: false, failure });
    expect(http.status).toBe(400);
    expect(http.body).toEqual({ error: 'invalid_request',
      details: { field: 'files', reason: 'send exactly one of files or edits' } });
  });
});
