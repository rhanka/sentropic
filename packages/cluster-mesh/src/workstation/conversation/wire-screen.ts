import { isClaudeFrame } from "../../trunk/claude-change.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { TurnEvent } from "./claude-turns.js";
import type { Caps, Item } from "./adapters/contract.js";
import { isSxRecord, sanitizeTrunkLabel, trunkLabelJcsBytes, trunkLabelUtf8Bytes, type SxEvent } from '../../trunk/index.js';
import { contentDelta, extractText, isProjection, isTurnDelta, screenedEvent, splitText, wireToolName } from './wire-text.js';
import { screened } from './masking.js';
import { visibleAttachmentText } from './session-file-text.js';
import { isSessionFileResponse } from '../../trunk/session-files.js';
import { isSessionOptionsState } from '../../trunk/session-options.js';
export { screenedEvent } from './wire-text.js';

type RecordBody = Record<string, unknown>;

const unreviewed = (_: never) => false;

function reviewed(event: SxEvent): boolean {
  // Source IDs went through wireId before pairing. The remaining controls
  // are protocol IDs, codes and counters. They must keep flowing even if
  // the text detector is unavailable, including for a [hidden] turn.
  if (!isProjection(event)) return false;
  switch (event.kind) {
    case 'content_delta':
      return isTurnDelta(event.payload.data);
    case 'tool_call_start':
    case 'tool_call_delta':
    case 'tool_call_result':
    case 'error':
    case 'done':
      return true;
    case 'status': {
      const { data } = event.payload;
      switch (data.status) {
        case 'approval_required':
        case 'user_message':
        case 'gap':
        case 'delivery':
        case 'capabilities':
        case 'approval_resolved':
        case 'started':
          return true;
        default: return unreviewed(data);
      }
    }
    default: return unreviewed(event);
  }
}

const pageFields = new Set(['v', 't', 'ch', 's', 'sid', 'producer', 'requestId', 'index', 'last', 'partial', 'before', 'event']);
const summaryFields = new Set(['t', 'ch', 'sid', 'shareRevision', 'name', 'lastLine', 'state', 'activity', 'loop',
  'model', 'served', 'lastProgressAt', 'contextUsed', 'quota', 'messages', 'gateway', 'jobs', 'seat']);
const summaries = new WeakSet<object>();

/** Recheck composed labels, including finished rows, before caching them. */
export function screenedSummary(record: RecordBody): RecordBody {
  const result = { ...record };
  for (const key of ['name', 'lastLine', 'model', 'served']) {
    const value = result[key];
    if (typeof value !== 'string') continue;
    const safe = screened(value);
    if ((key === 'model' || key === 'served') && safe !== value) delete result[key];
    else result[key] = safe;
  }
  summaries.add(Object.freeze(result));
  return result;
}

/** Where a session stands and what its page can do: copied as they are, then checked below. */
export const placementKeys = ['portfolioId', 'portfolioName', 'portfolioOrder', 'repoId', 'repoOrder', 'role', 'parentSid',
  'canSend', 'canAnswer', 'canRead'] as const;

const isUlid = (value: unknown) => typeof value === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);
const isOrder = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 999;
/** One line without a control, direction or invisible sign. */
const isLine = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) && trunkLabelUtf8Bytes(value) <= max && trunkLabelJcsBytes(value) <= max;

/** A bad value removes its field, and the three portfolio fields together. It never removes the row. */
function cleanPlacement(row: RecordBody): void {
  for (const [key, max] of [['portfolioName', 64], ['role', 40]] as const) {
    const value = row[key];
    const safe = isLine(value, max) ? screened(value) : undefined;
    if (isLine(safe, max)) row[key] = safe;
    else delete row[key];
  }
  if (!isUlid(row.portfolioId) || row.portfolioName === undefined ||
      (row.portfolioOrder !== undefined && !isOrder(row.portfolioOrder))) {
    delete row.portfolioId;
    delete row.portfolioName;
    delete row.portfolioOrder;
  }
  if (!isUlid(row.repoId)) delete row.repoId;
  if (row.repoId === undefined || !isOrder(row.repoOrder)) delete row.repoOrder;
  if (typeof row.parentSid !== 'string' || !/^[np]-[0-9a-f]{32}$/.test(row.parentSid) || row.parentSid === row.sid) delete row.parentSid;
  for (const key of ['canSend', 'canAnswer', 'canRead']) if (typeof row[key] !== 'boolean') delete row[key];
}

