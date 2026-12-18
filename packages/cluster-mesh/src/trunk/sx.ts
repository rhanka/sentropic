import type { SessionTurnEvent } from '../sessions/turn.js';
import { validateTrunkRecord } from './records.js';

export type SxEnvelope = { v: 1; ch: number; s: number; sid: string };
export type SxDecision = 'allow-once' | 'allow-always' | 'deny';
export type SxInput = SxEnvelope & { t: 'sx.input'; inputId: string; text: string };
export type SxPermission = SxEnvelope & {
  t: 'sx.permission'; requestId: string; decision: SxDecision; argsDigest: string;
};
export type SxPreview = { truncated: true; originalBytes: number } | { truncated?: never; originalBytes?: never };
export type SxTurn = Pick<SessionTurnEvent, 'turnId' | 'sequence'>;
export type SxData = {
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

function eventData(kind: unknown, d: Fields): boolean {
  switch (kind) {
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
      break;
    }
    case 'sx.input':
      if (!id(record.inputId) || !text(record.text) || !record.text.trim() ||
        /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(record.text)) return false;
      break;
    case 'sx.permission':
      if (!id(record.requestId) || !oneOf(record.decision, 'allow-once', 'allow-always', 'deny')) return false;
      break;
    default: return false;
  }
  return validateTrunkRecord(record).ok;
}
