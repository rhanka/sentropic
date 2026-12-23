// Texts of the passkey steps, in both languages. `satisfies` refuses a key without one of them.
export const messages = {
  'recover.done': { en: 'Unlocked. Taking control needs its own passkey confirmation.', fr: 'Verrou levé. La prise de contrôle demande sa propre confirmation passkey.' },
  'recover.doneOne': { en: 'One lock lifted. Another one remains.', fr: 'Un verrou levé. Il en reste un autre.' },
  'recover.restart': { en: 'Start again', fr: 'Recommencer' },
  'recover.connection-lost': { en: 'Not unlocked: the connection changed during the confirmation. Start again.', fr: 'Pas de déverrouillage : la connexion a changé pendant la confirmation. Recommence.' },
  'recover.refused-state-changed': { en: 'Not unlocked: the state changed during the check. Start again.', fr: 'Pas de déverrouillage : l’état a changé pendant la vérification. Recommence.' },
  'recover.key-rotation-required': { en: 'Not unlocked: the workstation key is revoked. Renew the key pair first.', fr: 'Pas de déverrouillage : la clé du poste est révoquée. Renouvelle d’abord la paire de clés.' },
  'recover.recovery-unavailable': { en: 'Not unlocked: database or audit unreachable. Try again.', fr: 'Pas de déverrouillage : base de données ou audit injoignable. Réessaie.' },
  'recover.generic': { en: 'Unlocking failed. Try again.', fr: 'Échec du déverrouillage. Réessaie.' },
  'recover.barrier': { en: 'No recovery until the previous broker is excluded.', fr: 'Récupération indisponible tant que le broker précédent n’est pas exclu.' },

  'stepUp.connection-lost': { en: 'The connection changed during the confirmation. Take control again.', fr: 'La connexion a changé pendant la confirmation. Reprends le contrôle.' },
  'stepUp.name': { en: 'Passkey confirmation', fr: 'Confirmation passkey' },
  'stepUp.continue': { en: 'Continue', fr: 'Continuer' },
  'stepUp.cancel': { en: 'Cancel', fr: 'Annuler' },
  'stepUp.step-up-required': { en: 'Confirm with your passkey to take control', fr: 'Confirme avec ta passkey pour prendre le contrôle' },
  'stepUp.step-up-expired': { en: 'Your confirmation expired. Confirm with your passkey to take control', fr: 'Ta confirmation a expiré. Confirme avec ta passkey pour prendre le contrôle' },
  'stepUp.step-up-target-mismatch': { en: 'This confirmation does not match this connection. Reload the page and try again.', fr: 'Cette confirmation ne correspond pas à cette connexion. Recharge la page et réessaie.' },
  'stepUp.step-up-already-consumed': { en: 'This confirmation was already used. Confirm again.', fr: 'Cette confirmation a déjà servi. Confirme à nouveau.' },
  'stepUp.acquire-challenge-expired': { en: 'Confirmation timed out. Start again.', fr: 'Délai de confirmation dépassé. Recommence.' },
  'stepUp.inProgress': { en: 'Confirm with your passkey in the open window…', fr: 'Confirme avec ta passkey dans la fenêtre ouverte…' },
  'stepUp.pending': { en: 'Checking your passkey…', fr: 'Vérification de ta clé…' },
  // The popup reads as closed: by the person, or cut from this page by the provider.
  'stepUp.detached': { en: 'Checking your passkey… Closed the window? Start again.', fr: 'Vérification de ta clé… Fenêtre fermée ? Recommence.' },
  'stepUp.popupClosed': { en: 'The confirmation window was closed too early. Try again.', fr: 'Fenêtre de confirmation fermée trop tôt. Réessaie.' },
  'stepUp.popupBlocked': { en: 'The browser blocked the confirmation window. Allow pop-ups, then select Continue.', fr: 'Le navigateur a bloqué la fenêtre de confirmation. Autorise les popups, puis choisis Continuer.' },
  'stepUp.timeout': { en: 'Passkey confirmation timed out. Start again.', fr: 'La confirmation passkey a expiré. Recommence.' },
  'stepUp.handoffFailed': { en: 'The confirmation window did not answer. Close it, then select Continue.', fr: 'La fenêtre de confirmation n’a pas répondu. Ferme-la, puis choisis Continuer.' },
  'stepUp.ticketExpired': { en: 'The confirmation pass expired. Start again.', fr: 'Le laissez-passer de confirmation a expiré. Recommence.' },
  'stepUp.channelError': { en: 'Passkey confirmation failed or was cancelled. Try again.', fr: 'Confirmation passkey échouée ou annulée. Réessaie.' },
  'stepUp.unavailable': { en: 'Passkey confirmation is unavailable in this browser.', fr: 'Confirmation passkey indisponible dans ce navigateur.' },
  'stepUp.noChallenge': { en: 'Nothing to confirm on this connection. Start again.', fr: 'Rien à confirmer sur cette connexion. Recommence.' },
  'stepUp.restricted': { en: 'Restricted connection: passkey confirmations only.', fr: 'Connexion restreinte : confirmations passkey uniquement.' },
} as const satisfies Record<string, { readonly en: string; readonly fr: string }>;

export type MessageKey = keyof typeof messages;
