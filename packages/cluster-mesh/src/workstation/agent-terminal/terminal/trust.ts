import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Keyboard } from './keyboard.js';
import { TEXTS } from './texts.js';

const FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
const FILE_LIMIT = 64 * 1024, TOTAL_LIMIT = 128 * 1024, DEPTH = 4, LISTED = 1000;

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

/** A text file of the repository. Null for a link that leaves it, and for anything that is not a Markdown file. */
function readInside(root: string, path: string): string | null {
  let fd: number | undefined;
  try {
    const real = realpathSync(path), inside = relative(root, real);
    if (!real.endsWith('.md') || inside.startsWith('..') || inside.split(sep).includes('.git')) return null;
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= FILE_LIMIT ? readFileSync(fd, 'utf8') : null;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * `AGENTS.md` and `CLAUDE.md` of a trusted folder, with the files that they name on a line `@path`. A file outside the
 * repository is never read. `left` names what was not read, for the owner.
 */
export function projectInstructions(root: string): { readonly text: string | null; readonly read: readonly string[]; readonly left: readonly string[] } {
  const texts = new Map<string, string>(), left: string[] = [];
  let size = 0;
  const visit = (path: string, depth: number): void => {
    const name = relative(root, path);
    if (texts.has(name)) return;
    const text = readInside(root, path);
    if (text === null || size + text.length > TOTAL_LIMIT || depth > DEPTH) { left.push(name); return; }
    size += text.length;
    texts.set(name, text);
    for (const [, named] of text.matchAll(/^@([\w./-]+\.md)\s*$/gm)) visit(join(dirname(path), named!), depth + 1);
  };
  for (const name of FILES) if (readInside(root, join(root, name)) !== null) visit(join(root, name), 0);
  // The two names can lead to the same text.
  const unique = [...texts].filter(([, text], index, all) => all.findIndex(([, other]) => other === text) === index);
  return { text: unique.length > 0 ? unique.map(([name, text]) => `--- ${name}\n${text.trim()}`).join('\n\n') : null, read: unique.map(([name]) => name), left };
}
