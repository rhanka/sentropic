import type { Account, ArtifactSession, PageAccessChange, PageAccessEntry, PageSummary, PagesApiPort, PeopleLookup, SiteLoginPort } from '../../../core/src/ports/pages.ts';
import type { BundleReason } from '../../../core/src/ports/profile.ts';
import type { AccessChoice, VisibilityData } from './public-access.ts';

export type SiteAccount = Account & { admin?: boolean; artifacts?: true; readOnly?: boolean; browserUpload?: boolean };
export const artifactId = typeof document === 'undefined' ? undefined : document.body.dataset.artifactId;
const pageQuery = artifactId ? '?' + new URLSearchParams({ pageId: artifactId }) : '';

class RequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly bundle?: { reason: string; path: string | null };
  constructor(status: number, code?: string, bundle?: RequestError['bundle']) {
    super(`Pages request failed (${status}).`);
    this.status = status;
    this.code = code;
    this.bundle = bundle;
  }
}

async function check(response: Response) {
  if (response.ok) return;
  const error = await response.json().catch(() => null);
  const code = error?.code ?? error?.error?.code;
  const bundle = code === 'invalid_bundle' && typeof error.reason === 'string'
    ? { reason: error.reason, path: typeof error.path === 'string' ? error.path : null } : undefined;
  throw new RequestError(response.status, code, bundle);
}

export function requestCode(cause: unknown): string | undefined {
  return cause instanceof RequestError ? cause.code : undefined;
}

/** HTTP status of a refused request; undefined for a network failure or an unreadable answer. */
export function requestStatus(cause: unknown): number | undefined {
  return cause instanceof RequestError ? cause.status : undefined;
}