const rows = new WeakSet<object>();

/** Both catalogue planners measure these exact rows before spending credit. */
export function screenedCatalogueRow(row: RecordBody): RecordBody {
  for (const key of ['name', 'workspaceLabel']) {
    const label = row[key];
    if (typeof label === 'string') row[key] = sanitizeTrunkLabel(screened(label));
  }
  if (typeof row.cliHost === 'string' && screened(row.cliHost) !== row.cliHost) delete row.cliHost;
  cleanPlacement(row);
  rows.add(Object.freeze(row));
  return row;
}

/** Last check before encoding. A new envelope, event or status needs a decision. */
export function permitsConversation(record: RecordBody): boolean {
  switch (record.t) {
    case 'x-sx-claude': return isClaudeFrame({ ...record, v: 1, s: 1 }, 'station-to-site');
    case 'x-sx-file': return isSessionFileResponse({ ...record, v: 1, s: 1 });
    case 'x-sx-options': return isSessionOptionsState({ ...record, v: 1, s: 1 });
    case 'cat.snapshot.part':
      return record.ch === 1 && Array.isArray(record.rows) && record.rows.every(row => rows.has(row));
    case 'cat.delta':
      return record.ch === 1 && Array.isArray(record.upserts) && record.upserts.every(row => rows.has(row));
    case 'cat.snapshot.end':
      return record.ch === 1;
    case 'x-workstation-name':
      return record.ch === 0 && Object.keys(record).every(key => key === 't' || key === 'ch' || key === 'name') &&
        typeof record.name === 'string' && screened(record.name) === record.name;
    case 'x-sx-summary':
      return record.ch === 0 && summaries.has(record) && Object.keys(record).every(key => summaryFields.has(key));
    case 'sx.event': {
      const wire = { ...record, v: 1, s: 1 };
      return isSxRecord(wire) && wire.t === 'sx.event' && reviewed(wire);
    }
    case 'x-sx-page': {
      if (!Object.keys(record).every(key => pageFields.has(key)) ||
          typeof record.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(record.requestId) ||
          !Number.isSafeInteger(record.index) || typeof record.last !== 'boolean' || typeof record.partial !== 'boolean' ||
          (record.before != null && (typeof record.before !== 'string' || !/^[a-f0-9]{16}$/.test(record.before)))) return false;
      if (!('event' in record)) return true;
      const event = record.event as RecordBody;
      if (!event || !Object.keys(event).every(k => k === 'turnId' || k === 'kind' || k === 'data')) return false;
      const wire = { v: 1, s: 1, t: 'sx.event', sid: record.sid, ch: record.ch, producer: record.producer,
        cliSeq: 1, kind: event.kind, payload: { turnId: event.turnId, sequence: 1, data: event.data } };
      return isSxRecord(wire) && wire.t === 'sx.event' && reviewed(wire);
    }
    default: return false;
  }
}

const MAX_ITEMS = 512;
const MAX_TEXT_BYTES = 512 * 1024;
const field = (value: string, size: number) => extractText(screened(value), size).text.trim();

/** Keep only bounded, opaque keys between polls. Each completed text item is screened in full. */
export class AdapterProjection {
  readonly #seen = new Set<string>();
  readonly #turns = new Set<string>();
  readonly #calls = new Set<string>();
  readonly #waits = new Map<string, { turn: string; expiresAt: number }>();

  constructor(readonly now: () => number, private readonly salt = randomBytes(32)) {}

  fork(): AdapterProjection { return new AdapterProjection(this.now, this.salt); }

