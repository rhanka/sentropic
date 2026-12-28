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

