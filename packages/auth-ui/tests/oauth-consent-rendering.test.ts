import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { compile } from 'svelte/compiler';
import { designSystemParts } from './design-system-parts';

import { createDefaultOAuthConsentLabels, createFrenchOAuthConsentLabels } from '../src/labels.js';

// Compile the shipped component and its design-system primitives, then inspect its server HTML.
const root = fileURLToPath(new URL('..', import.meta.url));
let renderConsentComponent: (props: Record<string, unknown>) => string;

// The compiled component is a shared fixture; resource cases only change its props.
beforeAll(async () => {
  const output = await build({
    stdin: { contents: `import { render } from 'svelte/server';
      import Consent from './src/components/OAuthConsent.svelte';
      export default props => render(Consent, { props }).body;`, resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', conditions: ['svelte', 'node'],
    plugins: [designSystemParts, { name: 'svelte-server', setup(builder) {
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({
        contents: compile(await readFile(path, 'utf8'), { filename: path, generate: 'server' }).js.code,
        resolveDir: dirname(path), loader: 'js',
      }));
    } }],
  });
  const module = await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`);
  renderConsentComponent = module.default;
});

const scopes = ['pages:artifacts:read', 'immo:search', 'immo:search', 'offline_access'];
const renderConsent = (labels: Record<string, unknown>) =>
  renderConsentComponent({ state: 'state', transport: {}, labels, initialDetails: {
    clientName: 'Immo MCP', redirectUri: 'https://client.test/cb', scopes,
    offline: { issuer: 'https://idp.test', resource: null, audience: 'https://idp.test/oauth/userinfo',
      scopes, familyLifetimeDays: 15 },
  } });
const count = (html: string, text: string) => html.split(text).length - 1;

describe('visible offline consent', () => {
  it.each([
    ['French', createFrenchOAuthConsentLabels(), 'Lire vos pages et leurs commentaires.',
      'Autre accès demandé : immo:search', 'pourra continuer pendant 15 jours', 'Détails techniques'],
    ['English', createDefaultOAuthConsentLabels(), 'Read your pages and their comments.',
      'Other access requested: immo:search', 'can continue for 15 days', 'Technical details'],
  ])('should show each access once in %s, with technical details folded', (_language, labels, ...texts) => {
    const html = renderConsent(labels);
    for (const text of ['Immo MCP', 'https://client.test/cb', ...texts]) expect(count(html, text)).toBe(1);
    // A described scope shows its description only; an unknown one shows its name once.
    for (const text of ['pages:artifacts:read', 'offline_access']) expect(html).not.toContain(text);
    expect(html).toContain('aria-expanded="false"');
    for (const text of ['https://idp.test', labels.issuerLabel, labels.defaultAudienceLabel]) {
      expect(html).not.toContain(text);
    }
  });
});

describe('assistant consent', () => {
  const renderAssistant = (returnSite: string, local = false, french = false) =>
    renderConsentComponent({
      state: 'assistant-state',
      transport: {},
      decisionAction: '/oauth/consent/decision',
      labels: french ? createFrenchOAuthConsentLabels() : createDefaultOAuthConsentLabels(),
      initialDetails: {
        clientName: 'Claude',
        redirectUri: local ? 'http://localhost:48123/callback' : 'https://' + returnSite + '/callback',
        scopes: ['pages:artifacts:read', 'pages:artifacts:write', 'offline_access'],
        assistant: { productName: 'Pages', returnSite, local },
        offline: { familyLifetimeDays: 12 },
      },
    });

  it.each(['evil.example', 'claude.ai.evil.example', 'xn--caf-dma.example'])(
    'shows the whole ASCII destination %s and identifies the name as unverified',
    (hostname) => {
      const html = renderAssistant(hostname);
      expect(html).toContain('Connect this assistant to Pages?');
      expect(html).toContain('<bdi>Claude</bdi>');
      expect(html).toContain('This name is not verified.');
      expect(html).toContain('dir="ltr">' + hostname + '</strong>');
      expect(html).toContain('https://' + hostname + '/callback');
      expect(html).toContain('If someone sent you this link, refuse.');
      expect(html).toContain('Publish and edit your pages, and write comments on them.');
      expect(html).toContain('Stay connected for 12 days.');
      expect(html).toContain('It will have access to nothing else.');
      expect(html).not.toContain('<img');
    },
  );

  it('identifies a local callback as a program on the computer in French', () => {
    const html = renderAssistant('localhost', true, true);
    expect(html).toContain('Connecter cet assistant à Pages ?');
    expect(html).toContain('un programme de cet ordinateur. Nous ne pouvons pas savoir lequel.');
    expect(html).toContain('Rester connecté 12 jours.');
    expect(html).toContain('Accepter');
    expect(html).toContain('Refuser');
  });
});
