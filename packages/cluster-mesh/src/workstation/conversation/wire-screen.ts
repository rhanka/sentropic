import { sanitizeTrunkLabel } from '../../trunk/labels.js';
import { isSxRecord, type SxData, type SxEvent } from '../../trunk/sx.js';
import { screened } from './masking.js';

type RecordBody = Record<string, unknown>;

// The last hop cannot reconstruct the original of a cut, escaped or paged
// field. Keep the identity of its immutable projection, never the source.
// No enumerable marker, extra wire bytes or retention after journal eviction.
const projections = new WeakMap<object, { turnId: string; kind: keyof SxData }>();
export function screenedEvent<K extends keyof SxData>(turnId: string, kind: K, data: SxData[K]) {
  if ('metadata' in data) Object.freeze(data.metadata);
  projections.set(Object.freeze(data), { turnId, kind });
  return { turnId, kind, data };
}

const unreviewed = (_: never) => false;

function reviewed(event: SxEvent): boolean {
  // Source IDs went through wireId before pairing. The remaining controls
  // are protocol IDs, codes and counters. They must keep flowing even if
  // the text detector is unavailable, including for a [hidden] turn.
  const source = projections.get(event.payload.data);
  if (source?.kind !== event.kind || source.turnId !== event.payload.turnId) return false;
  switch (event.kind) {
    case 'content_delta':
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

const rows = new WeakSet<object>();

/** Both catalogue planners measure these exact rows before spending credit. */
export function screenedCatalogueRow(row: RecordBody): RecordBody {
  for (const key of ['name', 'workspaceLabel']) {
    const label = row[key];
    if (typeof label === 'string') row[key] = sanitizeTrunkLabel(screened(label));
  }
  if (typeof row.cliHost === 'string' && screened(row.cliHost) !== row.cliHost) delete row.cliHost;
  rows.add(Object.freeze(row));
  return row;
}

/** Last check before encoding. A new envelope, event or status needs a decision. */
export function permitsConversation(record: RecordBody): boolean {
  switch (record.t) {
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
