import { createHash } from 'node:crypto';
import { projectArtifactHttpOutcome, type ArtifactApp } from '@sentropic/artifacts/http';
import { ARTIFACTS_TOOL_DEFINITIONS, createArtifactsManifest, type ArtifactsToolName } from '@sentropic/artifacts/mcp-core';
import { parseUploadPageCookie, renderUploadPageDocument } from '@sentropic/artifacts/server/upload-page';
import { TEXT_MIME_RE } from '@sentropic/artifacts/server/mime';
import { McpAuthError, type McpAuth } from '@sentropic/mcp-auth';
import { userKeyFor } from '../adapters/s3.ts';
import type { SiteActor } from '../ports.ts';
import { largeBodyBytes, maxEditedOtherBytes, maxEditedTextBytes } from '../body-admission.ts';
import type { createPagesArtifactApplication } from './artifact-application.ts';
import { deleteConfirmationPath } from './delete-confirmation.ts';
import { COMMENTS_FOLLOW_TOOL_NAME, COMMENTS_LIST_TOOL_NAME, commentsFollowTool, commentsListTool, commentsWriteTools,
  runCommentsFollow, runCommentsList, runCommentsWrite,
  type ArtifactComments, type CommentsFollowPort, type CommentsWriteToolName } from './comments-tool.ts';
import { verifyPagesMcpActor } from './mcp-auth.ts';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const uploadIdPattern = new RegExp(`^${uuid}$`);
const uploadPath = new RegExp(`^/api/v1/artifacts/upload/(${uuid})(/exchange|/files|/files/(${uuid})/commit)?$`);
const confirmationPath = new RegExp(`^${deleteConfirmationPath}(${uuid})$`);
export const pagesMcpPath = '/api/v1/mcp/apps/pages';
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const readScope = 'pages:artifacts:read';
const writeScope = 'pages:artifacts:write';
const simpleCycleInstructions = 'Pages publishes web pages. Existing page: call artifacts_list, take its artifactId and currentReleaseId. '
  + 'New page: artifacts_ensure with a new bindingName and a title; the same bindingName returns the same page. '
  + 'First version: artifacts_publish with files (one named index.html) and expectedCurrentReleaseId: null, then give the user the stableUrl of the answer. '
  + 'Change: artifacts_get_source, then artifacts_publish with edits (or all files) and expectedCurrentReleaseId = the releaseId just read. '
  + 'Go back: artifacts_list_versions, then artifacts_revert with targetReleaseId and expectedCurrentReleaseId = currentReleaseId. '
  + 'Delete: artifacts_delete with expectedCurrentReleaseId = currentReleaseId answers confirmation_required. '
  + 'Give managementUrl to the user and wait: only the user may open it and approve, never you, even with a browser tool. '
  + 'When the user says it is done, repeat the same call with the same idempotencyKey plus confirmationRef. '
  + 'confirmation_invalid: not approved yet, or an argument changed. '
  + 'confirmation_expired: repeat without confirmationRef to get a new link. '
  + 'Lost answer: repeat the identical call with the same idempotencyKey. '
  + 'conflict or confirmation_stale: read again, then use a new idempotencyKey. '
  + 'access_denied on every call: ask the user to sign in once on the Pages site.';

type Application = ReturnType<typeof createPagesArtifactApplication>;
type Actor = SiteActor & { scopes: readonly string[] };
type Turn = (owner: string) => Promise<void>;
/**
 * Gives the JSON of the request to `take`. Its objects last only as long as `take` keeps them. When `take` calls
 * `again`, the bytes stay, outside the heap, and the next call parses them once more.
 */
export type ReadJson = <T>(take: (input: Record<string, unknown>, again: () => void) => T) => Promise<T>;
export type PagesArtifactHost = Pick<Application, 'profile' | 'confirmation' | 'upload'> & {
  storageScopeId: string;
  actor(request: Request): Promise<Actor | null>;
  invoke(tool: ArtifactsToolName, args: unknown, actor: Actor): ReturnType<ArtifactApp['execute']>;
};

const error = (status: number, code: string) => Response.json({ code }, { status });
/** The database holds one staged file for each path of an artifact. */
const pathIsStaged = (cause: unknown) => cause instanceof Error && 'code' in cause && cause.code === '23505' &&
  'constraint' in cause && cause.constraint === 'staged_files_artifact_id_path_key';
