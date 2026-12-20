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

// Runtime consumptions the workspace graph cannot see (documented edges the
// hand-written filters carried). Key: workspace directory; value: extra
// changes output keys its change must select.
// - auth-ui -> api: BR83-EX1, the shared AuthProviderGlyph is served by the
//   API/IdP screens as well as the UI.
// - skills -> api: the API loads skill packages at runtime (old api filter).
// - cluster-mesh -> llm_gateway: BR83-EX1, the gateway host process suite
//   qualifies cluster-mesh changes (apps/llm-gateway consumes it).
export const LANE_EDGES = {
  'packages/auth-ui': ['api'],
  'packages/skills': ['api'],
  'packages/cluster-mesh': ['llm_gateway'],
};

// Known areas outside the workspaces that select everything, matching the
// retired hand-written `global` list (fail closed, never narrower than
// before): e2e, tools, non-ci scripts, sandbox-node and unknown apps.
export const GLOBAL_AREAS = new Set(['e2e', 'tools', 'scripts', 'apps']);

// Areas that select the api lane only (runtime hosts whose image and
// integration lanes gate on api).
export const API_AREAS = new Set(['apps/auth-idp', 'apps/artifact-content']);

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
  const api = global || image || forced.has('api') || workspaces.has('api')
    || [...areas].some((area) => API_AREAS.has(area));
  const ui = global || image || workspaces.has('ui');
  set('global', global);
  set('api', api);
  set('ui', ui);
  set('ai', global || files.some(isAiPath) || workspaces.has('packages/llm-mesh')
    || workspaces.has('packages/llm-gateway'));

  for (const [key, dir] of Object.entries(LANE_WORKSPACES)) {
    set(key, global || forced.has(key) || workspaces.has(dir));
  }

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
    const key = Object.keys(LANE_WORKSPACES).find((name) => LANE_WORKSPACES[name] === dir);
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
