import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { alpha, alphaDigest, safe, unsafe } from './vectors.mjs';

const { outputFiles, metafile } = await build({
  entryPoints: ['/source/packages/cluster-mesh/src/graph/contract.ts'],
  platform: 'browser', format: 'iife', globalName: 'wire', bundle: true, write: false,
  nodePaths: ['/tmp/sha/node_modules'], metafile: true,
});
for (const path of Object.keys(metafile.inputs)) {
  assert.match(path, /\/(?:src\/(?:graph\/contract|shared\/canonical)\.ts$|node_modules\/@stablelib\/)/);
}
const receipt = text => ({ byteLength: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
assert.equal(receipt(alpha).sha256, alphaDigest);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const parent = 'https://graph.invalid/';
  await page.route('**/*', route => route.request().url() === parent
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }) : route.abort());
  await page.goto(parent);
  const policy = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  const html = `<meta http-equiv="Content-Security-Policy" content="${policy}">
    <script type="application/json" id="data">${safe}</script>
    <script>Object.defineProperty(self, 'crypto', { get() { throw Error('no Web Crypto'); } });</script>
    <script>${outputFiles[0].text}</script>`;
  await page.evaluate(srcdoc => new Promise(resolve => {
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.onload = () => resolve(true);
    frame.srcdoc = srcdoc;
    document.body.append(frame);
  }), html);
  const vectors = [safe, alpha, ...unsafe];
  const result = await page.frames()[1].evaluate(({ texts, receipts }) => {
    texts[0] = document.querySelector('#data').textContent;
    const cases = texts.map((text, i) => {
      try {
        const decoded = wire.verifyGraphBytes(new TextEncoder().encode(text), receipts[i]);
        const bytes = wire.graphCanonicalBytes(decoded);
        return [new TextDecoder().decode(bytes), wire.graphSha256(bytes)];
      } catch (error) { return error.code; }
    });
    return { origin: self.origin, url: document.URL, cases };
  }, { texts: vectors, receipts: vectors.map(receipt) });
  assert.deepEqual(result, {
    origin: 'null', url: 'about:srcdoc',
    cases: [[safe, receipt(safe).sha256], [alpha, alphaDigest], ...unsafe.map(() => 'integrity_failure')],
  });
  console.log(browser.version(), result);
} finally { await browser.close(); }
