import { blockFields, readBlock, writeBlock } from './document-json.js';
import type { DocumentQuestion } from './types.js';
import { anchor, fail, fields, list, once, stableId, string } from './validation.js';

const format = 'document-questions/1';
const size = 256 * 1024;

function validate(value: unknown): DocumentQuestion[] {
  const questions = list(value, 'questions', 0, 500, 'too-many');
  const seen = new Set<string>();
  for (const [index, entry] of questions.entries()) {
    const path = 'questions[' + index + ']';
    const question = fields(entry, path, ['id', 'passage', 'label', 'text', 'detail', 'options', 'several', 'recommended']);
    once(seen, stableId(question.id, path + '.id').toLowerCase(), path + '.id');
    string(question.label, path + '.label', 200, true);
    string(question.text, path + '.text', 200);
    if ('passage' in question) anchor(question.passage, path + '.passage');
    if ('detail' in question) string(question.detail, path + '.detail', 2000);
    if ('several' in question && (question.several !== true || !('options' in question))) fail(path + '.several');
    const ids = new Set<string>();
    if ('options' in question) {
      const options = list(question.options, path + '.options', 2, 12);
      for (const [i, item] of options.entries()) {
        const at = path + '.options[' + i + ']';
        const option = fields(item, at, ['id', 'label', 'consequence']);
        once(ids, stableId(option.id, at + '.id').toLowerCase(), at + '.id');
        string(option.label, at + '.label', 300, true);
        if ('consequence' in option) string(option.consequence, at + '.consequence', 2000);
      }
    }
    if ('recommended' in question && !ids.has(stableId(question.recommended, path + '.recommended').toLowerCase()))
      fail(path + '.recommended');
  }
  return questions as DocumentQuestion[];
}

export function readQuestions(block: string): DocumentQuestion[] {
  const questions = validate(blockFields(readBlock(block, size), format, ['questions']).questions);
  writeBlock({ format, questions }, size);
  return questions;
}

export function writeQuestions(questions: DocumentQuestion[]): string {
  return writeBlock({ format, questions: validate(questions) }, size);
}
