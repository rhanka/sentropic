import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { messages } from '../src/ui/i18n/messages.ts';
import { preferredLocale } from '../src/ui/i18n/text.ts';

const entries = Object.entries(messages);
const texts = (lang: 'en' | 'fr') => new Set<string>(entries.map(([, message]) => message[lang]));

test('every message has both languages, with the same values', () => {
  for (const [key, message] of entries) {
    const values = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const lang of ['en', 'fr'] as const) assert.ok(message[lang]?.trim(), `${key} has no ${lang}`);
    assert.deepEqual(values(message.fr), values(message.en), key);
  }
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
const names = new Set(['Sentropic', 'Remote', 'Tab', 'Ctrl-C']);

// The words written in the code that reach the screen or a screen reader.
function writtenTexts(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  // A key of the catalogue is not a text: calls and indexes are not followed.
  const literals = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isElementAccessExpression(node)) return;
    if (ts.isBinaryExpression(node) && /^[=!]==$/.test(node.operatorToken.getText())) return;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) &&
      /\p{L}{2,}/u.test(node.text) && !names.has(node.text)) {
      found.push(`${path}:${file.getLineAndCharacterOfPosition(node.pos).line + 1} ${node.text}`);
    }
    ts.forEachChild(node, literals);
  };
  const visit = (node: ts.Node): void => {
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
    // Any sentence in French, wherever it is written.
    if (ts.isStringLiteralLike(node) && /[àâçéèêëîïôûùœ]/i.test(node.text)) found.push(`${path} ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test('the scan finds a text written outside the catalogue', () => {
  for (const line of [
    "status.textContent = 'Stop failed';", "x.textContent = ok ? t(doc, 'a') : 'No sessions';", "b.setAttribute('aria-label', `Close ${name}`);",
    "Object.assign(p, { textContent: 'Send' });", "action(bar, { text: 'Stop all' }, run);", "p.append('Waiting');", "const copy = { a: 'Arrêté' };",
  ]) assert.equal(writtenTexts('sample.ts', line).length, 1, line);
  assert.deepEqual(writtenTexts('sample.ts', "setText(p, 'stop.failed'); p.textContent = t(doc, 'stop.failed'); p.className = 'st-alert';"), []);
});

test('no visible text is written outside the catalogue', () => {
  const files = readdirSync(uiRoot, { recursive: true, encoding: 'utf8' }).filter((path) => /(?<!\.d)\.ts$/.test(path) && !path.startsWith('i18n/'));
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
  assert.equal(start(['en-US'], 'fr'), 'fr');
  assert.equal(start(['en-US'], 'de'), 'en', 'an unknown stored value is ignored');
  assert.equal(preferredLocale({ navigator: { languages: ['en'] }, get localStorage() { throw new Error('refused'); } } as unknown as Window), 'en');
});
