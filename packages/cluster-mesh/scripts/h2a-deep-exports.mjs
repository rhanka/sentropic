#!/usr/bin/env node
// Explicit deep exports for the ported h2a tree (big-bang P10).
//
// h2a's thin consumer (rhanka/h2a PR #1255, branch feat/thin-h2a-p9) imports
// deep specifiers `@sentropic/cluster-mesh/workstation/local/h2a/<stem>`.
// Wildcard exports are refused by the published-install qualification
// (scripts/ci/qualify-published-install.mjs admits only enumerable entries it
// can import-probe), so every deep path is enumerated here explicitly.
// The stem list below is the #1255 specifier set; this script is the single
// writer of that block in package.json. Run with no argument to rewrite
// package.json, or --check to fail on drift (used by tests). Adding a deep
// path means adding its stem here and re-running this script; every stem must
// resolve to exactly one source module under src/workstation/local/h2a.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const H2A_EXPORT_PREFIX = './workstation/local/h2a/';
export const H2A_DEEP_EXPORT_STEMS = [
  'registry/bridge-lock',
  'registry/cli-registry',
  'registry/definitions',
  'registry/descriptors',
  'registry/host-bootstrap',
  'registry/hosted',
  'registry/manifest',
  'registry/memory-provider',
  'registry/registry',
  'registry/sentropic-daemon',
  'runtime/agent-switch',
  'runtime/agy-claude',
  'runtime/blockage/index',
  'runtime/blockage/registry',
  'runtime/browser/cdp',
  'runtime/browser/driver',
  'runtime/browser/tools',
  'runtime/canevas/aggregate',
  'runtime/canevas/answer',
  'runtime/canevas/app',
  'runtime/canevas/gather',
  'runtime/canevas/reply',
  'runtime/canevas/serve',
  'runtime/central-call-drain',
  'runtime/central-progress',
  'runtime/cluster-mesh-messaging',
  'runtime/composer-draft',
  'runtime/deploy/k8s-sidecar',
  'runtime/deploy/k8s-tenant',
  'runtime/drive/cluster-mesh-outer',
  'runtime/drive/consent',
  'runtime/drive/consent-fence',
  'runtime/drive/consent-tools',
  'runtime/drive/inbox-wake',
  'runtime/drive/index',
  'runtime/drive/pty-actuator',
  'runtime/drumbeat/index',
  'runtime/drumbeat/injection-ledger',
  'runtime/drumbeat/registry',
  'runtime/drumbeat/relaunchers',
  'runtime/enrollment/index',
  'runtime/escalation/index',
  'runtime/feed/index',
  'runtime/focus/edit-receipts',
  'runtime/focus/serve',
  'runtime/governance/agent-launch-seam',
  'runtime/governance/authority-native',
  'runtime/governance/claims',
  'runtime/governance/conductor',
  'runtime/governance/index',
  'runtime/governance/launch-check',
  'runtime/governance/operator-seat-grant',
  'runtime/governance/reassert',
  'runtime/governance/reconcile',
  'runtime/governance/seat-conductor',
  'runtime/governance/seat-conductor-run',
  'runtime/governance/spawns',
  'runtime/governance/vibe-delegation',
  'runtime/handover/administration',
  'runtime/handover/admission',
  'runtime/handover/attachment-transports',
  'runtime/handover/authenticated-http',
  'runtime/handover/authentication',
  'runtime/handover/authority',
  'runtime/handover/catalogue',
  'runtime/handover/central-scope',
  'runtime/handover/compensation',
  'runtime/handover/entry',
  'runtime/handover/evidence',
  'runtime/handover/formats',
  'runtime/handover/generation-end',
  'runtime/handover/identity-worker-reap',
  'runtime/handover/image',
  'runtime/handover/launch',
  'runtime/handover/launch-memo',
  'runtime/handover/live-source',
  'runtime/handover/mutation',
  'runtime/handover/ownership',
  'runtime/handover/participants',
  'runtime/handover/precheck',
  'runtime/handover/proc-identity',
  'runtime/handover/request-mappings',
  'runtime/handover/request-retry',
  'runtime/handover/selection',
  'runtime/handover/shim-bridge',
  'runtime/handover/shim-evidence',
  'runtime/handover/state',
  'runtime/handover/successor',
  'runtime/handover/supervisor-watchdog',
  'runtime/handover/unmanaged-gate',
  'runtime/handover/unmanaged-install',
  'runtime/handover/upg-trust',
  'runtime/handover/wake',
  'runtime/handover/wire',
  'runtime/host-config-root',
  'runtime/human-output-loader',
  'runtime/identity/binding-commit',
  'runtime/identity/bindings',
  'runtime/identity/durable',
  'runtime/identity/index',
  'runtime/identity/live',
  'runtime/identity/migration',
  'runtime/identity/muse-addresses',
  'runtime/identity/operator-grant',
  'runtime/identity/possession',
  'runtime/identity/quarantine',
  'runtime/identity/quarantine-grant',
  'runtime/identity/readers',
  'runtime/identity/resolver',
  'runtime/identity/workspace-id',
  'runtime/live/contracts',
  'runtime/local-files/identity-fence',
  'runtime/local-files/index',
  'runtime/local-files/launch-index',
  'runtime/local-files/legacy-identity-evidence',
  'runtime/local-files/locks',
  'runtime/local-files/paths',
  'runtime/local-files/presence',
  'runtime/local-files/recipient-hints',
  'runtime/local-files/schema',
  'runtime/local-files/store',
  'runtime/local-files/succession-lock',
  'runtime/loop/engine/adapters',
  'runtime/loop/engine/decision',
  'runtime/loop/engine/execute',
  'runtime/loop/engine/tick',
  'runtime/loop/executor-lease',
  'runtime/loop/index',
  'runtime/loop/supervisor',
  'runtime/mcp-central',
  'runtime/mcp-central-attachment',
  'runtime/mcp-central-client',
  'runtime/mcp-central-context',
  'runtime/mcp-central-descriptor',
  'runtime/mcp-central-discovery',
  'runtime/mcp-central-initialize',
  'runtime/mcp-central-operator',
  'runtime/mcp-central-policy',
  'runtime/mcp-central-qualification',
  'runtime/mcp-central-shim',
  'runtime/mcp-central-start',
  'runtime/mcp-http/app',
  'runtime/mcp-http/hosted-mcp-server',
  'runtime/mcp-http/index',
  'runtime/mcp-http/oauth/config',
  'runtime/mcp-http/oauth/crypto',
  'runtime/mcp-http/oauth/file-store',
  'runtime/mcp-http/oauth/hono-oauth-router',
  'runtime/mcp-http/oauth/redirect-uri',
  'runtime/mcp-http/oauth/single-tenant-provider',
  'runtime/mcp-http/readonly-allowlist',
  'runtime/mcp-http/serve',
  'runtime/mcp-registry/broker',
  'runtime/mcp-version-alignment',
  'runtime/mcp/agent-launch',
  'runtime/mcp/diagnostic-log',
  'runtime/mcp/focus-dossier-relay',
  'runtime/mcp/focus-jobs',
  'runtime/mcp/focus-refusals',
  'runtime/mcp/focus-renderer-identity',
  'runtime/mcp/frame-budget',
  'runtime/mcp/handlers',
  'runtime/mcp/identity-state',
  'runtime/mcp/index',
  'runtime/mcp/notifications',
  'runtime/mcp/payload-store',
  'runtime/mcp/phase-trace',
  'runtime/mcp/server',
  'runtime/mcp/sessions',
  'runtime/mcp/stdio',
  'runtime/mcp/tools',
  'runtime/mcp/transport/streamable-http',
  'runtime/mcp/ui-render/assets',
  'runtime/mcp/ui-render/inline',
  'runtime/mcp/ui-render/resources',
  'runtime/mcp/ui-render/watermark',
  'runtime/mcp/wake-trace',
  'runtime/memory/admit-client',
  'runtime/memory/d11-ceremony',
  'runtime/memory/note-builder',
  'runtime/memory/port-v1',
  'runtime/memory/port-v2-adapter',
  'runtime/memory/port-v2-compat',
  'runtime/memory/preflight',
  'runtime/memory/promote-client',
  'runtime/memory/recall-client',
  'runtime/mirror/index',
  'runtime/nhi',
  'runtime/onboarding-core',
  'runtime/reliability-journal',
  'runtime/remote-agent/catalogue-watch',
  'runtime/remote-agent/cli-up-runner',
  'runtime/remote-agent/exclusions',
  'runtime/remote-agent/flag',
  'runtime/remote-agent/index',
  'runtime/remote-agent/keyring',
  'runtime/remote-agent/link-port',
  'runtime/remote-agent/node-key',
  'runtime/remote-agent/qualified-native-clock',
  'runtime/remote-agent/run-proof',
  'runtime/remote-agent/runner-authority-store',
  'runtime/remote-agent/runner-control',
  'runtime/remote-agent/runner-detached',
  'runtime/remote-agent/runner-lock',
  'runtime/remote-agent/runner-session',
  'runtime/remote-agent/runner-worker',
  'runtime/remote-agent/service',
  'runtime/remote-agent/serving-state',
  'runtime/remote-agent/share-allowlist',
  'runtime/remote-agent/terminal-bridge',
  'runtime/remote-agent/trunk-contract',
  'runtime/remote-agent/types',
  'runtime/remote-agent/wire-ids',
  'runtime/remote/index',
  'runtime/reporting/index',
  'runtime/send',
  'runtime/subcontractors/cli',
  'runtime/subcontractors/grants',
  'runtime/subcontractors/service',
  'runtime/subcontractors/webjobs-cli',
  'runtime/sysml/index',
  'runtime/temp-audit',
  'runtime/temp-usage',
  'runtime/trust/role-proof',
  'runtime/unmanaged-handover',
  'runtime/upgrade/adoption-execute',
  'runtime/upgrade/adoption-image',
  'runtime/upgrade/adoption-need',
  'runtime/upgrade/bootstrap-session',
  'runtime/upgrade/h4-store',
  'runtime/upgrade/image-policy',
  'runtime/upgrade/index',
  'runtime/upgrade/launcher-install',
  'runtime/upgrade/legacy-exclusion',
  'runtime/upgrade/legacy-observers',
  'runtime/upgrade/managed-launcher',
  'runtime/upgrade/npm-command',
  'runtime/upgrade/physical-installation',
  'runtime/upgrade/published-payload',
  'runtime/upgrade/status-report',
  'runtime/upgrade/unmanage',
  'runtime/upgrade/upgrade-authority',
  'runtime/upgrade/upgrade-cli',
  'runtime/upgrade/upgrade-delegate',
  'runtime/upgrade/upgrade-dispatch',
  'runtime/upgrade/upgrade-run',
  'runtime/version/agent-version',
  'runtime/vibe-gate',
];

