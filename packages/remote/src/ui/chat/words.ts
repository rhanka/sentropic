import type { Locale } from '../i18n/text.ts';

const labels = {
  en: {
    lastModel: 'Model of the last answer',
    model: 'Model', effort: 'Effort', unknownSetting: 'Unknown',
    applied: 'Setting applied.', next: 'Applies to the next message.', declined: 'Change refused.',
    unconfirmed: 'Setting unknown. Check your workstation.',
    write: 'Write a message…', copy: 'Copy', copied: 'Copied', failed: 'Could not copy the message.',
    edit: 'Reuse in draft', allow: 'Allow once',
    deny: 'Deny', answer: 'Answer', skip: 'Do not answer', unavailable: 'This request is read-only here.',
    unknown: 'Request', alternative: 'Or write your answer',
  },
  fr: {
    lastModel: 'Modèle de la dernière réponse',
    model: 'Modèle', effort: 'Effort', unknownSetting: 'Inconnu',
    applied: 'Réglage appliqué.', next: 'Au prochain message.', declined: 'Modification refusée.',
    unconfirmed: 'Réglage inconnu. Vérifie sur ton poste.',
    write: 'Écrire un message…', copy: 'Copier', copied: 'Copié', failed: 'Impossible de copier le message.',
    edit: 'Reprendre dans le brouillon', allow: 'Autoriser une fois',
    deny: 'Refuser', answer: 'Répondre', skip: 'Ne pas répondre', unavailable: 'Cette demande est en lecture seule ici.',
    unknown: 'Demande', alternative: 'Ou écris ta réponse',
  },
};

export const words = (locale: Locale) => labels[locale];
