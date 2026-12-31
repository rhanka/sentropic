import type { Locale } from '../i18n/text.ts';

const labels = {
  en: {
    lastModel: 'Model of the last answer',
    model: 'Model', effort: 'Effort',
    applied: 'Setting applied.', next: 'Applies to the next message.', declined: 'Change refused.',
    unconfirmed: 'Setting unknown. Check your workstation.',
    write: 'Write a message…', copy: 'Copy', copied: 'Copied', failed: 'Could not copy the message.',
    edit: 'Reuse in draft', allow: 'Allow once',
    deny: 'Deny',
    unknown: 'Request', alternative: 'Or write your answer', several: 'You can choose several.',
    each: '{header}: choose from the list or write your answer, not both.',
    read: 'Read aloud', stopReading: 'Stop reading', noVoice: 'No voice for this language on this device.',
    handsFree: 'Read new answers aloud', handsFreeOn: 'I will read the new answers.', asks: 'The agent is waiting for you.',
  },
  fr: {
    lastModel: 'Modèle de la dernière réponse',
    model: 'Modèle', effort: 'Effort',
    applied: 'Réglage appliqué.', next: 'Au prochain message.', declined: 'Modification refusée.',
    unconfirmed: 'Réglage inconnu. Vérifie sur ton poste.',
    write: 'Écrire un message…', copy: 'Copier', copied: 'Copié', failed: 'Impossible de copier le message.',
    edit: 'Reprendre dans le brouillon', allow: 'Autoriser une fois',
    deny: 'Refuser',
    unknown: 'Demande', alternative: 'Ou écris ta réponse', several: 'Plusieurs choix possibles.',
    each: '{header} : choisis dans la liste ou écris ta réponse, pas les deux.',
    read: 'Lire à voix haute', stopReading: 'Arrêter la lecture', noVoice: 'Pas de voix pour cette langue sur cet appareil.',
    handsFree: 'Lire les nouvelles réponses à voix haute', handsFreeOn: 'Je te lirai les nouvelles réponses.', asks: 'L’agent attend ta réponse.',
  },
};

export const words = (locale: Locale) => labels[locale];
