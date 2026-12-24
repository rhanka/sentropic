// The live runtime behind its two public hosts, for a real Chromium: the tier edge
// in front of Remote and an identity provider on its own origin. Every host name
// resolves to this machine or to nothing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import type { MondayRuntimeDeps } from '../../../src/main.ts';
import { InMemoryControlStateStore } from '../../../src/server/control-state-store.ts';
import { createEdge } from '../../browser-gate/edge.ts';
import { liveRuntime } from './runtime.ts';

const certificates = fileURLToPath(new URL('../../browser-gate/certificates.sh', import.meta.url));

// A locked state, on the row the claimed generation of the live runtime writes.
export const locked = (latch: 'recoveryRequired' | 'killed' | 'quarantined') => new InMemoryControlStateStore({
  initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', [latch]: true },
});
/** The wide, the tablet and the phone width, in the folder the browser target mounts. */
export const screenshots = async (page: Page, name: string) => {
  for (const width of [1440, 768, 412]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `/shots/${name}-${width}.png`, animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
};

export async function liveBrowser(t: TestContext, overrides: MondayRuntimeDeps = {}, locale = 'fr-CA', colorScheme: 'light' | 'dark' = 'light') {
  const live = await liveRuntime(t, { REMOTE_PUBLIC_PORT: '8080' }, undefined, overrides);
  const origin = live.config.base.publicOrigin;
  const issuer = live.config.base.oidcIssuer;
  const hosts = { remote: new URL(origin).host, issuer: new URL(issuer).host };
  const directory = mkdtempSync(join(tmpdir(), 'remote-tls-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  execFileSync('sh', [certificates, directory]);
  const edge = createEdge();
  const tls = createServer({ key: readFileSync(join(directory, 'tls.key')), cert: readFileSync(join(directory, 'tls.crt')) }, (request, response) => {
    if (request.headers.host === hosts.remote) return edge.handle(request, response);
    const url = new URL(request.url ?? '/', issuer);
    if (request.method === 'POST') {
      return response.writeHead(303, { location: origin + live.provider.approve(url.href, live.clock.now()) }).end();
    }
    // The real provider answers every page with this policy (apps/auth-idp/idp-app.ts):
    // it cuts the popup from its opener, which then reads the open popup as closed.
    response.writeHead(200, { 'content-type': 'text/html', 'cross-origin-opener-policy': 'same-origin' })
      .end('<!doctype html><title>Passkey</title><form method="post"><button>Passkey</button></form>');
  });
  const sockets = new Set<Duplex>();
  tls.on('upgrade', (request, socket, head) => { sockets.add(socket); edge.upgrade(request, socket, head); });
  /** Breaks every WebSocket of the browser, as a network change does. */
  const dropConnections = () => { for (const socket of sockets) socket.destroy(); sockets.clear(); };
  await new Promise<void>((resolve) => { tls.listen(443, '127.0.0.1', resolve); });
  t.after(() => { tls.closeAllConnections(); tls.close(); });

  const browser = await chromium.launch({
    chromiumSandbox: false,
    args: ['--disable-dev-shm-usage', '--host-resolver-rules=MAP ' + hosts.remote + ' 127.0.0.1,MAP ' + hosts.issuer + ' 127.0.0.1,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1'],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale, colorScheme, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const confirmPasskey = (target: Page) => target.getByRole('button', { name: 'Passkey', exact: true }).click();
  await page.goto(origin + '/');
  await confirmPasskey(page);
  await page.locator('header.st-appChrome').waitFor();
  return { live, dropConnections, page, context, origin, confirmPasskey };
}
