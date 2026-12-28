// The adapter must speak the installed pane's protocol without browser aliases.
import type { ChatQuestionAnswer, ChatQuestionField } from '@sentropic/pane-design-system-svelte';
import { questionFields, selections, type Question } from '../../src/ui/chat/questions.ts';

declare const questions: readonly Question[];
declare const answers: readonly ChatQuestionAnswer[];
const limits = { selections: 1, characters: 40 };

questionFields(questions, limits, 'Other') satisfies ChatQuestionField[];
selections(questions, answers, limits);

// @ts-expect-error A selection carries option ids, never a free-text reply.
selections(questions, [{ fieldId: 'choice-0', type: 'selection', text: 'one' }], limits);
