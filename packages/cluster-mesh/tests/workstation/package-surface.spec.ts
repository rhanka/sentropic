import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The committed generator owns the h2a deep-export block in package.json (P10).
const deepExports = (await import('../../scripts/h2a-deep-exports.mjs')) as unknown as {
  H2A_EXPORT_PREFIX: string;
  H2A_DEEP_EXPORT_STEMS: string[];
  deepExportEntries: () => Record<string, { types: string; import: string }>;
  applyToPackageJsonText: (text: string) => string;
};

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
  license: string;
  bin?: Record<string, string>;
  files: readonly string[];
  engines?: { node?: string };
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  exports: Record<string, { types?: string; import?: string }>;
};

const EXPECTED_EXPORTS = [
  ['./workstation/profile', 'workstation/profile'],
  ['./workstation/enrolment-client', 'workstation/enrolment-client'],
  ['./workstation/publish-client', 'workstation/publish-client'],
  ['./workstation/catalogue-privacy', 'workstation/catalogue-privacy'],
  ['./workstation/consent', 'workstation/consent'],
  ['./workstation/link', 'workstation/link'],
  ['./workstation/run-proof', 'workstation/run-proof'],
  ['./workstation/runner', 'workstation/runner'],
  ['./workstation/terminal', 'workstation/terminal'],
  ['./workstation/process-pilot', 'workstation/process-pilot'],
  ['./workstation/lane-pilot', 'workstation/lane-pilot'],
  ['./workstation/host-profiles', 'workstation/host-profiles'],
  ['./workstation/agent-terminal', 'workstation/agent-terminal'],
  ['./workstation/portfolio', 'workstation/portfolio'],
] as const;

