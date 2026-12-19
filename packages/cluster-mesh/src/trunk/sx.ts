import type { SessionTurnEvent } from '../sessions/turn.js';
import { SX_FORM_ACTIONS, validateTrunkRecord } from './records.js';

export type SxEnvelope = { v: 1; ch: number; s: number; sid: string };
/** Structured profile v2 commands. Opaque IDs are request-local and map to native replies only on the workstation. */
export type SxInput = SxEnvelope & { t: 'sx.input'; inputId: string; text: string };
export type SxPermission = SxEnvelope & {
  t: 'sx.permission'; requestId: string; offerRevision: string; choiceId: string; argsDigest: string;
};
export type SxFormAction = typeof SX_FORM_ACTIONS[number];
export type SxAnswerEntry = { fieldId: string } & (
  | { type: 'selection'; optionIds: string[]; other?: string }
  | { type: 'text'; text: string }
  | { type: 'value'; value: boolean | number }
  | { type: 'skip' });
export type SxAnswer = SxEnvelope & { t: 'sx.answer'; requestId: string; offerRevision: string } & (
  | { action: 'submit'; answers: SxAnswerEntry[] }
  | { action: Exclude<SxFormAction, 'submit'>; answers?: never });
export type SxPreview = { truncated: true; originalBytes: number } | { truncated?: never; originalBytes?: never };
export type SxTurn = Pick<SessionTurnEvent, 'turnId' | 'sequence'>;
export type SxQualification = 'unavailable' | 'contract-only' | 'installed-qualified';
export type SxCapabilities = {
  revision: number; readyForInput: boolean; liveBoundary: number; reason?: string;
  ptyBytes: SxQualification; structuredDeltas: SxQualification; literalInput: SxQualification;
  completePermissionContext: SxQualification; permissionResponse: SxQualification;
  completeQuestionContext: SxQualification; questionResponse: SxQualification;
};
export type SxEffect = 'allow' | 'deny' | 'interrupt';
export type SxLifetime = 'once' | 'turn' | 'session' | 'persistent';
/** One native choice in native order. Reusable lifetimes name their scope; persistent ones their destination. */
export type SxChoice = {
  choiceId: string; label: string; effect: SxEffect; lifetime: SxLifetime; scope?: string; destination?: string;
};
/** Observers and local-only requests carry no requestId. A local-only request carries a reason and no choices. */
type SxOffer = { displayId: string; offerRevision: string; expiresAt: number } &
  ({ requestId?: string; reason?: never } | { requestId?: never; reason: string });
export type SxApproval = SxOffer & {
  toolCallId: string; toolName: string; argsDigest: string; detail: string; target: string; choices: SxChoice[];
};
export type SxFormOption = { optionId: string; label: string; description?: string };
export type SxFormField = {
  fieldId: string; type: 'selection' | 'text' | 'boolean' | 'number'; prompt: string; required: boolean;
  header?: string; description?: string; options?: SxFormOption[]; minSelected?: number; maxSelected?: number;
  allowOther?: boolean; defaultOptionIds?: string[];
};
export type SxQuestion = SxOffer & { isBlocking: boolean; actions: SxFormAction[]; fields: SxFormField[] };
export type SxPersistence = 'saved' | 'not_saved' | 'uncertain' | 'not_applicable';
export type SxDelivery = { disposition: 'applied' | 'refused' | 'uncertain'; reason: string } & (
  | { inputId: string; requestId?: never; persistence?: never; policyReceiptRef?: never }
  | { requestId: string; inputId?: never; persistence?: SxPersistence; policyReceiptRef?: string });
export type SxStatus =
  | { status: 'capabilities'; metadata: SxCapabilities }
  | { status: 'gap'; metadata: { reason: string; liveBoundary: number } }
  | { status: 'delivery'; metadata: SxDelivery }
  | { status: 'started'; metadata: Record<string, never> }
  | { status: 'user_message'; metadata: { messageId: string; text: string; inputId?: string } & SxPreview }
  | { status: 'approval_required'; metadata: SxApproval }
  | { status: 'approval_resolved'; metadata: {
    displayId: string; offerRevision: string; outcome: 'answered' | 'expired' | 'cancelled'; choiceId?: string } }
  | { status: 'question_required'; metadata: SxQuestion }
  | { status: 'question_resolved'; metadata: {
    displayId: string; offerRevision: string; outcome: 'submitted' | 'skipped' | 'declined' | 'cancelled' | 'expired' } };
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
export type SxRecord = SxEvent | SxInput | SxPermission | SxAnswer;

type Fields = Record<string, unknown>;
const object = (x: unknown): x is Fields => typeof x === 'object' && x !== null &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const closed = (x: Fields, ...keys: string[]) => Object.keys(x).every(k => keys.includes(k));
const positive = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) > 0;
const count = (x: unknown): x is number => x === 0 || positive(x);
const id = (x: unknown): x is string => typeof x === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test(x);
const text = (x: unknown): x is string => typeof x === 'string' && !/[\ud800-\udfff]/u.test(x);
const oneOf = (x: unknown, ...values: string[]) => typeof x === 'string' && values.includes(x);
const list = (x: unknown, max: number): x is Fields[] => Array.isArray(x) && x.length <= max && x.every(object);
const unique = (values: unknown[]) => new Set(values).size === values.length;

