/**
 * Flat tool definitions, extension-based MIME derivation for inline files, and
 * input refusals that name the violated argument path and expectation without
 * echoing any caller value, file content or secret.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { StpConnectorContext } from '@sentropic/mcp-platform';
import {
  ARTIFACTS_TOOL_DEFINITIONS,
  ARTIFACTS_TOOL_NAMES,
  createArtifactsAdapter,
} from '../src/mcp-core.js';
import {
  ArtifactProfileInputError,
  compileArtifactsProfile,
  RADAR_ARTIFACTS_PROFILE,
  type ArtifactProviderProfile,
} from '../src/profile/index.js';
import { createArtifactCommand, createRadarKeyDerivation } from '../src/server/command-identity.js';
import { ArtifactOperationError, classifyArtifactFailure } from '../src/server/failures.js';
import { projectArtifactHttpOutcome, projectArtifactMcpOutcome } from '../src/server/outcome-projection.js';
import { createTransportWorld } from './fixtures/transport-world.js';

const ARTIFACT = '00000000-0000-4000-8000-000000000001';
const profileInput = (): ArtifactProviderProfile => ({
  ...RADAR_ARTIFACTS_PROFILE,
  selectedCapabilities: [
    'artifacts_ensure', 'artifacts_publish', 'artifacts_list', 'artifacts_get',
    'artifacts_publish_bundle', 'artifacts_publish_bundle_v2', 'artifacts_set_access',
    'artifacts_fetch_app_source', 'artifacts_git_commit', 'artifacts_live_write',
  ],
  operations: [
    ...RADAR_ARTIFACTS_PROFILE.operations,
    { operation: 'publish_bundle', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'fetch_app_source', limits: {}, defaults: {} },
    { operation: 'git_commit', limits: { idempotencyKeyMaxUnits: 256, gitMessageMaxUnits: 200 }, defaults: {} },
    { operation: 'live_write', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
  ],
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
  ARTIFACTS_TOOL_DEFINITIONS[name].inputSchema.properties as Record<string, Record<string, unknown>>;

describe('tool definitions without top-level combinators', () => {
  it('no tool definition of the package starts with a top-level oneOf, anyOf or allOf', () => {
    for (const name of ARTIFACTS_TOOL_NAMES) {
      const schema = ARTIFACTS_TOOL_DEFINITIONS[name].inputSchema;
      expect(schema.type, name).toBe('object');
      expect(schema.additionalProperties, name).toBe(false);
      expect(Object.keys((schema.properties ?? {}) as object).length, name).toBeGreaterThan(0);
      for (const combinator of ['oneOf', 'anyOf', 'allOf', 'not'] as const) {
        expect(schema, `${name} must not have top-level ${combinator}`).not.toHaveProperty(combinator);
      }
    }
  });

  it('publish states the exact-one rule on files and edits, and marks mimeType optional', () => {
    expect(propertiesOf('artifacts_publish').files.description).toContain('exactly one of files or edits');
    expect(propertiesOf('artifacts_publish').edits.description).toContain('exactly one of files or edits');
    const fileItem = propertiesOf('artifacts_publish').files.items as {
      required: string[];
      properties: Record<string, { description?: string }>;
    };
    expect(fileItem.required).toEqual(['path']);
    expect(fileItem.required).not.toContain('mimeType');
    expect(fileItem.properties.mimeType.description).toMatch(/optional/i);
    expect(fileItem.properties.mimeType.description).toMatch(/extension/i);
  });

  it.each(['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const)
    ('%s states the at-least-one rule on files and assets, and marks inline mimeType optional', (name) => {
      expect(propertiesOf(name).files.description).toContain('at least one of files or assets');
      expect(propertiesOf(name).assets.description).toContain('at least one of files or assets');
      const fileItem = propertiesOf(name).files.items as { required: string[] };
      expect(fileItem.required).toEqual(['path']);
    });
});

describe('profile validation and extension-based MIME derivation', () => {
  it('derives files[].mimeType from path extension within profile.rules.mimeTypes', () => {
    const normalized = compiled.validate('artifacts_publish', {
      ...publishArgs,
      expectedCurrentReleaseId: null,
      files: [{ path: 'index.html', text: '<h1>ok</h1>' }, { path: 'app.MJS', text: 'export default 1;' }],
    });
    expect((normalized.files as { mimeType: string }[]).map((entry) => entry.mimeType))
      .toEqual(['text/html', 'text/javascript']);
  });

  it('derives inline files[].mimeType for bundle tools too', () => {
    for (const name of ['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const) {
      const normalized = compiled.validate(name, {
        ...bundleArgs,
        files: [{ path: 'styles/main.css', text: 'body{}' }],
      });
      expect((normalized.files as { mimeType: string }[])[0].mimeType).toBe('text/css');
    }
  });

  it('refuses unknown or profile-disallowed extensions and names files[0].mimeType', () => {
    const unknownExt = refusal(() => compiled.validate('artifacts_publish', {
      ...publishArgs,
      files: [{ path: 'readme.unknownext', text: 'secret-body-1' }],
    }));
    expect(unknownExt.details).toMatchObject({ field: 'files[0].mimeType' });
    expect(JSON.stringify(unknownExt.details)).not.toContain('secret-body-1');
    expect(JSON.stringify(unknownExt.details)).not.toContain('readme.unknownext');

    // .png is in the server table, but absent from RADAR_ARTIFACTS_PROFILE.rules.mimeTypes.
    const outsideProfile = refusal(() => compiled.validate('artifacts_publish', {
      ...publishArgs,
      files: [{ path: 'logo.png', bytes: [0x89, 0x50, 0x4e, 0x47] }],
    }));
    expect(outsideProfile.details).toMatchObject({ field: 'files[0].mimeType' });
  });

  it('produces identical command digest and idempotency key with or without explicit mimeType', () => {
    const authority = { storageScopeId: 'scope-1', actorId: 'alice' };
    const derivation = createRadarKeyDerivation({ storageScopeId: 'scope-1', actorIds: ['alice'] });
    const base = { artifactId: ARTIFACT, expectedCurrentReleaseId: null, idempotencyKey: 'same-key' };
    const derivedCmd = createArtifactCommand(compiled, 'artifacts_publish', {
      ...base, files: [{ path: 'index.html', text: '<p>same</p>' }],
    }, authority, derivation);
    const explicitCmd = createArtifactCommand(compiled, 'artifacts_publish', {
      ...base, files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>same</p>' }],
    }, authority, derivation);
    expect(derivedCmd.identity).toEqual(explicitCmd.identity);

    for (const tool of ['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const) {
      const bundleDerived = createArtifactCommand(compiled, tool, {
        ...base, files: [{ path: 'index.html', text: '<p>bundle</p>' }],
      }, authority, derivation);
      const bundleExplicit = createArtifactCommand(compiled, tool, {
        ...base, files: [{ path: 'index.html', mimeType: 'text/html', text: '<p>bundle</p>' }],
      }, authority, derivation);
      expect(bundleDerived.identity).toEqual(bundleExplicit.identity);
    }
  });

  it('publish without files or edits names files; with both names edits', () => {
    const neither = refusal(() => compiled.validate('artifacts_publish', { ...publishArgs }));
    expect(neither.details).toMatchObject({ field: 'files', reason: 'send exactly one of files or edits' });
    const both = refusal(() => compiled.validate('artifacts_publish', { ...publishArgs, files: [file], edits: [edit] }));
    expect(both.details).toMatchObject({ field: 'edits', reason: 'send exactly one of files or edits' });
  });

  it.each(['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const)
    ('%s without files or assets names files', (name) => {
      const error = refusal(() => compiled.validate(name, { ...bundleArgs }));
      expect(error.details).toMatchObject({ field: 'files', reason: 'send at least one of files or assets' });
    });

  it('refuses git trio and set_access combinator violations and names the violated field', () => {
    const sha = 'a'.repeat(40);
    const fetchNeither = refusal(() => compiled.validate('artifacts_fetch_app_source', { ref: 'main' }));
    expect(fetchNeither.details).toMatchObject({
      field: 'artifactId',
      reason: 'send at least one of artifactId or repoId',
    });

    const gitCommitNoChange = refusal(() => compiled.validate('artifacts_git_commit', {
      artifactId: ARTIFACT,
      expectedHeadSha: sha,
      message: 'chore: empty commit',
      idempotencyKey: 'git-commit-empty',
    }));
    expect(gitCommitNoChange.details).toMatchObject({
      field: 'files',
      reason: 'send at least one of edits, files or deletes',
    });

    const liveWriteNoChange = refusal(() => compiled.validate('artifacts_live_write', {
      artifactId: ARTIFACT,
      expectedHeadSha: sha,
      expectedLiveRevision: 'rev-1',
      idempotencyKey: 'live-write-empty',
    }));
    expect(liveWriteNoChange.details).toMatchObject({
      field: 'files',
      reason: 'send at least one of edits, files or deletes',
    });

    const grantWithoutGrant = refusal(() => compiled.validate('artifacts_set_access', {
      artifactId: ARTIFACT,
      action: 'grant',
      principalId: 'bob',
      idempotencyKey: 'set-access-grant-missing',
    }));
    expect(grantWithoutGrant.details).toMatchObject({
      field: 'grant',
      reason: 'is required when action is grant',
    });

    const revokeWithGrant = refusal(() => compiled.validate('artifacts_set_access', {
      artifactId: ARTIFACT,
      action: 'revoke',
      principalId: 'bob',
      grant: 'read',
      idempotencyKey: 'set-access-revoke-with-grant',
    }));
    expect(revokeWithGrant.details).toMatchObject({
      field: 'grant',
      reason: 'must be omitted when action is revoke',
    });
  });

  it('names missing required fields, wrong UUIDs and unknown properties without echoing values', () => {
    const missing = refusal(() => compiled.validate('artifacts_publish', { idempotencyKey: 'sentinel-key-value' }));
    expect(missing.details).toMatchObject({ field: 'artifactId', reason: 'is required' });
    expect(JSON.stringify(missing.details)).not.toContain('sentinel-key-value');

    const badUuid = refusal(() => compiled.validate('artifacts_publish', {
      artifactId: 'sentinel-not-a-uuid', idempotencyKey: 'k', files: [file],
    }));
    expect(badUuid.details).toMatchObject({ field: 'artifactId' });
    expect(JSON.stringify(badUuid.details)).not.toContain('sentinel-not-a-uuid');

    const unknownProp = refusal(() => compiled.validate('artifacts_get', { artifactId: ARTIFACT, forged: 'sentinel-value' }));
    expect(unknownProp.details).toMatchObject({ field: 'forged', reason: 'is not an allowed property' });
    expect(JSON.stringify(unknownProp.details)).not.toContain('sentinel-value');
  });

  it('valid publish and bundle forms continue to validate', () => {
    expect(() => compiled.validate('artifacts_publish', { ...publishArgs, files: [file] })).not.toThrow();
    expect(() => compiled.validate('artifacts_publish', { ...publishArgs, edits: [edit] })).not.toThrow();
    for (const name of ['artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const) {
      expect(() => compiled.validate(name, { ...bundleArgs, files: [file] })).not.toThrow();
      expect(() => compiled.validate(name, { ...bundleArgs, assets: [asset] })).not.toThrow();
      expect(() => compiled.validate(name, { ...bundleArgs, files: [file], assets: [asset] })).not.toThrow();
    }
  });
});

describe('failure projection safety and 200-char bound', () => {
  it('keeps only field and reason, caps MCP messages at 200 characters and drops extra details', () => {
    const failure = classifyArtifactFailure(
      new ArtifactOperationError('invalid_request', {
        publicDetails: { field: 'a'.repeat(90), reason: 'b'.repeat(150), debugValue: 'sentinel-debug-value' },
      }),
      { invocationId: 'inv-1', operation: 'artifacts_publish', phase: 'entry', commitState: 'not_committed' },
    );
    const projected = projectArtifactMcpOutcome({ ok: false, failure }, 'audit-1', 1);
    expect(projected.ok).toBe(false);
    if (projected.ok) throw new Error('expected a refusal');
    expect(projected.error.code).toBe('invalid_request');
    expect(projected.error.message.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(projected)).not.toContain('sentinel-debug-value');

    const http = projectArtifactHttpOutcome({ ok: false, failure });
    expect(http.status).toBe(400);
    expect(http.body).toEqual({
      error: 'invalid_request',
      details: { field: 'a'.repeat(90), reason: 'b'.repeat(150) },
    });
  });
});

describe('public MCP call and real HTTP socket round-trips', () => {
  it('publishes without mimeType and names the field on every refusal through the public MCP adapter', async () => {
    const world = createTransportWorld(['alice'], 'scope-mcp', { profile: profileInput() });
    const adapter = createArtifactsAdapter({
      profile: world.profile,
      app: world.app,
      createInvocation: () => world.invocation('alice'),
    });
    const ctx = (id: string): StpConnectorContext =>
      ({ requestId: `req-${id}`, auditId: `audit-${id}`, principal: { sub: 'alice' } }) as StpConnectorContext;

    const listed = await adapter.listCapabilities();
    for (const tool of listed) {
      for (const combinator of ['oneOf', 'anyOf', 'allOf'] as const) {
        expect(tool.inputSchema, `${tool.name} top-level ${combinator}`).not.toHaveProperty(combinator);
      }
    }

    const ensured = await adapter.invokeTool({
      capabilityRef: 'artifacts_ensure',
      input: { bindingName: 'assistant-page', idempotencyKey: 'ensure-1' },
      ctx: ctx('ensure'),
    });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) throw new Error('ensure failed');
    const artifactId = (ensured.output as { artifactId: string }).artifactId;

    // Exact call shape with omitted mimeType publishes through the public MCP adapter:
    const callArgs = {
      artifactId,
      expectedCurrentReleaseId: null,
      idempotencyKey: 'publish-omit-mime',
      files: [{ path: 'index.html', text: '<!doctype html><h1>Hello</h1>' }],
    };
    const published = await adapter.invokeTool({
      capabilityRef: 'artifacts_publish',
      input: callArgs,
      ctx: ctx('publish'),
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error('publish failed');
    const releaseId = (published.output as { releaseId: string }).releaseId;

    // Replaying the same idempotencyKey with explicit mimeType matches digest and replays identically:
    const replay = await adapter.invokeTool({
      capabilityRef: 'artifacts_publish',
      input: {
        ...callArgs,
        files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><h1>Hello</h1>' }],
      },
      ctx: ctx('replay'),
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect((replay.output as { releaseId: string }).releaseId).toBe(releaseId);

    // Bundle tool with omitted mimeType publishes through the public MCP adapter too:
    const bundled = await adapter.invokeTool({
      capabilityRef: 'artifacts_publish_bundle_v2',
      input: {
        artifactId,
        expectedCurrentReleaseId: releaseId,
        idempotencyKey: 'bundle-omit-mime',
        files: [{ path: 'index.html', text: '<!doctype html><h1>V2</h1>' }],
      },
      ctx: ctx('bundle'),
    });
    expect(bundled.ok).toBe(true);

    // Every refusal names its field, keeps message <= 200 chars, and never echoes secrets:
    const secret = 'TOP_SECRET_VALUE_999';
    const cases: Array<{ label: string; input: Record<string, unknown>; expectedField: string }> = [
      {
        label: 'missing artifactId',
        input: { expectedCurrentReleaseId: null, idempotencyKey: secret, files: [{ path: 'index.html', text: secret }] },
        expectedField: 'artifactId',
      },
      {
        label: 'wrong UUID',
        input: { artifactId: `bad-${secret}`, expectedCurrentReleaseId: null, idempotencyKey: 'k2', files: [{ path: 'index.html', text: 'x' }] },
        expectedField: 'artifactId',
      },
      {
        label: 'both files and edits',
        input: { artifactId, expectedCurrentReleaseId: null, idempotencyKey: 'k3', files: [{ path: 'index.html', text: secret }], edits: [edit] },
        expectedField: 'edits',
      },
      {
        label: 'unknown extension',
        input: { artifactId, expectedCurrentReleaseId: null, idempotencyKey: 'k4', files: [{ path: 'data.unknownext', text: secret }] },
        expectedField: 'files[0].mimeType',
      },
      {
        label: 'unknown argument',
        input: { artifactId, expectedCurrentReleaseId: null, idempotencyKey: 'k5', files: [{ path: 'index.html', text: 'x' }], extraArg: secret },
        expectedField: 'extraArg',
      },
    ];
    for (const testCase of cases) {
      const result = await adapter.invokeTool({
        capabilityRef: 'artifacts_publish',
        input: testCase.input,
        ctx: ctx(testCase.label),
      });
      expect(result.ok, testCase.label).toBe(false);
      if (result.ok) continue;
      expect(result.error.code, testCase.label).toBe('invalid_request');
      expect(result.error.message, testCase.label).toContain(testCase.expectedField);
      expect(result.error.message.length, testCase.label).toBeLessThanOrEqual(200);
      expect((result.error.details as { field?: string })?.field, testCase.label).toBe(testCase.expectedField);
      expect(JSON.stringify(result), testCase.label).not.toContain(secret);
    }
  });

  it('publishes without mimeType and names the field on every refusal over a real HTTP socket', async () => {
    const world = createTransportWorld(['alice'], 'scope-http', { profile: profileInput() });
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw.length ? JSON.parse(raw) : undefined;
        void world.app.handle({
          method: req.method === 'GET' ? 'GET' : 'POST',
          path: req.url ?? '/',
          body,
          actorId: 'alice',
          storageScopeId: 'scope-http',
        }, world.invocation('alice')).then((answer) => {
          res.statusCode = answer.status;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(answer.body));
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };

    try {
      const ensured = await post('/ensure', { bindingName: 'http-page', idempotencyKey: 'http-ensure-1' });
      expect(ensured.status).toBe(201);
      const artifactId = ensured.body.artifactId as string;

      // Exact call shape with omitted mimeType publishes over the HTTP socket:
      const callArgs = {
        artifactId,
        expectedCurrentReleaseId: null,
        idempotencyKey: 'http-publish-omit-mime',
        files: [{ path: 'index.html', text: '<!doctype html><h1>Socket</h1>' }],
      };
      const published = await post('/publish', callArgs);
      expect(published.status).toBe(201);

      // Same idempotencyKey with explicit mimeType replays identically:
      const replayed = await post('/publish', {
        ...callArgs,
        files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><h1>Socket</h1>' }],
      });
      expect(replayed.status).toBe(201);
      expect(replayed.body.releaseId).toBe(published.body.releaseId);

      // Bundle tool with omitted mimeType also publishes:
      const bundled = await post('/publish_bundle', {
        artifactId,
        expectedCurrentReleaseId: published.body.releaseId,
        idempotencyKey: 'http-bundle-omit-mime',
        files: [{ path: 'index.html', text: '<h1>Bundle</h1>' }, { path: 'app.js', text: 'console.log(1);' }],
      });
      expect(bundled.status).toBe(201);

      // Every refusal returns 400 with details.field and details.reason, never echoing secrets:
      const secret = 'HTTP_SECRET_SENTINEL_777';
      const cases: Array<{ label: string; body: Record<string, unknown>; expectedField: string }> = [
        {
          label: 'missing artifactId',
          body: { expectedCurrentReleaseId: null, idempotencyKey: secret, files: [{ path: 'index.html', text: secret }] },
          expectedField: 'artifactId',
        },
        {
          label: 'wrong UUID',
          body: { artifactId: `wrong-${secret}`, expectedCurrentReleaseId: null, idempotencyKey: 'h2', files: [{ path: 'index.html', text: 'x' }] },
          expectedField: 'artifactId',
        },
        {
          label: 'both files and edits',
          body: { artifactId, expectedCurrentReleaseId: null, idempotencyKey: 'h3', files: [{ path: 'index.html', text: secret }], edits: [edit] },
          expectedField: 'edits',
        },
        {
          label: 'unknown extension',
          body: { artifactId, expectedCurrentReleaseId: null, idempotencyKey: 'h4', files: [{ path: 'notes.unknownext', text: secret }] },
          expectedField: 'files[0].mimeType',
        },
        {
          label: 'unknown argument',
          body: { artifactId, expectedCurrentReleaseId: null, idempotencyKey: 'h5', files: [{ path: 'index.html', text: 'x' }], extraArg: secret },
          expectedField: 'extraArg',
        },
      ];
      for (const testCase of cases) {
        const response = await post('/publish', testCase.body);
        expect(response.status, testCase.label).toBe(400);
        expect(response.body.error, testCase.label).toBe('invalid_request');
        const details = response.body.details as { field?: string; reason?: string } | undefined;
        expect(details?.field, testCase.label).toBe(testCase.expectedField);
        expect(typeof details?.reason, testCase.label).toBe('string');
        expect(`${response.body.error}: ${details?.field} ${details?.reason}`.length, testCase.label).toBeLessThanOrEqual(200);
        expect(JSON.stringify(response.body), testCase.label).not.toContain(secret);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
