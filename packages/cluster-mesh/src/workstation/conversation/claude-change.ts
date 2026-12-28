import { randomBytes } from 'node:crypto';
import {
  claudeLabels, claudeOff, type ClaudeDoubt, type ClaudeFinal, type ClaudeName,
  type ClaudeOrder, type ClaudeRefusal, type ClaudeState, type ClaudeToken,
} from '../../trunk/claude-change.js';
import { detectCliQuestion } from '../terminal/cli-question.js';
import { completeClaudeFrame, maxWarning, parsePanel, type Panel, type ModelPanel, type EffortPanel } from '../terminal/claude-picker.js';
import { detectHostModal, paneHasBlockingActivity } from '../terminal/modal-detectors.js';
import { activeRows, plainRow, type ScreenFrame } from '../terminal/screen-shadow.js';
import type { Root } from './adapters/contract.js';
import { qualify } from './claude-profile.js';
import { pickerContext, pickerRow, type Line, type PickerCommand, type PickerRow } from './claude-record.js';
import { sameClaudeSource, type ClaudeSession, type ClaudeSessionOptions } from './claude-session.js';
import { lastBoundary, withFile, type FileIdentity } from './transcript-file.js';

export type ClaudeWrite = 'written' | 'stale-screen' | 'stale-epoch';
export type ClaudeSnapshot = { latestSeq: number; frame: ScreenFrame };
export interface GuardedClaudePort {
  snapshot(): Promise<ClaudeSnapshot | null>;
  writeIfSeq(seq: number, data: string): Promise<ClaudeWrite>;
}

export type ClaudeKey = '/model' | '/effort' | '\r' | '\x1b' | '\x7f' | '\x1b[A' | '\x1b[B' | '\x1b[D' | '\x1b[C' | 's';
export const claudeKeys: readonly ClaudeKey[] = ['/model', '/effort', '\r', '\x1b', '\x7f', '\x1b[A', '\x1b[B', '\x1b[D', '\x1b[C', 's'];

type Measurement = { model: ClaudeName; current: number; level: ClaudeToken | null; names: readonly (ClaudeName | null)[]; levels: readonly ClaudeToken[] };
type Target = { model: ClaudeName; reread: boolean } | { level: ClaudeToken };
type Proof = { type: 'user' | 'system'; stdout: string };
export type ChangeOutcome = { disposition: 'inspected' | 'applied'; reading: Measurement; seq: number } |
  { disposition: 'refused'; reason: ClaudeRefusal } | { disposition: 'uncertain'; reason: ClaudeDoubt };
type GuardReason = ClaudeRefusal | 'control-lost' | 'lost-link';
type Read = { seq: number; panel: Panel; frame: ScreenFrame };
export interface ChangeWalk {
  port: GuardedClaudePort;
  now(): number;
  endsAt?: number;
  valid(cleanup: boolean): Promise<GuardReason | null>;
  proof: PickerProof;
  allowed: readonly ClaudeName[];
  revision?: Measurement;
  target?: Target;
}
class Interrupted extends Error {
  constructor(readonly reason: GuardReason) { super(reason); }
}
const fail = (reason: GuardReason): never => { throw new Interrupted(reason); };
const esc = '\x1b';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const effortModels: readonly ClaudeName[] = ['Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5'];
const kept = (model: ClaudeName): Proof => ({ type: 'system', stdout: 'Kept model as `' + model + '`' });
const cancelled: Proof = { type: 'user', stdout: 'Cancelled' };

/** Observe complete lines in the live follower, independently of delivery credit. */
export class PickerProof {
  #start = Infinity;
  #key = Infinity;
  #name?: PickerCommand;
  #command?: PickerRow;
  #result?: PickerRow & { stdout: string };
  #caveat?: { parent: string; prompt: string };
  #snapshot?: string;
  #invalid = false;
  constructor(readonly file: FileIdentity, readonly sid: string, readonly cwd: string) {}

