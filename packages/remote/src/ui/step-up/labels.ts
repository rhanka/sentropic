export const stepUpPages = {
  fr: {
    blank: { title: 'Confirmation passkey', status: 'Préparation de la confirmation…' },
    done: { title: 'Confirmation terminée', status: 'Ta confirmation passkey est enregistrée. Cette fenêtre va se fermer.' },
    noOpener: 'Cette fenêtre ne peut pas démarrer une confirmation passkey seule. Reviens à l’onglet Remote et clique sur la prise de contrôle.',
    unexpectedInput: 'Cette page n’accepte aucun paramètre. Reviens à l’onglet Remote et clique sur la prise de contrôle.',
    expired: 'Le délai de confirmation est dépassé. Ferme cette fenêtre et réessaie depuis l’onglet Remote.',
  },
  en: {
    blank: { title: 'Passkey confirmation', status: 'Preparing confirmation…' },
    done: { title: 'Confirmation complete', status: 'Your passkey confirmation was recorded. This window will close.' },
    noOpener: 'This window cannot start a passkey confirmation on its own. Return to the Remote tab and select Take control.',
    unexpectedInput: 'This page accepts no parameters. Return to the Remote tab and select Take control.',
    expired: 'Confirmation timed out. Close this window and try again from the Remote tab.',
  },
} as const;
