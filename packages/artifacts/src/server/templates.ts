/**
 * L-5e — template kit + API guide catalog (spec-v8 §9 5e).
 *
 * The generic provider ships a minimal static-web kit and a versioned guide
 * describing the artifacts_* surface. Hosts inject their own catalog port
 * (approved template/guide assets); the default catalog carries no
 * credentials, no host data and no external URLs. A template kit contains
 * approved sources plus a build recipe — never executable server builds.
 */

export interface TemplateFile {
  path: string;
  content: string;
}

export interface ArtifactTemplate {
  templateId: string;
  version: string;
  description: string;
  files: TemplateFile[];
  buildRecipe: string[];
}

export interface ApiGuide {
  version: string;
  markdown: string;
}

export interface TemplateCatalogPort {
  getTemplate(templateId: string): Promise<ArtifactTemplate | undefined>;
  /** Omit the version for the catalog's current guide. */
  getApiGuide(version?: string): Promise<ApiGuide | undefined>;
}

export const DEFAULT_TEMPLATE_ID = 'static-html';
export const DEFAULT_API_GUIDE_VERSION = 'v1';
/** Wire reference returned by get_source instead of embedding the guide body. */
export const API_GUIDE_REF = { tool: 'artifacts_get_api_guide', version: DEFAULT_API_GUIDE_VERSION } as const;

const INDEX_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>Artifact page</title>',
  '<link rel="stylesheet" href="./styles.css">',
  '</head>',
  '<body>',
  '<main id="app">',
  '<h1>Artifact page</h1>',
  '<p>Static page published with the artifacts provider. Reader data calls',
  'go through the host reader profile; this kit performs none.</p>',
  '</main>',
  '<script src="./app.js"></script>',
  '</body>',
  '</html>',
  '',
].join('\n');

const STYLES_CSS = [
  'body { font-family: system-ui, sans-serif; margin: 2rem; }',
  'main { max-width: 44rem; }',
  '',
].join('\n');

const APP_JS = [
  "document.getElementById('app')?.setAttribute('data-ready', 'true');",
  '',
].join('\n');

