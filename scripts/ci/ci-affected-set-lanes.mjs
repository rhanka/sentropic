#!/usr/bin/env node
// Lane mapping for the computed affected set (owner decision 19/12, Track
// 01MA8VM2627DKA09YTE5T9TDR3, Lot 3). Maps a selectAffected report
// ({ all, image, areas, workspaces, files }) to the `changes` job output
// keys the workflow consumes. Pure functions over caller-supplied inputs:
// no network, no git, reads only what it is given. Node only, zero Python.
//
// Fail-closed contract: any input the mapping does not positively recognize
// selects `global` (run everything). The Q1 correction (19/12) keeps every
// image build/scan/restore job on its current triggers: a Docker/base-image
// input selects the api and ui lanes, which is what those jobs gate on.
import fs from 'node:fs';
import path from 'node:path';

// changes output key -> workspace directory owning the validation lane.
// memory_l5 qualifies packages/mcp-broker (validation memory-l5-qualification).
export const LANE_WORKSPACES = {
  llm_mesh: 'packages/llm-mesh',
  cluster_mesh: 'packages/cluster-mesh',
  llm_gateway: 'packages/llm-gateway',
  chat_ui: 'packages/chat-ui',
  cited_source_viewer: 'packages/cited-source-viewer',
  cowork_bridge: 'packages/cowork-bridge',
  cowork_desktop: 'packages/cowork-desktop',
  oauth_verify: 'packages/oauth-verify',
  mcp_auth: 'packages/mcp-auth',
  mcp_platform: 'packages/mcp-platform',
  connector_host: 'packages/connector-host',
  memory_l5: 'packages/mcp-broker',
  pages: 'packages/pages',
  auth_hono: 'packages/auth-hono',
  auth_client: 'packages/auth-client',
  auth_ui: 'packages/auth-ui',
  chat_core: 'packages/chat-core',
  chat_server: 'packages/chat-server',
  comments: 'packages/comments',
  skills: 'packages/skills',
  events: 'packages/events',
  contracts: 'packages/contracts',
  flow: 'packages/flow',
  artifacts: 'packages/artifacts',
  harness: 'packages/harness',
  local_scheduler: 'packages/local-scheduler',
  remote: 'packages/remote',
  live_speech: 'packages/live-speech',
};

// Paths that start the private-files bench lane: the nginx configuration
// and contract vectors under `packages/artifacts/nginx/`, plus the modules
// built for that contract (`s3-downloads`, `proxy-answer`, `insertion-mark`).
// Any other artifacts change runs the remaining qualification lanes only.
export const PRIVATE_FILES_PATHS = [
  'packages/artifacts/nginx',
  'packages/artifacts/src/adapters/s3-downloads.ts',
  'packages/artifacts/src/content/proxy-answer.ts',
  'packages/pages/server/insertion-mark.ts',
];

// Runtime consumptions the workspace graph cannot see (documented edges the
// hand-written filters carried). Key: workspace directory; value: extra
// changes output keys its change must select.
// - auth-ui -> api: BR83-EX1, the shared AuthProviderGlyph is served by the
//   API/IdP screens as well as the UI.
// - skills -> api: the API loads skill packages at runtime (old api filter).
// - chat-ui -> remote + api: Remote consumes the locally packed archive
//   outside its standalone lock, both in qualification and in the server image.
// - site-header -> pages + remote: both build the shared header, and Remote
//   imports its sources directly without a package dependency.
// - pages, remote, site-header -> api: the shared server image bundles both
//   modules and their screens, so their sources feed API_VERSION.
// - cluster-mesh -> llm_gateway: BR83-EX1, the gateway host process suite
//   qualifies cluster-mesh changes (apps/llm-gateway consumes it).
// - apps/llm-gateway -> api + llm_gateway: the gateway host image inputs
//   feed API_VERSION (Makefile) and the host change must run the gateway
//   host process suite (validate-llm-gateway / test-llm-gateway-process),
//   which gates on the llm_gateway lane, not only on api.
// The api/ui manifest coupling (ui/package.json feeds API_VERSION,
// api/package.json feeds UI_VERSION) is file-scoped, handled in computeLanes.
export const LANE_EDGES = {
  'packages/auth-ui': ['api'],
  'packages/skills': ['api'],
  'packages/chat-ui': ['remote', 'api'],
  'packages/pages': ['api'],
  'packages/remote': ['api'],
  'packages/site-header': ['pages', 'remote', 'api'],
  'packages/cluster-mesh': ['llm_gateway'],
  'apps/llm-gateway': ['api', 'llm_gateway'],
};

