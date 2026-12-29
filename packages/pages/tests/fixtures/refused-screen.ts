import type { Page } from 'playwright-core';
import { createShell } from '../../shell/svelte/host.ts';

export const site = 'https://pages.example.com';
export const refusedPath = '/p/unavailable-example';
export const shell = createShell(site, 'example.com', 'v0');

export async function routeRefused(page: Page) {
  const template = await shell.render('/');
  const body = (await template!.text()).replace('data-mode="site"', 'data-mode="refused"');
  await page.route(site + '/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === refusedPath) return route.fulfill({
      status: 404, contentType: 'text/html; charset=utf-8', body,
    });
    const asset = pathname !== '/' && await shell.render(pathname);
    return asset ? route.fulfill({ body: Buffer.from(await asset.arrayBuffer()),
      headers: Object.fromEntries(asset.headers) }) : route.abort();
  });
}
