const taught = {
  composer: 'textarea', send: '.send', stop: '.stop', user: '.question', assistant: '.answer',
};

export const sites = [
  { name: 'Copilot', address: 'https://copilot.cloud.microsoft/', teach: true, selectors: taught },
  { name: 'ChatGPT', address: 'https://chatgpt.com/c/synthetic',
    selectors: { composer: '#prompt-textarea', send: '[data-testid="send-button"]', stop: '[data-testid="stop-button"]',
      user: '[data-message-author-role="user"]', assistant: '[data-message-author-role="assistant"]' } },
  { name: 'Gemini', address: 'https://gemini.google.com/app/abcdef012345',
    selectors: { composer: '.ql-editor', send: '[aria-label="Send message"]', stop: '[aria-label="Stop response"]',
      user: 'user-query', assistant: 'model-response' } },
  { name: 'Claude', address: 'https://claude.ai/chat/synthetic', teach: true, selectors: taught },
  { name: 'Vibe', address: 'https://chat.mistral.ai/chat/synthetic', teach: true, selectors: taught },
];

export function fixturePage(site) {
  const controls = {
    ChatGPT: '<div id="prompt-textarea" contenteditable="true"></div><button data-testid="send-button">Send</button>'
      + '<button data-testid="stop-button" hidden>Stop</button>',
    Gemini: '<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>'
      + '<button aria-label="Send message">Send</button><button aria-label="Stop response" hidden>Stop</button>',
  };
  return `<!doctype html><meta charset="utf-8"><title>${site.name}</title>
    <style>main { max-width: 42rem; margin: 2rem } textarea, [contenteditable] { min-height: 3rem; min-width: 20rem;
    border: 1px solid } user-query, model-response { display: block; margin: 1rem 0 } [hidden] { display: none }</style>
    <main><div id="history"></div>${controls[site.name] ?? '<textarea></textarea><button class="send">Send</button><button class="stop" hidden>Stop</button>'}</main>
    <script>(${install.toString()})(${JSON.stringify(site)})</script>`;
}

function install({ name, selectors }) {
  const history = document.querySelector('#history');
  const composer = document.querySelector(selectors.composer);
  const send = document.querySelector(selectors.send);
  const stop = document.querySelector(selectors.stop);
  const messages = [];
  let stops = 0;
  let answer;
  function turn(role, text) {
    const element = document.createElement(name === 'Gemini' ? (role === 'user' ? 'user-query' : 'model-response') : 'p');
    if (name === 'ChatGPT') element.dataset.messageAuthorRole = role;
    else if (name !== 'Gemini') element.className = role === 'user' ? 'question' : 'answer';
    element.textContent = text;
    history.append(element);
    return element;
  }
  function begin(question, text = 'Réponse en cours.') {
    turn('user', question);
    answer = turn('assistant', text);
    stop.hidden = false;
  }
  function finish(text) {
    answer.replaceChildren(...text.split('\n').flatMap((line, index) =>
      index ? [document.createElement('br'), line] : [line]));
    answer.dataset.talvtTurnState = 'complete';
    stop.hidden = true;
  }
  function continueAnswer(text) {
    stop.hidden = false;
    answer.textContent = text;
  }
  send.onclick = () => {
    const text = composer.value ?? composer.innerText;
    messages.push(text);
    if ('value' in composer) composer.value = '';
    else composer.replaceChildren();
    begin(text);
  };
  stop.onclick = () => {
    stops++;
    answer.textContent = 'Réponse interrompue.';
    stop.hidden = true;
  };
  begin(`Question initiale ${name}.`);
  finish(`Réponse initiale ${name}.`);
  window.synthetic = {
    begin, finish, continueAnswer, showStop: visible => { stop.hidden = !visible; },
    state: () => ({ messages, stops, questions: [...history.querySelectorAll(selectors.user)].map(node => node.textContent),
      running: !stop.hidden }),
  };
}
