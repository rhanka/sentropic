// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decode, locate, openFolder, readInside } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import { secretRule } from '../../../../src/workstation/agent-terminal/hands/secrets.js';
import { cleanScratch, scratch } from './scratch.js';

afterEach(cleanScratch);

describe('stp hands: places inside the folder', () => {
  it('refuses a folder that holds the home of the owner', () => {
    const { base, root, home } = scratch();
    expect(() => openFolder(base, home)).toThrow('holds the home folder');
    expect(() => openFolder(home, home)).toThrow('holds the home folder');
    expect(() => openFolder('/', home)).toThrow('holds the home folder');
    expect(openFolder(root, home).root).toBe(root);
  });

  it('refuses every way out of the folder', () => {
    const { base, root, home } = scratch({ 'a/b.txt': 'b' }), folder = openFolder(root, home);
    writeFileSync(join(base, 'outside.txt'), 'outside');
    mkdirSync(join(base, 'repository-2'));
    writeFileSync(join(base, 'repository-2', 'x'), 'x');
    symlinkSync(join(base, 'outside.txt'), join(root, 'file-link'));
    symlinkSync('../..', join(root, 'a', 'folder-link'));
    symlinkSync(join(base, 'missing'), join(root, 'dangling'));
    for (const path of ['../outside.txt', join(base, 'outside.txt'), 'file-link', 'a/folder-link/outside.txt', '../repository-2/x', 'a/../../outside.txt']) {
      expect(() => locate(folder, path), path).toThrow('outside the folder');
    }
    expect(() => locate(folder, 'a/folder-link/new/file.txt', true)).toThrow('outside the folder');
    expect(() => locate(folder, 'dangling', true)).toThrow('link to a missing place');
    expect(() => locate(folder, 'dangling/file.txt', true)).toThrow('link to a missing place');
    expect(() => locate(folder, 'a\0b')).toThrow('a path of');
  });

  it('follows a link that stays inside and names the real file', () => {
    const { root, home } = scratch({ 'a/b.txt': 'b' }), folder = openFolder(root, home);
    symlinkSync('a', join(root, 'alias'));
    expect(locate(folder, 'alias/b.txt').rel).toBe('a/b.txt');
    expect(locate(folder, join(root, 'a', 'b.txt')).rel).toBe('a/b.txt');
    expect(locate(folder, 'alias/new/c.txt', true)).toMatchObject({ rel: 'a/new/c.txt', exists: false });
    expect(() => locate(folder, 'alias/c.txt')).toThrow('does not exist');
  });

  it('refuses git data and secret files, by their name and through a link', () => {
    const { root, home } = scratch({ '.git/config': 'x', 'sub/.git/config': 'x', '.env': 'A=1', 'keys/a.pem': 'k' }), folder = openFolder(root, home);
    symlinkSync('.git', join(root, 'g'));
    symlinkSync('.env', join(root, 'notes.txt'));
    for (const path of ['.git', '.git/config', '.GIT/config', 'sub/.git/config', 'g/config']) expect(() => locate(folder, path), path).toThrow('git data');
    expect(() => locate(folder, '.git/hooks/new', true)).toThrow('git data');
    for (const path of ['.env', 'notes.txt', 'keys/a.pem']) expect(() => locate(folder, path), path).toThrow('secret file');
    expect(() => locate(folder, '.env.local', true)).toThrow('secret file');
  });

  it('does not follow a link that replaces a folder after the check', () => {
    const { base, root, home } = scratch({ 'a/b.txt': 'inside' }), folder = openFolder(root, home);
    mkdirSync(join(base, 'other'));
    writeFileSync(join(base, 'other', 'b.txt'), 'outside');
    const { rel } = locate(folder, 'a/b.txt');
    expect(readInside(folder, rel).bytes.toString()).toBe('inside');
    renameSync(join(root, 'a'), join(root, 'old'));
    symlinkSync(join(base, 'other'), join(root, 'a'));
    expect(() => readInside(folder, rel)).toThrow(/ENOTDIR|ELOOP/);
  });

  it('does not wait on a pipe and refuses binary data', () => {
    const { root, home } = scratch(), folder = openFolder(root, home);
    expect(spawnSync('mkfifo', [join(root, 'pipe')]).status).toBe(0);
    expect(() => readInside(folder, 'pipe')).toThrow('not a regular file');
    expect(() => decode(Buffer.from([1, 0, 2]), 'x')).toThrow('binary');
    expect(() => decode(Buffer.from([0xc3, 0x28]), 'x')).toThrow('not UTF-8');
  });

  it('knows secret files and leaves sources readable', () => {
    for (const path of ['.env', '.env.local', 'a/.envrc', '.env.example', 'k/id_ed25519', 'x.key', '.npmrc', '.git-credentials', 'secret.yaml',
      '.ssh/config', 'a/.aws/anything', '.docker/config.json', 'service-account-prod.json', 'credentials.json', 'credentials']) {
      expect(secretRule(path), path).not.toBeNull();
    }
    for (const path of ['src/secrets.ts', 'docs/secrets.md', 'tests/secrets.test.ts', 'keys/a.pub.pem', 'environment.ts', 'credentials/index.ts', 'config.json']) {
      expect(secretRule(path), path).toBeNull();
    }
    expect(secretRule('credentials', 'folder')).toBeNull();
    expect(secretRule('.ssh', 'folder')).not.toBeNull();
  });
});
