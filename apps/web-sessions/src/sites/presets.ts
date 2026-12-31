import { matchesRecipePath, type Recipe } from './recipe.js';

const chatgpt: Recipe = {
  v: 1, provider: 'chatgpt-web', revision: 1, path: '/c/<id>', quietMs: 20_000, maxChars: 200_000,
  selectors: {
    composer: '#prompt-textarea,.ProseMirror[contenteditable="true"]',
    send: '[data-testid="send-button"],#composer-submit-button,button[aria-label="Send"],button[aria-label="Send prompt"],button[aria-label^="Envoyer"]',
    stop: '[data-testid="stop-button"],button[aria-label^="Stop"],button[aria-label^="Arrêter"]',
    user: '[data-message-author-role="user"],[data-user-message-bubble="true"]:not([data-message-author-role="user"] *)',
    assistant: '[data-message-author-role="assistant"],[data-chatgpt-assistant-response]:not([data-message-author-role="assistant"] *)',
    final: ':is([data-final-response],[data-chatgpt-assistant-response],[data-message-author-role="assistant"]):is([data-talvt-turn-state="complete"],[data-talvt-turn-state="complete"] *)',
    notice: 'button,[role="alert"]',
  },
  labels: { signin: ['Log in', 'Se connecter', 'Sign up', 'S’inscrire'] },
};

const gemini: Recipe = {
  v: 1, provider: 'gemini-web', revision: 1, path: '/app/<id>', quietMs: 45_000, maxChars: 30_000,
  selectors: {
    composer: 'rich-textarea .ql-editor,rich-textarea [contenteditable="true"],[contenteditable="true"][aria-label*="prompt" i],[contenteditable="true"][aria-label*="requête" i],[contenteditable="true"][aria-label*="Gemini" i]',
    send: 'button:is([aria-label="Send message" i],[aria-label="Envoyer le message" i],[aria-label="Envoyer un message" i],[aria-label="Envoyer" i],[aria-label="Send" i])',
    stop: 'button:is([aria-label^="Stop" i],[aria-label^="Arrêter la réponse" i])',
    user: 'user-query,[data-test-id="user-query"]:not(user-query *)',
    assistant: 'model-response,[data-test-id="model-response"]:not(model-response *)',
    notice: 'button,mat-snack-bar-container,simple-snack-bar,[role="alert"],[role="status"],[class*=limit],[class*=quota],[class*=upsell],[class*=error-message]',
  },
  labels: { signin: ['Sign in', 'Se connecter', 'Connexion'], limit: ['usage limit', 'quota', 'too many requests',
    'try again later', 'try again tomorrow', 'limite d’utilisation atteinte', "limite d'utilisation atteinte", 'limite atteinte'] },
};

export function presetRecipe(provider: Recipe['provider'], pathname: string): Recipe | undefined {
  if (provider === 'chatgpt-web' && matchesRecipePath(chatgpt, pathname) && !pathname.startsWith('/c/local-')) return chatgpt;
  if (provider !== 'gemini-web' || !/^\/(?:u\/\d+\/)?app\/[0-9a-f]{8,}$/.test(pathname)) return;
  return pathname.startsWith('/u/') ? { ...gemini, path: '/u/<n>/app/<id>' } : gemini;
}

export function teachingPath(provider: Recipe['provider'], pathname: string) {
  if (provider === 'copilot-web') return '/';
  if (provider === 'claude-web' || provider === 'vibe-web') {
    const path = '/chat/<id>';
    return matchesRecipePath({ path }, pathname) ? path : undefined;
  }
  return presetRecipe(provider, pathname)?.path;
}
