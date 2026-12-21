import { createProductGit } from '../../src/routes/namespaces/product-git';
import { describe, expect, it, vi } from 'vitest';

import { computeManifestDigest } from '@sentropic/cluster-mesh/mcp/registry';
import {
  PRODUCT_APPS_TOOL,
  PRODUCT_DOCTOR_TOOL,
  PRODUCT_MCP_MANIFEST_DIGEST,
  PRODUCT_PROVIDER_ID,
  PRODUCT_TOOL_NAMES,
  createProductMcpManifest,
  createProductMcpRegistryDefinition,
  createProductMcpRunner,
} from '../../src/services/mcp/product-provider';
import { PRODUCT_READ_ONLY_TOOL_NAMES, READ_ONLY_TOOL_ALLOWLIST, isCodeModeReadPermitted,
  isToolPermitted, nonReadOnlyAllowlistEntries } from '../../src/services/mcp/client-policy';
import { PRODUCT_API_VERSION } from '../../src/services/product/envelope';
import { currentFreshness } from '../../src/services/product/freshness';
import { productBackendStates } from '../../src/services/product/doctor';

const now = new Date('2026-12-18T12:00:00.000Z');
const freshness = currentFreshness();
const identity = { subject: 'user-1', tenantId: 'tenant-1', clientId: 'h2a-cli', credentialId: 'cred-1' };

