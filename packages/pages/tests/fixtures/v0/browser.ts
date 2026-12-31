import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import selfsigned from 'selfsigned';
import { browserOptions } from '../static-page/browser.ts';
import { rawBase, site } from './server-http.ts';

export async function openPagesBrowser(t: TestContext, port: number, session: string, viewport?: { width: number; height: number }, locale = 'en') {
  const cert = await selfsigned.generate([{ name: 'commonName', value: rawBase }], { keySize: 2048 });
  const proxy = createServer({ key: cert.private, cert: cert.cert }, (req, res) => {
    const upstream = request({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (response) => {
      res.writeHead(response.statusCode!, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }).listen(0, '127.0.0.1');
  const sockets = new Set<Duplex>();
  proxy.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(() => {
    proxy.close();
    for (const socket of sockets) socket.destroy();
  });
  await once(proxy, 'listening');
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  const target = `127.0.0.1:${address.port}`;
  const options = await browserOptions(t);
  const browser = await chromium.launch({ ...options, args: [...options.args ?? [], '--no-proxy-server',
    `--host-resolver-rules=MAP ${rawBase} ${target}, MAP *.${rawBase} ${target}`] });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, ...(viewport ? { viewport } : {}) });
  if (session) {
    const [name, value] = session.split('=');
    await context.addCookies([{ name, value, url: site + '/', secure: true, httpOnly: true }]);
  }
  const page = await context.newPage();
  await page.addInitScript((value) => localStorage.setItem('locale', value), locale);
  return page;
}
