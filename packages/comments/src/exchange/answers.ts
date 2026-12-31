import { EXCHANGE_LIMITS, type DocumentQuestion, type ExchangeChoice, type ExchangeMessage, type Passage } from './types.js';
import { bytes, fail, once, stableId, string } from './validation.js';
import { compareText } from './yaml-writer.js';

export interface GivenAnswer {
  id: string; person: string; version: string | null; date: string; quote: string;
  choice?: ExchangeChoice[];
}
export interface ReadAnswer {
  id: string; person: string; current: boolean; counts: boolean;
  choice: (ExchangeChoice & { status: 'same' | 'words' | 'gone' })[];
}
type Body = Pick<ExchangeMessage, 'choice' | 'text'>;

export const compactWords = (value: string): string => value.replace(/\s/gu, '');

export function answerBody({ choice, text }: Body): string {
  return [choice?.map(option => option.words).join('\n'), text].filter(Boolean).join('\n\n');
}

export function readAnswerBody(body: string, ids: string[]): Body {
  const limit = EXCHANGE_LIMITS.textBytes;
  if (ids.length > 12 || bytes(body) > limit) fail('text');
  if (!ids.length) return body ? { text: string(body, 'text', limit, false, false) } : {};
  const separator = body.indexOf('\n\n');
  const words = (separator < 0 ? body : body.slice(0, separator)).split('\n');
  if (words.length !== ids.length) fail('choice');
  const seen = new Set<string>();
  const choice = ids.map((id, index) => {
    const path = 'choice[' + index + ']';
    once(seen, stableId(id, path + '.id').toLowerCase(), path + '.id');
    return { id, words: string(words[index], path + '.words', 300, true) };
  });
  const text = separator < 0 ? '' : body.slice(separator + 2);
  return text ? { choice, text: string(text, 'text', limit, false, false) } : { choice };
}

export function choiceFits(passage: Passage | null | undefined, choice: ExchangeChoice[]): boolean {
  return passage?.part === 'question' && (passage.several === true || choice.length === 1) &&
    choice.every(item => passage.options?.some(option => option.id === item.id && option.label === item.words));
}

export function readAnswers(question: DocumentQuestion, version: string | null, given: GivenAnswer[]): ReadAnswer[] {
  const people = new Set<string>();
  const options = new Map(question.options?.map(option => [option.id, option.label]));
  const ordered = [...given].sort((a, b) =>
    Number(b.version === version) - Number(a.version === version) ||
    compareText(b.date, a.date) || compareText(b.id, a.id));
  return ordered.map(answer => {
    const primary = !people.has(answer.person);
    people.add(answer.person);
    const choice: ReadAnswer['choice'] = (answer.choice ?? []).map(item => ({
      ...item,
      status: !options.has(item.id) ? 'gone' : options.get(item.id) === item.words ? 'same' : 'words',
    }));
    const sameQuestion = compactWords(answer.quote) === compactWords(question.text);
    return {
      id: answer.id, person: answer.person, current: answer.version === version, choice,
      counts: primary && sameQuestion && (question.several === true || choice.length <= 1) &&
        (!options.size || choice.length > 0) &&
        choice.every(item => item.status === 'same'),
    };
  });
}
