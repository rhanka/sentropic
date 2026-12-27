// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Keyboard } from './keyboard.js';
import { TEXTS } from './texts.js';

const FILES = ['AGENTS.md', 'CLAUDE.md', 'rules/MASTER.md'] as const;
const FILE_LIMIT = 64 * 1024, LISTED = 1000;

const listFile = (stateDir: string): string => join(stateDir, 'trusted-folders.json');
function readList(stateDir: string): readonly string[] {
  try {
    const list: unknown = JSON.parse(readFileSync(listFile(stateDir), 'utf8'));
    return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}
/** `root` is the real path of the repository. */
export const isTrusted = (stateDir: string, root: string): boolean => readList(stateDir).includes(root);
export function trust(stateDir: string, root: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const draft = `${listFile(stateDir)}.${randomBytes(6).toString('hex')}`;
  writeFileSync(draft, JSON.stringify([...new Set([...readList(stateDir), root])].slice(-LISTED)), { mode: 0o600, flag: 'wx' });
  renameSync(draft, listFile(stateDir));
}

/** Asked once for each folder. Without an answer, the folder is not trusted. */
export async function trustedFolder(stateDir: string, root: string, keyboard: Keyboard | null): Promise<boolean> {
  if (isTrusted(stateDir, root)) return true;
  const typed = await keyboard?.read(TEXTS.trustPrompt(root));
  if (typed?.kind !== 'line' || !/^y(es)?$/i.test(typed.text.trim())) return false;
  trust(stateDir, root);
  return true;
}

/** Lists the eligible Markdown files without reading their contents. */
export function projectInstructions(root: string): readonly string[] {
  return FILES.filter(name => instructionExists(root, join(root, name)));
}

function instructionExists(root: string, path: string): boolean {
  let fd: number | undefined;
  try {
    const real = realpathSync(path), inside = relative(root, real);
    if (!real.endsWith('.md') || inside.startsWith('..') || inside.split(sep).includes('.git')) return false;
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= FILE_LIMIT;
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}
