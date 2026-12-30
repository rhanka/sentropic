export const publicAccessCopy = {
  openTitle: ['Rendre publique ?', 'Make public?'],
  open: ['Rendre publique', 'Make public'],
  close: ['Rendre privée', 'Make private'],
  confirm: ['Valider', 'Confirm'],
  cancel: ['Annuler', 'Cancel'],
  dismiss: ['Fermer', 'Close'],
  refused: ['Page refusée', 'Page refused'],
  suspended: ['Publication suspendue', 'Publishing suspended'],
  previous: ['L’ancienne version reste visible.', 'The previous version stays visible.'],
  administrator: ['Contacte un administrateur.', 'Contact an administrator.'],
  retry: ['Réessayer', 'Try again'],
  refresh: ['Actualiser', 'Refresh'],
  sessionExpired: ['Ta session a expiré. Reconnecte-toi.', 'Your session has expired. Sign in again.'],
} as const;

export const openingNotes = [
  ['Tout le monde pourra lire et copier cette page.', 'Anyone can read and copy this page.'],
  ['Chaque nouvelle version vérifiée sera publique.', 'Each checked version will be public.'],
] as const;

export const publicReasonLabels = {
  password_field: ['Champ de mot de passe', 'Password field'],
  card_field: ['Champ de carte bancaire', 'Card number field'],
  program_link: ['Programme ou commande à lancer', 'Program or command to run'],
  leaves_page: ['Redirection automatique vers un site', 'Automatic redirect to another site'],
  hidden_code: ['Code caché', 'Hidden code'],
  secret: ['Clé secrète', 'Secret key'],
  too_large: ['Page trop volumineuse', 'Page too large'],
  collects: ['Données sensibles envoyées ailleurs', 'Sensitive data sent elsewhere'],
  administrator: ['Refus par un administrateur', 'Refused by an administrator'],
  not_checked: ['Vérification impossible', 'Unable to check'],
  markup_limit: ['Balisage trop volumineux', 'Markup too large'],
} as const;

type Say = (fr: string, en: string) => string;

export function publicRetryNote(say: Say, seconds: number) {
  const wait = seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.ceil(seconds / 60)} min`
    : seconds < 86400 ? `${Math.ceil(seconds / 3600)} h` : say(`${Math.ceil(seconds / 86400)} j`, `${Math.ceil(seconds / 86400)} d`);
  return say(`Réessaie dans ${wait}.`, `Try again in ${wait}.`);
}

export function publicLimitNote(say: Say, maximum?: number) {
  return maximum === undefined
    ? say('Tu as atteint la limite de pages publiques.', 'You’ve reached the public page limit.')
    : say(`Tu as atteint la limite de ${maximum} pages publiques.`, `You’ve reached the limit of ${maximum} public pages.`);
}
