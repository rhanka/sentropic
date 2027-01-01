import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertPrivateDirectory, assertPrivateSocket, ensurePrivateDirectory, localServicePaths }
  from '../../src/workstation/local/paths.js';

const uid = process.getuid!();
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mesh-paths-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const unsafe = expect.objectContaining({ code: 'local-path-unsafe' });

describe('local service paths', () => {
  it('uses the XDG folders', () => {
    expect(localServicePaths({ XDG_RUNTIME_DIR: '/r', XDG_STATE_HOME: '/s', HOME: '/h' }, 7)).toEqual({
      runtimeDir: '/r/sentropic/mesh', stateDir: '/s/sentropic/mesh', memoryStateDir: '/s/sentropic/mesh/memory',
      controlSocket: '/r/sentropic/mesh/control.sock', memorySocket: '/r/sentropic/mesh/memory.sock',
    });
  });

  it('gives the Remote service nothing in common with the other one', () => {
    const env = { XDG_RUNTIME_DIR: '/r', XDG_STATE_HOME: '/s' };
    const mesh = new Set<string>(Object.values(localServicePaths(env, 7)));
    const remote = Object.values(localServicePaths(env, 7, 'remote'));
    expect(remote).toEqual(expect.arrayContaining(['/r/sentropic/remote/control.sock', '/s/sentropic/remote']));
    expect(remote.filter((path) => mesh.has(path))).toEqual([]);
  });

  it('falls back to /run/user/<uid> and ~/.local/state when a value is missing, empty or relative', () => {
    for (const value of [undefined, '', 'relative']) {
      const paths = localServicePaths({ XDG_RUNTIME_DIR: value, XDG_STATE_HOME: value, HOME: '/h' }, 1234);
      expect(paths.controlSocket).toBe('/run/user/1234/sentropic/mesh/control.sock');
      expect(paths.stateDir).toBe('/h/.local/state/sentropic/mesh');
    }
  });
});

describe('private folders', () => {
  it('creates the folder with mode 0700 and accepts it again', () => {
    const path = join(root, 'sentropic', 'mesh');
    ensurePrivateDirectory(path, uid);
    ensurePrivateDirectory(path, uid);
    expect(lstatSync(path).mode & 0o777).toBe(0o700);
  });

  it('accepts a group-writable parent but refuses one open to everyone', () => {
    const parent = join(root, 'sentropic');
    mkdirSync(parent);
    chmodSync(parent, 0o775);
    ensurePrivateDirectory(join(parent, 'mesh'), uid);
    chmodSync(parent, 0o777);
    expect(() => ensurePrivateDirectory(join(parent, 'mesh'), uid)).toThrow(unsafe);
  });

  it('refuses a symbolic link, foreign ownership and an open mode, and repairs nothing', () => {
    const real = join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(root, 'link'));
    expect(() => ensurePrivateDirectory(join(root, 'link'), uid)).toThrow(unsafe);
    expect(() => ensurePrivateDirectory(join(root, 'link', 'mesh'), uid)).toThrow(unsafe);
    expect(() => assertPrivateDirectory(real, uid + 1)).toThrow(unsafe);
    expect(() => assertPrivateSocket(join(real, 'none.sock'), uid))
      .toThrow(expect.objectContaining({ code: 'local-path-missing' }));
    chmodSync(real, 0o750);
    expect(() => assertPrivateDirectory(real, uid)).toThrow(unsafe);
    expect(lstatSync(real).mode & 0o777).toBe(0o750);
  });
});
