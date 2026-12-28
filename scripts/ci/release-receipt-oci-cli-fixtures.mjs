// Q5 release-receipt OCI tag: shared fixtures for the CLI tests (workspace
// with a verdict + the three *-image.published.json receipts, and the GHCR
// fetch stub holding the tag state like the registry would).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RECEIPT_FILE, RECEIPT_FILE_DIGEST_LABEL, sha256Of } from './release-receipt-oci-shape.mjs';

export const sha = 'a'.repeat(40);
export const digest = (c) => `sha256:${c.repeat(64)}`;

export const published = (kind) => ({
  schema: 1, kind, ref: `ghcr.io/rhanka/sentropic-${kind}:abc123`,
  image: `ghcr.io/rhanka/sentropic-${kind}@${digest('d')}`,
  sourceSha: sha, runId: '4242',
  configDigest: digest('e'), archiveDigest: digest('f'), digest: digest('d'),
});

export const verdict = () => ({
  ok: true, problems: [], summary: 'release-receipt: PASS',
  evidence: { source: { sha, runId: '4242', attempt: '1', tree: '0'.repeat(40) },
    qualification: { mode: 'in-run' },
    publications: [{ kind: 'package', name: '@sentropic/llm-mesh', status: 'published', ref: '1.2.3', digest: digest('5') }] },
});

export function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'q5-receipt-'));
  writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify(verdict()));
  for (const kind of ['api', 'ui', 'e2e']) {
    writeFileSync(path.join(dir, `${kind}-image.published.json`), JSON.stringify(published(kind)));
  }
  return dir;
}

export const buildArgs = (dir, out) => ['build', '--sha', sha, '--run-id', '4242', '--attempt', '1',
  '--source-tree', '0'.repeat(40), '--verdict', path.join(dir, 'verdict.json'),
  '--qualification-mode', 'in-run', '--tested-tree', 'false',
  '--api-published', path.join(dir, 'api-image.published.json'),
  '--ui-published', path.join(dir, 'ui-image.published.json'),
  '--e2e-published', path.join(dir, 'e2e-image.published.json'),
  '--api-tool-image', `ghcr.io/rhanka/sentropic-ci-toolbox:tool-${'0'.repeat(64)}`,
  '--api-tool-digest', digest('9'), '--out', out];

export function recordedTag(bytes, { recordedDigest = sha256Of(bytes), member = RECEIPT_FILE } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'q5-layer-'));
  try {
    writeFileSync(path.join(dir, member), bytes);
    const blob = execFileSync('tar', ['-czf', '-', member], { cwd: dir });
    const layer = { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha256Of(blob), size: blob.length };
    return {
      manifest: { schemaVersion: 2, layers: [layer] },
      labels: { [RECEIPT_FILE_DIGEST_LABEL]: recordedDigest },
      blobs: { [layer.digest]: blob },
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

// A fetch stub that holds the tag state like GHCR would: absent, then the
// pushed manifest + config (receipt digest in the config labels). The token
// request must be authenticated (Basic) — the publisher job passes GHCR_TOKEN.
// The config blob bytes are built from the labels and the manifest pins their
// real digest, exactly like the registry holds them after a push.
export function ghcrStub(assert, state) {
  return async (url, options = {}) => {
    if (url.includes('/token?')) {
      assert.match(options.headers?.Authorization ?? '', /^Basic /, 'token request must be authenticated');
      return { ok: true, json: async () => ({ token: 't' }) };
    }
    const configBytes = Buffer.from(JSON.stringify({ config: { Labels: state.labels ?? {} } }));
    if (url.includes('/blobs/')) {
      assert.equal(options.headers?.Authorization, 'Bearer t');
      const digest = url.split('/').at(-1);
      const blob = digest === sha256Of(configBytes) ? configBytes : state.blobs?.[digest];
      return blob ? { ok: true, status: 200, arrayBuffer: async () => blob } : { ok: false, status: 404 };
    }
    if (state.manifest === null) return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
    const manifest = { ...state.manifest,
      config: { ...(state.manifest.config ?? {}), digest: sha256Of(configBytes) } };
    const bytes = Buffer.from(JSON.stringify(manifest));
    return { ok: true, status: 200, headers: { get: () => sha256Of(bytes) }, arrayBuffer: async () => bytes };
  };
}
