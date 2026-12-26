import { messages } from '../i18n/messages.ts';
import type { Locale } from '../i18n/text.ts';

const texts = (lang: Locale) => ({
  blank: { title: messages['stepUp.blank.title'][lang], status: messages['stepUp.blank.status'][lang] },
  done: { title: messages['stepUp.done.title'][lang], status: messages['stepUp.done.status'][lang] },
});

/** What the server writes in the two windows of the step, before any script runs. */
export const stepUpPages = { fr: texts('fr'), en: texts('en') } as const;
