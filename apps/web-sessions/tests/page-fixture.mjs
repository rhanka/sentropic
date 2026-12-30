import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const esbuild = require(process.env.ESBUILD_MODULE || 'esbuild');
const app = fileURLToPath(new URL('..', import.meta.url));

export async function onPage(markup, modules, inspect, before) {
  const { outputFiles } = await esbuild.build({
    absWorkingDir: app,
    stdin: { resolveDir: app, contents: modules.map((name) => `export * from './src/${name}.ts';`).join('\n') },
    platform: 'browser', format: 'iife', globalName: 'fixture', loader: { '.html': 'text' }, bundle: true, write: false,
  });
  const script = (before ? `(${before.toString()})();\n` : '') + outputFiles[0].text + `\nwindow.fixture = fixture;`;
  if (process.env.JSDOM_MODULE) {
    const { JSDOM } = require(process.env.JSDOM_MODULE);
    const { window } = new JSDOM(markup, { runScripts: 'outside-only', url: 'https://fixture.invalid/chat/one' });
    try {
      window.TextEncoder = TextEncoder;
      Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle });
      window.eval(script);
      return await window.eval(`(${inspect.toString()})()`);
    } finally { window.close(); }
  }
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  try {
    const page = await browser.newPage();
    await page.route('**/*', (route) => route.request().url() === 'https://fixture.invalid/chat/one'
      ? route.fulfill({ contentType: 'text/html', body: markup }) : route.abort());
    await page.goto('https://fixture.invalid/chat/one');
    await page.addScriptTag({ content: script });
    return await page.evaluate(inspect);
  } finally { await browser.close(); }
}
