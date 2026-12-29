import type { Account, ArtifactSession, PageAccessChange, PageAccessEntry, PageSummary, PagesApiPort, SharePerson, SiteLoginPort } from '../../../core/src/ports/pages.ts';
import { OAUTH_CALLBACK_PATH } from '../../../server/ports.ts';

export type SiteAccount = Account & { admin?: boolean; artifacts?: true; readOnly?: boolean; browserUpload?: boolean };
export const artifactId = typeof document === 'undefined' ? undefined : document.body.dataset.artifactId;
const pageQuery = artifactId ? '?' + new URLSearchParams({ pageId: artifactId }) : '';

class RequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Pages request failed (${status}).`);
  }
}

async function check(response: Response) {
  if (response.ok) return;
  const error = await response.json().catch(() => null);
  throw new RequestError(response.status, error?.code ?? error?.error?.code);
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

export function retrySignIn() {
  if (location.pathname === OAUTH_CALLBACK_PATH) location.assign('/auth/login');
  else location.reload();
}

export async function logout() {
  const { url } = await json<{ url: unknown }>('/auth/logout', {});
  if (typeof url !== 'string' || !url.trim()) throw new Error('Missing sign-out destination');
  // The same-origin endpoint supplies the configured provider's end-session URL.
  const target = new URL(url, location.origin);
  const loopback = target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.protocol !== 'https:' && !loopback) {
    throw new Error('Invalid sign-out destination');
  }
  location.assign(target.href);
}

// Machine-readable refusal codes shared by the reader routes, mapped to
// neutral French copy so the reader gets an actionable message.
const readerCodeMessages: Record<string, string> = {
  page_not_found: 'Cette page est introuvable ou n’est plus partagée.',
  release_not_visible: 'La page vient d’être publiée, réessayez dans un instant.',
  release_mismatch: 'Cette version de la page n’est plus à jour. Rechargez la page.',
};

export function pageError(cause: unknown, fallback: string, messages: Record<string, string> = {}) {
  if (!(cause instanceof RequestError)) return fallback;
  if (cause.status === 401) return 'Votre session a expiré. Reconnectez-vous.';
  return (cause.code && (messages[cause.code] ?? readerCodeMessages[cause.code])) || fallback;
}

export const sitePages = {
  async publish(title: string, file: File, idempotencyKey: string, version?: { pageId: string; expectedCurrentReleaseId?: string }) {
    const extension = /\.(html|zip)$/i.exec(file.name)?.[1].toLowerCase();
    if (!extension) throw new Error('Choisissez un fichier .html ou .zip.');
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
      throw new Error(pageError(cause, 'Impossible de publier la page.', {
        limit_exceeded: 'Votre compte a atteint une limite de publication.',
        page_limit: 'Votre compte a atteint le nombre maximal de pages. Supprimez une page pour en publier une autre.',
        rate_limited: 'Votre compte a atteint la limite d’envois par heure. Réessayez plus tard.',
        body_too_large: 'Le fichier dépasse la limite de 64 Mio.',
        upload_busy: 'Un autre envoi volumineux est en cours. Réessayez dans quelques secondes.',
        invalid_bundle: 'Fichier invalide. Le ZIP doit contenir un index.html à la racine. Chaque fichier est limité à 32 Mio.',
        pointer_conflict: 'La version courante a changé. Rouvrez la liste des versions.',
        conflict: 'La version courante a changé. Rouvrez la liste des versions.',
      }));
    }
  },
  owned: () => json<PageSummary[]>('/api/pages'),
  all: () => json<PageSummary[]>('/admin/pages'),
  delete: (artifactId: string) => mutate('/admin/pages/delete', { artifactId }),
};

export const sharing = {
  lookupPeople: (pageId: string, q: string, signal: AbortSignal) =>
    json<SharePerson[]>('/api/artifacts_lookup_people?' + new URLSearchParams({ pageId, q }), undefined, signal),
  listAccess: (pageId: string) => json<PageAccessEntry[]>('/api/artifacts_list_access?' + new URLSearchParams({ pageId })),
  setAccess: (pageId: string, change: PageAccessChange) => mutate('/api/artifacts_set_access', { pageId, ...change }),
};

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
