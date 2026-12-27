import { make, spell } from '../ds/drawn.ts';
import { MAX_ANSWER_WORDS_LENGTH, MAX_CHECKED_OPTIONS, validAnswerWords } from './request.ts';
import type { QuestionAnswer, QuestionGroup } from './request.ts';

export interface QuestionFormLabels {
  readonly other: string;
  readonly words: string;
  readonly submit: string;
}

/** The controls keep their draft while the card updates around them. */
export function questionForm(doc: Document, groups: readonly QuestionGroup[], labels: QuestionFormLabels,
  send: (answers: readonly QuestionAnswer[]) => void, initial?: readonly QuestionAnswer[]) {
  const node = make(doc, 'form');
  const submit = make(doc, 'button', 'st-button st-button--sm st-button--primary');
  submit.type = 'submit';
  submit.textContent = labels.submit;
  let enabled = false;

  const fields = groups.map((group, at) => {
    const field = make(doc, 'fieldset');
    const legend = make(doc, 'legend');
    const header = make(doc, 'strong');
    const question = make(doc, 'span');
    spell(header, group.header);
    spell(question, group.question);
    legend.append(header, ' ', question);
    field.append(legend);

    function choice() {
      const row = make(doc, 'div');
      const label = make(doc, 'label');
      const input = make(doc, 'input');
      input.type = group.multiSelect ? 'checkbox' : 'radio';
      input.name = 'group-' + at;
      label.append(input);
      row.append(label);
      field.append(row);
      return { row, label, input };
    }

    const options = group.options.map((option) => {
      const { row, label, input } = choice();
      const name = make(doc, 'span');
      spell(name, option.label);
      label.append(' ', name);
      if (option.description) {
        const description = make(doc, 'span');
        spell(description, option.description);
        row.append(' ', description);
      }
      input.addEventListener('change', () => {
        if (input.checked && other) other.input.checked = false;
        update();
      });
      return input;
    });
    const other = group.freeText ? choice() : undefined;
    const words = make(doc, 'textarea');
    const draft = initial?.[at];
    for (const index of draft?.options ?? []) if (options[index]) options[index].checked = true;
    words.maxLength = MAX_ANSWER_WORDS_LENGTH;
    words.rows = 2;
    if (other) {
      if (draft?.words !== undefined) {
        other.input.checked = true;
        words.value = draft.words;
      }
      other.label.append(' ', labels.other);
      const label = make(doc, 'label');
      label.append(labels.words, ' ', words);
      other.row.append(label);
      other.input.addEventListener('change', () => {
        if (other.input.checked) for (const option of options) option.checked = false;
        update();
        if (other.input.checked) words.focus();
      });
      words.addEventListener('input', update);
    }
    node.append(field);
    const checked = () => options.flatMap((option, index) => option.checked ? [index] : []);
    return {
      update() {
        field.disabled = !enabled;
        words.disabled = !other?.input.checked;
        const full = group.multiSelect && checked().length >= MAX_CHECKED_OPTIONS;
        for (const option of options) option.disabled = full && !option.checked;
      },
      answer(): QuestionAnswer | undefined {
        if (other?.input.checked) return validAnswerWords(words.value) ? { options: [], words: words.value } : undefined;
        const selected = checked();
        return selected.length ? { options: selected } : undefined;
      },
    };
  });
  node.append(submit);

  function update() {
    for (const field of fields) field.update();
    submit.disabled = !enabled || fields.some(field => !field.answer());
  }
  node.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled) return;
    const answers = fields.map(field => field.answer());
    if (answers.every(answer => answer !== undefined)) send(answers);
  });
  return {
    node,
    enable(value: boolean) { enabled = value; update(); },
  };
}
