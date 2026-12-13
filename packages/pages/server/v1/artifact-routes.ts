import { randomUUID } from 'node:crypto';
import { projectArtifactHttpOutcome, type ArtifactApp } from '@sentropic/artifacts/http';
import { ARTIFACTS_TOOL_DEFINITIONS, ArtifactProfileInputError, createArtifactsManifest,
  type ArtifactsToolName } from '@sentropic/artifacts/mcp-core';
import { ArtifactOperationError, classifyArtifactFailure } from '@sentropic/artifacts/server/outcome-contract';
import { parseUploadPageCookie, renderUploadPageDocument } from '@sentropic/artifacts/server/upload-page';
import { McpAuthError, type McpAuth } from '@sentropic/mcp-auth';
import { maxFileBytes, maxReleaseBytes } from '../../core/src/ports/profile.ts';
import { STAGED_MARKER } from '../adapters/json-token-walker.ts';
import { ingestJsonStream, type ContentFieldSpec } from '../adapters/mcp-json-stream.ts';
import { userKeyFor } from '../adapters/s3.ts';
import { StagingLimitError, type StagedPublication } from '../adapters/staged-publication.ts';
import type { StagedContent } from '../adapters/staging.ts';
import type { SiteActor, StagedReleaseFile } from '../ports.ts';
import type { createPagesArtifactApplication } from './artifact-application.ts';
import type { StagedPublishInput } from './artifacts.ts';
import { deleteConfirmationPath } from './delete-confirmation.ts';
import { verifyPagesMcpActor } from './mcp-auth.ts';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const uploadPath = new RegExp(`^/api/v1/artifacts/upload/(${uuid})(/exchange|/files|/files/(${uuid})/commit)?$`);
const confirmationPath = new RegExp(`^${deleteConfirmationPath}(${uuid})$`);
export const pagesMcpPath = '/api/v1/mcp/apps/pages';
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const readScope = 'pages:artifacts:read';
const writeScope = 'pages:artifacts:write';

type Application = ReturnType<typeof createPagesArtifactApplication>;
type Actor = SiteActor & { scopes: readonly string[] };
export type PagesArtifactHost = Pick<Application, 'profile' | 'confirmation' | 'upload'> & {
  storageScopeId: string;
  actor(request: Request): Promise<Actor | null>;
  invoke(tool: ArtifactsToolName, args: unknown, actor: Actor): ReturnType<ArtifactApp['execute']>;
  /** M4 wiring — staged publication for the streaming seam; absent = no seam. */
  publishStaged?(input: StagedPublishInput, actor: Actor): ReturnType<ArtifactApp['execute']>;
};

const error = (status: number, code: string) => Response.json({ code }, { status });
const scopeFor = (name: ArtifactsToolName) => ARTIFACTS_TOOL_DEFINITIONS[name].mutability === 'read-only' ? readScope : writeScope;

/**
 * M5 — one ingestion failure under the operation that was actually walked.
 * Exported so the classification the seam applies to a walked request can be
 * asserted without a transport: the operation is the walked tool, never a
 * fixed publication name, and the status and body come from one projection.
 */
export function seamPublicationFailure(tool: string, cause: unknown) {
  const operation = tool.startsWith('artifacts_') ? tool.slice('artifacts_'.length) : tool;
  // The profile's own refusal is projected the way the artifacts executor
  // projects it, so a seam-level validation failure answers the public code and
  // status the pre-seam path answered instead of an unclassified 500.
  const failure = classifyArtifactFailure(cause, { invocationId: randomUUID(), operation,
    phase: cause instanceof ArtifactProfileInputError ? cause.phase : 'entry',
    commitState: 'not_committed' },
  (error) => error instanceof ArtifactProfileInputError
    ? new ArtifactOperationError(error.category, { publicDetails: error.details }) : undefined);
  const projected = projectArtifactHttpOutcome({ ok: false, failure }, true);
  return { operation, status: projected.status, body: projected.body };
}