const scopeFor = (name: ArtifactsToolName) => ARTIFACTS_TOOL_DEFINITIONS[name].mutability === 'read-only' ? readScope : writeScope;
const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** First supported language of `Accept-Language`; French is the default, as in the shell (`shell/svelte/src/locale.ts`). */
function confirmationLocale(header: string | null): 'fr' | 'en' {
  for (const part of (header ?? '').split(',')) {
    const primary = part.split(';')[0].trim().toLowerCase().split('-')[0];
    if (primary === 'fr' || primary === 'en') return primary;
  }
  return 'fr';
}

const confirmationCss = `:root{color-scheme:light dark;--bg:#f8fafc;--card:#fff;--text:#0f172a;--soft:#475569;--line:#e2e8f0;--edge:#94a3b8;--link:oklch(50% .134 242.749);--danger:#dc2626}
@media (prefers-color-scheme:dark){:root{--bg:oklch(15% .012 250);--card:oklch(21% .015 250);--text:oklch(96% .005 250);--soft:oklch(78% .012 250);--line:oklch(28% .014 250);--edge:oklch(42% .016 250);--link:oklch(72% .13 242)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:1rem/1.5 Inter,system-ui,-apple-system,'Segoe UI',sans-serif}
main{max-width:32rem;margin:clamp(1rem,8vh,5rem) auto;padding:1.5rem;background:var(--card);border:1px solid var(--line);border-radius:.375rem}
@media (max-width:36rem){body{background:var(--card)}main{margin:0;border:0;border-radius:0;padding:1.25rem 1rem}}
h1{margin:0 0 .75rem;font-size:1.25rem;line-height:1.35;text-wrap:balance;overflow-wrap:anywhere}p,ul{margin:0 0 1rem}ul{padding-left:1.25rem}li+li{margin-top:.25rem}
.soft{color:var(--soft);font-size:.875rem}a{color:var(--link)}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin:1.25rem 0 0}form{margin:0;display:contents}
.button{display:inline-flex;align-items:center;justify-content:center;min-height:2.75rem;padding:.5rem 1rem;border:1px solid var(--edge);border-radius:.375rem;background:transparent;color:var(--text);font-family:inherit;font-size:.9375rem;font-weight:600;line-height:1.2;text-decoration:none;cursor:pointer}
.danger{background:var(--danger);border-color:var(--danger);color:#fff}.primary{background:var(--link);border-color:var(--link);color:var(--card)}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}
@media (max-width:36rem){.actions .button{width:100%}}`;
const confirmationStyleHash = createHash('sha256').update(confirmationCss).digest('base64');

type ConfirmationState = 'question' | 'allowed' | 'gone' | 'signIn' | 'readOnly';
type ConfirmationPageParams = { title?: string; artifactId?: string; releaseId?: string | null;
  expiresAt?: Date; path?: string };

