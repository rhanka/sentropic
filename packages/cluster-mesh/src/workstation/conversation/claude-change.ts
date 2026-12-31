import { randomBytes } from 'node:crypto';
import {
  claudeLabels, claudeOff, type ClaudeDoubt, type ClaudeFinal, type ClaudeName,
  type ClaudeOrder, type ClaudeRefusal, type ClaudeState, type ClaudeToken,
} from '../../trunk/claude-change.js';
import { detectCliQuestion } from '../terminal/cli-question.js';
import { completeClaudeFrame, maxWarning, parsePanel, withoutEffortAnimation, type Panel, type ModelPanel, type EffortPanel } from '../terminal/claude-picker.js';
import { detectHostModal, paneHasBlockingActivity } from '../terminal/modal-detectors.js';
import { activeRows, plainRow, type ScreenFrame } from '../terminal/screen-shadow.js';
import type { Root } from './adapters/contract.js';
import { qualify } from './claude-profile.js';
import { pickerAccounting, pickerContext, pickerLastPrompt, pickerRow, type Line, type PickerCommand, type PickerRow } from './claude-record.js';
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
  valid(cleanup: boolean, ownedDialog: boolean): Promise<GuardReason | null>;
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
  #lastPrompt = false;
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
    this.#lastPrompt = this.#invalid = false;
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
      if (pickerAccounting(line, this.sid)) return;
      if (this.#result && !this.#lastPrompt && pickerLastPrompt(line, this.sid, this.#result.uuid)) {
        this.#lastPrompt = true;
        return;
      }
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
  let pending: { after: number; accepts: (panel: Panel) => boolean; modelDecision: boolean; dialog: boolean } | undefined;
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
  const check = async (ownedDialog = false) => {
    const reason = await within(() => walk.valid(cleanup, ownedDialog));
    if (reason) fail(reason);
  };
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const stable = async (after: number, accepts: (panel: Panel) => boolean, animatedFrame?: ScreenFrame): Promise<Read> => {
    const until = Math.min(limit, now() + 1000);
    let prior: Read | undefined;
    let unknownLayout = false;
    while (now() < until) {
      await check(pending?.dialog ?? (!!owned && owned.kind !== 'composer'));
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
        const focus = panel?.kind === 'effort' ? panel.focus : -1;
        const animated = focus === 3 || focus === 4;
        if (animatedFrame && (!animated ||
            !same(withoutEffortAnimation(shot.frame, focus), animatedFrame))) return fail('stale');
        unknownLayout = panel === null;
        if (panel && accepts(panel)) {
          const next = { seq: shot.latestSeq, panel, frame: shot.frame };
          const animation = prior && prior.seq <= next.seq && animated && same(prior.panel, panel) &&
            same(withoutEffortAnimation(prior.frame, focus), withoutEffortAnimation(next.frame, focus));
          if (animation || prior?.seq === next.seq && same(prior.frame, next.frame)) {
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
    const focus = read.panel.kind === 'effort' ? read.panel.focus : -1;
    const animatedFrame = focus === 3 || focus === 4 ? withoutEffortAnimation(read.frame, focus) : undefined;
    for (let attempt = 0; ; attempt++) {
      const dialog = read.panel.kind !== 'composer';
      await check(dialog);
      if (before) await within(before);
      await check(dialog);
      unknown = true;
      lastKeyAt = now();
      const outcome = await within(() => port.writeIfSeq(read.seq, data));
      if (outcome !== 'written' && outcome !== 'stale-screen' && outcome !== 'stale-epoch') return fail('stale');
      unknown = false;
      if (outcome === 'written') break;
      if (outcome === 'stale-epoch') return fail('control-lost');
      if (!animatedFrame || attempt === 2) return fail('stale');
      read = await stable(read.seq, panel => same(panel, read.panel), animatedFrame);
    }
    wrote = true;
    pending = { after: read.seq, accepts, modelDecision: data === 's' && read.panel.kind === 'model',
      dialog: read.panel.kind !== 'composer' || data === '\r' };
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

  try {
    const empty = await stable(0, panel => panel.kind === 'composer' && !panel.text);
    const list = await command(empty, 'model');
    if (list.panel.kind !== 'model') return fail('layout');
    const original = list.panel;
    const model = original.currentModel;
    if (!model || !walk.allowed.includes(model)) return fail(model ? 'denied' : 'layout');
    if (revision && (revision.model !== model || revision.current !== original.current || !same(revision.names, original.names))) return fail('stale');
    const reading: Measurement = { model, current: original.current, level: null, names: original.names, levels: [] };
    if (target && 'model' in target) {
      const index = original.names.indexOf(target.model);
      if (index < 0 || !walk.allowed.includes(target.model)) return fail('denied');
      if (target.model === model) return fail('unchanged');
      const moved = await move(list, index, original);
      const decision = await key(moved, 's', panel => panel.kind === 'composer' && !panel.text ||
        panel.kind === 'confirm' && panel.target === target.model, mark);
      if (decision.panel.kind === 'confirm') {
        if (!target.reread) {
          const back = await key(decision, esc, panel => panel.kind === 'model' &&
            panel.current === original.current && panel.currentModel === model && same(panel.names, original.names));
          await cancel(back, kept(model));
          return { disposition: 'refused', reason: 'reread-required' };
        }
        await key(decision, '\r', panel => panel.kind === 'composer' && !panel.text, mark);
      }
      if (!await prove({ type: 'user', stdout: 'Set model to `' + target.model + '` for this session only' })) {
        return { disposition: 'uncertain', reason: 'unproved' };
      }
      return { disposition: 'applied', reading: { ...reading, model: target.model, current: index }, seq: settledSeq };
    }

    const composer = await cancel(list, kept(model));
    if (!effortModels.includes(model)) {
      if (target) return fail('denied');
      return { disposition: 'inspected', reading, seq: settledSeq };
    }
    const slider = await command(composer, 'effort');
    if (slider.panel.kind !== 'effort') return fail('layout');
    const panel = slider.panel;
    const level = panel.levels[panel.focus]!;
    reading.levels = panel.levels;
    reading.level = level;
    if (!target) {
      await cancel(slider, cancelled);
      return { disposition: 'inspected', reading, seq: settledSeq };
    }
    if (!revision || revision.level !== null && revision.level !== level ||
        revision.levels.length > 0 && !same(revision.levels, panel.levels)) return fail('stale');
    const index = panel.levels.indexOf(target.level);
    if (index < 0) return fail('denied');
    if (index === panel.focus) return fail('unchanged');
    const moved = await move(slider, index, panel);
    await key(moved, 's', panel => panel.kind === 'composer' && !panel.text, mark);
    const stdout = `Set effort level to ${target.level} (this session only): ${effortDescription[target.level]}`;
    if (!await prove({ type: 'user', stdout })) return { disposition: 'uncertain', reason: 'unproved' };
    return { disposition: 'applied', reading: { ...reading, level: target.level }, seq: settledSeq };
  } catch (error) {
    const reason = error instanceof Interrupted ? error.reason : 'stale';
    if (reason === 'control-lost') return { disposition: 'uncertain', reason };
    if (unknown) return { disposition: 'uncertain', reason: reason === 'lost-link' ? reason : 'unproved' };
    if (wrote) {
      cleanup = true;
      limit = Math.min(stop, now() + 2_000);
      try {
        const transition = pending;
        let current = await stable(transition?.after ?? 0, panel =>
          (transition ? transition.accepts(panel) : same(panel, owned)) ||
          panel.kind === 'composer' && (!panel.text || pasted?.startsWith(panel.text) === true));
        if (current.panel.kind === 'confirm') {
          if (transition?.modelDecision) saved = false;
          current = await key(current, esc, panel => panel.kind === 'model' &&
            !!revision && same(panel.names, revision.names) && panel.current === revision.current && panel.currentModel === revision.model);
        }
        while (current.panel.kind === 'composer' && current.panel.text) {
          const text = current.panel.text.slice(0, -1);
          current = await key(current, '\x7f', panel => panel.kind === 'composer' && panel.text === text);
        }
        if (!clean(current)) await key(current, esc, panel => panel.kind === 'composer' && !panel.text);
      } catch (cleanupError) {
        const loss = cleanupError instanceof Interrupted && cleanupError.reason;
        return { disposition: 'uncertain', reason: loss === 'control-lost' ? loss :
          loss === 'lost-link' || reason === 'lost-link' ? 'lost-link' : 'unclean' };
      }
      if (reason === 'lost-link') return { disposition: 'uncertain', reason };
      if (saved) return { disposition: 'uncertain', reason: reason === 'timeout' ? 'timeout' : 'unproved' };
    }
    return reason === 'lost-link' ? { disposition: 'uncertain', reason } : { disposition: 'refused', reason };
  }
}

export interface ClaudeObservation extends ClaudeSnapshot {
  lastHumanActivityAt: number | null;
  wallNow: number;
}
export interface ClaudeStationPort {
  observe(): Promise<ClaudeObservation | 'no-guard' | null>;
  now(): number | null;
  busy(): boolean;
  begin(order: ClaudeOrder, binding: string, current: () => boolean,
    run: (port: GuardedClaudePort, valid: (cleanup: boolean) => GuardReason | null) => Promise<ClaudeFinal>,
  ): Promise<ClaudeFinal | null>;
}
type Reading = { state: ClaudeState; measured: Measurement; seq: number; human: number | null };
type Off = typeof claudeOff[number];
type Block = Extract<ClaudeRefusal, 'busy' | 'queued' | 'card' | 'draft' | 'recent-human' | 'unsafe-screen'>;
const vacant = (availability: ClaudeState['availability'], reason: ClaudeState['reason'] = null): ClaudeState =>
  ({ availability, reason, revision: null, expiresAtMs: null, current: { model: null, level: null }, choices: [] });
const opaque = () => randomBytes(16).toString('base64url');

type StationFrame = { kind: 'state'; value: ClaudeState } | { kind: 'result'; receipt: ClaudeFinal };
export interface ChangeBinding {
  id: string;
  source: ClaudeSession;
  revision: number;
  root: Root | null;
  env: ClaudeSessionOptions['env'];
  port: ClaudeStationPort;
  current(): boolean;
  check(cleanup: boolean): Promise<Block | Off | null>;
  lookup(): Promise<ClaudeSession | null>;
  send(frame: StationFrame): Promise<boolean>;
  invalidateSiblings(): void;
}

const queuedMessages = /press (?:up|↑) to edit queued messages/i;

function composerActivity(frame: ScreenFrame): Extract<Block, 'busy' | 'queued'> | null {
  const rows = activeRows(frame).map(plainRow);
  const { y } = frame.cursor;
  const footer = rows.slice(y + 2);
  // Only native status lines above the separator belong to the live composer.
  const status = rows.slice(Math.max(0, y - 10), y - 1).filter(line =>
    /^ *[✢✳✶✻✽·⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|^ *(?:compacting conversation|summarizing conversation|generating summary)\b/i.test(line) ||
    /^ *\(?press (?:up|↑) to edit queued messages[.)]? *$/i.test(line));
  const chrome = [...status, ...footer].join('\n');
  if (queuedMessages.test(chrome)) return 'queued';
  return paneHasBlockingActivity(chrome) ? 'busy' : null;
}

function screenBlock(shot: ClaudeObservation): Block | Off | null {
  if (!completeClaudeFrame(shot.frame, shot.latestSeq)) return 'no-guard';
  if (shot.frame.cols < 80) return 'layout';
  const panel = parsePanel(shot.frame);
  if (panel?.kind === 'composer') return composerActivity(shot.frame) ?? (panel.text ? 'draft' : null);
  const rows = activeRows(shot.frame);
  const last = rows.map(row => plainRow(row) !== '').lastIndexOf(true);
  const screen = rows.slice(Math.max(0, last - 15), last + 1).map(plainRow).join('\n');
  if (queuedMessages.test(screen)) return 'queued';
  if (detectCliQuestion(screen, 'claude') || detectHostModal(screen, 'claude')) return 'card';
  if (paneHasBlockingActivity(screen)) return 'busy';
  const { x, y } = shot.frame.cursor;
  const editor = plainRow(rows[y] ?? '');
  if ((/^❯[  ].+/.test(editor) || editor === '❯' && x > 2) &&
      [y - 1, y + 1].every(index => /^─+$/.test(plainRow(rows[index] ?? '')))) return 'draft';
  return 'layout';
}

/** Watch-local state. The lease keeps order IDs, while the watch owns readings and proof. */
export class ClaudeChange {
  #last?: string;
  #reading?: Reading;
  #sample?: { seq: number; human: number | null; first: number };
  #evidence?: Exclude<Awaited<ReturnType<typeof qualify>>, string>;
  #active?: symbol;
  #publication?: ClaudeObservation;
  proof?: PickerProof;
  constructor(readonly binding: ChangeBinding) {}

  get active() { return this.#active !== undefined; }
  invalidate() { this.#reading = this.#sample = this.#publication = undefined; }

  async #send(state: ClaudeState, force = false) {
    if (!this.binding.current()) return false;
    const key = JSON.stringify(state);
    if (!force && key === this.#last) return true;
    const sent = await this.binding.send({ kind: 'state', value: state });
    if (sent) this.#last = key;
    return sent;
  }

  async #check(cleanup = false, alive = () => true, ownedDialog = false): Promise<Block | Off | null> {
    const { source, root, env } = this.binding;
    const fresh = await this.binding.lookup();
    if (!alive()) return 'unsafe-screen';
    if (!fresh || !sameClaudeSource(fresh, source)) return 'layout';
    // Claude labels its own picker and reread confirmation as dialogs.
    // Allow that metadata only while waiting for or acting on an owned panel.
    const picker = ownedDialog && fresh.status === 'waiting' && fresh.waitingFor === 'dialog open';
    if (!picker && (fresh.waitingFor || fresh.status === 'waiting')) return 'card';
    if (!cleanup && !picker && fresh.status !== 'idle') return 'busy';
    const state = cleanup && !this.binding.current() ? null : await this.binding.check(cleanup);
    if (state) return state;
    if (!root) return 'layout';
    const evidence = await qualify(root.pid, root.start, source, { env }, this.#evidence);
    if (!alive()) return 'unsafe-screen';
    if (typeof evidence === 'string') {
      if (!this.#active) this.#evidence = undefined;
      return evidence === 'stale' ? 'layout' : evidence;
    }
    this.#evidence = evidence;
    return evidence.allowed.length ? null : 'denied';
  }

  async #measure(alive = () => true): Promise<ClaudeState> {
    const { port } = this.binding;
    const shot = await port.observe().catch(() => null);
    if (!alive() || !shot) return vacant('busy', 'unsafe-screen');
    if (shot === 'no-guard') return vacant('unavailable', 'no-guard');
    const now = port.now();
    if (now === null) return vacant('unavailable', 'no-guard');
    const human = shot.lastHumanActivityAt;
    if (human !== null && (!Number.isSafeInteger(human) || shot.wallNow - human < 15_000)) return vacant('busy', 'recent-human');
    const seq = shot.latestSeq;
    if (this.#sample?.seq !== seq || this.#sample.human !== human) this.#sample = { seq, human, first: now };
    if (this.#reading && (this.#reading.seq !== seq || this.#reading.human !== human ||
        now >= this.#reading.state.expiresAtMs!)) this.#reading = undefined;
    const block = screenBlock(shot);
    if (block === 'no-guard') return vacant('busy', 'unsafe-screen');
    if (block) return vacant(block === 'layout' ? 'unavailable' : 'busy', block);
    if (!this.#reading && now - this.#sample.first < 500) return vacant('busy', 'unsafe-screen');
    const eligibility = await this.#check(false, alive);
    if (eligibility) return vacant(claudeOff.some(reason => reason === eligibility) ?
      'unavailable' : 'busy', eligibility);
    const current = await port.observe().catch(() => null);
    if (!alive()) return vacant('busy', 'unsafe-screen');
    if (current === 'no-guard') {
      this.invalidate();
      return vacant('unavailable', 'no-guard');
    }
    if (!current || current.latestSeq !== seq || current.lastHumanActivityAt !== human || screenBlock(current)) {
      this.invalidate();
      return vacant('busy', 'unsafe-screen');
    }
    this.#publication = current;
    return this.#reading?.state ?? vacant('inspect');
  }

  async query(force = false) {
    if (!this.binding.current() || this.#active) return;
    const state = await this.#measure(() => !this.#active && this.binding.current());
    if (this.#active || !this.binding.current()) return;
    if (state.availability !== 'ready') this.#reading = undefined;
    await this.#send(state, force);
  }

  async run(order: ClaudeOrder, stepUpAllowed: boolean) {
    const { port, source, current } = this.binding;
    if (!current()) return;
    const refuse = (reason: ClaudeRefusal): ClaudeFinal => ({ orderId: order.orderId, disposition: 'refused', reason });
    if (!stepUpAllowed) {
      await this.binding.send({ kind: 'result', receipt: refuse('revoked') });
      return;
    }
    const endsAt = performance.now() + 10_000;
    const token = Symbol();
    const alive = () => this.#active === token;
    let receipt: ClaudeFinal | null;
    try {
      receipt = await port.begin(order, this.binding.id, current, async (guarded, valid) => {
        if (this.#active) return refuse('busy');
        if (order.capRevision !== this.binding.revision) return refuse('stale');
        this.#active = token;
        const initial = await this.#measure(alive);
        if (!alive()) return refuse('stale');
        if (initial.availability !== 'ready' && initial.availability !== 'inspect') return refuse(initial.reason ?? 'stale');
        const prior = this.#reading;
        const start = this.#publication;
        if (!start || !source.transcript || !this.#evidence) return refuse('layout');
        const { action } = order;
        let target: Target | undefined;
        if (!('inspect' in action)) {
          if (!prior || prior.state.revision !== action.revision) return refuse('stale');
          if ('model' in action) {
            const choice = prior.state.choices.find(row => row.id === action.model);
            if (!choice) return refuse('denied');
            if (choice.name === prior.measured.model) return refuse('unchanged');
            target = { model: choice.name, reread: action.allowReread === true };
          } else {
            const choice = prior.state.choices.find(row => row.id === prior.state.current.model?.id);
            if (!choice?.levels.some(level => level.token === action.level)) return refuse('denied');
            if (action.level === prior.measured.level) return refuse('unchanged');
            target = { level: action.level };
          }
        }
        const proof = new PickerProof(source.transcript, source.sessionId, source.cwd);
        this.proof = proof;
        let wrote = false;
        const outcome = await runClaudeChange({
          port: {
            snapshot: guarded.snapshot,
            writeIfSeq: (seq, data) => {
              if (!alive()) return Promise.resolve('stale-epoch');
              if (!wrote && seq !== start.latestSeq) return Promise.resolve('stale-screen');
              if (!wrote) this.binding.invalidateSiblings();
              wrote = true;
              return guarded.writeIfSeq(seq, data);
            },
          },
          proof, endsAt, now: () => performance.now(), allowed: this.#evidence.allowed,
          target, revision: target ? prior?.measured : undefined,
          valid: async (cleanup, ownedDialog) => {
            const reason = valid(cleanup);
            if (reason) return reason;
            const fresh = await this.#check(cleanup, alive, ownedDialog);
            if (fresh) return fresh;
            return valid(cleanup);
          },
        });
        if (!alive()) return refuse('stale');
        if (!('reading' in outcome)) {
          if (wrote) this.invalidate();
          return { orderId: order.orderId, ...outcome };
        }
        const shot = await port.observe().catch(() => null);
        if (!alive()) return refuse('stale');
        const now = port.now();
        if (!current() || proof.invalid || !shot || shot === 'no-guard' || now === null || shot.latestSeq < outcome.seq || screenBlock(shot) ||
            shot.lastHumanActivityAt !== start.lastHumanActivityAt || valid(false)) {
          this.invalidate();
          return { orderId: order.orderId, disposition: 'uncertain', reason: 'unproved' };
        }
        const reading = outcome.reading;
        const choices = reading.names.filter((name): name is ClaudeName => !!name && this.#evidence!.allowed.includes(name))
          .map(name => ({
            id: opaque(), name, provider: { key: 'anthropic' as const, name: 'Anthropic' as const },
            levels: effortModels.includes(name) ? (name === reading.model && reading.levels.length ? reading.levels :
              Object.keys(claudeLabels) as ClaudeToken[]).map(token => ({
              token, label: claudeLabels[token],
            })) : [],
          }));
        const selected = choices.find(row => row.name === reading.model);
        const model = { id: selected?.id ?? opaque(), name: reading.model,
          provider: { key: 'anthropic' as const, name: 'Anthropic' as const } };
        const level = reading.level && { token: reading.level, label: claudeLabels[reading.level] };
        const state: ClaudeState = {
          availability: 'ready', reason: null, revision: opaque(), expiresAtMs: Math.floor(now) + 30_000,
          current: { model, level }, choices,
        };
        this.#reading = { state, measured: reading, seq: shot.latestSeq, human: shot.lastHumanActivityAt };
        return { orderId: order.orderId, disposition: outcome.disposition, revision: state.revision!, current: state.current };
      });
    } finally {
      if (alive()) {
        this.proof = undefined;
        this.#active = undefined;
      }
    }
    if (!receipt || !current()) return;
    if ('revision' in receipt) {
      if (receipt.revision === this.#reading?.state.revision && !await this.#send(this.#reading.state, true)) return;
    } else if (!this.#active && !port.busy()) await this.query();
    if (current()) await this.binding.send({ kind: 'result', receipt });
  }
}
