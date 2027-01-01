import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Slot } from './config.ts';

export type Files = Record<string, readonly string[]>;

export function strings(input: Record<string, unknown>, required: string[], optional: string[] = []) {
  const keys = new Set([...required, ...optional]);
  if (required.some(k => !Object.hasOwn(input, k)) ||
    Object.entries(input).some(([k, v]) => !keys.has(k) || typeof v !== 'string' || !v.trim()))
    throw Error('invalid options');
  return input as Record<string, string>;
}

/** An option refused by name. The name is a fixed key of the module, never a value. */
export class OptionError extends Error {
  readonly option: string;
  constructor(option: string) {
    super('invalid options.' + option);
    this.option = option;
  }
}

export class BindingError extends Error {
  constructor(file: string) { super('invalid binding file ' + file); }
}

export async function readBindings(slot: Slot, files: Files, root = '/run/instance/secrets') {
  const values = new Map<string, string>();
  for (const [key, expected] of Object.entries(files)) {
    const dir = join(root, slot.bindings[key]);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => { throw new BindingError(expected[0]); });
    // Kubernetes projects keys through ..data and timestamped revision directories.
    const projected = entries.some(e => e.name === '..data' && e.isSymbolicLink());
    const extra = entries.find(e => !expected.includes(e.name) &&
      !(projected && (e.name === '..data' || (e.isDirectory() && /^\.\.\d{4}_/.test(e.name)))));
    if (extra) throw new BindingError(extra.name.replace(/[^\w.-]/g, '_'));
    const base = await realpath(dir).catch(() => { throw new BindingError(expected[0]); });
    const revision = projected ? await realpath(join(dir, '..data')).catch(() => { throw new BindingError(expected[0]); }) : base;
    if (projected && !revision.startsWith(base + sep)) throw new BindingError(expected[0]);
    for (const name of expected) {
      try {
        const path = await realpath(join(dir, name));
        if (path !== join(revision, name) || !(await stat(path)).isFile()) throw Error();
        values.set(name, await readFile(path, 'utf8'));
      } catch { throw new BindingError(name); }
    }
  }
  return values;
}
