import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { answers } from '../../../remote/src/ui/chat/answers.ts';
import { turnsOf } from '../../../remote/src/ui/chat/model.ts';
import { chosenIn } from '../../../remote/src/ui/chat/questions.ts';
import { askedOf } from '../../../remote/src/ui/chat/request.ts';
import { messages, type MessageKey } from '../../../remote/src/ui/i18n/messages.ts';
import { t } from '../../../remote/src/ui/i18n/text.ts';
import { details } from '../../src/workstation/conversation/approval.js';

// Supply the page side of the shared vectors without opening an HTTP or SSE connection.
vi.mock('../../../remote/src/ui/chat/reader.ts', () => ({ sessionPath: () => '/fixture' }));
const read = (name: string) => JSON.parse(readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8'));
const examples = read('ANSWER-EXAMPLES.json');

it('marks a French non-breaking space separately from a typed escape on the phone', () => {
  const input = { command: 'echo Bonjour\u00a0! \\u00a0' };
  const card = details({ prompt: 'prompt-1', agent: null, tool: 'Bash', id: crypto.randomUUID(), input }, '/work')!.exact!;
  const asked = askedOf(card.toolName, card.target, 'file', code => code);
  expect(asked?.args).toEqual([{ name: 'command', text: [
    { text: 'echo Bonjour' }, { text: '\\u00a0', name: 'U+00A0' }, { text: '! \\u00a0' },
  ] }]);
});

it.each(read('ANSWER-EXAMPLES-PHONE-V2.json').questionForms)('the phone reads what the workstation asks and answers it with $name', ({ card: key, multiSelect, answers: chosen }) => {
  const ask = structuredClone(examples.cards[key].ask.asks[0]);
  if (multiSelect) ask.input.questions[0].multiSelect = true;
  const card = details(ask, '/work')!.exact!;
  expect(JSON.parse(card.target)).toEqual(ask.input);
  const questions = askedOf(card.toolName, card.target, 'file', code => code)!.questions!;
  expect(questions.map(({ multiSelect, options }) => [multiSelect, ...options.map(({ label }) => label)]))
    .toEqual(ask.input.questions.map(({ multiSelect, options }: any) => [multiSelect, ...options.map(({ label }: any) => label)]));
  expect(chosenIn(questions, JSON.stringify(chosen))).toEqual(chosen);
});

it.each(['cut', 'no receipt', 'lost link', 'unproved'])(
  'shows an unknown outcome in both languages and never resends the tap (%s)', async fault => {
    const { page } = examples.cards.bash;
    const [question] = turnsOf([{ type: page.event, ...page.data }])[0]!.blocks;
    if (question?.type !== 'permission' || !question.card) throw new Error('Expected an actionable card');
    const { approvalId } = question.card;
    const { request, receipt } = examples.answers[0];
    const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (fault === 'cut') throw new Error('lost the response to the POST');
      return Response.json({ approvalId, disposition: 'pending' }, { status: 202 });
    });
    const terminal = {
      snapshot: () => ({ view: 'view-1', epoch: 7 }),
      withControl: (ready: () => void) => ready(),
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const phone = answers(examples.about.sid, send, terminal as Parameters<typeof answers>[2],
      () => ({ requests: [question], revision: 3 }), () => {});
    const expectMessage = (key: MessageKey) => {
      const { said } = phone.of(question)!;
      expect(said).toEqual([key]);
      for (const lang of ['en', 'fr'] as const) {
        const text = t({ documentElement: { lang } } as Document, said, { agent: 'Claude' });
        expect(text).toBe(messages[key][lang].replaceAll('{agent}', 'Claude'));
      }
    };
    try {
      phone.choose(question, 'allow-once');
      phone.choose(question, 'deny');
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual(request.body);
      await vi.advanceTimersByTimeAsync(0);
      if (fault !== 'cut') expectMessage('chat.answer.sent');
      if (fault === 'no receipt') await vi.advanceTimersByTimeAsync(examples.limits.siteWaitMs);
      if (fault === 'lost link') phone.reconcile(examples.unconfirmed.lostLink.bootstrap);
      if (fault === 'unproved') phone.reconcile(examples.unconfirmed.workstation.page.data.data);
      phone.reconcile({ ...receipt.bootstrap, approvalId: 'another-card' });
      expect(phone.of(question)).toMatchObject({ open: false, lost: true, value: 'allow-once' });
      expectMessage('chat.answer.uncertain');
      phone.choose(question, 'allow-once');
      expect(send).toHaveBeenCalledOnce();
      phone.reconcile(receipt.bootstrap);
      expectMessage('chat.answer.applied');
    } finally {
      phone.dispose();
      vi.useRealTimers();
    }
  });