const GUIDE_V1 = [
  '# Artifacts API guide v1',
  '',
  'Publish and share static web pages through the `artifacts_*` tools:',
  '',
  '- `artifacts_get_template` / `artifacts_get_api_guide`: start here.',
  '- `artifacts_ensure`: resolve (or create) your private artifact view;',
  '  optional `title`, `description` and `icon` (one short word) describe it.',
  '- `artifacts_publish`: publish inline `files` as a new release, or apply',
  '  small `edits` (`[{path, oldStr, newStr}]`) to the current release\'s',
  '  text files — `oldStr` must occur exactly once per file, otherwise the',
  '  call fails with `edit_mismatch` and changes nothing. Both accept',
  '  optional metadata and `expectedCurrentReleaseId`: when set and not the',
  '  current release, the call fails with a `conflict` error carrying the',
  '  current release id and digest so you can re-read and merge.',
  '  On `edits` it also carries `currentSource`, the edited files of that release,',
  '  unless they exceed the total of `artifacts_get_source`: then read them there,',
  '  with `releaseId` = `currentReleaseId` and at most 32 `paths` per call.',
  '  Strict profiles require this field on publish and revert; null means unpublished.',
  '  Edits target that observed release, with at most 100 ordered substitutions.',
  '  Reuse the exact idempotency key after a lost response, including commitState unknown.',
  '  Replays precede edits and CAS; changing metadata, edits or the precondition under',
  '  the same key returns conflict with variant command_conflict.',
  '  MCP returns the complete artifacts-outcome/v2 JSON envelope: ok, invocationId,',
  '  commitState, replayed/output on success, or typed error details on failure.',
  '- `artifacts_create_upload`: mint a presigned PUT for one staging key',
  '  (`artifacts/<scope>/staging/<uploadId>`, URL expiry <= 10 minutes). The',
  '  signature binds the content type and the exact declared content length,',
  '  and nothing else: send exactly the returned `requiredHeaders`, no extra',
  '  header (strict S3 implementations refuse unsigned `x-amz-*` headers).',
  '  Perform the PUT yourself (curl, SDK, CI) — no MCP call ever carries file',
  '  bytes. Open sessions per principal are quota-limited.',
  '- `artifacts_commit_upload`: declare `{path, mimeType, digest, size}` for a',
  '  staged upload; the server re-reads the staged object once and re-verifies',
  '  size, SHA-256 digest and MIME (magic bytes / strict UTF-8 / SVG rules)',
  '  before promoting it to the digest-addressed blob store and pinning it.',
  '  A wrong size or digest is refused with `verification_failed`: the staged',
  '  object is deleted, the session is closed, and nothing is pinned.',
  '  A path that is already staged is refused with variant `path_already_staged`:',
  '  commit the same `uploadId` with another path, without a new PUT.',
  '  Commit creates no release by itself.',
  '- `artifacts_publish_bundle`: one atomic release from inline `files` and/or',
  '  `assets` — each asset is `{path, uploadId}` (staged via create_upload +',
  '  PUT + commit_upload) or `{path, digest, size, mimeType}` (an already-pinned',
  '  blob of the same scope). `expectedCurrentReleaseId` is always required.',
  '  The release budget (files / bytes per file / total bytes) applies to the',
  '  union; a missing or digest-mismatched asset fails the whole publish and',
  '  commits nothing.',
  '- `artifacts_list` / `artifacts_get`: discover (metadata included).',
  '- `artifacts_list_versions`: full release history of one artifact —',
  '  per release: id, created at, author, state, whether it is current,',
  '  and a content digest.',
  '- `artifacts_get_source`: verified file contents of the current or a selected',
  '  release, for editing. Text mime types come back as `text` with',
  '  `encoding: "utf8"`; every other file as `base64` with `encoding: "base64"` —',
  '  never an integer array. The result carries a `guideRef` (tool + version),',
  '  never the guide body. Per call: at most 32 files; the byte caps are the',
  '  active profile\'s (generic maxima: 1 MiB per file, 2 MiB total).',
  '- `artifacts_revert`: make an earlier release current again as a NEW',
  '  release that copies its content — the artifact URL stays stable and',
  '  history only grows. Purged releases are refused with `release_unavailable`.',
  '- `artifacts_fork`: private independent copy (no ACL copied).',
  '- `artifacts_set_access`: grant/revoke read or source, toggle public.',
  '  `principalId` is an opaque `userRef` from `artifacts_lookup_people`, or',
  '  a `sentropic:` sentinel: `sentropic:platform` = every approved account,',
  '  `sentropic:public` = anonymous (only while the sharing policy allows it).',
  '- `artifacts_lookup_people`: search the host directory by name or email;',
  '  returns `userRef`s with masked email hints (approved callers only; ask the',
  '  user which entry to use when several match).',
  '- `artifacts_list_access`: current sharing mode, owner and grant list of one',
  '  artifact; readers see only their own entry. A share covers all retained',
  '  versions of the artifact.',
  '- `artifacts_promote`: explicit version selection (expected-current).',
  '- `artifacts_renew`, `artifacts_delete`, `artifacts_restore`: lifecycle.',
  '',
  'Rules: artifacts are private by default; "public" means approved',
  'accounts of the host, never anonymous. Source export is a separate',
  'right. Pages never receive credentials; reader data access goes through',
  'the host reader profile bound to the artifact and release.',
  '',
  '## Import an existing page',
  '',
  'Importing an already-built page (for example a 9.7 MB dossier of one HTML',
  'file plus 40 screenshots) is a flow, not a single tool — the bytes never',
  'enter the model context:',
  '',
  '1. `artifacts_ensure` to resolve the artifact.',
  '2. Per file: `artifacts_create_upload {artifactId, mimeType, maxSize?}`,',
  '   then PUT the local file to the returned `uploadUrl` with exactly the',
  '   returned `requiredHeaders` and no other header, then',
  '   `artifacts_commit_upload {artifactId, uploadId, path,',
  '   mimeType, digest: "sha256:<hex>", size, idempotencyKey}`.',
  '3. One `artifacts_publish_bundle {artifactId, idempotencyKey,',
  '   expectedCurrentReleaseId, assets: [{path, uploadId}, ...]}` — assets-only',
  '   is valid; put the page itself at `path: "index.html"`. The release is',
  '   atomic: all 41 files land in one release, or none do.',
  '',
  'Inline `files` in `artifacts_publish` / `artifacts_publish_bundle` stay',
  'available for small text edits; the upload channel exists precisely so',
  'bulk bytes skip the model.',
  '',
  '## Git-backed applications',
  '',
  'When the host registers a repository, build an application from its source',
  'instead of publishing files (contracts G0 v3 §1.4/§2.6, A-LIVE v2). Only',
  'the tools your host selected are available:',
  '',
  '1. `artifacts_fetch_app_source {repoId, ref}` (or `{artifactId}` once',
  '   attached): read the repository source at a server-resolved commit,',
  '   with the parsed build descriptor; page with `nextCursor`. Oversized',
  '   files come back as omitted entries.',
  '2. `artifacts_git_attach {artifactId, repoId, baseRef, idempotencyKey}`:',
  '   bind the artifact to a dedicated `artifact/` branch (created from',
  '   `baseRef` when missing). Also pauses, resumes or detaches the binding.',
  '3. `artifacts_git_commit`, then `artifacts_git_publish {artifactId,',
  '   commitSha, expectedCurrentReleaseId, idempotencyKey}`: the server builds',
  '   that commit from the descriptor recipe and publishes only the build',
  '   output after validation. The built output is never committed.',
  '',
  'Git-backed releases carry the repository build output, so they are not',
  'bound by the inline `files` caps. Inline `files` publication keeps the',
  'profile budget (generic maxima: 255 files, 32 MiB per file, 64 MiB per',
  'release). Source-code rights are per repository and independent of page',
  'sharing.',
  '',
  'Tool definitions are stable: names, descriptions and schemas never change',
  'between versions or profiles, so host permissions (for example claude.ai',
  '"Always allow") survive upgrades. The active profile revision and result',
  'envelope version appear in results and audit metadata, not in the tool',
  'definitions themselves.',
  '',
].join('\n');

/** Generic in-package catalog; hosts override with approved local assets. */
export function createDefaultTemplateCatalog(): TemplateCatalogPort {
  const template: ArtifactTemplate = {
    templateId: DEFAULT_TEMPLATE_ID,
    version: 'v1',
    description: 'Minimal static HTML page kit (no build step, no external calls).',
    files: [
      { path: 'index.html', content: INDEX_HTML },
      { path: 'styles.css', content: STYLES_CSS },
      { path: 'app.js', content: APP_JS },
    ],
    buildRecipe: ['Publish the files as-is with artifacts_publish; no build step.'],
  };
  const guide: ApiGuide = { version: DEFAULT_API_GUIDE_VERSION, markdown: GUIDE_V1 };
  return {
    getTemplate(templateId: string): Promise<ArtifactTemplate | undefined> {
      return Promise.resolve(templateId === template.templateId ? template : undefined);
    },
    getApiGuide(version?: string): Promise<ApiGuide | undefined> {
      const wanted = version ?? guide.version;
      return Promise.resolve(wanted === guide.version ? guide : undefined);
    },
  };
}
