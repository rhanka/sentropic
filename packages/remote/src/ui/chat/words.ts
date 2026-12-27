import type { Locale } from '../i18n/text.ts';

const labels = {
  en: {
    model: 'Model', effort: 'Effort', unknownSetting: 'Unknown',
    applied: 'Setting applied.', next: 'Applies to the next message.', declined: 'Change refused.',
    unconfirmed: 'Setting unknown. Check your workstation.',
    write: 'Write a message…', copy: 'Copy', copied: 'Copied', failed: 'Could not copy the message.',
    edit: 'Reuse in draft', allow: 'Allow once',
    deny: 'Deny', answer: 'Answer', skip: 'Do not answer', unavailable: 'This request is read-only here.',
    delivered: 'Answer delivered to the workstation.', unknown: 'Request', alternative: 'Or write your answer',
    refused: 'Answer declined. Check the session on your workstation.',
    uncertain: 'Outcome unknown. Check this session on your workstation.',
  },
  fr: {
    model: 'Modèle', effort: 'Effort', unknownSetting: 'Inconnu',
    applied: 'Réglage appliqué.', next: 'Au prochain message.', declined: 'Modification refusée.',
    unconfirmed: 'Réglage inconnu. Vérifie sur ton poste.',
    write: 'Écrire un message…', copy: 'Copier', copied: 'Copié', failed: 'Impossible de copier le message.',
    edit: 'Reprendre dans le brouillon', allow: 'Autoriser une fois',
    deny: 'Refuser', answer: 'Répondre', skip: 'Ne pas répondre', unavailable: 'Cette demande est en lecture seule ici.',
    delivered: 'Réponse transmise au poste.', unknown: 'Demande', alternative: 'Ou écris ta réponse',
    refused: 'Réponse refusée. Vérifie la session sur ton poste.',
    uncertain: 'Résultat inconnu. Vérifie cette session sur ton poste.',
  },
};

export const words = (locale: Locale) => labels[locale];
