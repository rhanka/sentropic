import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { AppMcpProviderManifest, CapabilityTool } from '../src/manifest.js';
import { createProviderRegistry, type LocalProviderDefinition } from '../src/registry.js';
import { computeManifestDigest } from '../src/tool-configuration.js';

const schema = { type: 'object' };
const gates = { requiresElicitation: false, requiresHumanConfirmation: false, requiresPrincipalGate: false };
const read: CapabilityTool = {
  kind: 'tool', name: 'fixture_read', description: 'Read\u202E fixture', inputSchema: schema, outputSchema: schema,
  requiredScopes: [], requiredClaims: [], redactionClass: 'low', mutability: 'read-only',
  mutatesExternalSystem: false, idempotency: { required: false }, gates,
};
const digest = createHash('sha256').update('Read fixture').digest('hex');

function compile(tool: CapabilityTool, codeMode?: { readonly descriptionPins: Record<string, string> }) {
  const manifest: AppMcpProviderManifest = {
    appId: 'fixture', providerId: 'fixture', displayName: 'Fixture', version: '0.0.0',
    tools: [tool], resources: [], prompts: [], audit: { eventKinds: ['invoke'] }, durability: {},
    authz: { requiredClaims: [], scopes: [], tenantResolution: 'connector-instance' },
  };
  const manifestDigest = computeManifestDigest(manifest);
  const registry = createProviderRegistry();
  registry.register({ manifest, adapter: { appId: 'fixture' } as LocalProviderDefinition['adapter'],
    parameterSchema: { properties: {} }, requiredPorts: [],
    provenance: { approvalRef: 'fixture', revision: 'r1', manifestDigest, reviewedBy: ['fixture'] },
    handlers: { read: { handlerId: 'read', capabilityRef: tool.name, configSchema: schema } },
    toolValues: { [tool.name]: { handlerId: 'read', values: {} } },
  });
  registry.select(['fixture']);
  const input = { bindings: {}, compatibility: { fixture: { manifestDigest } }, codeMode };
  return registry.compile(input);
}

it('refuses unclassified capabilities only in strict code mode', () => {
  const strict = { descriptionPins: {} };
  const write = { ...read, mutability: 'patch', egress: 'internal' } as const;
  expect(compile(read)).toMatchObject({ ok: true });
  expect(compile(read, strict)).toMatchObject({ ok: false, diagnostics: [{ code: 'unqualified_egress_class' }] });
  expect(compile(write, strict)).toMatchObject({ ok: false, diagnostics: [{ code: 'unqualified_write_tool' }] });
  const conflict = { ...write, writeClass: 'read' } as const;
  expect(compile(conflict, strict)).toMatchObject({ ok: false, diagnostics: [{ code: 'conflicting_write_classification' }] });
});

it('projects classified reads and requires a review pin for third-party reads', () => {
  const thirdParty = { ...read, egress: 'third-party', codeMode: { expose: true, thirdPartyEgressApprovedBy: 'reviewer' } } as const;
  expect(compile(thirdParty, { descriptionPins: {} })).toMatchObject({ ok: false, diagnostics: [{ code: 'third_party_egress_review_required' }] });
  const projected = { description: 'Read fixture', descriptionSha256: digest, writeClass: 'read', inputSchema: schema };
  const expectRead = (value: ReturnType<typeof compile>) => {
    expect(value.ok && value.registry.codeMode?.[0]).toMatchObject(projected);
  };
  expectRead(compile(thirdParty, { descriptionPins: { 'fixture:tool:fixture_read': digest } }));
  for (const egress of ['internal', 'provider-of-record'] as const) {
    const tool = { ...read, egress };
    expectRead(compile(tool, { descriptionPins: {} }));
  }
});
