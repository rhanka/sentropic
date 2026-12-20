import { describe, expect, it, vi } from 'vitest';
import type { createProductGit } from '../../src/routes/namespaces/product-git';
import { productBackendStates } from '../../src/services/product/doctor';
import { PRODUCT_API_VERSION } from '../../src/services/product/envelope';
import { freshnessUnsupported } from '../../src/services/product/freshness';
import {
  createProductMcpManifest,
  createProductMcpRunner,
  PRODUCT_PROVIDER_ID,
  PRODUCT_TOOL_NAMES,
} from '../../src/services/mcp/product-provider';
import { READ_ONLY_TOOL_ALLOWLIST, isToolPermitted } from '../../src/services/mcp/client-policy';
import { gitToolSchemas } from '../../src/services/mcp/product-git-schemas';

const SLOC_TOOLS = [
  'git_live_sloc_summary',
  'git_live_sloc_series',
  'git_live_sloc_prs',
  'git_live_sloc_pr_detail',
] as const;

const basePorts = () => ({
  server: () => ({ apiVersion: PRODUCT_API_VERSION, clusterId: null, runtimeGenerationId: 'gen:1234567890', modules: [] }),
  backends: () => productBackendStates({}),
  freshness: () => freshnessUnsupported('gl6_storage_pending'),
  apps: () => [],
  tenant: async (_sub: string, tid: string) => tid,
  role: async () => 'viewer',
  cursorSecret: 'mcp-sloc-cursor-secret-0123456789',
  now: () => new Date('2026-12-18T12:00:00.000Z'),
});

describe('SLOC-5 product MCP SLOC tools', () => {
  it('mcp_sloc_tools_require_tools_invoke_and_git_live_read', async () => {
    const manifest = createProductMcpManifest();
    for (const name of SLOC_TOOLS) {
      expect(PRODUCT_TOOL_NAMES).toContain(name);
      expect(READ_ONLY_TOOL_ALLOWLIST).toContain(name);
      expect(isToolPermitted('sentropic-mcp', name)).toBe(true);
      const spec = manifest.tools.find(t => t.name === name);
      expect(spec?.mutability).toBe('read-only');
      expect(spec?.requiredScopes).toEqual(['mcp:tools:invoke', 'git:live:read']);
    }

    const git = vi.fn(async () => ({ status: 200, headers: new Headers(), body: { status: 'ok' } }));
    const runner = createProductMcpRunner(basePorts(), (() => git) as unknown as typeof createProductGit);
    const identity = { subject: 'u-1', tenantId: 't-1', clientId: 'sentropic-mcp', authMethod: 'oauth' as const };

    for (const name of SLOC_TOOLS) {
      expect((await runner.invoke(name, {}, { identity, scopes: ['mcp:tools:invoke'] })).status).toBe(403);
      expect((await runner.invoke(name, {}, { identity, scopes: ['git:live:read'] })).status).toBe(403);
      expect((await runner.invoke(name, {}, { identity, scopes: ['mcp:tools:invoke', 'git:live:write'] })).status).toBe(403);
      expect((await runner.invoke(name, {}, { identity, scopes: ['mcp:tools:invoke', 'git:live:read'] })).status).toBe(200);
    }
    expect(git).toHaveBeenCalledTimes(4);
  });

  it('workspace_scoped_mcp_session_cannot_query_foreign_workspace', async () => {
    const { createProductGit: realFactory } = await import('../../src/routes/namespaces/product-git');
    const runner = createProductMcpRunner(basePorts(), realFactory);
    const identity = { subject: 'u-1', tenantId: 't-1', clientId: 'sentropic-mcp', authMethod: 'oauth' as const };
    const res = await runner.invoke('git_live_sloc_summary', { workspaceId: 'ws-foreign' }, {
      identity, scopes: ['mcp:tools:invoke', 'git:live:read'], workspaceId: 'ws-bound',
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: 'WORKSPACE_FORBIDDEN' } });
  });

  it('mcp_sloc_tools_excluded_from_artifact_catalog', () => {
    const manifest = createProductMcpManifest();
    expect(manifest.providerId).toBe(PRODUCT_PROVIDER_ID);
    expect(manifest.providerId).not.toBe('sentropic.artifacts');
    for (const name of SLOC_TOOLS) {
      expect(manifest.tools.some(t => t.name === name)).toBe(true);
    }
  });

  it('mcp_sloc_outputs_match_closed_json_schema_and_omit_author_pii', () => {
    for (const op of ['slocSummary', 'slocSeries', 'slocPrs', 'slocPrDetail'] as const) {
      const [inputSchema, outputSchema] = gitToolSchemas(op);
      const serialized = JSON.stringify({ inputSchema, outputSchema });
      expect((inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
      expect((outputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
      for (const forbidden of ['authorEmail', 'authorName', 'committerEmail', 'committerName', 'author_email', 'email']) {
        expect(serialized).not.toContain(forbidden);
      }
    }
  });
});
