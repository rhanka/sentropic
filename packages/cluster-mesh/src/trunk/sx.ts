import type { SessionTurnEvent } from '../sessions/turn.js';
import { validateTrunkRecord } from './records.js';
import { TRUNK_SX_DECISIONS } from './wire.js';

export type SxEnvelope = { v: 1; ch: number; s: number; sid: string };
export type SxDecision = typeof TRUNK_SX_DECISIONS[number];
export type SxInput = SxEnvelope & { t: 'sx.input'; inputId: string; text: string };
export type SxPermission = SxEnvelope & {
  t: 'sx.permission'; requestId: string; decision: SxDecision; argsDigest: string;
  epoch?: number; grantExpiresAtMs?: number;
  answers?: { options: number[]; words?: string }[];
  words?: string;
};
export type SxPreview = { truncated: true; originalBytes: number } | { truncated?: never; originalBytes?: never };
export type SxTurn = Pick<SessionTurnEvent, 'turnId' | 'sequence'>;
export type SxQualification = 'unavailable' | 'contract-only' | 'installed-qualified';
export type SxCapabilities = {
  revision: number; readyForInput: boolean; liveBoundary: number; reason?: string;
  ptyBytes: SxQualification; structuredDeltas: SxQualification; completePermissionContext: SxQualification;
  literalInput: SxQualification; permissionResponse: SxQualification;
};
export type SxApproval = {
  displayId: string; requestId?: string; toolCallId: string; toolName: string; argsDigest: string;
  scope: string; expiresAt: number; detail: string; target: string;
};
export type SxDelivery = {
  disposition: 'applied' | 'refused' | 'uncertain'; reason: string;
} & ({ inputId: string; requestId?: never } | { requestId: string; inputId?: never });
export type SxStatus =
  | { status: 'capabilities'; metadata: SxCapabilities }
  | { status: 'gap'; metadata: { reason: string; liveBoundary: number } }
  | { status: 'delivery'; metadata: SxDelivery }
  | { status: 'started'; metadata: Record<string, never> }
  | { status: 'user_message'; metadata: { messageId: string; text: string; inputId?: string } & SxPreview }
  | { status: 'approval_required'; metadata: SxApproval }
  | { status: 'approval_resolved'; metadata: { displayId: string; outcome: SxDecision | 'expired' | 'cancelled' } };
export type SxData = {
  status: SxStatus;
  content_delta: { delta: string } & SxPreview;
  tool_call_start: { toolCallId: string; name: string; argumentsText: string } & SxPreview;
  tool_call_delta: { toolCallId: string; delta: string } & SxPreview;
  tool_call_result: { toolCallId: string; output: string; isError: boolean } & SxPreview;
  error: { code: 'failed' | 'refused' | 'unavailable' };
  done: { finishReason: 'stop' | 'length' | 'content_filter' | 'error' | 'cancelled' | 'unknown' };
};
export type SxEvent<K extends keyof SxData = keyof SxData> = {
  [P in K]: SxEnvelope & {
    t: 'sx.event'; producer: string; cliSeq: number; kind: P; payload: SxTurn & { data: SxData[P] };
  }
}[K];
export type SxRecord = SxEvent | SxInput | SxPermission;

type Fields = Record<string, unknown>;
const object = (x: unknown): x is Fields => typeof x === 'object' && x !== null &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const closed = (x: Fields, ...keys: string[]) => Object.keys(x).every(k => keys.includes(k));
const positive = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) > 0;
const id = (x: unknown): x is string => typeof x === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test(x);
const text = (x: unknown): x is string => typeof x === 'string' && !/[\ud800-\udfff]/u.test(x);
const oneOf = (x: unknown, ...values: string[]) => typeof x === 'string' && values.includes(x);

function preview(d: Fields, value: unknown, ...keys: string[]): boolean {
  if (!text(value)) return false;
  if (!('truncated' in d)) return closed(d, ...keys);
  return closed(d, ...keys, 'truncated', 'originalBytes') && d.truncated === true &&
    positive(d.originalBytes) && d.originalBytes > new TextEncoder().encode(value).length;
}

const reason = (x: unknown) => typeof x === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(x);
const boundary = (x: unknown) => x === 0 || positive(x);
const bits = ['ptyBytes', 'structuredDeltas', 'completePermissionContext', 'literalInput', 'permissionResponse'];
const detail = (x: unknown) => text(x) && x.trim().length > 0;