function preview(d: Fields, value: unknown, ...keys: string[]): boolean {
  if (!text(value)) return false;
  if (!('truncated' in d)) return closed(d, ...keys);
  return closed(d, ...keys, 'truncated', 'originalBytes') && d.truncated === true &&
    positive(d.originalBytes) && d.originalBytes > new TextEncoder().encode(value).length;
}

const reason = (x: unknown) => typeof x === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(x);
const bits = ['ptyBytes', 'structuredDeltas', 'literalInput', 'completePermissionContext', 'permissionResponse',
  'completeQuestionContext', 'questionResponse'];
const detail = (x: unknown) => text(x) && x.trim().length > 0;
const optional = (m: Fields, key: string, check: (x: unknown) => boolean) => !(key in m) || check(m[key]);

// A local-only offer has a public reason, no handle and no actions.
function offer(m: Fields, actions: unknown, ...keys: string[]): boolean {
  if (!closed(m, 'displayId', 'offerRevision', 'expiresAt', 'requestId', 'reason', ...keys) ||
    !id(m.displayId) || !id(m.offerRevision) || !positive(m.expiresAt) || !Array.isArray(actions)) return false;
  if ('reason' in m) return !('requestId' in m) && reason(m.reason) && actions.length === 0;
  return optional(m, 'requestId', id) && actions.length > 0;
}

function choice(c: Fields): boolean {
  return closed(c, 'choiceId', 'label', 'effect', 'lifetime', 'scope', 'destination') && id(c.choiceId) &&
    detail(c.label) && oneOf(c.effect, 'allow', 'deny', 'interrupt') &&
    oneOf(c.lifetime, 'once', 'turn', 'session', 'persistent') &&
    optional(c, 'scope', detail) && optional(c, 'destination', detail) &&
    (c.lifetime === 'once' || 'scope' in c) && (c.lifetime !== 'persistent' || 'destination' in c);
}

function formField(f: Fields): boolean {
  const options = f.options;
  if (!closed(f, 'fieldId', 'type', 'prompt', 'required', 'header', 'description', 'options', 'minSelected',
    'maxSelected', 'allowOther', 'defaultOptionIds') || !id(f.fieldId) || !detail(f.prompt) ||
    typeof f.required !== 'boolean' || !optional(f, 'header', text) || !optional(f, 'description', text)) return false;
  if (f.type !== 'selection') {
    return oneOf(f.type, 'text', 'boolean', 'number') &&
      !['options', 'minSelected', 'maxSelected', 'allowOther', 'defaultOptionIds'].some(k => k in f);
  }
  if (!list(options, 64) || options.length === 0 || !options.every(o => closed(o, 'optionId', 'label', 'description') &&
    id(o.optionId) && detail(o.label) && optional(o, 'description', text))) return false;
  const ids = options.map(o => o.optionId);
  const min = f.minSelected ?? 0;
  const max = f.maxSelected ?? ids.length + (f.allowOther === true ? 1 : 0);
  return unique(ids) && count(min) && count(max) && min <= max && optional(f, 'allowOther', x => typeof x === 'boolean') &&
    optional(f, 'defaultOptionIds', x => Array.isArray(x) && unique(x) && x.length <= max && x.every(v => ids.includes(v)));
}

