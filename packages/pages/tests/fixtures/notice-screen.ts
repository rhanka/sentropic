import type { Page } from 'playwright-core';
import { shell, site } from './refused-screen.ts';

export const noticePath = '/auth/callback?previous=1';
export const providerLogout = 'https://id.example.com/logout?client_id=pages';

export async function routeNotice(page: Page, kind: string | undefined, status: number, logoutStatus = 200) {
  const template = await shell.render('/');
  const body = (await template!.text()).replace('data-mode="site"',
    'data-mode="notice"' + (kind === undefined ? '' : ` data-notice="${kind}"`));
  const requests: string[] = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (request.url() === site + noticePath && request.isNavigationRequest()) {
      return route.fulfill({ status, contentType: 'text/html; charset=utf-8', body });
    }
    if (origin === site && ['script', 'stylesheet', 'image', 'font'].includes(request.resourceType())) {
      const asset = await shell.render(pathname);
      if (asset) return route.fulfill({ body: Buffer.from(await asset.arrayBuffer()),
        headers: Object.fromEntries(asset.headers) });
    }
    requests.push(`${request.method()} ${request.url()} ${request.resourceType()}`);
    if (origin === site && pathname === '/auth/logout') {
      return route.fulfill({ status: logoutStatus, json: { url: providerLogout } });
    }
    if (request.isNavigationRequest()) {
      return route.fulfill({ contentType: 'text/html', body: '<h1>Destination</h1>' });
    }
    return route.abort();
  });
  return requests;
}
