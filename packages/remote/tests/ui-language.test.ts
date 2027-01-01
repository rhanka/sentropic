import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { words } from '../src/ui/chat/words.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { chosenLocale, preferredLocale, rememberLocale } from '../src/ui/i18n/text.ts';
import { bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import { browserFixture, button, opened, snapshotEnd, snapshotPart, speak, work } from './fixtures/ui/browser.ts';
import { foreignTexts } from './fixtures/ui/language.ts';

const entries = Object.entries(messages);
const texts = (lang: 'en' | 'fr') => new Set<string>(entries.map(([, message]) => message[lang]));

test('every message has both languages, with the same values', () => {
  for (const [key, message] of entries) {
    const values = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const lang of ['en', 'fr'] as const) assert.ok(message[lang]?.trim(), `${key} has no ${lang}`);
    assert.deepEqual(values(message.fr), values(message.en), key);
  }
});

test('the restart guide uses neutral wording in both languages', () => {
  for (const text of Object.values(messages['empty.lines'])) assert.doesNotMatch(text, /terminal/i);
});

test('enrolment refers to the workstation in both languages', () => {
  for (const [key, text] of entries) {
    if (key.startsWith('enrol.')) assert.doesNotMatch(text.fr + ' ' + text.en, /terminal|\bh2a\b/i, key);
  }
});

test('what a long opening says in French leaves no sign alone at the start of a line', () => {
  for (const key of ['terminal.past', 'terminal.pastSeen'] as const) assert.doesNotMatch(messages[key].fr, / [:;?!%»]/, key);
});

test('what is away is never said to come back: nothing tells the page that it will', () => {
  for (const [key, { en, fr }] of entries.filter(([key]) => /^(workstation|empty|sessions)\.|^terminal\.keys\.wait$/.test(key) && key !== 'empty.resuming')) {
    assert.doesNotMatch(en, /by itself|(will|to) (be|come) back|until/, key);
    assert.doesNotMatch(fr, /tout seul|revient|reviendra|va revenir|jusqu/, key);
  }
});

test('after a restart the page tells two things to do, in order: start Remote again there, then share the sessions', () => {
  assert.match(messages['empty.shareAgain'].fr, /^Une fois le poste revenu, partage de nouveau chaque session.* Ouvre-la ensuite ici\.$/);
  assert.match(messages['empty.shareAgain'].en, /^Once the workstation is back, share each session again.* Then open it here\.$/);
  assert.match(messages['sessions.none'].fr, /Après un redémarrage, il faut les partager de nouveau sur le poste\.$/);
});

test('no message asks for a new key: after a revocation, only a new installation opens the site again', () => {
  for (const [key, message] of entries) {
    assert.doesNotMatch(message.en, /\b(new|renew|replace)\b[^.]*\bkeys?\b|key pair/i, key);
    assert.doesNotMatch(message.fr, /(nouvelle|renouvel\p{L}*|remplace\p{L}*)[^.]* clés?(?!\p{L})|paire de clés/iu, key);
  }
  assert.ok(messages['recover.key-rotation-required'].fr.endsWith('Le site restera fermé jusqu’à une nouvelle installation.'));
});

test('no message uses an internal word or a setting name', () => {
  for (const [key, message] of entries) {
    // SESSION_NAME is the place to fill in the command, not a setting.
    assert.doesNotMatch(`${message.en} ${message.fr}`.replaceAll('SESSION_NAME', ''), /broker|\bSecret\b|[Gg][eé]n[eé]ration|[A-Z]_[A-Z]/, key);
  }
});

const uiRoot = new URL('../src/ui/', import.meta.url);
const textSinks = new Set(['textContent', 'innerText', 'placeholder', 'title', 'label', 'text', 'alt', 'ariaLabel']);
// Not a text to translate: the names of the product, and two symbols of the keyboard.
const names = new Set(['Sentropic', 'Remote', ' — Sentropic Remote', 'Tab', 'Ctrl-C']);

