import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { answers } from '../../../remote/src/ui/chat/answers.ts';
import { turnsOf } from '../../../remote/src/ui/chat/model.ts';
import { t } from '../../../remote/src/ui/i18n/text.ts';

// Supply the page side of the shared vectors without opening an HTTP or SSE connection.
vi.mock('../../../remote/src/ui/chat/reader.ts', () => ({ sessionPath: () => '/fixture' }));
const examples = JSON.parse(readFileSync(new URL('../fixtures/ANSWER-EXAMPLES.json', import.meta.url), 'utf8'));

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
    try {
      phone.choose(question, 'allow-once');
      phone.choose(question, 'deny');
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual(request.body);
      await vi.advanceTimersByTimeAsync(0);
      if (fault !== 'cut') expect(phone.of(question)?.said).toEqual(['chat.answer.sent']);
      if (fault === 'no receipt') await vi.advanceTimersByTimeAsync(examples.limits.siteWaitMs);
      if (fault === 'lost link') phone.reconcile(examples.unconfirmed.lostLink.bootstrap);
      if (fault === 'unproved') phone.reconcile(examples.unconfirmed.workstation.page.data.data);
      phone.reconcile({ ...receipt.bootstrap, approvalId: 'another-card' });
      const shown = phone.of(question)!;
      expect(shown).toMatchObject({ open: false, lost: true, value: 'allow-once' });
      const text = (lang: string) => t({ documentElement: { lang } } as Document, shown.said);
      expect(text('en')).toBe('Delivery unknown. Check the terminal before continuing.');
      expect(text('fr')).toBe('Résultat inconnu. Vérifie le terminal avant de continuer.');
      phone.choose(question, 'allow-once');
      expect(send).toHaveBeenCalledOnce();
      phone.reconcile(receipt.bootstrap);
      expect(phone.of(question)?.said).toEqual(['chat.answer.applied']);
    } finally {
      phone.dispose();
      vi.useRealTimers();
    }
  });
