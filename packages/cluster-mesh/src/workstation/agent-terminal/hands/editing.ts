// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, linkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Hand } from '../types.js';
import { unlocked, type Lock } from './lock.js';
import { unifiedDiff } from './diff.js';
import { Refusal, at, createExclusive, decode, locate, readAt, readInside, splitPath, withDirectory, type Folder } from './folder.js';
import { ShownPlans, defineHand, result, sha256, type Args } from './hand.js';
import type { ReadLedger } from './reading.js';
import { SECRET_MASK, byteLength, countHidden, makeVisible, maskText } from './text.js';

/** A larger change cannot be judged on a screen: the model makes several smaller ones. */
const MAX_DIFF_LINES = 1_500, MAX_DIFF_BYTES = 128 * 1024;

interface Plan { readonly rel: string; readonly before: string | null; readonly after: string }

/** The diff and its short count, or a refusal when it is too large to be read. `used` adds up the files of one call. */
export function show(rel: string, before: string, after: string, used = { lines: 0, bytes: 0 }): { target: string; detail: string; diff: string } {
  const diff = unifiedDiff(before, after);
  used.lines += diff.added + diff.removed;
  used.bytes += byteLength(diff.text);
  if (used.lines > MAX_DIFF_LINES || used.bytes > MAX_DIFF_BYTES) {
    throw new Refusal(`this change has ${used.lines} lines: more than ${MAX_DIFF_LINES} lines or ${MAX_DIFF_BYTES / 1024} KiB cannot be shown. Make several smaller changes`);
  }
  // CRLF on every line is the normal state of a file, not a hidden character.
  const uniform = [before, after].every((text) => !text.includes('\r') || !/(?<!\r)\n|\r(?!\n)/.test(text));
  const plain = uniform ? diff.text.replace(/\r(?=\n|$)/g, '') : diff.text;
  const masked = maskText(plain), hidden = countHidden(masked);
  const notes = [masked !== plain ? 'known secret forms are masked below' : '', hidden > 0 ? `${hidden} hidden characters, written <U+...>` : ''].filter(Boolean);
  return { target: makeVisible(rel), detail: [`+${diff.added} -${diff.removed}`, ...notes].join(', '), diff: makeVisible(masked) };
}

/** Writes beside the target, then moves over it. The descriptor of the folder keeps the write in its place. */
export function write(folder: Folder, plan: Plan, bash?: { readonly mode?: number; last(dir: number): void }): void {
  const [parent, name] = splitPath(plan.rel), bytes = Buffer.from(plan.after, 'utf8');
  withDirectory(folder, parent, plan.before === null && !bash, (dir) => {
    const changed = new Refusal(`${plan.rel} changed since it was shown: read it again`);
    const current = (): number => {
      const { bytes: now, mode } = readAt(dir, name, plan.rel);
      if (sha256(now) !== plan.before) throw changed;
      return mode;
    };
    const mode = plan.before === null ? null : current();
    const temporary = `.stp-${randomBytes(8).toString('hex')}.tmp`, fd = createExclusive(dir, temporary, mode ?? bash?.mode ?? 0o666);
    try {
      try {
        writeFileSync(fd, bytes);
        if (mode !== null) fchmodSync(fd, mode);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      bash?.last(dir);
      if (mode === null) linkSync(at(dir, temporary), at(dir, name)); // fails when the file appeared meanwhile
      else { current(); renameSync(at(dir, temporary), at(dir, name)); }
    } finally { try { rmSync(at(dir, temporary), { force: true }); } catch { /* the outcome of the write stands */ } }
  });
}

const text = (args: Args, name: string): string => {
  const value = String(args[name]);
  if (value.includes('\0') || Buffer.from(value, 'utf8').toString('utf8') !== value) throw new Refusal(`${name} is not a valid text`);
  return value;
};

export function createEditHand(folder: Folder, ledger: ReadLedger, lock: Lock = unlocked): Hand {
  const plans = new ShownPlans<Plan>();
  return defineHand({
    name: 'edit', verb: 'edit', asks: 'edit',
    description: 'Replaces text in a file that you have read. `old_text` is the exact text without line numbers; it must be found once, or give `all`.',
    properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' }, all: { type: 'boolean', description: 'Replace every place.' } },
    required: ['path', 'old_text', 'new_text'],
    preview(args) {
      const { rel } = locate(folder, String(args['path']));
      const { bytes } = readInside(folder, rel), before = sha256(bytes), known = ledger.get(rel);
      if (known === undefined) throw new Refusal(`read ${rel} before you edit it`);
      if (known !== before) throw new Refusal(`${rel} changed since it was read: read it again`);
      const content = decode(bytes, rel);
      let oldText = text(args, 'old_text'), newText = text(args, 'new_text');
      if (!content.includes(oldText) && content.includes('\r\n') && !oldText.includes('\r')) {
        oldText = oldText.replaceAll('\n', '\r\n');
        newText = newText.replace(/\r?\n/g, '\r\n');
      }
      const places = oldText === '' ? 0 : content.split(oldText).length - 1;
      if (places === 0) throw new Refusal(`old_text is not in ${rel}: copy it exactly, without line numbers`);
      if (places > 1 && args['all'] !== true) throw new Refusal(`old_text is in ${places} places of ${rel}: give more text around it, or \`all\``);
      if (newText.includes(SECRET_MASK) && !oldText.includes(SECRET_MASK)) {
        throw new Refusal(`${SECRET_MASK} replaces a secret that is not shown to you: leave that part of the line out of the edit`);
      }
      const after = content.replaceAll(oldText, () => newText);
      if (after === content) throw new Refusal('this edit changes nothing');
      const shown = show(rel, content, after);
      plans.show(args, { rel, before, after });
      return shown;
    },
    async run(args, _verdict, signal) {
      const plan = plans.take(args);
      await lock(() => write(folder, plan), signal);
      ledger.set(plan.rel, sha256(plan.after));
      return result('ok', `${plan.rel} is changed.`);
    },
  });
}

export function createCreateHand(folder: Folder, ledger: ReadLedger, lock: Lock = unlocked): Hand {
  const plans = new ShownPlans<Plan>();
  return defineHand({
    name: 'create', verb: 'create', asks: 'edit',
    description: 'Writes a new text file to disk, creating missing parent folders. It never replaces an existing file.',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
    preview(args) {
      const place = locate(folder, String(args['path']), true);
      if (place.exists) throw new Refusal(`${place.rel || '.'} exists: use edit`);
      const after = text(args, 'content'), shown = show(place.rel, '', after);
      plans.show(args, { rel: place.rel, before: null, after });
      return shown;
    },
    async run(args, _verdict, signal) {
      const plan = plans.take(args);
      await lock(() => write(folder, plan), signal);
      ledger.set(plan.rel, sha256(plan.after));
      return result('ok', `${plan.rel} is created.`);
    },
  });
}