async function send(path: string, body?: object, signal?: AbortSignal): Promise<Response> {
  return fetch(path, {
    credentials: 'same-origin',
    signal,
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

async function json<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await send(path, body, signal);
  await check(response);
  return response.json();
}

async function mutate(path: string, body: object): Promise<void> {
  const response = await send(path, body);
  await check(response);
}

async function session<T>(path: string): Promise<T | null> {
  const response = await send(path);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Pages sign-in failed (${response.status}).`);
  return response.json();
}

export const siteLogin = {
  siteAccount: () => session<SiteAccount>('/auth/me'),
  artifactSession: () => session<ArtifactSession>('/_session/me'),
} satisfies SiteLoginPort;

export function loginUrl() {
  return '/auth/login?' + new URLSearchParams({ return_to: location.pathname + location.search });
}

export async function logout() {
  const { url } = await json<{ url: string }>('/auth/logout', {});
  location.assign(url);
}

// Machine-readable refusal codes shared by the reader routes, mapped to
// neutral French copy so the reader gets an actionable message.
const readerCodeMessages: Record<string, string> = {
  page_not_found: 'Cette page est introuvable ou n’est plus partagée.',
  release_not_visible: 'La page vient d’être publiée, réessaie dans un instant.',
  release_mismatch: 'Cette version de la page n’est plus à jour. Recharge la page.',
};

const readerCodeMessagesEnglish: Record<string, string> = {
  page_not_found: 'This page could not be found or is no longer shared.',
  release_not_visible: 'This page was just published. Try again in a moment.',
  release_mismatch: 'This version of the page is out of date. Reload the page.',
};

const bundleMessages: Record<BundleReason, readonly [string, string]> = {
  'file-type': ['Type de fichier refusé', 'File type refused'],
  'file-content': ['Fichier abîmé ou mal nommé', 'File is damaged or misnamed'],
  'file-path': ['Nom de fichier refusé', 'File name refused'],
  'file-twice': ['Fichier en double', 'Duplicate file'],
  'file-size': ['Fichier trop lourd', 'File too large'],
  'total-size': ['Trop lourd une fois ouvert : 64 Mo au plus', 'Unpacked files are too large: 64 MB maximum'],
  'too-many': ['Trop de fichiers : 120 au plus', 'Too many files: 120 maximum'],
  'no-index': ['Il manque index.html à la racine du ZIP', 'ZIP is missing index.html at its root'],
  zip: ['ZIP illisible', 'Unreadable ZIP'],
};

export function bundleMessage({ reason, path }: { reason: string; path: string | null }, language: string) {
  if (!Object.hasOwn(bundleMessages, reason)) return undefined;
  const en = language === 'en';
  const label = bundleMessages[reason as BundleReason][en ? 1 : 0];
  const named = path && reason.startsWith('file-') ? label + (en ? ': ' : ' : ') + path : label;
  return reason === 'file-size' ? named + (en ? ' (32 MB maximum)' : ' (32 Mo au plus)') : named;
}

export function pageError(cause: unknown, fallback: string, messages: Record<string, string> = {}, language = 'fr') {
  if (!(cause instanceof RequestError)) return fallback;
  if (cause.status === 401) return messages.unauthorized ??
    (language === 'en' ? 'Your session has expired. Sign in again.' : 'Ta session a expiré. Reconnecte-toi.');
  const refused = cause.bundle && bundleMessage(cause.bundle, language);
  if (refused) return refused;
  const readerMessages = language === 'en' ? readerCodeMessagesEnglish : readerCodeMessages;
  return (cause.code && (messages[cause.code] ?? readerMessages[cause.code])) || fallback;
}

export const sitePages = {
  async publish(title: string, file: File, idempotencyKey: string, version?: { pageId: string; expectedCurrentReleaseId?: string }, language = 'fr') {
    const extension = /\.(html|zip)$/i.exec(file.name)?.[1].toLowerCase();
    const tr = (fr: string, en: string) => language === 'en' ? en : fr;
    if (!extension) throw new Error(tr('Choisis un fichier .html ou .zip.', 'Choose a .html or .zip file.'));
    try {
      const query = new URLSearchParams();
      query.set('title', title);
      if (version) {
        query.set('pageId', version.pageId);
        if (version.expectedCurrentReleaseId) query.set('expectedCurrentReleaseId', version.expectedCurrentReleaseId);
      }
      const response = await fetch('/upload/publish?' + query, {
        method: 'POST', credentials: 'same-origin', body: file,
        headers: { 'Content-Type': extension === 'zip' ? 'application/zip' : 'text/html', 'Idempotency-Key': idempotencyKey },
      });
      await check(response);
      return await response.json() as { artifactId: string; url: string };
    } catch (cause) {
      throw new Error(pageError(cause, tr('Impossible de publier la page.', 'Could not publish the page.'), {
        limit_exceeded: tr('Ton compte a atteint une limite de publication.', 'Your account has reached a publishing limit.'),
        page_limit: tr('Ton compte a atteint le nombre maximal de pages. Supprime une page pour en publier une autre.', 'Your account has reached its page limit. Delete a page to publish another.'),
        rate_limited: tr('Ton compte a atteint la limite d’envois par heure. Réessaie plus tard.', 'Your account has reached its hourly upload limit. Try again later.'),
        body_too_large: tr('Le fichier dépasse la limite de 64 Mio.', 'The file exceeds the 64 MB limit.'),
        upload_busy: tr('Un autre envoi volumineux est en cours. Réessaie dans quelques secondes.', 'Another large upload is in progress. Try again in a few seconds.'),
        invalid_bundle: tr('Fichier invalide. Le ZIP doit contenir un index.html à la racine. Chaque fichier est limité à 32 Mio.', 'Invalid file. ZIPs need an index.html at the root. Each file is limited to 32 MB.'),
        pointer_conflict: tr('La version courante a changé. Rouvre la liste des versions.', 'The current version changed. Reopen version history.'),
        conflict: tr('La version courante a changé. Rouvre la liste des versions.', 'The current version changed. Reopen version history.'),
      }, language));
    }
  },
  owned: () => json<PageSummary[]>('/api/pages'),
  all: () => json<PageSummary[]>('/admin/pages'),
  delete: (artifactId: string) => mutate('/admin/pages/delete', { artifactId }),
};

export const sharing = {
  lookupPeople: async (pageId: string, q: string, signal: AbortSignal) =>
    (await json<PeopleLookup>('/api/artifacts_lookup_people?' + new URLSearchParams({ pageId, q }), undefined, signal)).people,
  listAccess: (pageId: string) => json<PageAccessEntry[]>('/api/artifacts_list_access?' + new URLSearchParams({ pageId })),
  setAccess: (pageId: string, change: PageAccessChange) => mutate('/api/artifacts_set_access', { pageId, ...change }),
};

export async function pageVisibility(pageId: string, to?: AccessChoice, signal?: AbortSignal): Promise<VisibilityData> {
  const path = `/p/${encodeURIComponent(pageId)}/visibility`;
  const response = await fetch(to ? `${path}?to=${to}` : path, {
    credentials: 'same-origin', headers: { Accept: 'application/json' }, signal,
    ...(to && { method: 'POST' }),
  });
  await check(response);
  return response.json();
}

export const pages: PagesApiPort = {
  workspaces_list: () => json('/api/workspaces_list'),
  artifacts_list: (input) => json('/api/artifacts_list', input),
  artifacts_delete: (input) => mutate('/api/artifacts_delete', input),
  artifacts_ensure: (input) => json('/api/artifacts_ensure', input),
  artifacts_create_upload_page: (input) => json('/api/artifacts_create_upload_page', input),
  artifacts_list_assets: (input) => json('/api/artifacts_list_assets', input),
  artifacts_publish_bundle_v2: (input) => json('/api/artifacts_publish_bundle_v2', input),
  readerGate: () => json('/reader-gate' + pageQuery),
  grantReaderConsent: async () => {
    const response = await send('/reader-consents/grant', {});
    if (!response.ok) throw new Error('Reader consent could not be saved.');
  },
  activateReader: (input) => json('/reader-activation', input),
};

export function grantPageConsent(releaseId: string) {
  return artifactId ? mutate('/reader-consents/grant', { pageId: artifactId, releaseId }) : pages.grantReaderConsent();
}

type ArtifactVersion = {
  releaseId: string;
  isCurrent: boolean;
  createdAt: string;
  versionUrl: string | null;
};
type ArtifactReceipt<T> = { output: T };
type StagedAsset = { path: string; mimeType: string; size: number; uploadId: string };
type Versions = { currentReleaseId: string | null; versions: ArtifactVersion[]; nextCursor: string | null };

async function artifactTool<T>(name: string, input?: object) {
  return (await json<ArtifactReceipt<T>>('/api/artifacts_' + name, input)).output;
}

export const artifactPublication = {
  ensure: (title: string, key: string) => artifactTool<{ artifactId: string }>('ensure', {
    bindingName: key, idempotencyKey: key, title,
  }),
  uploadPage: (artifactId: string) => artifactTool<{ pageSessionId: string; uploadPageUrl: string }>('create_upload_page', { artifactId }),
  async staged(artifactId: string, pageSessionId: string) {
    const assets: StagedAsset[] = [];
    let cursor: string | undefined;
    do {
      const result: { assets: StagedAsset[]; nextCursor?: string } = await artifactTool('list_assets', {
        artifactId, pageSessionId, state: 'staged', limit: 100, cursor,
      });
      assets.push(...result.assets);
      cursor = result.nextCursor;
    } while (cursor);
    return assets;
  },
  versions: (artifactId: string, cursor?: string) => artifactTool<Versions>('list_versions', { artifactId, cursor }),
  publish: (input: { artifactId: string; expectedCurrentReleaseId: string | null; idempotencyKey: string; title?: string; assets: StagedAsset[] }) => {
    const { assets, ...args } = input;
    return artifactTool<{ stableUrl: string }>('publish_bundle_v2', {
      ...args, assets: assets.map(({ path, uploadId }) => ({ path, uploadId })),
    });
  },
  revert: (artifactId: string, targetReleaseId: string, expectedCurrentReleaseId: string | null, idempotencyKey: string) =>
    artifactTool('revert', { artifactId, targetReleaseId, expectedCurrentReleaseId, idempotencyKey }),
  async remove(artifactId: string) {
    const { currentReleaseId: expectedCurrentReleaseId } = await artifactPublication.versions(artifactId);
    const input = { artifactId, expectedCurrentReleaseId, idempotencyKey: crypto.randomUUID() };
    const response = await send('/api/artifacts_delete', input);
    if (response.ok) return;
    if (response.status !== 409) return check(response);
    const { error } = await response.json();
    const confirmationRef: unknown = error?.details?.confirmationRef;
    if (error?.code !== 'confirmation_required' || typeof confirmationRef !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(confirmationRef)) {
      throw new RequestError(response.status, error?.code);
    }
    await mutate('/api/v1/artifacts/control/delete-confirmations/' + confirmationRef, {});
    await mutate('/api/artifacts_delete', { ...input, confirmationRef });
  },
};

/** Saves the file of all the comments of a page. Fetched first, so a refusal is an error here and never a saved file. */
export async function downloadComments(pageId: string, format: 'markdown' | 'json') {
  const response = await send(`/api/comments/${encodeURIComponent(pageId)}/export?format=${format}`);
  await check(response);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = `commentaires-${pageId}.${format === 'json' ? 'json' : 'md'}`;
  link.click();
  URL.revokeObjectURL(url);
}
