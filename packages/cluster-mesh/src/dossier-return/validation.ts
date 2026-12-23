import { canonicalJson } from '../messaging/canonical-json.js';
import type {
  DossierReturnOption,
  DossierReturnQuestion,
  DossierReturnRegisterInput,
} from './contracts.js';

const REGISTER_KEYS = new Set([
  'artifactId', 'federation', 'workspaceId', 'relay', 'releaseId',
  'documentDigest', 'publishedAt', 'requester', 'questions',
]);
const REQUESTER_KEYS = new Set(['instance', 'h2aSessionId']);
const QUESTION_KEYS = new Set(['code', 'questionId', 'trackDecisionId', 'proof', 'options']);
const OPTION_KEYS = new Set(['code', 'optionId']);
const CODE_RE = /^D[1-9][0-9]*$/;
const OPTION_CODE_RE = /^[A-Z]+$/;

const isPlain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOnlyKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(obj).every((k) => allowed.has(k));

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const validIso = (value: unknown): value is string =>
  nonEmpty(value) && Number.isFinite(Date.parse(value));

const parseOption = (raw: unknown): DossierReturnOption | null => {
  if (!isPlain(raw) || !hasOnlyKeys(raw, OPTION_KEYS)) return null;
  if (typeof raw['code'] !== 'string' || !OPTION_CODE_RE.test(raw['code'])) return null;
  if (!nonEmpty(raw['optionId'])) return null;
  return { code: raw['code'], optionId: raw['optionId'] };
};

const parseQuestion = (raw: unknown): DossierReturnQuestion | null => {
  if (!isPlain(raw) || !hasOnlyKeys(raw, QUESTION_KEYS)) return null;
  if (typeof raw['code'] !== 'string' || !CODE_RE.test(raw['code'])) return null;
  if (!nonEmpty(raw['questionId'])) return null;
  const trackDecisionId = raw['trackDecisionId'];
  if (trackDecisionId !== null && !nonEmpty(trackDecisionId)) return null;
  if (raw['proof'] !== 'native-required') return null;
  if (!Array.isArray(raw['options']) || raw['options'].length === 0) return null;
  const options: DossierReturnOption[] = [];
  const seenOpt = new Set<string>();
  for (const item of raw['options']) {
    const parsed = parseOption(item);
    if (!parsed || seenOpt.has(parsed.code)) return null;
    seenOpt.add(parsed.code);
    options.push(parsed);
  }
  return {
    code: raw['code'],
    questionId: raw['questionId'],
    trackDecisionId,
    proof: 'native-required',
    options,
  };
};

/** Closed-schema validation of register inputs; rejects extra/forbidden fields. */
export const validateRegisterInput = (raw: unknown): DossierReturnRegisterInput | null => {
  if (!isPlain(raw) || !hasOnlyKeys(raw, REGISTER_KEYS)) return null;
  if (!nonEmpty(raw['artifactId']) || !nonEmpty(raw['federation'])
    || !nonEmpty(raw['workspaceId']) || !nonEmpty(raw['relay'])
    || !nonEmpty(raw['releaseId']) || !nonEmpty(raw['documentDigest'])
    || !validIso(raw['publishedAt'])) return null;
  const requester = raw['requester'];
  if (!isPlain(requester) || !hasOnlyKeys(requester, REQUESTER_KEYS)
    || !nonEmpty(requester['instance']) || !nonEmpty(requester['h2aSessionId'])) return null;
  if (!Array.isArray(raw['questions']) || raw['questions'].length === 0) return null;
  const questions: DossierReturnQuestion[] = [];
  const seenCode = new Set<string>();
  for (const item of raw['questions']) {
    const parsed = parseQuestion(item);
    if (!parsed || seenCode.has(parsed.code)) return null;
    seenCode.add(parsed.code);
    questions.push(parsed);
  }
  return {
    artifactId: raw['artifactId'],
    federation: raw['federation'],
    workspaceId: raw['workspaceId'],
    relay: raw['relay'],
    releaseId: raw['releaseId'],
    documentDigest: raw['documentDigest'],
    publishedAt: raw['publishedAt'],
    requester: { instance: requester['instance'], h2aSessionId: requester['h2aSessionId'] },
    questions,
  };
};

export const releaseFingerprint = (input: DossierReturnRegisterInput): string =>
  canonicalJson({
    artifactId: input.artifactId,
    federation: input.federation,
    workspaceId: input.workspaceId,
    relay: input.relay,
    releaseId: input.releaseId,
    documentDigest: input.documentDigest,
    publishedAt: input.publishedAt,
    requester: input.requester,
    questions: input.questions,
  });