describe('sentropic.product manifest', () => {
  it('declares the frozen provider identity and the closed tool contracts', () => {
    const manifest = createProductMcpManifest();
    expect(manifest).toMatchObject({
      appId: 'sentropic-product',
      providerId: PRODUCT_PROVIDER_ID,
      version: '1.0.0',
      displayName: 'Sentropic Product',
      resources: [],
      prompts: [],
      authz: { requiredClaims: ['sub', 'tid'], scopes: ['mcp:tools:invoke', 'git:live:read', 'git:live:write'],
        tenantResolution: 'sentropic-account' },
      audit: { eventKinds: ['invoke'], piiClass: 'low' },
      durability: {},
    });
    expect(manifest.tools.map((tool) => tool.name)).toEqual([...PRODUCT_TOOL_NAMES]);
    const writes = ['git_live_declare', 'git_live_revise', 'git_live_withdraw'];
    const reads = ['git_live_status', 'git_live_declarations_list',
      'git_live_sloc_summary', 'git_live_sloc_series', 'git_live_sloc_prs', 'git_live_sloc_pr_detail'];
    expect(PRODUCT_TOOL_NAMES).toEqual(expect.arrayContaining([...writes, ...reads]));
    expect(nonReadOnlyAllowlistEntries(manifest.tools)).toEqual([]);
    for (const tool of manifest.tools) {
      const mutates = writes.includes(tool.name);
      const requiredScopes = mutates
        ? ['mcp:tools:invoke', 'git:live:write']
        : reads.includes(tool.name)
          ? ['mcp:tools:invoke', 'git:live:read']
          : ['mcp:tools:invoke'];
      expect(tool).toMatchObject({
        kind: 'tool', egress: 'internal', writeClass: mutates ? 'content-write' : 'read',
        requiredScopes, requiredClaims: ['sub', 'tid'],
        redactionClass: 'low', mutability: mutates ? 'state-transition' : 'read-only', mutatesExternalSystem: mutates,
        idempotency: { required: false },
        gates: { requiresElicitation: false, requiresHumanConfirmation: false,
          requiresPrincipalGate: false },
      });
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(tool.outputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('compiles one handler and one tool value per tool, with a pinned manifest digest', () => {
    const definition = createProductMcpRegistryDefinition();
    expect(Object.keys(definition.handlers)).toEqual(
      PRODUCT_TOOL_NAMES.map((name) => `${name}-handler`));
    for (const name of PRODUCT_TOOL_NAMES) {
      expect(definition.toolValues[name]).toEqual({ handlerId: `${name}-handler`, values: {} });
    }
    expect(definition.parameterSchema).toEqual({ properties: {}, required: [] });
    expect(definition.requiredPorts).toEqual([]);
    expect(definition.provenance.manifestDigest).toBe(computeManifestDigest(createProductMcpManifest()));
    expect(PRODUCT_MCP_MANIFEST_DIGEST).toBe(definition.provenance.manifestDigest);
    expect(definition.adapter.connectorId).toBe(PRODUCT_PROVIDER_ID);
    expect(typeof definition.adapter.resolveTenant).toBe('function');
  });
});

describe('sentropic.product runner', () => {
  const runner = createProductMcpRunner({
    server: () => ({ apiVersion: PRODUCT_API_VERSION, clusterId: null,
      runtimeGenerationId: 'gen:1234567890', modules: [] }),
    backends: () => productBackendStates({}),
    freshness: () => freshness,
    apps: () => [],
    tenant: async (_, tid) => tid,
    role: async () => 'editor',
    cursorSecret: 'cursor-secret-for-tests',
    now: () => now,
  }, createProductGit);
  const invocation = { identity, workspaceId: '', scopes: ['mcp:tools:invoke'], tenantId: 'tenant-1',
    providerId: PRODUCT_PROVIDER_ID, connectorId: PRODUCT_PROVIDER_ID, sourceId: PRODUCT_PROVIDER_ID,
    claims: ['sub', 'tid'] };

  it('answers a status probe with 200 and the product envelope', async () => {
    const response = await runner.invoke(PRODUCT_DOCTOR_TOOL, {}, invocation);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ apiVersion: PRODUCT_API_VERSION, status: 'degraded',
      identity: { sub: 'user-1', tid: 'tenant-1', workspaceId: null, workspaceRole: null } });
  });

  it('answers the app list with a cursor page', async () => {
    const response = await runner.invoke(PRODUCT_APPS_TOOL, { status: 'all' }, invocation);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ok', items: [],
      page: { limit: 20, pinnedGenerationId: null } });
  });

  it('refuses unknown tools and unknown arguments without a 5xx', async () => {
    expect((await runner.invoke('unknown_product_tool', {}, invocation)).status).toBe(404);
    const unknown = await runner.invoke(PRODUCT_DOCTOR_TOOL, { workspace_id: 'x' }, invocation);
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });

  it('enforces git:live:read and git:live:write scopes on Git Live MCP tools', async () => {
    const git = vi.fn(async () => ({ status: 200, headers: {}, body: { status: 'ok' } }));
    const scoped = createProductMcpRunner({
      server: () => ({ apiVersion: PRODUCT_API_VERSION, clusterId: null,
        runtimeGenerationId: 'gen:1234567890', modules: [] }),
      backends: () => productBackendStates({}),
      freshness: () => freshness,
      apps: () => [],
      tenant: async (_, tid) => tid,
      role: async () => 'editor',
      cursorSecret: 'cursor-secret-for-tests',
      now: () => now,
    }, (() => git) as unknown as typeof createProductGit);
    const gitReads = ['git_live_declarations_list', 'git_live_status'] as const;
    const gitWrites = ['git_live_declare', 'git_live_revise', 'git_live_withdraw'] as const;

    for (const name of [...gitReads, ...gitWrites]) {
      const denied = await scoped.invoke(name, {}, invocation);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({
        status: 'error',
        apiVersion: PRODUCT_API_VERSION,
        error: {
          code: 'INSUFFICIENT_SCOPE',
          details: { missingScopes: [gitReads.includes(name as typeof gitReads[number]) ? 'git:live:read' : 'git:live:write'] },
        },
      });
    }
    expect(git).not.toHaveBeenCalled();

    const readInvocation = { ...invocation, scopes: ['mcp:tools:invoke', 'git:live:read'] };
    for (const name of gitReads) {
      expect((await scoped.invoke(name, {}, readInvocation)).status).toBe(200);
    }
    for (const name of gitWrites) {
      const denied = await scoped.invoke(name, {}, readInvocation);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ error: { code: 'INSUFFICIENT_SCOPE', details: { missingScopes: ['git:live:write'] } } });
    }

    const writeInvocation = { ...invocation, scopes: ['mcp:tools:invoke', 'git:live:write'] };
    for (const name of gitWrites) {
      expect((await scoped.invoke(name, {}, writeInvocation)).status).toBe(200);
    }
    for (const name of gitReads) {
      const denied = await scoped.invoke(name, {}, writeInvocation);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ error: { code: 'INSUFFICIENT_SCOPE', details: { missingScopes: ['git:live:read'] } } });
    }
    expect(git).toHaveBeenCalledTimes(5);
  });
});

describe('read-only client policy parity', () => {
  it('allowlists the ten product reads and keeps every entry read-only', () => {
    expect([...PRODUCT_READ_ONLY_TOOL_NAMES]).toEqual([
      'product_doctor_status', 'product_apps_list', 'git_live_declarations_list', 'git_live_status',
      'git_live_sloc_summary', 'git_live_sloc_series', 'git_live_sloc_prs', 'git_live_sloc_pr_detail',
      'git_live_log', 'git_live_query', 'git_live_watch_status', 'remote_status', 'pages_list',
      'pages_open',
    ]);
    for (const name of PRODUCT_READ_ONLY_TOOL_NAMES) {
      expect(READ_ONLY_TOOL_ALLOWLIST).toContain(name);
      expect(isToolPermitted('sentropic-mcp', name)).toBe(true);
      expect(isCodeModeReadPermitted('sentropic-mcp', PRODUCT_PROVIDER_ID, name)).toBe(true);
    }
    for (const name of ['git_live_declare', 'git_live_revise', 'git_live_withdraw']) {
      expect(READ_ONLY_TOOL_ALLOWLIST).not.toContain(name);
      expect(isToolPermitted('sentropic-mcp', name)).toBe(false);
    }
    expect(nonReadOnlyAllowlistEntries()).toEqual([]);
  });
});
