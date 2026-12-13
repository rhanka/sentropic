import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import { unitShard } from './ci/unit-shards.mjs';

class MeasuredUnitSequencer extends BaseSequencer {
  override shard(files: Parameters<BaseSequencer['shard']>[0]) {
    return files.every(file => file.moduleId.replaceAll('\\', '/').includes('/tests/unit/'))
      ? unitShard(files, this.ctx.config.shard!, this.ctx.config.root) : super.shard(files);
  }
}

const pkgSrc = (name: string, entry = 'index.ts'): string =>
  fileURLToPath(new URL(`../packages/${name}/src/${entry}`, import.meta.url));

export default defineConfig({
  cacheDir: '/tmp/sentropic-api-vitest-cache',
  // Resolve the connector-host stack workspace packages from their TypeScript source,
  // so the api unit tests do not depend on a pre-built dist entry (which vite's package
  // entry resolver cannot always locate for a file: workspace dep). Runtime/app builds
  // still consume the published package entry — this alias is test-only.
  resolve: {
    alias: {
      '#mcp-platform-hono': pkgSrc('mcp-platform', 'hono.ts'),
      '@sentropic/comments/hono': pkgSrc('comments', 'hono.ts'),
      '@sentropic/comments/artifact-hono': pkgSrc('comments', 'artifact-hono.ts'),
      '@sentropic/connector-host/hono': pkgSrc('connector-host', 'hono.ts'),
      '@sentropic/flow/hono': pkgSrc('flow', 'hono.ts'),
      '@sentropic/llm-mesh/hono': pkgSrc('llm-mesh', 'hono.ts'),
      '@sentropic/mcp-auth/hono': pkgSrc('mcp-auth', 'hono.ts'),
      '@sentropic/mcp-platform/hono': pkgSrc('mcp-platform', 'hono.ts'),
      '@sentropic/mcp-platform/registry': pkgSrc('mcp-platform', 'registry.ts'),
      '@sentropic/mcp-platform/tool-configuration': pkgSrc('mcp-platform', 'tool-configuration.ts'),
      '@sentropic/mcp-platform/transport/dispatch': pkgSrc('mcp-platform', 'transport/dispatch.ts'),
      '@sentropic/auth-client': pkgSrc('auth-client'),
      '@sentropic/auth-hono': pkgSrc('auth-hono'),
      '@sentropic/chat-core': pkgSrc('chat-core'),
      '@sentropic/chat-server': pkgSrc('chat-server'),
      '@sentropic/cluster-mesh/compose/gateway': pkgSrc('cluster-mesh', 'compose/gateway.ts'),
      '@sentropic/cluster-mesh/compose/memory': pkgSrc('cluster-mesh', 'compose/memory.ts'),
      '@sentropic/cluster-mesh/memory': pkgSrc('cluster-mesh', 'memory/access-port.ts'),
      '@sentropic/cluster-mesh/identity/auth-hono': pkgSrc('cluster-mesh', 'identity/auth-hono.ts'),
      '@sentropic/cluster-mesh/notifications': pkgSrc('cluster-mesh', 'notifications/index.ts'),
      '@sentropic/cluster-mesh/compose/llm-mesh': pkgSrc('cluster-mesh', 'compose/llm-mesh.ts'),
      '@sentropic/cluster-mesh/loaders/llm-mesh/transport/jev': pkgSrc('cluster-mesh', 'loaders/llm-mesh/transport/jev.ts'),
      '@sentropic/cluster-mesh/loaders/mcp': pkgSrc('cluster-mesh', 'loaders/mcp/index.ts'),
      '@sentropic/cluster-mesh/mcp/registry': pkgSrc('cluster-mesh', 'mcp/registry.ts'),
      '@sentropic/cluster-mesh/mcp/artifacts': pkgSrc('cluster-mesh', 'integrations/mcp/artifacts.ts'),
      '@sentropic/cluster-mesh': pkgSrc('cluster-mesh'),
      '@sentropic/comments': pkgSrc('comments'),
      '@sentropic/connector-host': pkgSrc('connector-host'),
      '@sentropic/contracts': pkgSrc('contracts'),
      '@sentropic/events': pkgSrc('events'),
      '@sentropic/flow': pkgSrc('flow'),
      '@sentropic/llm-mesh/decision/host': pkgSrc('llm-mesh', 'decision/host.ts'),
      '@sentropic/llm-mesh/decision': pkgSrc('llm-mesh', 'decision/index.ts'),
      '@sentropic/llm-mesh/transport/jev': pkgSrc('llm-mesh', 'transport/jev.ts'),
      '@sentropic/llm-mesh': pkgSrc('llm-mesh'),
      '@sentropic/mcp-auth': pkgSrc('mcp-auth'),
      '@sentropic/mcp-connector-google': pkgSrc('mcp-connector-google'),
      '@sentropic/mcp-platform': pkgSrc('mcp-platform'),
      '@sentropic/oauth-verify': pkgSrc('oauth-verify'),
      '@sentropic/skills': pkgSrc('skills'),
      '@sentropic/ubo-contracts': pkgSrc('ubo-contracts'),
    },
  },
  test: {
    sequence: { sequencer: MeasuredUnitSequencer },
    pool: 'forks',
    // Synthetic test policy only; this is not a production Q-K approval or rehearsal receipt.
    env: {
      CM_IDENTITY_EMAIL_CODE_POLICY: 'sha256',
      CM_IDENTITY_EMAIL_CODE_POLICY_APPROVAL_REF: 'synthetic-api-test-only',
      // Synthetic deletion budgets for every api test process, so the workspace
      // DELETE acceptance passes without per-file stubs (per-file stubs still
      // override). Never a production receipt; per-file stubs stay authoritative.
      CM_IDENTITY_DELETION_BUDGETS_JSON: JSON.stringify({
        reservation: { deadlineMs: 10_000, maxAttempts: 1 },
        deletion: { deadlineMs: 10_000, maxAttempts: 1 },
        diagnostic: { deadlineMs: 10_000, maxAttempts: 1 },
        read: { deadlineMs: 10_000, maxAttempts: 1 },
        workspace: { deadlineMs: 10_000, maxAttempts: 1 },
        replicaExport: { deadlineMs: 10_000, maxAttempts: 1 },
        replicaValidation: { deadlineMs: 10_000, maxAttempts: 1 },
        replicaSync: { deadlineMs: 10_000, maxAttempts: 1 },
        qualificationReceiptRef: 'synthetic-test-only-not-a-rehearsal-receipt',
      }),
    },
    // Increase timeout for database operations and AI API calls
    testTimeout: 60000,
    hookTimeout: 60000,
    // Setup files
    setupFiles: [],
  },
});
