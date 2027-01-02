import { projectArtifactHttpOutcome, type ArtifactApp } from '@sentropic/artifacts/http';
import { ARTIFACTS_TOOL_DEFINITIONS, createArtifactsManifest, type ArtifactsToolName } from '@sentropic/artifacts/mcp-core';
import { parseUploadPageCookie, renderUploadPageDocument } from '@sentropic/artifacts/server/upload-page';
import { TEXT_MIME_RE } from '@sentropic/artifacts/server/mime';
import { McpAuthError, type McpAuth } from '@sentropic/mcp-auth';
import { userKeyFor } from '../adapters/s3.ts';
import type { SiteActor } from '../ports.ts';
import { largeBodyBytes, maxEditedOtherBytes, maxEditedTextBytes } from '../body-admission.ts';
import { setAccessTool } from './access-tool.ts';
import type { createPagesArtifactApplication } from './artifact-application.ts';
import { deleteConfirmationPath } from './delete-confirmation.ts';
import { COMMENTS_FOLLOW_TOOL_NAME, COMMENTS_LIST_TOOL_NAME, commentsFollowTool, commentsListTool, commentsWriteTools,
  runCommentsFollow, runCommentsList, runCommentsWrite,
  type ArtifactComments, type CommentsFollowPort, type CommentsWriteToolName } from './comments-tool.ts';
import { COMMENTS_CREATE_TOOL_NAME, commentsCreateTool, runCommentsCreate } from './comments-create-tool.ts';
import { deletePage } from './delete-page.ts';
import { domainLanguage } from './domain-messages.ts';
import { domainTools, getDomainTool, isDomainTool } from './domain-tool-definitions.ts';
import { runDomainTool, type DomainTools } from './domain-tools.ts';
import { inviteTools, isInviteTool, runInviteTool, type PageInvitations } from './invite-tool.ts';
import { verifyPagesMcpActor } from './mcp-auth.ts';
import type { PublicPages } from './public-pages.ts';
import { runVisibilityTool, visibilityTool, withVisibility } from './visibility-tool.ts';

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
  + 'access_denied on every call: ask the user to sign in once on the Pages site. '
  + 'After each publication, do what `listening` says, so that the owner\'s comments reach you. '
  + 'When the user asks you to process the comments of a page, call artifacts_comments_list with waiting: true, act, then answer each thread with its `seen`.';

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
  invoke(tool: ArtifactsToolName, args: unknown, actor: Actor, listVisibility?: boolean): ReturnType<ArtifactApp['execute']>;
};

const error = (status: number, code: string) => Response.json({ code }, { status });
/** The database holds one staged file for each path of an artifact. */
const pathIsStaged = (cause: unknown) => cause instanceof Error && 'code' in cause && cause.code === '23505' &&
  'constraint' in cause && cause.constraint === 'staged_files_artifact_id_path_key';
const scopeFor = (name: ArtifactsToolName) => ARTIFACTS_TOOL_DEFINITIONS[name].mutability === 'read-only' ? readScope : writeScope;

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

const publishTools = new Set(['artifacts_publish', 'artifacts_publish_bundle',
  'artifacts_publish_bundle_v2', 'artifacts_revert']);
const listeningThen = {
  on: 'If session is you, keep the command running, or start it again if it has ended. ' +
    'If not, leave the other one in place unless the user asks.',
  quiet: 'Start the command now, in the background. When it prints a public key, call artifacts_comments_follow with it. ' +
    'When it ends, do what its last line says. No terminal: nothing to start.',
  nobody: 'Start the command now, in the background. When it prints a public key, call artifacts_comments_follow with it. ' +
    'When it ends, do what its last line says. No terminal: nothing to start.',
  stopped: 'The owner stopped the sending on the page. Start nothing, and tell the user.',
} as const;

/**
 * Adds `listening` to the answers of the four tools that publish, for the page
 * owner alone, in the manner of withVisibility. A state that cannot be read
 * leaves the answer unchanged: it never fails a publication.
 */
export async function withListening(tool: string, outcome: Awaited<ReturnType<ArtifactApp['execute']>>,
  follow: CommentsFollowPort, actor: SiteActor, site: string) {
  if (!outcome.ok || !publishTools.has(tool) || !follow.listeningFor) return outcome;
  const body = outcome.result.body as Record<string, unknown> & { artifactId?: unknown };
  if (typeof body?.artifactId !== 'string') return outcome;
  const artifactId = body.artifactId;
  const display = await follow.listeningFor(artifactId, actor).catch(() => null);
  if (!display) return outcome;
  const listening = {
    state: display.state, session: display.session,
    lastSeen: display.lastSeen === null ? null : new Date(display.lastSeen).toISOString(),
    command: `cluster-mesh pages follow --site ${site} --page ${artifactId} --as <your instance> --once`,
    then: listeningThen[display.state],
  };
  return { ...outcome, result: { ...outcome.result, body: { ...body, listening } } };
}

