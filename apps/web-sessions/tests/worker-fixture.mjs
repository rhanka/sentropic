import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const esbuild = require(process.env.ESBUILD_MODULE || 'esbuild');

export async function workerFixture(source) {
  const { outputFiles } = await esbuild.build({ stdin: { contents: source, resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'browser', format: 'iife' });
  if (process.env.INDEXEDDB_MODULE) {
    const { IDBFactory, IDBKeyRange } = require(process.env.INDEXEDDB_MODULE);
    const result = await runInNewContext(`${outputFiles[0].text}\nglobalThis.run()`, { indexedDB: new IDBFactory(), IDBKeyRange });
    return structuredClone(result);
  }
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().url() === 'https://fixture.invalid/'
      ? route.fulfill({ contentType: 'text/html', body: '<main></main>' }) : route.abort());
    await page.goto('https://fixture.invalid/');
    await page.addScriptTag({ content: outputFiles[0].text });
    return await page.evaluate(() => globalThis.run());
  } finally { await browser.close(); }
}