function statusData(d: Fields): boolean {
  if (!closed(d, 'status', 'metadata') || !object(d.metadata)) return false;
  const m = d.metadata;
  switch (d.status) {
    case 'capabilities':
      return closed(m, 'revision', 'readyForInput', 'liveBoundary', 'reason', ...bits) &&
        positive(m.revision) && typeof m.readyForInput === 'boolean' && count(m.liveBoundary) &&
        optional(m, 'reason', reason) && bits.every(k => oneOf(m[k], 'installed-qualified', 'contract-only', 'unavailable'));
    case 'gap':
      return closed(m, 'reason', 'liveBoundary') && reason(m.reason) && count(m.liveBoundary);
    case 'delivery':
      if (!closed(m, 'reason', 'disposition', 'inputId', 'requestId', 'persistence', 'policyReceiptRef') ||
        !oneOf(m.disposition, 'applied', 'refused', 'uncertain') || !reason(m.reason)) return false;
      if ('inputId' in m) return id(m.inputId) && !['requestId', 'persistence', 'policyReceiptRef'].some(k => k in m);
      // Only a verified save earns `saved`, which always names its private workstation receipt.
      return id(m.requestId) && optional(m, 'persistence', x => oneOf(x, 'saved', 'not_saved', 'uncertain', 'not_applicable')) &&
        optional(m, 'policyReceiptRef', id) && ('policyReceiptRef' in m ? 'persistence' in m : m.persistence !== 'saved');
    case 'started': return closed(m);
    case 'user_message':
      return id(m.messageId) && optional(m, 'inputId', id) && preview(m, m.text, 'messageId', 'text', 'inputId');
    case 'approval_required':
      return offer(m, m.choices, 'toolCallId', 'toolName', 'argsDigest', 'detail', 'target', 'choices') &&
        id(m.toolCallId) && id(m.toolName) && typeof m.argsDigest === 'string' && /^[a-f0-9]{64}$/.test(m.argsDigest) &&
        detail(m.detail) && detail(m.target) && list(m.choices, 16) && m.choices.every(choice) &&
        unique(m.choices.map(c => c.choiceId));
    case 'approval_resolved':
      return closed(m, 'displayId', 'offerRevision', 'outcome', 'choiceId') && id(m.displayId) && id(m.offerRevision) &&
        oneOf(m.outcome, 'answered', 'expired', 'cancelled') && optional(m, 'choiceId', id) &&
        (m.outcome === 'answered' || !('choiceId' in m));
    case 'question_required':
      return offer(m, m.actions, 'isBlocking', 'actions', 'fields') && typeof m.isBlocking === 'boolean' &&
        Array.isArray(m.actions) && unique(m.actions) && m.actions.every(a => oneOf(a, ...SX_FORM_ACTIONS)) &&
        list(m.fields, 64) && m.fields.every(formField) && unique(m.fields.map(f => f.fieldId)) &&
        (m.fields.length > 0 || !m.actions.includes('submit'));
    case 'question_resolved':
      return closed(m, 'displayId', 'offerRevision', 'outcome') && id(m.displayId) && id(m.offerRevision) &&
        oneOf(m.outcome, 'submitted', 'skipped', 'declined', 'cancelled', 'expired');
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
  if (record.t === 'sx.event') {
    const p = record.payload;
    if (!id(record.producer) || !positive(record.cliSeq) || !object(p) ||
      !closed(p, 'turnId', 'sequence', 'data') || !id(p.turnId) || !positive(p.sequence) ||
      !object(p.data) || !eventData(record.kind, p.data)) return false;
    const control = record.kind === 'status' && oneOf(p.data.status, 'capabilities', 'gap', 'delivery');
    if (control !== p.turnId.startsWith('view:') || (control && p.sequence !== 1)) return false;
  } else if (!oneOf(record.t, 'sx.input', 'sx.permission', 'sx.answer')) return false;
  // The generic schema validates the complete command body, so generic and strict checks agree on commands.
  return validateTrunkRecord(record).ok;
}

/** Membership of one command in the live offer it answers. The workstation still maps the choice natively. */
export function acceptsSxPermission(command: unknown, approval: SxApproval): command is SxPermission {
  return isSxRecord(command) && command.t === 'sx.permission' && approval.requestId !== undefined &&
    command.requestId === approval.requestId && command.offerRevision === approval.offerRevision &&
    command.argsDigest === approval.argsDigest && approval.choices.some(c => c.choiceId === command.choiceId);
}

function fieldAnswer(f: SxFormField, a: SxAnswerEntry): boolean {
  if (a.type === 'skip') return !f.required;
  if (f.type === 'text') return a.type === 'text';
  if (f.type === 'boolean') return a.type === 'value' && typeof a.value === 'boolean';
  if (f.type === 'number') return a.type === 'value' && typeof a.value === 'number';
  if (a.type !== 'selection' || (a.other !== undefined && f.allowOther !== true)) return false;
  const ids = f.options?.map(o => o.optionId) ?? [];
  const n = a.optionIds.length + (a.other === undefined ? 0 : 1);
  return a.optionIds.every(o => ids.includes(o)) && n >= (f.minSelected ?? (f.required ? 1 : 0)) &&
    n <= (f.maxSelected ?? ids.length + (f.allowOther ? 1 : 0));
}

/** Validate the action and ordered answers against the live form. Required fields need an answer, never a skip. */
export function acceptsSxAnswer(command: unknown, question: SxQuestion): command is SxAnswer {
  if (!isSxRecord(command) || command.t !== 'sx.answer' || question.requestId === undefined ||
    command.requestId !== question.requestId || command.offerRevision !== question.offerRevision ||
    !question.actions.includes(command.action)) return false;
  if (command.action !== 'submit') return true;
  let next = 0;
  for (const a of command.answers) {
    const at = question.fields.findIndex(f => f.fieldId === a.fieldId);
    if (at < next || !fieldAnswer(question.fields[at], a)) return false;
    next = at + 1;
  }
  return question.fields.every(f => !f.required || command.answers.some(a => a.fieldId === f.fieldId));
}

/** v2 announces the structured reply profile. A v1 peer that ignores it never receives a v2 reply. */
export type SxWatch = SxEnvelope & {
  t: 'x-sx-watch-v2'; producer: string | null; afterCliSeq: number;
  receivedThroughSeq: number; receivedThroughBytes: number; sendLimitSeq: number; sendLimitBytes: number;
};

export function isSxWatch(value: unknown): value is SxWatch {
  return object(value) && value.t === 'x-sx-watch-v2' && id(value.sid) &&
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