/** One readable page per confirmation outcome, in the browser's language: question, allowed, gone, sign-in, read-only. Plain, no script. */
function confirmationPage(language: 'fr' | 'en', status: number, state: ConfirmationState,
  params: ConfirmationPageParams = {}): Response {
  const fr = language === 'fr';
  const title = escapeHtml(params.title ?? '');
  const heading = state === 'question' ? (fr ? `Supprimer « ${title} » ?` : `Delete “${title}”?`)
    : state === 'allowed' ? (fr ? 'Suppression autorisée' : 'Deletion allowed')
    : state === 'gone' ? (fr ? 'Cette demande n’est plus valable' : 'This request is no longer valid')
    : state === 'signIn' ? (fr ? 'Connectez-vous pour continuer' : 'Sign in to continue')
    : (fr ? 'Pages en lecture seule pour le moment' : 'Pages is read-only for now');
  const minutes = params.expiresAt ? Math.max(1, Math.ceil((params.expiresAt.getTime() - Date.now()) / 60_000)) : 1;
  const minuteWord = `minute${minutes > 1 ? 's' : ''}`;
  let body = '';
  if (state === 'question') {
    const version = params.releaseId == null ? (fr ? 'aucune (page jamais publiée)' : 'none (never published)')
      : escapeHtml(params.releaseId.slice(0, 8));
    body = `<p>${fr ? 'Une IA connectée à votre compte le demande.' : 'An AI connected to your account is asking for this.'} <a href="/p/${escapeHtml(params.artifactId ?? '')}">${fr ? 'Voir la page' : 'View the page'}</a></p>
<ul>
<li>${fr ? 'Son lien et toutes ses versions disparaîtront.' : 'Its link and all its versions will be gone.'}</li>
<li>${fr ? 'Ses commentaires ne seront plus accessibles.' : 'Its comments will no longer be available.'}</li>
<li>${fr ? 'Personne ne pourra la récupérer.' : 'No one will be able to recover it.'}</li>
</ul>
<p><strong>${fr ? 'Ce bouton donne votre accord. Il ne supprime pas encore la page.' : 'This button gives your approval. It does not delete the page yet.'}</strong> ${fr ? 'Écrivez ensuite « J’ai confirmé » à l’IA : elle terminera la suppression.' : 'Then write “I confirmed” to the AI, and it will finish the deletion.'}</p>
<p class="soft">${fr ? `La demande se terminera d’elle-même dans ${minutes} ${minuteWord}. Version de la page : ${version}.` : `The request will end by itself in ${minutes} ${minuteWord}. Page version: ${version}.`}</p>
<div class="actions">
<form method="post"><button class="button danger" type="submit">${fr ? 'Autoriser la suppression' : 'Allow the deletion'}</button></form>
<a class="button" href="/">${fr ? 'Ne pas supprimer' : 'Do not delete'}</a>
</div>`;
  } else if (state === 'allowed') {
    body = `<p><strong>${fr ? `« ${title} » n’est pas encore supprimée.` : `“${title}” is not deleted yet.`}</strong> ${fr ? 'Retournez dans votre conversation et écrivez « J’ai confirmé » à l’IA : elle terminera la suppression.' : 'Go back to your conversation and write “I confirmed” to the AI. It will finish the deletion.'}</p>
<p class="soft">${fr ? `Accord valable encore ${minutes} ${minuteWord}. Ensuite, il faudra refaire la demande.` : `Approval valid for ${minutes} more ${minuteWord}. After that, the request must be made again.`}</p>
<div class="actions"><a class="button" href="/">${fr ? 'Voir vos pages' : 'View your pages'}</a></div>`;
  } else if (state === 'gone') {
    body = `<p>${fr ? 'Elle a expiré, elle a déjà servi, la page a changé, ou elle vient d’un autre compte.' : 'It expired, it was already used, the page changed, or it belongs to another account.'}</p>
<p>${fr ? 'Si la page existe encore, redemandez sa suppression à l’IA. Elle vous donnera un nouveau lien.' : 'If the page still exists, ask the AI again to delete it. It will give you a new link.'}</p>
<div class="actions"><a class="button" href="/">${fr ? 'Voir vos pages' : 'View your pages'}</a></div>`;
  } else if (state === 'signIn') {
    body = `<p>${fr ? 'Une IA demande la suppression d’une page. Connectez-vous avec le compte utilisé par cette IA : vous reviendrez ici pour décider.' : 'An AI is asking to delete a page. Sign in with the account that AI uses. You will come back here to decide.'}</p>
<div class="actions"><a class="button primary" href="/auth/login?return_to=${escapeHtml(encodeURIComponent(params.path ?? '/'))}">${fr ? 'Se connecter' : 'Sign in'}</a><a class="button" href="/">${fr ? 'Voir vos pages' : 'View your pages'}</a></div>`;
  } else {
    body = `<p>${fr ? 'La suppression est temporairement impossible. Réessayez plus tard.' : 'Deletion is temporarily unavailable. Try again later.'}</p>
<div class="actions"><a class="button" href="/">${fr ? 'Voir vos pages' : 'View your pages'}</a></div>`;
  }
  return new Response(`<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title>
<style>${confirmationCss}</style>
</head>
<body>
<main>
<h1>${heading}</h1>
${body}
</main>
</body>
</html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${confirmationStyleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` } });
}

