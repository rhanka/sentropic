/**
 * An h2a image whose cluster-mesh has dist/package.json. The loader policy of
 * the image reads every package.json between a module and the image root, and
 * refuses one that the image manifest does not list.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createManifest } from '../../src/workstation/local/h2a/runtime/handover/image.js';
import { digest } from '../../src/workstation/local/h2a/runtime/handover/wire.js';
import { installImagePolicy } from '../../src/workstation/local/h2a/runtime/upgrade/image-policy.js';
import { DIST_SCOPE } from '../fixtures/dist-scope.js';

const MESH = 'node_modules/@sentropic/cluster-mesh';
const nodeMajor = Number(process.versions.node.split('.')[0]);
// The policy runs on Node 22 and 24 only; the image of the source lane has a later one.
const qualified = nodeMajor === 22 || nodeMajor === 24;

let root: string;
const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'h2a-image-')));
  write('package.json', '{"name":"@sentropic/h2a","version":"9.9.9","type":"module"}');
  write('dist/bin.js', "export { value } from '@sentropic/cluster-mesh/probe';");
  write(`${MESH}/package.json`, '{"name":"@sentropic/cluster-mesh","type":"module","exports":{"./probe":{"import":"./dist/a/probe.js","require":"./dist/a/probe.js"}}}');
  write(`${MESH}/dist/a/probe.js`, "export { value } from './inner.js';");
  write(`${MESH}/dist/a/inner.js`, "export const value = 'loaded';");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const manifestOf = () => createManifest(root, { packageVersion: '9.9.9', buildId: 'fixture',
  profile: { platform: 'linux', arch: process.arch, libc: 'glibc', nodeMajor: qualified ? nodeMajor : 24, nodeAbi: nodeMajor === 22 ? '127' : '137' },
  entrypoints: { h2a: 'dist/bin.js' }, startupWaitBudgetMs: 10_000, maxAttachments: 1, nativeArtifacts: [] });

/** Loads the entry of the image under its policy. All of it is synchronous: the hooks see no other module. */
function load(manifest: ReturnType<typeof manifestOf>, change?: () => void): { value?: string; error?: string } {
  let policy: { deregister(): void } | undefined;
  try {
    policy = installImagePolicy(root, manifest, digest(manifest));
    change?.();
    return { value: createRequire(join(root, 'dist/bin.js'))('./bin.js').value };
  } catch (error) {
    return { error: (error as Error).message };
  } finally {
    policy?.deregister();
  }
}

describe('h2a image with a module scope in cluster-mesh dist', () => {
  it('lists the file in the manifest of a new image, and loads', () => {
    write(`${MESH}/dist/package.json`, DIST_SCOPE);
    const manifest = manifestOf();
    expect(manifest.files.map((row: { path: string }) => row.path)).toContain(`${MESH}/dist/package.json`);
    expect(load(manifest)).toEqual(qualified ? { value: 'loaded' } : { error: 'image_loader_unqualified' });
  });

  it('refuses the file when it is added to an image that was built without it', () => {
    const before = manifestOf();
    const added = () => write(`${MESH}/dist/package.json`, DIST_SCOPE);
    expect(load(before, added)).toEqual({ error: qualified ? 'image_module_integrity' : 'image_loader_unqualified' });
    // The same image, checked again as a whole at the next start.
    expect(load(before)).toEqual({ error: qualified ? 'payload_mismatch' : 'image_loader_unqualified' });
  });
});
