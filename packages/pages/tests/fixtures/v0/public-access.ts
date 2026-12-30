import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { Page } from 'playwright-core';
import type { ShareRole } from '../../../core/src/ports/pages.ts';
import type { AccessChoice, VisibilityData } from '../../../shell/svelte/src/public-access.ts';
import { startReaderStack } from './reader-stack.ts';
import { rawBase, sameOrigin, site } from './server-http.ts';

export const publicAccessBrowser = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
export const pagePath = (id: string) => `/p/${id}`;
export const visibilityPath = (id: string) => `${pagePath(id)}/visibility`;

export async function publicAccessStack(t: TestContext, database: string, admin = false) {
  const stack = await startReaderStack(t, database, { PAGES_PUBLIC_BASE: rawBase });
  const owner = await stack.sign(admin ? 'admin' : 'owner', 'Camille Exemple');
  const get = (path: string, Cookie = owner) => stack.call(path, { headers: { Cookie, Accept: 'application/json' } });
  const post = (path: string, body?: object, Cookie = owner) => stack.call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const read = async (id: string): Promise<VisibilityData> => {
    const response = await get(visibilityPath(id));
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  const publish = async (title: string, html?: string): Promise<string> => {
    const response = await stack.call('/upload/publish?' + new URLSearchParams({ title }), {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' },
      body: html ?? `<!doctype html><title>${title}</title><style>html{color-scheme:light dark}body{font:1rem system-ui;max-width:72rem;margin:2rem auto;padding:0 1rem}</style><h1>${title}</h1><p>La page s’ouvre ici.</p>`,
    });
    assert.equal(response.status, 201, response.body);
    return JSON.parse(response.body).artifactId;
  };
  const replace = async (id: string, html: string) => {
    const { rows: [current] } = await stack.db.query('SELECT release_id FROM artifacts.artifact_current WHERE artifact_id=$1', [id]);
    const response = await post('/api/artifacts_publish', {
      artifactId: id, expectedCurrentReleaseId: current.release_id, idempotencyKey: randomUUID(),
      files: [{ path: 'index.html', mimeType: 'text/html', text: html }],
    });
    assert.equal(response.status, 201, response.body);
  };
  const setVisibility = async (id: string, to: AccessChoice, status = 200) => {
    const response = await post(`${visibilityPath(id)}?to=${to}`);
    assert.equal(response.status, status, response.body);
  };
  const grant = async (id: string, email: string, role: ShareRole) => {
    const response = await post('/api/artifacts_set_access', { pageId: id, email, role });
    assert.equal(response.status, 204, response.body);
  };
  const consent = async (id: string, session = owner) => {
    const page = await get(`/reader-gate?pageId=${id}`, session);
    assert.equal(page.status, 200, page.body);
    const { releaseId, consentRequired } = JSON.parse(page.body);
    if (!consentRequired) return;
    const response = await post('/reader-consents/grant', { pageId: id, releaseId }, session);
    assert.equal(response.status, 204, response.body);
  };
  return { ...stack, owner, read, post, publish, replace, setVisibility, grant, consent };
}
export async function openShare(page: Page, id: string, language: 'fr' | 'en', phone = false) {
  await page.goto(site + pagePath(id));
  const label = language === 'fr' ? 'Partager' : 'Share';
  if (phone) await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: label, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: language === 'fr' ? /^Partager «/ : /^Share “/ });
  await dialog.getByRole('combobox', { name: language === 'fr' ? 'Accès général' : 'General access' }).waitFor();
  return dialog;
}