/** What a call asks of the stored files. Only this stays in the heap while the call waits: its JSON is parsed again after. */
type StorageNeed = { edits: boolean; uploadId?: string; artifactId?: string; releaseId?: string };
const text = (value: unknown) => typeof value === 'string' ? value : undefined;

/** Undefined, unless the call reads whole files back from the storage: they weigh as much as their upload did. */
function storageNeed(name: unknown, input: unknown): StorageNeed | undefined {
  const args = (input ?? {}) as Record<string, unknown>;
  const artifactId = text(args.artifactId);
  switch (name) {
    case 'artifacts_commit_upload': return { edits: false, uploadId: text(args.uploadId) };
    case 'artifacts_revert': return { edits: false, artifactId, releaseId: text(args.targetReleaseId) };
    case 'artifacts_publish':
      return args.edits === undefined ? undefined : { edits: true, artifactId, releaseId: text(args.expectedCurrentReleaseId) };
    case 'artifacts_publish_bundle':
    case 'artifacts_publish_bundle_v2':
      return args.assets !== undefined || args.keepUnmodifiedPaths === true ? { edits: false } : undefined;
  }
}

export function createPagesArtifactRoutes(host: PagesArtifactHost, readOnly = false, browserUpload = false,
  mcpAuth: McpAuth | null = null, comments: ArtifactComments | null = null, follow: CommentsFollowPort | null = null) {
  const uploadPageEnabled = (name: ArtifactsToolName) => browserUpload || name !== 'artifacts_create_upload_page';
  const allowedDuringCutover = (name: ArtifactsToolName) =>
    scopeFor(name) === readScope && name !== 'artifacts_lookup_people';
  const manifest = createArtifactsManifest({ profile: host.profile, displayName: 'Pages' });
  // The Pages profile requires the compare-and-swap release on these three tools; the listed schema says so here only.
  const casRequired = new Set(['artifacts_publish', 'artifacts_delete', 'artifacts_revert']);
  // Pages-local descriptions for clients that ignore `instructions`; the shared definitions stay frozen.
  const localDescriptions: Partial<Record<ArtifactsToolName, string>> = {
    artifacts_ensure: 'Pages: create a new page or find the existing page with the same bindingName. '
      + 'Give bindingName and idempotencyKey; a new page also takes a title. The same bindingName returns the same page; '
      + 'if that page was deleted the answer is gone: use a new bindingName.',
    artifacts_delete: 'Pages: ask to permanently delete a page. Call with artifactId, expectedCurrentReleaseId '
      + '(the current release) and idempotencyKey: the answer is confirmation_required with a managementUrl. '
      + 'Give that URL to the user and wait: only the user may open it and approve, never you, even with a browser tool. '
      + 'When the user says it is done, repeat the same call with the same idempotencyKey plus confirmationRef.',
  };
  const tools = new Map((manifest.tools as readonly { name: ArtifactsToolName }[]).map(({ name }) => {
    const { inputSchema, outputSchema, mutability } = ARTIFACTS_TOOL_DEFINITIONS[name];
    const description = localDescriptions[name] ?? ARTIFACTS_TOOL_DEFINITIONS[name].description;
    const listedSchema = casRequired.has(name) ? { ...inputSchema,
      required: [...new Set([...(inputSchema.required as string[] ?? []), 'expectedCurrentReleaseId'])] } : inputSchema;
    return [name, { name, description, inputSchema: listedSchema, outputSchema, annotations: {
      readOnlyHint: mutability === 'read-only', destructiveHint: name === 'artifacts_delete',
    } }] as const;
  }));

  // Pages-local tools. The list is read-only, so it stays available during the read-only cutover; the others do not.
  const commentTools = new Map<string, { name: string }>([commentsListTool, commentsFollowTool,
    ...commentsWriteTools].map((tool) => [tool.name, tool]));
  const commentScope = (name: string) => name === COMMENTS_LIST_TOOL_NAME ? readScope : writeScope;

  // The place for large bodies also covers bytes read from the storage. A call whose files are known to
  // be small does without it, so that it never waits: a small staged file, a revert to a small release or
  // an edit of one. Their size comes from the storage; everywhere else it is only declared, or not known
  // before the bytes are loaded.
  // Returns the refusal of an edit whose release would end the process.
  async function claimStorage({ edits, uploadId, artifactId, releaseId }: StorageNeed, actor: Actor, turn: Turn) {
    if (uploadId !== undefined && await isSmallUpload(uploadId)) return;
    const release = artifactId !== undefined && releaseId !== undefined ? await releaseSize(artifactId, releaseId, actor) : undefined;
    if (edits && release && release.text / maxEditedTextBytes + release.other / maxEditedOtherBytes > 1) {
      return Response.json({ code: 'release_too_large_to_edit', message: 'The files of this version are too large to edit in place: ' +
        `at most ${maxEditedTextBytes / 2 ** 20} MiB of text or ${maxEditedOtherBytes / 2 ** 20} MiB of other files, counted together. ` +
        'Publish the whole page again with signed uploads (artifacts_create_upload) or with the publication form.' }, { status: 413 });
    }
    // An edit of another release than the current one ends in a conflict, which loads the current one.
    if (release && release.text + release.other <= largeBodyBytes && (!edits || await isCurrent(artifactId, releaseId, actor))) return;
    await turn(userKeyFor(actor.iss, actor.sub));
  }

  // The signed upload address accepts exactly this number of bytes.
  async function isSmallUpload(uploadId: string) {
    const session = uploadIdPattern.test(uploadId) ? await host.upload.sessions.get(uploadId) : undefined;
    return session !== undefined && session.maxSize <= largeBodyBytes;
  }

  async function releaseSize(artifactId: string, releaseId: string, actor: Actor) {
    const size = { text: 0, other: 0 };
    let cursor: string | undefined;
    do {
      const listed = await host.invoke('artifacts_list_assets',
        { artifactId, releaseId, state: 'released', limit: 100, ...(cursor && { cursor }) }, actor);
      if (!listed.ok) return;
      const page = listed.result.body as { releaseId?: string; nextCursor?: string; assets: { mimeType: string; size: number }[] };
      if (page.releaseId !== releaseId) return;
      for (const file of page.assets) size[TEXT_MIME_RE.test(file.mimeType) ? 'text' : 'other'] += file.size;
      cursor = page.nextCursor;
    } while (cursor);
    return size;
  }

  async function isCurrent(artifactId: unknown, releaseId: unknown, actor: Actor) {
    const found = await host.invoke('artifacts_list_assets', { artifactId, state: 'released', limit: 1 }, actor);
    return found.ok && (found.result.body as { releaseId?: string }).releaseId === releaseId;
  }

  async function mcp(request: Request, actor: Actor, read: ReadJson, turn: Turn) {
    const { message, need } = await read((input, again) => {
      const { name, arguments: args } = (input.params ?? {}) as Record<string, unknown>;
      const need = input.method === 'tools/call' ? storageNeed(name, args) : undefined;
      if (!need) return { message: input };
      again();
      return { need, message: { jsonrpc: input.jsonrpc, id: input.id, method: input.method, params: { name } } as Record<string, unknown> };
    });
    const id = message.id;
    const failure = (code: number, message: string) => Response.json({
      jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null, error: { code, message },
    });
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (id !== undefined && typeof id !== 'number' && typeof id !== 'string')) {
      return failure(-32600, 'Invalid Request');
    }
    if (id === undefined) return new Response(null, { status: 202 });
    const params = message.params;
    if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
      return failure(-32602, 'Invalid params');
    }
    const args = (params ?? {}) as Record<string, unknown>;
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    const version = request.headers.get('mcp-protocol-version');
    if (version && !protocolVersions.includes(version)) return error(400, 'invalid_protocol_version');
    switch (message.method) {
      case 'initialize': return reply({ protocolVersion: typeof args.protocolVersion === 'string' &&
        protocolVersions.includes(args.protocolVersion) ? args.protocolVersion : protocolVersions[0],
      capabilities: { tools: {} }, instructions: simpleCycleInstructions,
      serverInfo: { name: 'pages', version: manifest.version } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: [...tools.values(), ...commentTools.values()].filter(({ name }) => commentTools.has(name) ?
        actor.scopes.includes(commentScope(name)) && (!readOnly || commentScope(name) === readScope) :
        actor.scopes.includes(scopeFor(name as ArtifactsToolName)) && (!readOnly || allowedDuringCutover(name as ArtifactsToolName)) &&
        uploadPageEnabled(name as ArtifactsToolName)) });
      case 'tools/call': {
        if (typeof args.name === 'string' && commentTools.has(args.name)) {
          const scope = commentScope(args.name);
          if (!actor.scopes.includes(scope)) {
            if (mcpAuth) {
              return mcpAuth.challenge(new McpAuthError(403, 'insufficient_scope',
                `Missing required scope: ${scope}.`, { requiredScopes: [scope] }));
            }
            return error(403, 'insufficient_scope');
          }
          if (readOnly && scope === writeScope) return error(503, 'pages_read_only');
          const deps = { get: (artifactId: string) => host.invoke('artifacts_get', { artifactId }, actor), comments, follow, signal: request.signal };
          const outcome = await (args.name === COMMENTS_LIST_TOOL_NAME ? runCommentsList(args.arguments ?? {}, actor, deps)
            : args.name === COMMENTS_FOLLOW_TOOL_NAME ? runCommentsFollow(args.arguments ?? {}, actor, deps)
            : runCommentsWrite(args.name as CommentsWriteToolName, args.arguments ?? {}, actor, deps));
          return reply({ isError: !outcome.ok, structuredContent: outcome.body,
            content: [{ type: 'text', text: JSON.stringify(outcome.body) }] });
        }
        const name = args.name as ArtifactsToolName;
        if (!tools.has(name)) return failure(-32602, 'Unknown tool');
        if (!actor.scopes.includes(scopeFor(name))) {
          if (mcpAuth) {
            return mcpAuth.challenge(new McpAuthError(403, 'insufficient_scope',
              `Missing required scope: ${scopeFor(name)}.`, { requiredScopes: [scopeFor(name)] }));
          }
          return error(403, 'insufficient_scope');
        }
        if (readOnly && !allowedDuringCutover(name)) return error(503, 'pages_read_only');
        if (!uploadPageEnabled(name)) return error(503, 'browser_upload_unavailable');
        const refused = need && await claimStorage(need, actor, turn);
        if (refused) return refused;
        const input = need ? await read(({ params }) => (params as Record<string, unknown>).arguments) : args.arguments;
        const result = await host.invoke(name, input ?? {}, actor);
        const projected = projectArtifactHttpOutcome(result, true).body;
        return reply({ isError: !result.ok, structuredContent: projected,
          content: [{ type: 'text', text: JSON.stringify(projected) }] });
      }
      default: return failure(-32601, 'Method not found');
    }
  }

  async function upload(request: Request, actor: Actor, match: RegExpExecArray,
    read: ReadJson, turn: Turn) {
    const { origin } = new URL(request.url);
    const [ , pageSessionId, operation, uploadId ] = match;
    const method = request.method;
    const navigation = method === 'GET' && !operation;
    const fetchSite = request.headers.get('sec-fetch-site');
    const suppliedOrigin = request.headers.get('origin');
    if ((suppliedOrigin !== null && suppliedOrigin !== origin) ||
        (!navigation && (fetchSite !== 'same-origin' || request.headers.get('x-artifact-upload') !== '1')) ||
        (method === 'POST' && suppliedOrigin !== origin)) return error(403, 'origin_forbidden');
    const { pages, service, signer, s3Origins } = host.upload;
    const row = await pages.get(pageSessionId);
    if (!row || row.ownerId !== userKeyFor(actor.iss, actor.sub) || row.storageScopeId !== host.storageScopeId) {
      return error(404, 'not_found');
    }
    if (row.state === 'closed' || row.state === 'expired' || Date.parse(row.expiresAt) <= Date.now()) {
      return error(410, 'page_expired');
    }
    const target = await host.invoke('artifacts_get', { artifactId: row.artifactId }, actor);
    if (!target.ok || (target.result.body as { permissions?: { write?: boolean } }).permissions?.write !== true) {
      return error(404, 'not_found');
    }
    try {
      if (navigation) {
        // The document and the header come from one render so the inline script
        // and style carry the nonce the header authorizes.
        const { html, csp } = renderUploadPageDocument({ s3Origins });
        return new Response(html, { headers: {
          'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp,
        } });
      }
      if (method === 'POST' && operation === '/exchange') {
        const token = await read((input) => input.token);
        if (typeof token !== 'string' || !token) return error(400, 'invalid_request');
        const exchanged = await service.exchange({ pageSessionId, token, origin });
        return Response.json({ ok: true, maxAgeSeconds: exchanged.maxAgeSeconds }, {
          headers: { 'Set-Cookie': exchanged.cookie },
        });
      }
      const cookie = request.headers.get('cookie') ?? '';
      const value = parseUploadPageCookie(cookie);
      if (!value) return error(403, 'forbidden_page');
      try {
        if (signer.verify(value) !== pageSessionId) return error(403, 'forbidden_page');
      } catch {
        return error(403, 'forbidden_page');
      }
      const call = { cookie, origin, customHeader: true, artifactId: row.artifactId };
      if (method === 'GET' && operation === '/files') return Response.json({
        assets: (await service.listStaged(call)).map(({ uploadId, path, mimeType, size, digest }) =>
          ({ uploadId, path, mimeType, size, digest })),
      });
      if (method !== 'POST' || (operation !== '/files' && !uploadId)) return error(405, 'method_not_allowed');
      // Only these fields: the request may wait for its turn.
      const { path, mimeType, size, digest, idempotencyKey } = await read((input) =>
        ({ path: input.path, mimeType: input.mimeType, size: input.size, digest: input.digest, idempotencyKey: input.idempotencyKey }));
      if (typeof path !== 'string' || typeof mimeType !== 'string' || typeof size !== 'number') {
        return error(400, 'invalid_request');
      }
      if (!uploadId) {
        const { stagingKey: _internal, ...file } = await service.createFile({ ...call, path, mimeType, size });
        return Response.json(file, { status: 201 });
      }
      if (typeof digest !== 'string' || typeof idempotencyKey !== 'string') return error(400, 'invalid_request');
      if (!await isSmallUpload(uploadId)) await turn(userKeyFor(actor.iss, actor.sub));
      const committed = await service.commitFile({ ...call, path, mimeType, size, digest, idempotencyKey, uploadId });
      return Response.json({ path, mimeType, size, digest, uploadId: committed.uploadId });
    } catch (cause) {
      if (pathIsStaged(cause)) {
        return Response.json({ code: 'path_already_staged',
          message: 'A file is already staged at this path. Commit the same upload again with another path.' }, { status: 409 });
      }
      const message = cause instanceof Error ? cause.message : '';
      if (/expired/.test(message)) return error(410, 'page_expired');
      if (/not open|idempotency conflict/.test(message)) return error(409, 'page_conflict');
      if (/forbidden|token mismatch/.test(message)) return error(403, 'forbidden_page');
      if (/quota exceeded/.test(message)) return error(429, 'rate_limited');
      if (/^invalid|^unsupported/.test(message)) return error(400, 'invalid_request');
      throw cause;
    }
  }

  /** `turn` waits for the single place for large bodies, and throws when it does not come in time. */
  return async (request: Request, read: ReadJson,
    turn: Turn = async () => undefined): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const uploadMatch = uploadPath.exec(path);
    const confirmationMatch = confirmationPath.exec(path);
    const name = path.slice(5) as ArtifactsToolName;
    const tool = path.startsWith('/api/') && tools.has(name) &&
      !['artifacts_lookup_people', 'artifacts_list_access', 'artifacts_set_access'].includes(name);
    if (!tool && !uploadMatch && !confirmationMatch && path !== pagesMcpPath) return;
    const method = request.method;
    const bearer = request.headers.has('authorization');
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== url.origin) return error(403, 'origin_forbidden');
    if (path === pagesMcpPath && method !== 'POST') return error(405, 'method_not_allowed');
    if (path === pagesMcpPath && !bearer && !mcpAuth) {
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
    }
    if ((uploadMatch || confirmationMatch) && bearer) return error(401, 'cookie_required');
    // MCP discovery clients do not send an Origin header: an unauthenticated
    // MCP call must reach the verifier so it is challenged with the
    // resource-metadata URL, not refused as a cross-origin browser POST.
    const mcpDiscovery = mcpAuth && path === pagesMcpPath;
    if (method === 'POST' && !bearer && !mcpDiscovery &&
        (origin !== url.origin || request.headers.get('sec-fetch-site') !== 'same-origin')) {
      return error(403, 'origin_forbidden');
    }
    if (path === pagesMcpPath && mcpAuth) {
      let actor: Actor;
      try {
        actor = await verifyPagesMcpActor(mcpAuth, request);
      } catch (challengeError) {
        return mcpAuth.challenge(challengeError);
      }
      if (!actor.scopes.some((scope) => scope === readScope || scope === writeScope)) {
        return mcpAuth.challenge(new McpAuthError(403, 'insufficient_scope',
          'Missing required scope.', { requiredScopes: [readScope] }));
      }
      return mcp(request, actor, read, turn);
    }
    const actor = await host.actor(request);
    const navigation = confirmationMatch !== null && request.headers.get('sec-fetch-mode') === 'navigate';
    const language = confirmationLocale(request.headers.get('accept-language'));
    if (!actor && navigation) return confirmationPage(language, 401, 'signIn', { path });
    if (!actor) return path === pagesMcpPath
      ? new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }) : error(401, 'unauthorized');
    if (path === pagesMcpPath) {
      if (!actor.scopes.some((scope) => scope === readScope || scope === writeScope)) return error(403, 'insufficient_scope');
      return mcp(request, actor, read, turn);
    }
    if (uploadMatch || confirmationMatch) {
      if (!actor.scopes.includes(writeScope)) return error(403, 'forbidden');
      if (readOnly) return navigation ? confirmationPage(language, 503, 'readOnly') : error(503, 'pages_read_only');
      if (uploadMatch) return browserUpload ? upload(request, actor, uploadMatch, read, turn) : error(503, 'browser_upload_unavailable');
      const ref = confirmationMatch![1];
      const actorId = userKeyFor(actor.iss, actor.sub);
      if (method !== 'GET' && method !== 'POST') return error(405, 'method_not_allowed');
      const challenge = await host.confirmation.read(ref, actorId);
      if (!challenge || (method === 'POST' && !await host.confirmation.approve(ref, actorId))) {
        return navigation ? confirmationPage(language, 404, 'gone') : error(404, 'not_found');
      }
      if (method === 'POST' && !navigation) return new Response(null, { status: 204 });
      const fetched = await host.invoke('artifacts_get', { artifactId: challenge.artifactId }, actor).catch(() => undefined);
      const fetchedBody = fetched?.ok ? fetched.result.body as { title?: unknown; metadata?: { title?: unknown } } : undefined;
      const fetchedTitle = typeof fetchedBody?.title === 'string' && fetchedBody.title ? fetchedBody.title
        : typeof fetchedBody?.metadata?.title === 'string' ? fetchedBody.metadata.title : undefined;
      const expiresAt = challenge.expiresAt instanceof Date ? challenge.expiresAt : new Date(challenge.expiresAt);
      return confirmationPage(language, 200, method === 'POST' ? 'allowed' : 'question', {
        title: fetchedTitle ?? challenge.artifactId.slice(0, 8), artifactId: challenge.artifactId,
        releaseId: challenge.expectedCurrentReleaseId, expiresAt,
      });
    }
    if (method !== (name === 'artifacts_get' ? 'GET' : 'POST')) return error(405, 'method_not_allowed');
    if (!actor.scopes.includes(scopeFor(name))) return error(403, 'forbidden');
    if (readOnly && !allowedDuringCutover(name)) return error(503, 'pages_read_only');
    if (!uploadPageEnabled(name)) return error(503, 'browser_upload_unavailable');
    const take = ({ workspaceRef, ...args }: Record<string, unknown>, again?: () => void) => {
      const need = again && storageNeed(name, args);
      if (need) again();
      return need ? { workspaceRef, need } : { workspaceRef, args };
    };
    const { workspaceRef, need, args = {} } = method === 'GET' ? take(Object.fromEntries(url.searchParams)) : await read(take);
    if (workspaceRef !== undefined && workspaceRef !== 'personal') return error(403, 'forbidden');
    const refused = need && await claimStorage(need, actor, turn);
    if (refused) return refused;
    const input = need ? await read(({ workspaceRef: _checked, ...given }) => given) : args;
    const result = projectArtifactHttpOutcome(await host.invoke(name, input, actor), true);
    return Response.json(result.body, { status: result.status });
  };
}