describe('cluster-mesh workstation package surface', () => {
  it('declares version 0.59.0 and preserves the node:sqlite engines floor', () => {
    expect(manifest.version).toBe('0.59.0');
    expect(manifest.engines?.node).toBe('>=24.15.0 <25.0.0 || >=25.9.0');
  });

  it('declares Apache-2.0 and includes the release notice', () => {
    expect(manifest.license).toBe('Apache-2.0');
    expect(manifest.files).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE']));
  });

  it.each(['accounts', 'domains', 'feedbacks', 'security'])('publishes the %s entry with its types', (entry) => {
    expect(manifest.exports[`./${entry}`]).toEqual({
      types: `./dist/${entry}/index.d.ts`,
      import: `./dist/${entry}/index.js`,
    });
  });

  it('publishes the command of the local service with its unit, its plugin and its guide', () => {
    expect(manifest.bin?.['cluster-mesh']).toBe('./dist/workstation/local/cli.js');
    expect(manifest.files).toEqual(expect.arrayContaining(['assets/local', 'assets/memory-host', 'docs/memory-workstation.md']));
    expect(manifest.files).toContain('assets/claude-live-text');
  });

  it('publishes the stp host with an optional chat-core peer', () => {
    expect(manifest.bin?.['cluster-mesh-stp']).toBe('./dist/workstation/agent-terminal/cli.js');
    expect(manifest.peerDependencies?.['@sentropic/chat-core']).toBe('^0.3.4');
    expect(manifest.peerDependenciesMeta?.['@sentropic/chat-core']?.optional).toBe(true);
    expect(manifest.peerDependencies?.['@sentropic/bash']).toBe('0.1.0-rc.0');
    expect(manifest.peerDependenciesMeta?.['@sentropic/bash']?.optional).toBe(true);
  });

  it('includes the capture witness entrypoints in the package file list', () => {
    expect(manifest.exports['./workstation/capture-launcher']).toEqual({
      types: './dist/workstation/local/h2a/runtime/remote-agent/capture-launcher.d.ts',
      import: './dist/workstation/local/h2a/runtime/remote-agent/capture-launcher.js',
    });
    expect(manifest.files).toContain('assets/remote-capture');
    for (const name of ['common/send.mjs', 'gemini/gemini-extension.json', 'gemini/hooks/hooks.json',
      'gemini/hooks/capture.mjs', 'agy/hooks.json', 'agy/capture.mjs', 'muse/settings-fragment.json',
      'muse/capture.mjs', 'opencode/tui.mjs']) {
      expect(existsSync(new URL(`../../assets/remote-capture/${name}`, import.meta.url)), name).toBe(true);
    }
  });

  it('exports every workstation subpath with dist import and types', () => {
    for (const [subpath, dir] of EXPECTED_EXPORTS) {
      expect(manifest.exports[subpath]).toEqual({
        types: `./dist/${dir}/index.d.ts`,
        import: `./dist/${dir}/index.js`,
      });
    }
    expect(manifest.exports['./workstation/consent/tty']).toEqual({
      types: './dist/workstation/consent/tty-posix.d.ts',
      import: './dist/workstation/consent/tty-posix.js',
    });
  });

  it('exposes exactly the publish-client values and types used by h2a', async () => {
    const expectedValues = [
      'AuthFileConcurrentWriteError', 'DamagedAuthFileError', 'assertServerBound', 'authFilePath',
      'federationKey', 'isExpired', 'normalizeEndpointKey', 'readAuth', 'removeAuth',
      'resolveFederationScope', 'serverKey', 'updateAuth', 'writeAuth',
      'buildAuthorizeRequest', 'pkceChallengeS256', 'pkceS256', 'randomState', 'verifyCallbackState',
      'SENTROPIC_ENVIRONMENTS', 'SENTROPIC_ENV_VARS', 'assertDeclaredResourceServer',
      'assertFederationName', 'assertSafeEndpoint', 'configAuthScope', 'isFederationName',
      'isLoopbackHostname', 'parseSentropicUserConfig', 'qualificationPublishConfig',
      'readSentropicUserConfig', 'requireClientId', 'resolveAllPublishConfigs', 'resolvePublishConfig',
      'SentropicLoginRequiredError', 'SentropicPublishError', 'SentropicWorkspaceAccessError',
      'publicErrorMessage', 'safeErrorCode', 'REFRESH_LOCK_BUSY', 'REFRESH_LOCK_WAIT_MS', 'withRefreshLock',
    ];
    const expectedTypes = [
      'AuthTarget', 'SentropicAuthToken', 'SentropicFederationScope', 'ResolvePublishConfigOptions',
      'SentropicFederationDeclaration', 'SentropicPublishConfig', 'SentropicUserConfig',
      'SentropicPublishErrorCode',
    ];
    const client = await import('../../src/workstation/publish-client/index.js');
    expect(Object.keys(client).sort()).toEqual(expectedValues.sort());

    const file = new URL('../../src/workstation/publish-client/index.ts', import.meta.url);
    const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    const types: string[] = [];
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier ||
          !statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
        throw new Error('The publish client must contain only named re-exports.');
      }
      for (const specifier of statement.exportClause.elements) {
        if (statement.isTypeOnly || specifier.isTypeOnly) types.push(specifier.name.text);
      }
    }
    expect(types.sort()).toEqual(expectedTypes.sort());
  });

  it('enumerates every h2a deep export explicitly, with no wildcard', () => {
    const expected = deepExports.deepExportEntries();
    expect(deepExports.H2A_DEEP_EXPORT_STEMS.length).toBeGreaterThan(0);
    const deepKeys = Object.keys(manifest.exports).filter((k) => k.startsWith(deepExports.H2A_EXPORT_PREFIX));
    expect(deepKeys.sort()).toEqual(Object.keys(expected).sort());
    for (const [subpath, entry] of Object.entries(expected)) {
      expect(manifest.exports[subpath]).toEqual(entry);
      expect(subpath).not.toContain('*');
    }
    expect(manifest.exports['./workstation/local/h2a']).toEqual({
      types: './dist/workstation/local/h2a/index.d.ts',
      import: './dist/workstation/local/h2a/index.js',
    });
    // package.json text is exactly what the generator renders (no drift).
    const text = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    expect(deepExports.applyToPackageJsonText(text)).toBe(text);
    // Every stem still resolves to a source module in the ported tree.
    for (const stem of deepExports.H2A_DEEP_EXPORT_STEMS) {
      const hits = ['.ts', '.js', '.mjs'].filter((ext) =>
        existsSync(new URL(`../../src/workstation/local/h2a/${stem}${ext}`, import.meta.url)));
      expect(hits, stem).toHaveLength(1);
    }
  });
});