// Known areas outside the workspaces that select everything, matching the
// retired hand-written `global` list (fail closed, never narrower than
// before): e2e, tools, non-ci scripts, sandbox-node and unknown apps.
export const GLOBAL_AREAS = new Set(['e2e', 'tools', 'scripts', 'apps']);

// Areas that select the api lane only (runtime hosts whose image and
// integration lanes gate on api).
export const API_AREAS = new Set(['apps/auth-idp', 'apps/artifact-content', 'apps/instance']);

// deploy/k8s executable inputs (.sh/.sql/.mjs) were in the retired `global`
// list; the remaining deploy tree keeps its dedicated idp_sync filter.
const DEPLOY_EXEC = /^deploy\/k8s\/.*\.(sh|sql|mjs)$/;

// AI-relevant paths (owner request 2026-11-03): the test-api-ai shards run
// only when one of these changes (or global). Ported verbatim from the
// retired hand-written `ai` filter; check-ci-ai-filters replays this list.
export const AI_PATTERNS = [
  'api/tests/ai/**',
  'api/src/services/tools.ts',
  'api/src/services/tool-service.ts',
  'api/src/services/context-initiative.ts',
  'api/src/services/executive-summary.ts',
  'api/src/services/queue-manager.ts',
  'api/src/services/chat-service.ts',
  'api/src/services/chat/**',
  'api/src/services/comments/**',
  'api/src/services/context-*.ts',
  'api/src/services/document-*.ts',
  'api/src/services/business/initiatives.ts',
  'api/src/services/business/organizations.ts',
  'api/src/services/business/folders.ts',
  'api/src/services/llm-runtime/**',
  'api/src/services/llm-identity/**',
  'api/src/services/llm-metering/**',
  'api/src/services/llm-account-transports.ts',
  'api/src/services/provider-runtime.ts',
  'api/src/routes/namespaces/business/**',
  'api/src/routes/namespaces/workflows-queue.ts',
  'api/src/routes/namespaces/config-product-ai.ts',
  'api/src/config/**',
  'packages/llm-mesh/**',
  'packages/llm-gateway/**',
];

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Minimatch-subset matcher for the pattern shapes used above: exact paths,
// `*` within one segment, and a trailing `/**` subtree.
export function matchesPattern(file, pattern) {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return file === prefix || file.startsWith(`${prefix}/`);
  }
  if (!pattern.includes('*')) return file === pattern;
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegex).join('[^/]*')}$`);
  return regex.test(file);
}

export function isAiPath(file) {
  return AI_PATTERNS.some((pattern) => matchesPattern(file, pattern));
}

// Compute the `changes` job lane outputs from a selectAffected report.
// `report` shapes: { all, image, areas: iterable, workspaces: iterable,
// files: iterable }. Every output is the string 'true' or 'false'.
// When `boundaries` (consumer-boundaries.json content) is provided, every
// component validation lane must be emitted by this mapping; an unmapped
// component throws (the CLI turns that into global) instead of silently
// skipping its owning validation.
export function computeLanes(report, { boundaries = null } = {}) {
  const files = [...(report.files ?? [])];
  const areas = new Set(report.areas ?? []);
  const workspaces = new Set(report.workspaces ?? []);
  const lanes = {};
  const set = (key, value) => { lanes[key] = value ? 'true' : 'false'; };

  let global = Boolean(report.all);
  for (const area of areas) {
    if (GLOBAL_AREAS.has(area)) global = true;
    // Unknown app subtrees fail closed; the two known API hosts select api
    // only; apps/llm-gateway is a workspace reached through the graph.
    if (area.startsWith('apps/') && !API_AREAS.has(area) && area !== 'apps/llm-gateway') global = true;
  }
  if (files.some((file) => DEPLOY_EXEC.test(file))) global = true;

  // B2 (Helium review): a workspace that maps to no validation lane of its
  // own (not in LANE_WORKSPACES, not api/ui, no LANE_EDGES source) and whose
  // transitive CONSUMERS include no lane-mapped workspace would run ZERO
  // checks when it changes. The 13 packages/mcp-connector-* workspaces are
  // the real case: consumer-boundaries.json declares validation: null
  // ("changes select full blocking integration until one exists") and none
  // has a workspace consumer; packages/mcp-connector-github is not even
  // inventoried. Select global (fail safe) for any such uncovered workspace,
  // whether or not the boundaries inventory names it. The check is per
  // workspace over its own consumer chain (report.consumers), not over the
  // whole closure: an unrelated lane-mapped change in the same PR must not
  // mask an uncovered workspace. Workspaces whose consumers reach a lane
  // (mcp-connector-google, ubo-contracts -> api) keep the narrower
  // selection: the consumer lane runs the integration. When the report
  // carries no consumer information, an unmapped affected workspace is
  // treated as uncovered (fail safe).
  {
    const laneDirs = new Set(Object.values(LANE_WORKSPACES));
    const mapsToLane = (dir) => laneDirs.has(dir) || dir === 'api' || dir === 'ui'
      || (LANE_EDGES[dir] ?? []).length > 0;
    const consumersOf = report.consumers ?? {};
    for (const dir of workspaces) {
      if (mapsToLane(dir)) continue;
      const seen = new Set([dir]);
      const queue = [...(consumersOf[dir] ?? [])];
      let covered = false;
      while (queue.length > 0 && !covered) {
        const next = queue.shift();
        if (seen.has(next)) continue;
        seen.add(next);
        if (mapsToLane(next)) { covered = true; break; }
        queue.push(...(consumersOf[next] ?? []));
      }
      if (!covered) global = true;
    }
  }

  // Documented edges (LANE_EDGES) force their target lanes whenever the source
// workspace is affected.
  const forced = new Set();
  for (const dir of workspaces) {
    for (const target of LANE_EDGES[dir] ?? []) forced.add(target);
  }

  // Q1 correction: image build/scan/restore jobs keep their current
  // triggers, which gate on the api/ui/global lanes. A Docker or base-image
  // input selects api and ui (the retired filters sent every Dockerfile to
  // global; api+ui is what every image job gates on).
  const image = Boolean(report.image);
  // Every root lock change is classified root-lock-toolchain and requires the
  // full integration lanes (consumer-contracts.mjs), which all gate on api. The
  // lock diff may map to a workspace outside the api closure: select api anyway.
  const api = global || image || forced.has('api') || workspaces.has('api')
    || files.includes('package-lock.json')
    || [...areas].some((area) => API_AREAS.has(area))
    // ui/package.json feeds API_VERSION and api/package.json feeds
    // UI_VERSION (Makefile hash inputs): manifest-only changes select both.
    || files.includes('ui/package.json') || files.includes('api/package.json');
  const ui = global || image || forced.has('ui') || workspaces.has('ui')
    || files.includes('ui/package.json') || files.includes('api/package.json');
  set('global', global);
  set('api', api);
  set('ui', ui);
  set('ai', global || files.some(isAiPath) || workspaces.has('packages/llm-mesh')
    || workspaces.has('packages/llm-gateway'));

  for (const [key, dir] of Object.entries(LANE_WORKSPACES)) {
    set(key, global || forced.has(key) || workspaces.has(dir));
  }
  set('private_files', global || files.some((file) =>
    PRIVATE_FILES_PATHS.some((path) => file === path || file.startsWith(`${path}/`))));

  if (boundaries !== null) assertBoundariesCovered(boundaries, lanes);
  return lanes;
}

// Fail closed when the boundaries inventory names a validation lane this
// mapping does not emit: an unmapped component would skip its owning
// validation silently. Throws (the CLI turns that into global).
// App components (api, ui, auth-idp, llm-gateway) own integration lanes
// (test-api-unit-integration, test-ui, smoke-idp-screens, the gateway host
// suite) that gate on the api/ui lanes, not on a per-package key: their
// coverage is asserted by the wiring test, not by this table.
const APP_COMPONENTS = new Set(['api', 'ui', 'auth-idp', 'llm-gateway']);

export function assertBoundariesCovered(boundaries, lanes) {
  for (const component of boundaries?.components ?? []) {
    const validation = component?.validation;
    if (validation === null || validation === undefined) continue;
    if (APP_COMPONENTS.has(component.slug)) continue;
    const dir = componentDir(component);
    const key = Object.keys(LANE_WORKSPACES).find((name) => LANE_WORKSPACES[name] === dir)
      ?? (LANE_EDGES[dir] ?? []).find((name) => validation === `validate-${name.replaceAll('_', '-')}`
        || validation === `api-static (${name})`);
    if (key === undefined) {
      throw new Error(`unmapped validation lane for component ${component.slug}: ${validation}`);
    }
    if (!(key in lanes)) throw new Error(`lane ${key} missing from computed outputs`);
  }
  return true;
}

export function componentDir(component) {
  if (component.kind === 'app' || component.kind === 'application') {
    return { api: 'api', ui: 'ui', 'auth-idp': 'apps/auth-idp', 'llm-gateway': 'apps/llm-gateway' }[component.slug]
      ?? `apps/${component.slug}`;
  }
  return `packages/${component.slug}`;
}

// Load consumer-boundaries.json from the repo root.
export function loadBoundaries(rootDir) {
  const file = path.join(rootDir, 'scripts', 'ci', 'consumer-boundaries.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// --- Guard replays (Lot 3) -------------------------------------------------
// The retired hand-written filters were guarded by two scripts that parsed
// the dorny blocks out of ci.yml. The guards now replay the COMPUTED
// selection over the same path inventories: a path that feeds an image tag
// or the AI shards must select the lane that runs the corresponding job.

// Build the real workspace graph of a repository root.
export function repoGraph(rootDir) {
  // Late import avoids a cycle at module load (graph module is standalone).
  return import('./ci-affected-set-graph.mjs').then((graph) => {
    const rootManifest = graph.readJson(path.join(rootDir, 'package.json'));
    const dirs = graph.expandWorkspaces(rootManifest.workspaces, rootDir, fs.readdirSync);
    return graph.buildGraph(rootDir, dirs, graph.readJson);
  });
}

// Lanes selected by a single changed path, computed through the real graph.
export async function lanesForFiles(rootDir, files) {
 const { selectAffected } = await import('./ci-affected-set.mjs');
  const graph = await repoGraph(rootDir);
  const selection = selectAffected({ graph, changedFiles: files });
  return computeLanes({
    all: selection.all, image: selection.image, areas: selection.areas,
    workspaces: selection.workspaces, files: selection.files,
    consumers: selection.consumers ?? {},
  }, { boundaries: loadBoundaries(rootDir) });
}

// check-ci-version-filters replay: every API_VERSION / UI_VERSION /
// E2E_VERSION hash input must select the lane that runs publish-*-image
// (api for API/E2E, ui for UI; global counts for both). `inputs` maps the
// version variable to its hash-input path list.
export async function checkVersionFilterCoverage(rootDir, inputs) {
  const problems = [];
  const laneOf = { API_VERSION: 'api', E2E_VERSION: 'api', UI_VERSION: 'ui' };
  for (const [variable, paths] of Object.entries(inputs)) {
    const lane = laneOf[variable];
    if (!lane) { problems.push(`unknown version variable ${variable}`); continue; }
    for (const file of paths) {
      const lanes = await lanesForFiles(rootDir, [file]);
      if (lanes[lane] !== 'true' && lanes.global !== 'true') {
        problems.push(`${variable} feeds the image tag from '${file}', but the computed selection does not select the '${lane}' lane. A change there moves the deployed tag WITHOUT running publish-*-image, so deploy pins an image that was never built.`);
      }
    }
  }
  // Image receipt guards must keep selecting global image qualification.
  for (const file of ['scripts/ci/image-receipt.mjs', 'scripts/ci/image-receipt.test.mjs']) {
    const lanes = await lanesForFiles(rootDir, [file]);
    if (lanes.global !== 'true') {
      problems.push(`${file} must select global image qualification`);
    }
  }
  return problems;
}

// check-ci-ai-filters replay: every AI-relevant path must select the ai
// lane (or global), so an AI service change can never skip the AI shards.
export async function checkAiFilterCoverage(rootDir, aiPaths) {
  const problems = [];
  for (const file of aiPaths) {
    const lanes = await lanesForFiles(rootDir, [file]);
    if (lanes.ai !== 'true' && lanes.global !== 'true') {
      problems.push(`AI path '${file}' does not select the computed 'ai' lane: the AI shards would skip while moving AI behavior`);
    }
  }
  return problems;
}