export function createPagesArtifactRoutes(host: PagesArtifactHost, readOnly = false, browserUpload = false,
  mcpAuth: McpAuth | null = null, staged?: { publication: StagedPublication }) {
  const uploadPageEnabled = (name: ArtifactsToolName) => browserUpload || name !== 'artifacts_create_upload_page';
  const allowedDuringCutover = (name: ArtifactsToolName) =>
    scopeFor(name) === readScope && name !== 'artifacts_lookup_people';
  const manifest = createArtifactsManifest({ profile: host.profile, displayName: 'Pages' });
  const tools = new Map((manifest.tools as readonly { name: ArtifactsToolName }[]).map(({ name }) => {
    const { description, inputSchema, outputSchema, mutability } = ARTIFACTS_TOOL_DEFINITIONS[name];
    return [name, { name, description, inputSchema, outputSchema, annotations: {
      readOnlyHint: mutability === 'read-only', destructiveHint: name === 'artifacts_delete',
    } }] as const;
  }));

  // M4 wiring — streaming publication seam (design r2 §4.6). Publication
  // tools/call and HTTP publish routes are walked as they arrive: inline
  // file contents stage incrementally and reach the host as staged
  // references; the pre-parsed body reader never runs for them. Every
  // publication resolves through the one publication service. A variant that
  // cannot be expressed as staged references is refused, never re-inlined.
  const PUBLISH_TOOLS = new Set(['artifacts_publish', 'artifacts_publish_bundle', 'artifacts_publish_bundle_v2']);
  const CONTENT_FIELDS: readonly ContentFieldSpec[] = [
    { name: 'text', encoding: 'utf8' }, { name: 'bytes', encoding: 'byteArray' },
  ];
  /**
   * Wire budget of one publication body: the release itself, plus room for the
   * JSON escapes and the metadata around it. The retained object graph is
   * bounded separately — metadata characters, tokens, array items, staged
   * fields and the staged bytes themselves each carry their own limit, so a
   * small body cannot still ask for an unbounded allocation.
   */
  const SEAM_BODY_LIMIT = 4 * maxReleaseBytes + 1024 * 1024;
  const SEAM_METADATA_CHARS = 1024 * 1024;
  const SEAM_MAX_TOKENS = 200_000;
  const SEAM_MAX_ARRAY_ITEMS = 4096;
  const SEAM_MAX_STAGED_FIELDS = 256;
  const seamActive = staged !== undefined && host.publishStaged !== undefined;
  /** What the walk learned about the call before its content arrived. */
  type SeamIdentity = { id?: unknown; tool?: string; streaming?: boolean };
  /**
   * M3 — what a call may do, decided from its name alone. The walk consults
   * this the instant it sees `params.name`, before the content that follows can
   * be staged: a call is never streamed (and never staged) on the strength of
   * arguments whose authorization has not been decided yet.
   */
  type SeamVerdict = { kind: 'stream' } | { kind: 'parsed' }
    | { kind: 'unknown' } | { kind: 'forbidden'; scope: string }
    | { kind: 'read_only' } | { kind: 'unavailable' };
  /** Control flow inside a walk: this call is decided, stop staging it. */
  class SealedCall extends Error {
    readonly verdict: SeamVerdict;
    constructor(verdict: SeamVerdict) {
      super('walk sealed');
      this.name = 'SealedCall';
      this.verdict = verdict;
    }
  }
  type SeamOutcome = { kind: 'published'; result: Awaited<ReturnType<ArtifactApp['execute']>> }
    | { kind: 'failure'; cause: unknown };
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const isJsonFailure = (failure: unknown): boolean => failure instanceof Error &&
    (/^JSON request/.test(failure.message) || /^duplicate field/.test(failure.message) ||
      /^JSON number/.test(failure.message));
  /**
   * M5 — the bounds that describe how much there is, not how it is shaped. The
   * pre-seam reader refused such a request before it ever became a call, with
   * 413 `body_too_large`; the walker reaches the same conclusion on the wire,
   * so it answers the same contract instead of an envelope.
   */
  const volumeBound = (failure: unknown): boolean => failure instanceof StagingLimitError ||
    (failure instanceof Error && (/^publication body exceeds/.test(failure.message) ||
      /exceeds its \d+-byte bound|exceeds its \d+-byte limit/.test(failure.message) ||
      /^JSON metadata exceeds its \d+-character bound$/.test(failure.message) ||
      /^JSON request exceeds its \d+-token complexity bound$/.test(failure.message)));
  /** Structural refusals: valid JSON the walk cannot serve under its bounds. */
  const structuralBound = (failure: unknown): boolean => failure instanceof Error &&
    (/^JSON (nesting|array|object|key) exceeds/.test(failure.message) || /^unexpected /.test(failure.message) ||
      /^field .* was not consumed whole$/.test(failure.message) || /^byte array /.test(failure.message));
  /** The answer for a request the walk could not turn into a call at all. */
  const seamRejection = (failure: unknown): Response | undefined => {
    if (volumeBound(failure)) return error(413, 'body_too_large');
    if (isJsonFailure(failure)) return error(400, 'invalid_json');
    return structuralBound(failure) ? error(400, 'invalid_request') : undefined;
  };
  /** Index of a walker-minted staged marker; caller JSON can never forge one. */
  const stagedIndexOf = (value: unknown): number | undefined =>
    isRecord(value) && (value as Record<symbol, unknown>)[STAGED_MARKER] === true &&
      typeof value.$staged === 'number' ? value.$staged : undefined;

  /** The one authority decision for an MCP call, used by the walk and the dispatch. */
  const verdictFor = (name: unknown, actor: Actor): SeamVerdict => {
    const tool = typeof name === 'string' && tools.has(name as ArtifactsToolName)
      ? name as ArtifactsToolName : undefined;
    if (tool === undefined) return { kind: 'unknown' };
    const scope = scopeFor(tool);
    if (!actor.scopes.includes(scope)) return { kind: 'forbidden', scope };
    if (readOnly && !allowedDuringCutover(tool)) return { kind: 'read_only' };
    if (!uploadPageEnabled(tool)) return { kind: 'unavailable' };
    return PUBLISH_TOOLS.has(tool) ? { kind: 'stream' } : { kind: 'parsed' };
  };
  /** The transport answer for a verdict that refuses the call, in its shape. */
  const refuseVerdict = (verdict: SeamVerdict, id: unknown): Response | undefined => {
    const failure = (code: number, message: string) => Response.json({ jsonrpc: '2.0',
      id: typeof id === 'string' || typeof id === 'number' ? id : null, error: { code, message } });
    switch (verdict.kind) {
      case 'unknown': return failure(-32602, 'Unknown tool');
      case 'forbidden':
        return mcpAuth
          ? mcpAuth.challenge(new McpAuthError(403, 'insufficient_scope',
            `Missing required scope: ${verdict.scope}.`, { requiredScopes: [verdict.scope] }))
          : error(403, 'insufficient_scope');
      case 'read_only': return error(503, 'pages_read_only');
      case 'unavailable': return error(503, 'browser_upload_unavailable');
      default: return undefined;
    }
  };

  async function ingestStaged(bytes: AsyncIterable<Uint8Array>, identity: SeamIdentity,
    seal: (tool: string) => SeamVerdict, signal?: AbortSignal) {
    const publication = staged!.publication;
    const attemptId = randomUUID();
    const done: StagedContent[] = [];
    let total = 0;
    let stagedBytes = 0;
    const counted = async function* () {
      for await (const chunk of bytes) {
        total += chunk.byteLength;
        if (total > SEAM_BODY_LIMIT) {
          throw new StagingLimitError(`publication body exceeds its ${SEAM_BODY_LIMIT}-byte bound`);
        }
        yield chunk;
      }
    };
    try {
      const result = await ingestJsonStream<StagedContent>({ bytes: counted(), contentFields: CONTENT_FIELDS,
        // M3 — staging starts only once the seal has decided that this call
        // is a publication it may stream. Content that arrives before the
        // call's own name is therefore never staged: a request cannot
        // authorize the work it asks for by the order of its members.
        placeholders: true, active: () => identity.streaming === true,
        observe: (key, value, depth, container) => {
          // The identity of the call is learned before its content: the id at
          // depth 1 and the tool name at depth 2 are what a failure has to
          // answer with (M5) and what authorizes the staging that follows (M3).
          // Both are addressed exactly — a top-level `id`, a `params.name` — so
          // a same-named member elsewhere in the document decides nothing.
          if (depth === 1 && container === undefined && key === 'id' &&
              (typeof value === 'string' || typeof value === 'number')) {
            identity.id = value;
          }
          // Content staging is on by default and turned off by the seal: a
          // publication streams its content, an ordinary call keeps it as the
          // ordinary value it is (M3).
          if (depth === 2 && container === 'params' && key === 'name') {
            if (typeof value === 'string') identity.tool = value;
            const verdict = seal(typeof value === 'string' ? value : '');
            // The seal is the walk's authorization gate: a refusal stops the
            // walk before a byte is staged, and anything that is not a
            // publication leaves the document with no content fields at all —
            // an ordinary call is never staged, only read.
            identity.streaming = verdict.kind === 'stream';
            if (verdict.kind !== 'stream' && verdict.kind !== 'parsed') throw new SealedCall(verdict);
          }
        },
        limits: { maxDepth: 32, maxKeyChars: 1024, maxMetadataChars: SEAM_METADATA_CHARS,
          // Two different budgets, deliberately: the walker bounds what one body
          // may decode to, which is never more than the wire bound below, while
          // the release budget is the one enforced on the staged bytes in the
          // sink — where a refusal can still withdraw what it has sealed.
          maxContentBytes: SEAM_BODY_LIMIT, maxTokens: SEAM_MAX_TOKENS,
          maxArrayItems: SEAM_MAX_ARRAY_ITEMS, maxStagedFields: SEAM_MAX_STAGED_FIELDS,
          maxNumberChars: 64 },
        sink: async (field, chunks) => {
          const content = await publication.stageField({ field, bytes: chunks, attemptId, index: done.length,
            ...(signal === undefined ? {} : { signal }) });
          // The sealed version is registered before anything can refuse the
          // attempt: a reference the cleanup list does not hold is a version no
          // failure path can withdraw (N4).
          done.push(content);
          // The staged bytes are what the publication will reference, so their
          // aggregate — not the wire size — is the retained budget.
          stagedBytes += content.byteLength;
          if (stagedBytes > maxReleaseBytes) {
            throw new StagingLimitError(`publication content exceeds its ${maxReleaseBytes}-byte bound`);
          }
          return content;
        } });
      return { document: result.document, staged: result.staged };
    } catch (failure) {
      await publication.discard(done);
      throw failure;
    }
  }

  function seamFailure(tool: string, cause: unknown) {
    return seamPublicationFailure(tool, cause);
  }
  /** A tool error envelope: one shape for a success and for a refusal. */
  const toolEnvelope = (id: unknown, body: unknown, isError: boolean) => Response.json({ jsonrpc: '2.0',
    id: typeof id === 'string' || typeof id === 'number' ? id : null,
    result: { isError, structuredContent: body, content: [{ type: 'text', text: JSON.stringify(body) }] } });

  /** Binds each inline file entry to its staged reference, or `undefined`. */
  function stagedFilesFromArgs(args: Record<string, unknown>, stagedList: readonly StagedContent[])
    : StagedReleaseFile[] | undefined {
    if (!Array.isArray(args.files)) return undefined;
    const files: StagedReleaseFile[] = [];
    const used = new Set<number>();
    for (const entry of args.files) {
      if (!isRecord(entry)) return undefined;
      const marks = (['text', 'bytes'] as const).flatMap((key) => {
        const index = stagedIndexOf(entry[key]);
        return index === undefined ? [] : [index];
      });
      if (marks.length !== 1 || used.has(marks[0])) return undefined;
      used.add(marks[0]);
      const content = stagedList[marks[0]];
      if (content === undefined || typeof entry.path !== 'string' || typeof entry.mimeType !== 'string') {
        return undefined;
      }
      files.push({ path: entry.path, mime: entry.mimeType, size: content.byteLength, staged: content });
    }
    // R4 — exhaustive accounting: a staged reference no file entry consumed
    // is refused, never silently discarded around a publication.
    if (used.size !== stagedList.length) return undefined;
    return files;
  }

  /**
   * A publication variant the staged seam cannot serve from staged references
   * alone. It is refused rather than re-inlined: reconstructing the payload
   * (`TextDecoder.decode()`, `Array.from()`, a concatenated buffer) would put
   * the whole release back into this process, which the 192 MiB rule forbids
   * and which the record of the staging service cannot express.
   */
  function refuseVariant(tool: ArtifactsToolName, detail: string): SeamOutcome {
    // R4 — the refusal carries its own public code, so staged accounting is
    // distinguishable from profile validation and from generic failures.
    return { kind: 'failure', cause: new ArtifactOperationError('staged_content_unmatched',
      { cause: new Error(`${tool} cannot be published from staged references: ${detail}`) }) };
  }

  /**
   * Serves one publication from staged references. The profile still sees the
   * submitted structure — every file's path and declared type, one content
   * representation each — and the decoded-size budget is the one staging
   * enforced on each field, so no variant is re-inlined to be validated.
   */
  async function seamPublish(tool: ArtifactsToolName, args: Record<string, unknown>,
    stagedList: readonly StagedContent[], actor: Actor, signal?: AbortSignal): Promise<SeamOutcome> {
    // B1 — a publication form whose content the request does not carry is
    // resolved from storage by the host, never refused here: an edit set names
    // the release it applies to, an asset names a pinned blob, an upload
    // session, a copy or a carry, and the retained path set names the release
    // it completes. None of those bytes ever travel on the wire, so none of
    // them is re-inlined to be served.
    const inline = Array.isArray(args.files);
    // R4 — the no-files branch accounts staged references too: content the
    // walk staged must belong to a file entry, on either branch.
    if (!inline && stagedList.length > 0) {
      return refuseVariant(tool, 'staged content was supplied but the request carries no inline files to consume it');
    }
    const files = inline ? stagedFilesFromArgs(args, stagedList) : [];
    if (files === undefined) {
      return refuseVariant(tool, 'its file entries do not map one-to-one onto the staged content of the request');
    }
    // B2 — the profile decides on the descriptors the caller submitted. Every
    // entry keeps the keys it carried, and only its content representation is
    // replaced by an empty value of that same representation, because the
    // content itself is staged here and never inline. Synthesizing a fresh
    // entry instead would publish a submission the profile refuses. An edit
    // publication declares no file set at all: injecting one would let the
    // profile read two exclusive content sources at once.
    const descriptors = (inline ? args.files as unknown[] : []).map((entry) => {
      if (!isRecord(entry)) return entry;
      const copy: Record<string, unknown> = { ...entry };
      if (stagedIndexOf(entry.text) !== undefined) copy.text = '';
      if (stagedIndexOf(entry.bytes) !== undefined) copy.bytes = [];
      return copy;
    });
    try {
      host.profile.validate(tool, inline ? { ...args, files: descriptors } : args,
        typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined);
    } catch (cause) {
      return { kind: 'failure', cause };
    }
    if (tool === 'artifacts_publish') {
      try {
        for (const file of files) await staged!.publication.validateStagedMime(file, signal);
      } catch (cause) {
        return { kind: 'failure', cause };
      }
    }
    const metadata: StagedPublishInput['metadata'] = {};
    if (typeof args.title === 'string') metadata.title = args.title;
    if (typeof args.description === 'string') metadata.description = args.description;
    if (typeof args.icon === 'string' || args.icon === null) metadata.icon = args.icon;
    const result = await host.publishStaged!({
      tool: tool as StagedPublishInput['tool'], artifactId: args.artifactId as string,
      idempotencyKey: args.idempotencyKey as string,
      expectedCurrentReleaseId: (args.expectedCurrentReleaseId as string | null | undefined) ?? null,
      ...(isRecord(args.profile) ? { profile: args.profile } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(Array.isArray(args.edits) ? { edits: args.edits as NonNullable<StagedPublishInput['edits']> } : {}),
      ...(Array.isArray(args.assets) ? { assets: args.assets as NonNullable<StagedPublishInput['assets']> } : {}),
      ...(args.keepUnmodifiedPaths === true ? { keepUnmodifiedPaths: true } : {}),
      files,
    }, actor);
    return { kind: 'published', result };
  }

  /**
   * MCP entry with the streaming seam: when a body stream is offered, the
   * request is walked (and inline publish contents staged) before dispatch;
   * the walked document then flows through the unchanged envelope handling.
   * Without a stream this is exactly the previous parsed-body behaviour.
   */
  async function mcp(request: Request, actor: Actor, read: () => Promise<Record<string, unknown>>,
    stream?: () => AsyncIterable<Uint8Array>) {
    if (stream === undefined || !seamActive) return mcpDispatch(request, actor, await read(), undefined);
    const identity: SeamIdentity = {};
    let walked: Awaited<ReturnType<typeof ingestStaged>>;
    try {
      walked = await ingestStaged(stream(), identity, (tool) => verdictFor(tool, actor), request.signal);
    } catch (failure) {
      // The name decided the call, so the walk stopped before its content: a
      // refused call answers its own refusal, having staged nothing (M3).
      if (failure instanceof SealedCall) {
        const refused = refuseVerdict(failure.verdict, identity.id);
        if (refused !== undefined) return refused;
      }
      // A request the walk could not turn into a call was never a call: it
      // answers the body contract, not an envelope about a request that does
      // not exist. A failure raised after the identity was walked keeps the
      // id the client sent and the operation that was walked.
      const rejected = seamRejection(failure);
      if (rejected !== undefined) return rejected;
      const projected = seamFailure(identity.tool ?? 'artifacts_publish', failure);
      return toolEnvelope(identity.id, projected.body, true);
    }
    try {
      return await mcpDispatch(request, actor, isRecord(walked.document) ? walked.document : {}, walked.staged);
    } finally {
      await staged!.publication.discard(walked.staged);
    }
  }

  async function mcpDispatch(request: Request, actor: Actor, message: Record<string, unknown>,
    preStaged: readonly StagedContent[] | undefined) {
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
      capabilities: { tools: {} }, serverInfo: { name: 'pages', version: manifest.version } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: [...tools.values()].filter(({ name }) =>
        actor.scopes.includes(scopeFor(name)) && (!readOnly || allowedDuringCutover(name)) && uploadPageEnabled(name)) });
      case 'tools/call': {
        const name = args.name as ArtifactsToolName;
        // One authority decision, shared with the walk that may already have
        // consulted it: the dispatch never decides differently from the seal.
        const refused = refuseVerdict(verdictFor(name, actor), id);
        if (refused !== undefined) return refused;
        // One normalization, applied to one value: a missing or null
        // `arguments` becomes `{}` here, and that exact value then reaches the
        // profile, the seam and the invocation. A value the profile cannot
        // read is handed on unchanged — turning a malformed request into an
        // empty argument object would replace the profile's refusal with a
        // different one.
        const callArgs: unknown = args.arguments ?? {};
        if (!isRecord(callArgs)) {
          const refused = await host.invoke(name, callArgs, actor);
          const projected = projectArtifactHttpOutcome(refused, true).body;
          return reply({ isError: !refused.ok, structuredContent: projected,
            content: [{ type: 'text', text: JSON.stringify(projected) }] });
        }
        if (preStaged !== undefined && PUBLISH_TOOLS.has(name)) {
          const outcome = await seamPublish(name, callArgs, preStaged, actor, request.signal);
          // The failure arm is projected explicitly: a refused variant answers
          // an error envelope, never a dereference of a result it does not
          // carry (N5).
          if (outcome.kind === 'failure') {
            const failure = seamFailure(name, outcome.cause).body;
            return reply({ isError: true, structuredContent: failure,
              content: [{ type: 'text', text: JSON.stringify(failure) }] });
          }
          const projected = projectArtifactHttpOutcome(outcome.result, true).body;
          return reply({ isError: !outcome.result.ok, structuredContent: projected,
            content: [{ type: 'text', text: JSON.stringify(projected) }] });
        }
        const result = await host.invoke(name, callArgs, actor);
        const projected = projectArtifactHttpOutcome(result, true).body;
        return reply({ isError: !result.ok, structuredContent: projected,
          content: [{ type: 'text', text: JSON.stringify(projected) }] });
      }
      default: return failure(-32601, 'Method not found');
    }
  }

  async function upload(request: Request, actor: Actor, match: RegExpExecArray,
    read: () => Promise<Record<string, unknown>>) {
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
        const { token } = await read();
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
      const { path, mimeType, size, digest, idempotencyKey } = await read();
      if (typeof path !== 'string' || typeof mimeType !== 'string' || typeof size !== 'number') {
        return error(400, 'invalid_request');
      }
      if (!uploadId) {
        const { stagingKey: _internal, ...file } = await service.createFile({ ...call, path, mimeType, size });
        return Response.json(file, { status: 201 });
      }
      if (typeof digest !== 'string' || typeof idempotencyKey !== 'string') return error(400, 'invalid_request');
      const committed = await service.commitFile({ ...call, path, mimeType, size, digest, idempotencyKey, uploadId });
      return Response.json({ path, mimeType, size, digest, uploadId: committed.uploadId });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '';
      if (/expired/.test(message)) return error(410, 'page_expired');
      if (/not open|idempotency conflict/.test(message)) return error(409, 'page_conflict');
      if (/forbidden|token mismatch/.test(message)) return error(403, 'forbidden_page');
      if (/quota exceeded/.test(message)) return error(429, 'rate_limited');
      if (/^invalid|^unsupported/.test(message)) return error(400, 'invalid_request');
      throw cause;
    }
  }

  return async (request: Request, read: () => Promise<Record<string, unknown>>,
    stream?: () => AsyncIterable<Uint8Array>): Promise<Response | undefined> => {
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
      return mcp(request, actor, read, stream);
    }
    const actor = await host.actor(request);
    if (!actor) return path === pagesMcpPath
      ? new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }) : error(401, 'unauthorized');
    if (path === pagesMcpPath) {
      if (!actor.scopes.some((scope) => scope === readScope || scope === writeScope)) return error(403, 'insufficient_scope');
      return mcp(request, actor, read, stream);
    }
    if (uploadMatch || confirmationMatch) {
      if (!actor.scopes.includes(writeScope)) return error(403, 'forbidden');
      if (readOnly) return error(503, 'pages_read_only');
      if (uploadMatch) return browserUpload ? upload(request, actor, uploadMatch, read) : error(503, 'browser_upload_unavailable');
      const ref = confirmationMatch![1];
      const actorId = userKeyFor(actor.iss, actor.sub);
      if (method === 'POST') return await host.confirmation.approve(ref, actorId)
        ? new Response(null, { status: 204 }) : error(404, 'not_found');
      if (method !== 'GET') return error(405, 'method_not_allowed');
      const challenge = await host.confirmation.read(ref, actorId);
      if (!challenge) return error(404, 'not_found');
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Confirm page deletion</title>
        <main><h1>Delete this page?</h1><p>Page <code>${challenge.artifactId}</code></p>
        <p>This permanently removes access to the page and all its versions.</p>
        <form method="post"><button>Confirm deletion</button></form></main></html>`, {
        headers: { 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" },
      });
    }
    if (method !== (name === 'artifacts_get' ? 'GET' : 'POST')) return error(405, 'method_not_allowed');
    if (!actor.scopes.includes(scopeFor(name))) return error(403, 'forbidden');
    if (readOnly && !allowedDuringCutover(name)) return error(503, 'pages_read_only');
    if (!uploadPageEnabled(name)) return error(503, 'browser_upload_unavailable');
    if (stream !== undefined && seamActive && method === 'POST' && PUBLISH_TOOLS.has(name)) {
      // M3 — the seal ran above: authorization, then the walk. The walk is
      // told that it may stream because that decision has already been made.
      const identity: SeamIdentity = { streaming: true };
      let walked: Awaited<ReturnType<typeof ingestStaged>>;
      try {
        // The tool is fixed by the path, so the walk decides nothing.
        walked = await ingestStaged(stream(), identity, () => ({ kind: 'stream' }), request.signal);
      } catch (failure) {
        const rejected = seamRejection(failure);
        if (rejected !== undefined) return rejected;
        const projected = seamFailure(identity.tool ?? name, failure);
        return Response.json(projected.body, { status: projected.status });
      }
      const { workspaceRef, ...args } = isRecord(walked.document) ? walked.document : {};
      if (workspaceRef !== undefined && workspaceRef !== 'personal') {
        await staged!.publication.discard(walked.staged);
        return error(403, 'forbidden');
      }
      try {
        const outcome = await seamPublish(name, args, walked.staged, actor, request.signal);
        if (outcome.kind === 'failure') {
          const projected = seamFailure(name, outcome.cause);
          return Response.json(projected.body, { status: projected.status });
        }
        const projected = projectArtifactHttpOutcome(outcome.result, true);
        return Response.json(projected.body, { status: projected.status });
      } finally {
        await staged!.publication.discard(walked.staged);
      }
    }
    const { workspaceRef, ...args } = method === 'GET' ? Object.fromEntries(url.searchParams) : await read();
    if (workspaceRef !== undefined && workspaceRef !== 'personal') return error(403, 'forbidden');
    const result = projectArtifactHttpOutcome(await host.invoke(name, args, actor), true);
    return Response.json(result.body, { status: result.status });
  };
}
