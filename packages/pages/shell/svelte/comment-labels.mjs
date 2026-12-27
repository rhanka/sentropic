// 0.75.1 ships label packs. Check their public keys and the wording of reader
// actions at build time without rewriting the dependency's Svelte source.
import { defaultReviewLabels, REVIEW_LABELS_FR } from '../../node_modules/@sentropic/design-system-svelte/dist/review-labels.js';

const actions = {
  panelTitle: ['Comments', 'Commentaires'],
  panelAllThreads: ['All threads', 'Tous les fils'],
  resolve: ['Resolve', 'Résoudre'], reopen: ['Reopen', 'Réouvrir'],
  editComment: ['Edit comment', 'Modifier le commentaire'],
  deleteComment: ['Delete comment', 'Supprimer le commentaire'],
  cancel: ['Cancel', 'Annuler'], save: ['Save', 'Enregistrer'],
  replySubmit: ['Reply', 'Répondre'],
};

export function requireTranslated(en = defaultReviewLabels, fr = REVIEW_LABELS_FR) {
  for (const key of new Set([...Object.keys(en), ...Object.keys(actions)])) {
    if (typeof en[key] !== 'string' || !fr[key] || (actions[key] && (en[key] !== actions[key][0] || fr[key] !== actions[key][1]))) {
      throw new Error('Recheck the Pages comment label ' + key);
    }
  }
}
