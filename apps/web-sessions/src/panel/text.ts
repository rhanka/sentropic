const messages = {
  en: {
    strip: { session: 'Sessions IA is following this conversation', stop: 'Stop' },
    off: 'No site turned on', on: 'Site turned on', enable: 'Turn on this site', disable: 'Turn off',
    open: 'Open a supported site, then click the extension icon.', denied: 'The browser did not grant access.',
    unavailable: 'The site is unavailable. Open its tab and start again.', start: 'Save the page structure',
    answering: 'Capture answering', finished: 'Capture finished',
    prompt: 'Ask for a numbered list of 40 animals. Capture the page while it is answering.',
    wait: 'Capture once the answer is complete.', preview: 'Page structure preview',
    reviewed: 'I reviewed the preview', save: 'Save JSON',
  },
  fr: {
    strip: { session: 'Sessions IA suit cette conversation', stop: 'Arrêter' },
    off: 'Aucun site activé', on: 'Site activé', enable: 'Activer ce site', disable: 'Désactiver',
    open: 'Ouvrez un site pris en charge, puis cliquez sur l’icône de l’extension.', denied: 'Le navigateur n’a pas accordé l’accès.',
    unavailable: 'Le site est inaccessible. Ouvrez son onglet et recommencez.', start: 'Enregistrer la structure de la page',
    answering: 'Capturer pendant la réponse', finished: 'Capturer après la réponse',
    prompt: 'Demandez une liste numérotée de 40 animaux. Capturez la page pendant la réponse.',
    wait: 'Faites la dernière capture une fois la réponse terminée.', preview: 'Aperçu de la structure de la page',
    reviewed: 'J’ai lu l’aperçu', save: 'Enregistrer le JSON',
  },
};

export const text = messages[navigator.language.startsWith('fr') ? 'fr' : 'en'];
