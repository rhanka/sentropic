import type { Locale } from '../i18n/text.ts';

const labels = {
  en: {
    write: 'Write a message…', copy: 'Copy', copied: 'Copied', failed: 'Could not copy the message.',
    edit: 'Reuse in draft', workstation: 'Answer on the workstation.', allow: 'Allow once',
    deny: 'Deny', answer: 'Answer', skip: 'Do not answer', back: 'Back to the conversation',
  },
  fr: {
    write: 'Écrire un message…', copy: 'Copier', copied: 'Copié', failed: 'Impossible de copier le message.',
    edit: 'Reprendre dans le brouillon', workstation: 'Réponds sur le poste.', allow: 'Autoriser une fois',
    deny: 'Refuser', answer: 'Répondre', skip: 'Ne pas répondre', back: 'Retour à la conversation',
  },
};

export const words = (locale: Locale) => labels[locale];
