// SPDX-License-Identifier: Apache-2.0
import { Script, createContext } from 'node:vm';
import { Refusal } from './folder.js';

const TEST = new Script('{ const r = new RegExp(source, flags); lines.flatMap((l, i) => r.test(l) ? [i] : []).join() }');

export type Matcher = (lines: readonly string[]) => number[];

/**
 * Tests lines against a pattern written by the model. A pattern can need centuries on a hostile line, so the engine
 * is stopped after `limitMs`: the keyboard of the owner must keep answering.
 */
export function createMatcher(source: string, flags: string, limitMs = 500): Matcher {
  try { new RegExp(source, flags); } catch { throw new Refusal('the pattern is not a valid regular expression'); }
  const context = createContext(Object.assign(Object.create(null) as Record<string, unknown>, { source, flags, lines: [] }));
  return (lines) => {
    context['lines'] = lines;
    try {
      const found = String(TEST.runInContext(context, { timeout: limitMs }));
      return found ? found.split(',').map(Number) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Refusal('the pattern is too slow: write a simpler one');
      throw error;
    }
  };
}

export const literal = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** `**` crosses folders, `*` and `?` do not, `{a,b}` chooses. Without a slash the pattern is tested on the name. */
export function globSource(glob: string): string {
  if (glob.length === 0 || glob.length > 200) throw new Refusal('a file pattern of 1 to 200 characters is needed');
  let depth = 0;
  const body = glob.replace(/\*\*\/|\*\*|\*|\?|\{|\}|,|[^*?{},]+/g, (part) => {
    if (part === '**/') return '(?:[^/]+/)*';
    if (part === '**') return '.*';
    if (part === '*') return '[^/]*';
    if (part === '?') return '[^/]';
    if (part === '{') { depth += 1; return '(?:'; }
    if (part === '}') { depth -= 1; return ')'; }
    if (part === ',') return depth > 0 ? '|' : ',';
    return literal(part);
  });
  if (depth !== 0) throw new Refusal('the file pattern has an open brace');
  return `^${body}$`;
}