export function deepExportEntries() {
  const entries = {};
  for (const stem of H2A_DEEP_EXPORT_STEMS) {
    entries[H2A_EXPORT_PREFIX + stem] = {
      types: `./dist/workstation/local/h2a/${stem}.d.ts`,
      import: `./dist/workstation/local/h2a/${stem}.js`,
    };
  }
  return entries;
}

const INDEX_KEY_LINE = '    "./workstation/local/h2a": {';

export function renderH2aBlock() {
  const lines = [
    '    "./workstation/local/h2a": {',
    '      "types": "./dist/workstation/local/h2a/index.d.ts",',
    '      "import": "./dist/workstation/local/h2a/index.js"',
    '    },',
  ];
  H2A_DEEP_EXPORT_STEMS.forEach((stem, i) => {
    const last = i === H2A_DEEP_EXPORT_STEMS.length - 1;
    lines.push(
      `    "./workstation/local/h2a/${stem}": {`,
      `      "types": "./dist/workstation/local/h2a/${stem}.d.ts",`,
      `      "import": "./dist/workstation/local/h2a/${stem}.js"`,
      last ? '    }' : '    },',
    );
  });
  return lines;
}

// Replace the h2a index entry plus any following deep entries (the block this
// script owns, last in "exports") with a fresh rendering. All other bytes of
// package.json are preserved.
export function applyToPackageJsonText(text) {
  const lines = text.split('\n');
  const start = lines.indexOf(INDEX_KEY_LINE);
  if (start < 0) throw new Error('h2a index export entry not found in package.json');
  let end = start;
  const entryEnd = (from) => {
    for (let i = from + 1; i < lines.length; i++) {
      if (lines[i] === '    }' || lines[i] === '    },') return i;
    }
    throw new Error('unterminated export entry in package.json');
  };
  end = entryEnd(start);
  while (/^    "\.\/workstation\/local\/h2a\//.test(lines[end + 1] ?? '')) end = entryEnd(end + 1);
  return [...lines.slice(0, start), ...renderH2aBlock(), ...lines.slice(end + 1)].join('\n');
}

export function verifyStems(packageRoot) {
  const problems = [];
  const seen = new Set();
  for (const stem of H2A_DEEP_EXPORT_STEMS) {
    if (seen.has(stem)) problems.push(`duplicate stem: ${stem}`);
    seen.add(stem);
    if (stem.includes('*')) problems.push(`wildcard stem refused: ${stem}`);
    const hits = ['.ts', '.js', '.mjs'].filter((ext) =>
      existsSync(path.join(packageRoot, 'src/workstation/local/h2a', stem + ext)));
    if (hits.length !== 1) problems.push(`stem ${stem} resolves to ${hits.length} source modules (expected 1)`);
  }
  const sorted = [...H2A_DEEP_EXPORT_STEMS].sort();
  if (JSON.stringify(sorted) !== JSON.stringify(H2A_DEEP_EXPORT_STEMS)) problems.push('stems are not sorted');
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const manifestPath = path.join(packageRoot, 'package.json');
  const problems = verifyStems(packageRoot);
  if (problems.length) {
    for (const p of problems) console.error(`h2a-deep-exports: ${p}`);
    process.exit(1);
  }
  const current = readFileSync(manifestPath, 'utf8');
  const next = applyToPackageJsonText(current);
  JSON.parse(next);
  if (process.argv.includes('--check')) {
    if (next !== current) {
      console.error('h2a-deep-exports: package.json deep exports are stale; run node scripts/h2a-deep-exports.mjs');
      process.exit(1);
    }
    console.log(`h2a-deep-exports: OK (${H2A_DEEP_EXPORT_STEMS.length} deep exports)`);
  } else {
    writeFileSync(manifestPath, next);
    console.log(`h2a-deep-exports: wrote ${H2A_DEEP_EXPORT_STEMS.length} deep exports to package.json`);
  }
}