  async boundary(): Promise<number> {
    const offset = await withFile(this.file, async (handle, size) =>
      size === await lastBoundary(handle, size, () => false) ? size : null);
    if (offset === null) return fail('stale');
    return offset;
  }

  arm(name: PickerCommand, offset: number) {
    this.#name = name;
    this.#start = offset;
    this.#key = Infinity;
    this.#command = this.#result = undefined;
    this.#caveat = this.#snapshot = undefined;
    this.#invalid = false;
  }
  mark(offset: number) {
    if (offset < this.#start) fail('stale');
    this.#key = offset;
  }
  get invalid() { return this.#invalid; }
  line(line: Line) {
    if (line.start < this.#start || this.#invalid) return;
    const row = pickerRow(line, this.sid, this.cwd);
    if (!row) {
      const context = !this.#command && pickerContext(line, this.sid, this.cwd);
      if (context && 'snapshot' in context && context.snapshot && !this.#snapshot && !this.#caveat) {
        this.#snapshot = context.snapshot;
      } else if (context && context.parent && !this.#caveat) this.#caveat = context;
      else this.#invalid = true;
      return;
    }
    if ('command' in row && row.command === this.#name && !this.#command) {
      if ((this.#snapshot && row.uuid !== this.#snapshot) ||
          (this.#caveat && (row.parent !== this.#caveat.parent || row.prompt !== this.#caveat.prompt))) {
        this.#invalid = true;
        return;
      }
      this.#command = row;
      return;
    }
    if ('stdout' in row && this.#command && !this.#result && row.start >= this.#key &&
        row.start > this.#command.start && row.parent === this.#command.uuid &&
        row.type === this.#command.type && row.prompt === this.#command.prompt &&
        (row.type === 'user' || row.commandRun === this.#name)) this.#result = row;
    else this.#invalid = true;
  }
  matches(proof: Proof) {
    if (this.#invalid) return false;
    const result = this.#result;
    return result ? result.type === proof.type && result.stdout === proof.stdout : undefined;
  }
}

const effortDescription: Record<ClaudeToken, string> = {
  low: 'Quick, straightforward implementation with minimal overhead',
  medium: 'Balanced approach with standard implementation and testing',
  high: 'Comprehensive implementation with extensive testing and documentation',
  xhigh: 'Deeper reasoning than high, just below maximum (on supported models)',
  max: 'Maximum capability with deepest reasoning. ' + maxWarning,
};

export async function runClaudeChange(walk: ChangeWalk): Promise<ChangeOutcome> {
  const { port, proof, now, target, revision } = walk;
  const stop = walk.endsAt ?? now() + 10_000;
  let limit = stop - 2_000;
  let cleanup = false;
  let owned: Panel | undefined;
  let pending: { after: number; accepts: (panel: Panel) => boolean; modelDecision: boolean } | undefined;
  let geometry: Pick<ScreenFrame, 'cols' | 'rows'> | undefined;
  let pasted: string | undefined;
  let wrote = false;
  let saved = false;
  let unknown = false;
  let settledSeq = 0;
  let lastKeyAt = 0;
  const clean = (read: Read) => read.panel.kind === 'composer' && read.panel.text === '';
  const within = async <T>(fn: () => Promise<T>, deadline = limit): Promise<T> => {
    const ms = deadline - now();
    if (ms <= 0) return fail('timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([fn(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Interrupted('timeout')), ms);
      })]);
    } finally { clearTimeout(timer); }
  };
  const check = async () => {
    const reason = await within(() => walk.valid(cleanup));
    if (reason) fail(reason);
  };
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const stable = async (after: number, accepts: (panel: Panel) => boolean): Promise<Read> => {
    const until = Math.min(limit, now() + 1000);
    let prior: Read | undefined;
    let unknownLayout = false;
    while (now() < until) {
      await check();
      const shot = await within(port.snapshot, until);
      unknownLayout = false;
      if (shot && shot.latestSeq > after && completeClaudeFrame(shot.frame, shot.latestSeq)) {
        const { cols, rows } = shot.frame;
        if (geometry && (geometry.cols !== cols || geometry.rows !== rows)) return fail('layout');
        const panel = parsePanel(shot.frame);
        if (!cleanup && panel?.kind === 'composer') {
          const block = composerActivity(shot.frame);
          if (block) return fail(block);
        }
        unknownLayout = panel === null;
        if (panel && accepts(panel)) {
          const next = { seq: shot.latestSeq, panel, frame: shot.frame };
          if (prior?.seq === next.seq && same(prior.frame, next.frame)) {
            geometry ??= { cols, rows };
            return next;
          }
          prior = next;
        } else prior = undefined;
      } else prior = undefined;
      await wait(50);
    }
    return fail(unknownLayout ? 'layout' : 'timeout');
  };
  const key = async (read: Read, data: ClaudeKey, accepts: (panel: Panel) => boolean,
    before?: () => Promise<void>, delay = 0) => {
    await check();
    if (before) await within(before);
    await check();
    unknown = true;
    lastKeyAt = now();
    const outcome = await within(() => port.writeIfSeq(read.seq, data));
    if (outcome !== 'written' && outcome !== 'stale-screen' && outcome !== 'stale-epoch') return fail('stale');
    unknown = false;
    if (outcome === 'stale-epoch') return fail('control-lost');
    if (outcome === 'stale-screen') return fail('stale');
    wrote = true;
    pending = { after: read.seq, accepts, modelDecision: data === 's' && read.panel.kind === 'model' };
    if (data === '/model' || data === '/effort') pasted = data;
    if (data === 's' || data === '\r' && read.panel.kind === 'confirm') saved = true;
    // Until a full redraw is proved, only the exact input already owned can be unwound.
    if (delay) await wait(delay);
    const next = await stable(read.seq, accepts);
    pending = undefined;
    if (data === 's' && next.panel.kind === 'confirm') saved = false;
    settledSeq = next.seq;
    owned = clean(next) ? undefined : next.panel;
    if (next.panel.kind !== 'composer' || clean(next)) pasted = undefined;
    // A recognized slider can be cancelled even if its Ultracode reading forbids edits.
    if (next.panel.kind === 'effort' && !next.panel.ultracodeOff) fail('layout');
    return next;
  };
  const command = async (read: Read, name: PickerCommand) => {
    const paste = await key(read, name === 'model' ? '/model' : '/effort',
      panel => panel.kind === 'composer' && panel.text === '/' + name,
      async () => proof.arm(name, await proof.boundary()), 150);
    return key(paste, '\r', panel => panel.kind === name);
  };
  const mark = async () => proof.mark(await proof.boundary());
  const prove = async (wanted: Proof) => {
    const end = Math.min(limit, lastKeyAt + 2000);
    while (now() < end) {
      await check();
      const result = proof.matches(wanted);
      if (result !== undefined) return result;
      await wait(50);
    }
    return false;
  };
  const cancel = async (read: Read, expected: Proof) => {
    const empty = await key(read, esc, panel => panel.kind === 'composer' && !panel.text, mark);
    if (!await prove(expected)) return fail('timeout');
    return empty;
  };
  const move = async (read: Read, index: number, original: ModelPanel | EffortPanel) => {
    const model = original.kind === 'model';
    const direction = Math.sign(index - original.focus);
    for (let i = original.focus; i !== index;) {
      i += direction;
      read = await key(read, model ? direction < 0 ? '\x1b[A' : '\x1b[B' : direction < 0 ? '\x1b[D' : '\x1b[C',
        panel => panel.kind === 'effort' && original.kind === 'effort'
          ? panel.focus === i && same(panel.levels, original.levels)
          : same(panel, { ...original, focus: i }));
    }
    return read;
  };