function statusData(d: Fields): boolean {
  if (!closed(d, 'status', 'metadata') || !object(d.metadata)) return false;
  const m = d.metadata;
  switch (d.status) {
    case 'capabilities':
      return closed(m, 'revision', 'readyForInput', 'liveBoundary', 'reason', ...bits) &&
        positive(m.revision) && typeof m.readyForInput === 'boolean' && boundary(m.liveBoundary) &&
        (!('reason' in m) || reason(m.reason)) &&
        bits.every(k => oneOf(m[k], 'installed-qualified', 'contract-only', 'unavailable'));
    case 'gap':
      return closed(m, 'reason', 'liveBoundary') && reason(m.reason) && boundary(m.liveBoundary);
    case 'delivery':
      return closed(m, 'reason', 'disposition', 'inputId', 'requestId') &&
        oneOf(m.disposition, 'applied', 'refused', 'uncertain') && reason(m.reason) &&
        ('inputId' in m ? !('requestId' in m) && id(m.inputId) : id(m.requestId));
    case 'started': return closed(m);
    case 'user_message':
      return id(m.messageId) && (!('inputId' in m) || id(m.inputId)) &&
        preview(m, m.text, 'messageId', 'text', 'inputId');
    case 'approval_required':
      return closed(m, 'displayId', 'requestId', 'toolCallId', 'toolName', 'argsDigest',
        'scope', 'expiresAt', 'detail', 'target') && id(m.displayId) &&
        (!('requestId' in m) || id(m.requestId)) && id(m.toolCallId) && id(m.toolName) &&
        typeof m.argsDigest === 'string' && /^[a-f0-9]{64}$/.test(m.argsDigest) &&
        id(m.scope) && positive(m.expiresAt) && detail(m.detail) && detail(m.target);
    case 'approval_resolved':
      return closed(m, 'displayId', 'outcome') && id(m.displayId) &&
        oneOf(m.outcome, ...TRUNK_SX_DECISIONS, 'expired', 'cancelled');
    default: return false;
  }
}

function eventData(kind: unknown, d: Fields): boolean {
  switch (kind) {
    case 'status': return statusData(d);
    case 'content_delta': return preview(d, d.delta, 'delta');
    case 'tool_call_start': return id(d.toolCallId) && id(d.name) &&
      preview(d, d.argumentsText, 'toolCallId', 'name', 'argumentsText');
    case 'tool_call_delta': return id(d.toolCallId) && preview(d, d.delta, 'toolCallId', 'delta');
    case 'tool_call_result': return id(d.toolCallId) && typeof d.isError === 'boolean' &&
      preview(d, d.output, 'toolCallId', 'output', 'isError');
    case 'error': return closed(d, 'code') && oneOf(d.code, 'failed', 'refused', 'unavailable');
    case 'done': return closed(d, 'finishReason') &&
      oneOf(d.finishReason, 'stop', 'length', 'content_filter', 'error', 'cancelled', 'unknown');
    default: return false;
  }
}

/** Refine decoded wire JSON before dispatch. Reject nested data before recursive JCS measurement. */
export function isSxRecord(record: unknown): record is SxRecord {
  if (!object(record) || !id(record.sid)) return false;
  switch (record.t) {
    case 'sx.event': {
      const p = record.payload;
      if (!id(record.producer) || !positive(record.cliSeq) || !object(p) ||
        !closed(p, 'turnId', 'sequence', 'data') || !id(p.turnId) || !positive(p.sequence) ||
        !object(p.data) || !eventData(record.kind, p.data)) return false;
      const control = record.kind === 'status' && oneOf(p.data.status, 'capabilities', 'gap', 'delivery');
      if (control !== p.turnId.startsWith('view:') || (control && p.sequence !== 1)) return false;
      break;
    }
    case 'sx.input':
      if (!id(record.inputId) || !text(record.text) || !record.text.trim() ||
        /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(record.text)) return false;
      break;
    case 'sx.permission':
      if (!id(record.requestId)) return false; // validateTrunkRecord checks the decision below.
      break;
    default: return false;
  }
  return validateTrunkRecord(record).ok;
}

export type SxWatch = SxEnvelope & {
  t: 'x-sx-watch'; producer: string | null; afterCliSeq: number;
  receivedThroughSeq: number; receivedThroughBytes: number; sendLimitSeq: number; sendLimitBytes: number;
};

export function isSxWatch(value: unknown): value is SxWatch {
  return object(value) && value.t === 'x-sx-watch' && id(value.sid) &&
    (value.producer === null || id(value.producer)) && validateTrunkRecord(value).ok;
}

/** Call on an authorized, open mapping. Retire previous on close or remap.
 * The link sequencer checks consecutive s across all channels and record types
 * before dispatch. Two watches can have intervening non-watch frames.
 * The independent sender ledger still verifies ACKs against bytes actually sent. */
export function acceptsSxWatch(
  value: unknown,
  mapping: Pick<SxEnvelope, 'ch' | 'sid'> & { producer?: string },
  previous?: SxWatch,
): value is SxWatch {
  if (!isSxWatch(value) || mapping.ch !== value.ch || mapping.sid !== value.sid) return false;
  if (value.producer !== null && value.producer !== mapping.producer) return false;
  if (!previous) return value.receivedThroughSeq === 0 && value.receivedThroughBytes === 0;
  return previous.ch === value.ch && previous.sid === value.sid && previous.producer === value.producer &&
    previous.afterCliSeq === value.afterCliSeq && previous.receivedThroughSeq <= value.receivedThroughSeq &&
    previous.receivedThroughBytes <= value.receivedThroughBytes && previous.sendLimitSeq <= value.sendLimitSeq &&
    previous.sendLimitBytes <= value.sendLimitBytes && value.receivedThroughSeq <= previous.sendLimitSeq &&
    value.receivedThroughBytes <= previous.sendLimitBytes;
}
