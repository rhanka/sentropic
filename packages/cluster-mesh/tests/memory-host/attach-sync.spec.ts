// A file system that refuses to sync a folder. The change is made by then: it is not undone, and its backup stays.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { changeAttachment } from '../../src/memory-host/attach/index.js';

const refused = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const fsyncSync = (fd: number): void => {
    if (!fs.fstatSync(fd).isDirectory()) return fs.fsyncSync(fd);
    refused.count += 1;
    throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
  };
  return { ...fs, fsyncSync };
});

const home = mkdtempSync(join(tmpdir(), 'attach-sync-'));
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('says changed and keeps the backup when only the sync of the folder fails', () => {
  mkdirSync(join(home, '.claude'));
  const file = join(home, '.claude/settings.json');
  writeFileSync(file, '{"model":"opus"}');
  const [outcome] = changeAttachment('attach', ['claude'], { home, env: {} }, { apply: true });
  expect(refused.count).toBe(1);
  expect(outcome).toMatchObject({ state: 'changed' });
  expect(readFileSync(file, 'utf8')).toContain('memory hook --cli claude');
  expect(existsSync(outcome!.backup!)).toBe(true);
  expect(readFileSync(outcome!.backup!, 'utf8')).toBe('{"model":"opus"}');
});