export function createPagesArtifactRoutes(host: PagesArtifactHost, readOnly = false, browserUpload = false,
  mcpAuth: McpAuth | null = null, comments: ArtifactComments | null = null,
  invitations: PageInvitations | null = null, publicPages: PublicPages | null = null,
  follow: CommentsFollowPort | null = null, domains: DomainTools | null = null) {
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
    const { outputSchema, mutability } = ARTIFACTS_TOOL_DEFINITIONS[name];
    const base = name === 'artifacts_set_access' ? setAccessTool : ARTIFACTS_TOOL_DEFINITIONS[name];
    const { inputSchema } = base;
    const description = localDescriptions[name] ?? base.description;
    const listedSchema = casRequired.has(name) ? { ...inputSchema,
      required: [...new Set([...(inputSchema.required as string[] ?? []), 'expectedCurrentReleaseId'])] } : inputSchema;
    return [name, { name, description, inputSchema: listedSchema, outputSchema, annotations: {
      readOnlyHint: mutability === 'read-only', destructiveHint: name === 'artifacts_delete',
    } }] as const;
  }));

  // Pages-local tools. The list is read-only, so it stays available during the read-only cutover; the others do not.
  const localTools = new Map<string, { name: string }>([commentsListTool, commentsFollowTool, ...commentsWriteTools,
    ...inviteTools, ...(publicPages ? [visibilityTool] : [])].map((tool) => [tool.name, tool]));
  const localScope = (name: string) => name === COMMENTS_LIST_TOOL_NAME || name === getDomainTool ? readScope : writeScope;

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
    const language = domainLanguage(request.headers.get('accept-language'));
    const availableDomains = domains && publicPages ? domainTools(language) : [];
    const createComment = commentsCreateTool(language);
    switch (message.method) {
      case 'initialize': return reply({ protocolVersion: typeof args.protocolVersion === 'string' &&
        protocolVersions.includes(args.protocolVersion) ? args.protocolVersion : protocolVersions[0],
      capabilities: { tools: {} }, instructions: simpleCycleInstructions,
      serverInfo: { name: 'pages', version: manifest.version } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: [
        ...[...tools.values()].filter(({ name }) => actor.scopes.includes(scopeFor(name)) &&
          (!readOnly || allowedDuringCutover(name)) && uploadPageEnabled(name)),
        ...[...localTools.values(), createComment, ...availableDomains].filter(({ name }) =>
          actor.scopes.includes(localScope(name)) && (!readOnly || localScope(name) === readScope)),
      ] });
      case 'tools/call': {
        if (typeof args.name === 'string' && (localTools.has(args.name) || args.name === COMMENTS_CREATE_TOOL_NAME || availableDomains.some(({ name }) => name === args.name))) {
          const scope = localScope(args.name);
          if (!actor.scopes.includes(scope)) {
            if (mcpAuth) {
              return mcpAuth.challenge(new McpAuthError(403, 'insufficient_scope',
                `Missing required scope: ${scope}.`, { requiredScopes: [scope] }));
            }
            return error(403, 'insufficient_scope');
          }
          if (readOnly && scope === writeScope) return error(503, 'pages_read_only');
          // The tool above already passed its own scope gate; artifacts_get alone would refuse
          // a write-only token before its write permission can be read.
          const readingActor = actor.scopes.includes(readScope) ? actor : { ...actor, scopes: [...actor.scopes, readScope] };
          const get = (artifactId: string) => host.invoke('artifacts_get', { artifactId }, readingActor);
          const deps = { get, comments, follow, signal: request.signal };
          const site = new URL(request.url).origin;
          const outcome = await (isInviteTool(args.name)
            ? runInviteTool(args.name, args.arguments ?? {}, actor, { get, invitations, site })
            : domains && publicPages && isDomainTool(args.name) ? runDomainTool(args.name, args.arguments ?? {}, actor, {
              get, checkAccount: () => host.invoke('artifacts_list', { limit: 1 }, readingActor), domains, publicPages, language,
            })
            : publicPages && args.name === visibilityTool.name ? runVisibilityTool(args.arguments ?? {}, actor, publicPages, site)
            : args.name === COMMENTS_LIST_TOOL_NAME ? runCommentsList(args.arguments ?? {}, actor, deps)
            : args.name === COMMENTS_FOLLOW_TOOL_NAME ? runCommentsFollow(args.arguments ?? {}, actor, deps)
            : args.name === COMMENTS_CREATE_TOOL_NAME ? runCommentsCreate(args.arguments ?? {}, actor, deps, language)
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
        const answered = await host.invoke(name, input ?? {}, actor);
        const visible = publicPages ? await withVisibility(name, answered, publicPages, userKeyFor(actor.iss, actor.sub)) : answered;
        const result = follow ? await withListening(name, visible, follow, actor, new URL(request.url).origin) : visible;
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
    // A person who opens the link, or presses its button, gets a page. The site posts to the same address and reads the status.
    if (confirmationMatch && (method === 'GET' || (method === 'POST' && request.headers.get('sec-fetch-dest') === 'document'))) {
      return deletePage(host.confirmation, confirmationMatch[1], { method, path, actor, readOnly,
        language: request.headers.get('accept-language') });
    }
    if (!actor) return path === pagesMcpPath
      ? new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }) : error(401, 'unauthorized');
    if (path === pagesMcpPath) {
      if (!actor.scopes.some((scope) => scope === readScope || scope === writeScope)) return error(403, 'insufficient_scope');
      return mcp(request, actor, read, turn);
    }
    if (uploadMatch || confirmationMatch) {
      if (!actor.scopes.includes(writeScope)) return error(403, 'forbidden');
      if (readOnly) return error(503, 'pages_read_only');
      if (uploadMatch) return browserUpload ? upload(request, actor, uploadMatch, read, turn) : error(503, 'browser_upload_unavailable');
      if (method !== 'POST') return error(405, 'method_not_allowed');
      return await host.confirmation.approve(confirmationMatch![1], userKeyFor(actor.iss, actor.sub))
        ? new Response(null, { status: 204 }) : error(404, 'not_found');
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
    const result = projectArtifactHttpOutcome(await host.invoke(name, input, actor,
      name === 'artifacts_list' && publicPages !== null), true);
    return Response.json(result.body, { status: result.status });
  };
}
