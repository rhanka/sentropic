import type { ChatQuestionAnswer, ChatQuestionField } from '@sentropic/pane-design-system-svelte';
import type { ChatChoice, ChatText } from '../ds/contract.ts';

export type Question = {
  header: ChatText;
  question: ChatText;
  options: readonly ChatChoice[];
  multiSelect: boolean;
  freeText: boolean;
};

export type Selection = { options: number[]; words?: string };
type Limits = { selections: number; characters: number };

export function readable(value?: ChatText) {
  const literal = (s: string) => s.replaceAll('⟦', '⟦⟦');
  if (!value || typeof value === 'string') return literal(value ?? '');
  return value.map(piece => piece.name ? '⟦' + piece.name + '⟧' : literal(piece.text)).join('');
}

export function questionFields(groups: readonly Question[], limits: Limits, alternative: string, several?: string): ChatQuestionField[] {
  return groups.flatMap(({ header, question, options, multiSelect, freeText }, index) => {
    // With a text alternative a checkbox can be unchecked again, unlike a radio.
    const checkboxes = multiSelect || freeText;
    const fields: ChatQuestionField[] = [{
      fieldId: 'choice-' + index, type: checkboxes ? 'multiple-choice' : 'single-choice',
      header: readable(header), prompt: readable(question), required: !freeText, description: multiSelect ? several : undefined,
      ...(checkboxes ? { maxSelected: multiSelect ? limits.selections : 1 } : {}),
      options: options.map((option, at) => ({
        optionId: String(at), label: readable(option.label), description: readable(option.description),
      })),
    }];
    if (freeText) fields.push({
      fieldId: 'words-' + index, type: 'text', prompt: alternative, maxLength: limits.characters, multiline: true,
    });
    return fields;
  });
}

// Only a complete ordered answer can leave the form. The DS leaves optional
// entries out of the list, so pair each by its field id, never by response order.
export function selections(groups: readonly Question[], entries: readonly ChatQuestionAnswer[], limits: Limits) {
  if (!groups.length || groups.length > 4 || entries.length !== groups.length) return;
  const result: Selection[] = [];
  for (const [index, group] of groups.entries()) {
    const entry = entries.find(answer => answer.fieldId === 'choice-' + index || answer.fieldId === 'words-' + index);
    if (!entry) return;
    if (entry.type === 'text') {
      if (!group.freeText || entry.fieldId !== 'words-' + index || !entry.text.trim() ||
          Array.from(entry.text).length > limits.characters) return;
      result.push({ options: [], words: entry.text });
    } else {
      const ids = new Set(entry.optionIds);
      if (entry.fieldId !== 'choice-' + index || ids.size !== entry.optionIds.length || !ids.size ||
          ids.size > (group.multiSelect ? limits.selections : 1)) return;
      const options = group.options.flatMap((_, at) => ids.has(String(at)) ? [at] : []);
      if (options.length !== ids.size) return;
      result.push({ options });
    }
  }
  return result;
}

/** The questions that lack an answer of their own: nothing is chosen nor written, or both are. */
export const unanswered = (groups: readonly Question[], entries: readonly ChatQuestionAnswer[]) => groups.filter((_, at) =>
  entries.filter(({ fieldId }) => fieldId === 'choice-' + at || fieldId === 'words-' + at).length !== 1);

/** The answers that a card sends, one for each question. Whatever the card does not offer is no answer. */
export function chosenIn(groups: readonly Question[], value: string): Selection[] | undefined {
  try {
    const chosen: Selection[] = JSON.parse(value);
    return chosen.length === groups.length && groups.every((group, at) => {
      const { options, words } = chosen[at];
      if (words !== undefined) return group.freeText && !options.length && words.trim() !== '';
      return options.length > 0 && (group.multiSelect || options.length === 1) && new Set(options).size === options.length &&
        options.every(place => Number.isInteger(place) && group.options[place] !== undefined);
    }) ? chosen : undefined;
  } catch { return undefined; }
}

/** What was answered, under the text of each question. */
export const receiptOf = (chosen: readonly Selection[]) => chosen.map(({ options, words }, at): ChatQuestionAnswer => words === undefined
  ? { fieldId: 'choice-' + at, type: 'selection', optionIds: options.map(String) } : { fieldId: 'choice-' + at, type: 'text', text: words });