  #id(value: string, scope: string): string {
    return 'local:' + createHmac('sha256', this.salt).update(JSON.stringify([scope, value])).digest('hex').slice(0, 32);
  }

  #remember(set: Set<string>, key: string) {
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > 4 * MAX_ITEMS) set.delete(set.values().next().value!);
    return true;
  }

  #resolved(id: string, outcome: 'allow' | 'deny' | 'expired' | 'cancelled'): TurnEvent[] {
    const wait = this.#waits.get(id);
    if (!wait) return [];
    this.#waits.delete(id);
    return [screenedEvent(wait.turn, 'status', { status: 'approval_resolved', metadata: { displayId: id, outcome } })];
  }

  expire(): TurnEvent[] {
    return [...this.#waits].flatMap(([id, wait]) => wait.expiresAt <= this.now() ? this.#resolved(id, 'expired') : []);
  }

  project(items: Item[], caps: Caps, live: boolean): TurnEvent[] {
    if (items.length > MAX_ITEMS) throw new Error('adapter page exceeds item limit');
    let bytes = 0;
    for (const item of items) for (const value of Object.values(item)) {
      if (typeof value === 'string') bytes += Buffer.byteLength(value);
      if (bytes > MAX_TEXT_BYTES) throw new Error('adapter page exceeds byte limit');
    }
    const events: TurnEvent[] = [];
    for (const item of items) {
      if (item.kind === 'gap') throw new Error('adapter reported a gap');
      // Contract v1 does not identify which completed block confirms a prefix.
      // Wait for the complete text before allowing it through the detector.
      if (item.kind === 'prefix' || (!live && (item.kind === 'wait' || item.kind === 'resolved'))) continue;
      const turn = this.#id(item.turn, 'turn');
      const id = this.#id(item.key, turn + ':item');
      if (!this.#remember(this.#seen, id)) continue;
      if (item.kind === 'resolved') {
        events.push(...this.#resolved(this.#id(item.request, turn + ':request'), item.outcome));
        continue;
      }
      if (item.kind === 'result' && !this.#calls.delete(this.#id(item.call, turn + ':call'))) continue;
      if (item.kind === 'wait' && (!caps.waits || !Number.isSafeInteger(item.expiresAt) ||
          item.expiresAt <= this.now() || this.#waits.size >= 32)) continue;
      if (item.kind === 'user') {
        const { text, ...preview } = extractText(screened(visibleAttachmentText(item.text)));
        if (text) events.push(screenedEvent(turn, 'status', { status: 'user_message', metadata: { messageId: id, text, ...preview } }));
        continue;
      }
      if (this.#remember(this.#turns, turn)) events.push(screenedEvent(turn, 'status', { status: 'started', metadata: {} }));
      switch (item.kind) {
        case 'text':
          events.push(...splitText(screened(item.text)).map(delta => contentDelta(turn, delta)));
          break;
        case 'call': {
          const toolCallId = this.#id(item.call, turn + ':call');
          if (!this.#remember(this.#calls, toolCallId)) break;
          const { text, ...preview } = extractText(screened(item.args));
          events.push(screenedEvent(turn, 'tool_call_start', {
            toolCallId, name: wireToolName(item.name), argumentsText: text, ...preview,
          }));
          break;
        }
        case 'result': {
          const { text, ...preview } = extractText(screened(item.output));
          events.push(screenedEvent(turn, 'tool_call_result', {
            toolCallId: this.#id(item.call, turn + ':call'), output: text, isError: item.error, ...preview,
          }));
          break;
        }
        case 'wait': {
          const displayId = this.#id(item.request, turn + ':request');
          if (this.#waits.has(displayId)) break;
          const detail = field(item.args, 2000) || 'Tool approval';
          const target = field(item.target, 700) || 'Workstation';
          this.#waits.set(displayId, { turn, expiresAt: item.expiresAt });
          events.push(screenedEvent(turn, 'status', { status: 'approval_required', metadata: {
            displayId, toolCallId: this.#id(item.call, turn + ':call'), toolName: wireToolName(item.name),
            argsDigest: createHash('sha256').update(detail).digest('hex'), detail, target,
            scope: this.#id(item.scope, turn + ':scope'), expiresAt: item.expiresAt,
          } }));
          break;
        }
        case 'end':
          for (const [request, wait] of this.#waits) if (wait.turn === turn) events.push(...this.#resolved(request, 'cancelled'));
          events.push(screenedEvent(turn, 'done', { finishReason: item.reason }));
          break;
        case 'error':
          events.push(screenedEvent(turn, 'error', { code: 'failed' }));
          break;
      }
    }
    return events;
  }
}