// The words written in the code that reach the screen or a screen reader.
function writtenTexts(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found = new Map<number, string>();
  const report = (node: ts.LiteralLikeNode) =>
    found.set(node.pos, `${path}:${file.getLineAndCharacterOfPosition(node.pos).line + 1} ${node.text}`);
  // A name that reaches the screen is read where it is declared.
  const declared = new Map<string, ts.Expression[]>();
  const declare = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declared.set(node.name.text, [...declared.get(node.name.text) ?? [], node.initializer]);
    }
    ts.forEachChild(node, declare);
  };
  declare(file);
  // A key of the catalogue is not a text: calls, indexes and properties are not followed.
  const literals = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) return;
    if (ts.isIdentifier(node)) {
      const values = declared.get(node.text) ?? [];
      declared.delete(node.text);
      return values.forEach(literals);
    }
    if (ts.isBinaryExpression(node) && /^[=!]==$/.test(node.operatorToken.getText())) return;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) &&
      /\p{L}{2,}/u.test(node.text) && !names.has(node.text)) report(node);
    ts.forEachChild(node, literals);
  };
  const visit = (node: ts.Node): void => {
    // An error for the developer is not on the screen.
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && /Error$/.test(node.expression.getText())) return;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) && textSinks.has(node.left.name.text)) literals(node.right);
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && textSinks.has(node.name.text)) literals(node.initializer);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [first, second] = node.arguments;
      const method = node.expression.name.text;
      if (method === 'setAttribute' && ts.isStringLiteral(first) && /^(aria-label|title|placeholder|alt)$/.test(first.text)) literals(second);
      if (/^(append|prepend|replaceChildren|createTextNode)$/.test(method)) {
        for (const argument of node.arguments) if (!ts.isIdentifier(argument)) literals(argument);
      }
    }
    // Any word in French and any sentence, wherever it is written: a constant can reach the screen later.
    if (ts.isStringLiteralLike(node) && (/[àâçéèêëîïôûùœ]/i.test(node.text) || /^\p{Lu}\p{Ll}*[’']?\p{L}* .*\p{L}{2}/u.test(node.text))) report(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found.values()];
}

test('the scan finds a text written outside the catalogue', () => {
  for (const line of [
    "status.textContent = 'Stop failed';", "x.textContent = ok ? t(doc, 'a') : 'No sessions';", "b.setAttribute('aria-label', `Close ${name}`);",
    "Object.assign(p, { textContent: 'Send' });", "action(bar, { text: 'Stop all' }, run);", "p.append('Waiting');", "const copy = { a: 'Arrêté' };",
    "const text = 'Stop failed'; status.textContent = text;", "tell('No session is open');",
    "const ended = 'session ended'; status.textContent = ended;",
  ]) assert.equal(writtenTexts('sample.ts', line).length, 1, line);
  assert.deepEqual(writtenTexts('sample.ts', "setText(p, 'stop.noAnswer'); p.textContent = t(doc, 'stop.noAnswer'); p.className = 'st-alert st-alert--error'; throw new TypeError('Not a node'); throw Error('Invalid frame');"), []);
});

test('the conversation catalogue provides the same nonempty fields in both languages', () => {
  assert.deepEqual(Object.keys(words('en')).sort(), Object.keys(words('fr')).sort());
  for (const lang of ['en', 'fr'] as const) {
    for (const text of Object.values(words(lang))) assert.ok(text.trim());
  }
});

test('no visible text is written outside the catalogue', () => {
  const files = readdirSync(uiRoot, { recursive: true, encoding: 'utf8' }).filter((path) => /(?<!\.d)\.ts$/.test(path) && !path.startsWith('i18n/') && path !== 'chat/words.ts');
  assert.ok(files.length > 15, 'the scan reads the page');
  assert.deepEqual(files.flatMap((path) => writtenTexts(path, readFileSync(new URL(path, uiRoot), 'utf8'))), []);
});

test('the page starts in the remembered language, else in the first of the browser that it speaks, else in French', () => {
  const start = (languages: string[], stored: string | null = null) =>
    preferredLocale({ navigator: { languages }, localStorage: { getItem: () => stored } } as unknown as Window);
  assert.equal(start(['fr-CA', 'en-CA']), 'fr');
  assert.equal(start(['en-US', 'fr']), 'en');
  assert.equal(start(['de-DE', 'en-GB', 'fr']), 'en');
  assert.equal(start(['de-DE']), 'fr');
  assert.equal(start(['enm-GB', 'de']), 'fr', 'a tag that only starts like ours is another language');
  assert.equal(start(['en-US'], 'fr'), 'fr');
  assert.equal(start(['en-US'], 'de'), 'en', 'an unknown stored value is ignored');
  assert.equal(preferredLocale({ navigator: { languages: ['en'] }, get localStorage() { throw new Error('refused'); } } as unknown as Window), 'en');
});

test('a detected language is never a choice, and a choice can be taken back', () => {
  const stored = new Map<string, string>();
  const win = {
    navigator: { languages: ['en-US'] },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    },
  } as unknown as Window;
  assert.deepEqual([preferredLocale(win), chosenLocale(win), stored.size], ['en', undefined, 0]);
  rememberLocale(win, 'fr');
  assert.deepEqual([preferredLocale(win), chosenLocale(win)], ['fr', 'fr']);
  rememberLocale(win);
  assert.deepEqual([preferredLocale(win), chosenLocale(win), stored.size], ['en', undefined, 0]);
  assert.doesNotThrow(() => rememberLocale(null, 'fr'));
});

test('a screen never mixes the two languages, before and after a change of language', async (t) => {
  const fixture = browserFixture();
  const { root, window } = fixture;
  window.document.documentElement.lang = 'fr';
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const shell = await bootstrapRemoteShell(root, {
    connect: fixture.connect, terminal: fixture.terminal,
    fetchImpl: (async (url, init) => String(url) === '/auth/session'
      ? answer({ userId: 'owner-1', email: 'owner@sent-tech.ca', tenantId: 'sentropic', expiresAt: 1_900_000_000_000 })
      : answer({ ...JSON.parse(String(init?.body ?? '{}')), ok: true, fenced: true, persisted: true, enforced: true, stateGeneration: '42' })) as typeof fetch,
  });
  t.after(async () => { shell.dispose(); await window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const spoken = () => [...root.querySelectorAll('*')].flatMap((node) => [
    ...[...node.childNodes].filter((child) => child.nodeType === 3).map((child) => child.textContent ?? ''),
    ...['aria-label', 'placeholder', 'title'].map((name) => node.getAttribute(name) ?? ''),
  ]).filter(Boolean);
  const foreign = { en: foreignTexts('en'), fr: foreignTexts('fr') };
  assert.deepEqual(foreign.fr(['Poste prêt. Stop lifted.', 'Arrêt annulé.', 'shell-1']), ['Poste prêt. Stop lifted.'], 'a joined line counts');
  let checked = 0;
  const oneLanguage = (screen: string) => {
    for (const lang of ['en', 'fr'] as const) {
      speak(root, lang);
      const own = texts(lang);
      const seen = spoken();
      checked += seen.filter((text) => own.has(text)).length;
      assert.deepEqual(foreign[lang](seen), [], `${screen} in ${lang}`);
    }
  };
  const state = (latches: readonly ('killed' | 'quarantined')[], extra = {}) => socket.emit({
    t: 'conn.state', ch: 0, mode: 'restricted', control: latches[0] ?? 'active', controlGrant: false, latches,
    brokerFencePending: false, persisted: true, stateGeneration: '42', ...extra,
  } as never);

  oneLanguage('connecting');
  socket.ready();
  oneLanguage('empty');
  state([], { brokerFencePending: true });
  oneLanguage('the site holds');
  state(['quarantined']);
  oneLanguage('quarantined');
  state(['killed'], { persisted: false });
  oneLanguage('a stop that is not written yet');
  for (const days of [0, 1, 9]) {
    state(['killed'], { lastStop: { reason: 'owner-kill', at: Date.now() - days * 86_400_000 } });
    oneLanguage(`a stop of ${days} days`);
  }
  state([], { mode: 'full' });
  oneLanguage('a stop that is lifted');
  button(root, messages['account.menu'].fr).click();
  button(root, messages['stop.remote'].fr).click();
  const stop = root.querySelector<HTMLElement>('.remote-stop [role=group]')!;
  assert.equal(stop.querySelector('h2')!.textContent, 'Couper Remote');
  assert.deepEqual([...stop.querySelectorAll('button')].map(button => button.textContent), ['Valider', 'Annuler']);
  assert.equal(window.document.activeElement?.textContent, 'Annuler');
  oneLanguage('stop confirmation');
  button(root, messages['confirmation.confirm'].fr).click();
  oneLanguage('stopping');
  await settle();
  oneLanguage('stopped');
  state(['killed']);
  state([], { mode: 'full' });
  socket.emit(snapshotPart(1, 'desk', 's1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 's1'));
  oneLanguage('sessions');
  openConversation(root, work.name!).click();
  socket.emit(opened);
  oneLanguage('conversation');
  socket.emit(snapshotPart(3, 'desk', 's2', [{ ...work, sid: 'session-2', name: '' }]));
  socket.emit(snapshotEnd(4, 'desk', 's2'));
  openConversation(root, messages['sessions.unnamed'].fr).click();
  oneLanguage('session without a name');
  assert.equal(root.querySelector('.remote-name strong')!.textContent, messages['sessions.unnamed'].fr);
  assert.equal(root.querySelector('#conversation [role=log]')!.getAttribute('aria-label'), messages['pane.conversation'].fr);
  socket.handlers.close({ code: 1006 });
  oneLanguage('disconnected');
  assert.ok(checked > 200, `${checked} texts of the catalogue were on screen`);
  assert.equal(window.localStorage.getItem('sentropic.remote.locale'), 'fr', 'the last choice is remembered');
});
