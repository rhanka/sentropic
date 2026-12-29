import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLanes, lanesForFiles, isAiPath, matchesPattern, assertBoundariesCovered,
  LANE_WORKSPACES, AI_PATTERNS } from './ci-affected-set-lanes.mjs';

const report = (over = {}) => ({ all: false, image: false, areas: [], workspaces: [], files: [], ...over });
const trueKeys = (lanes) => Object.keys(lanes).filter((key) => lanes[key] === 'true').sort();

test('docs-only change selects no lane', () => {
  const lanes = computeLanes(report({ files: ['README.md', 'docs/guide.md'] }));
  assert.deepEqual(trueKeys(lanes), []);
});

test('global report selects every lane', () => {
  const lanes = computeLanes(report({ all: true, workspaces: Object.values(LANE_WORKSPACES) }));
  for (const key of ['global', 'api', 'ui', 'ai', 'private_files', ...Object.keys(LANE_WORKSPACES)]) {
    assert.equal(lanes[key], 'true', key);
  }
});

test('private-files lane is selected by the nginx tree and its contract modules only', () => {
  for (const file of ['packages/artifacts/nginx/nginx.conf', 'packages/artifacts/nginx/bench/run.sh',
    'packages/artifacts/src/adapters/s3-downloads.ts', 'packages/artifacts/src/content/proxy-answer.ts',
    'packages/pages/server/insertion-mark.ts']) {
    assert.equal(computeLanes(report({ files: [file] })).private_files, 'true', file);
  }
  for (const file of ['packages/artifacts/src/index.ts', 'packages/artifacts/package.json', 'packages/pages/server/router.ts']) {
    assert.equal(computeLanes(report({ files: [file] })).private_files, 'false', file);
  }
});

test('api workspace change selects api and its consumers, not ui', () => {
  const lanes = computeLanes(report({ workspaces: ['api'], files: ['api/src/index.ts'] }));
  assert.equal(lanes.api, 'true');
  assert.equal(lanes.ui, 'false');
  assert.equal(lanes.global, 'false');
  assert.equal(lanes.chat_core, 'false');
});

test('ui workspace change selects ui only', () => {
  const lanes = computeLanes(report({ workspaces: ['ui'], files: ['ui/src/routes/+page.svelte'] }));
  assert.equal(lanes.ui, 'true');
  assert.equal(lanes.api, 'false');
});

test('package change selects its own lane and transitive consumers', () => {
  // contracts <- events <- chat-core <- chat-server <- api (graph closure
  // computed upstream; the lanes module maps the closure to keys).
  const lanes = computeLanes(report({ workspaces: ['packages/contracts', 'packages/events',
    'packages/chat-core', 'packages/chat-server', 'api'], files: ['packages/contracts/src/index.ts'] }));
  assert.equal(lanes.contracts, 'true');
  assert.equal(lanes.events, 'true');
  assert.equal(lanes.chat_core, 'true');
  assert.equal(lanes.chat_server, 'true');
  assert.equal(lanes.api, 'true');
  assert.equal(lanes.ui, 'false');
  assert.equal(lanes.flow, 'false');
});

test('auth-ui change selects the api lane through the documented glyph edge', () => {
  const lanes = computeLanes(report({ workspaces: ['packages/auth-ui', 'ui'], files: ['packages/auth-ui/src/glyph.ts'] }));
  assert.equal(lanes.auth_ui, 'true');
  assert.equal(lanes.api, 'true');
  assert.equal(lanes.ui, 'true');
});

test('a root lock change selects the api lane even outside the api closure', () => {
  const change = { workspaces: ['packages/local-scheduler'],
    files: ['packages/local-scheduler/package.json', 'package-lock.json'], consumers: {} };
  assert.deepEqual(trueKeys(computeLanes(report(change))), ['api', 'local_scheduler']);
  // The same package without the root lock, and a nested lock, stay narrow.
  for (const file of ['packages/local-scheduler/README.md', 'packages/local-scheduler/package-lock.json']) {
    assert.deepEqual(trueKeys(computeLanes(report({ ...change, files: [file] }))), ['local_scheduler'], file);
  }
});

test('chat-ui alone selects the shared image and Remote even without a workspace consumer', () => {
  const lanes = computeLanes(report({ workspaces: ['packages/chat-ui'] }));
  assert.deepEqual(trueKeys(lanes), ['api', 'chat_ui', 'remote']);
});

test('each chat-ui archive input selects the shared image and Remote through the repository graph', async () => {
  for (const file of [
    'packages/chat-ui/src/pane/index.ts', 'packages/chat-ui/scripts/build-pane.mjs',
    'packages/chat-ui/package.json', 'packages/chat-ui/README.md', 'packages/chat-ui/NOTICE',
    'scripts/ci/locked-tools.mjs', 'scripts/ci/tool-locks.json', 'scripts/ci/publishable-manifests.mjs',
    'scripts/ci/chat-ui-dist.sh', 'scripts/ci/remote-chat-ui.mjs',
  ]) {
    const lanes = await lanesForFiles(process.cwd(), [file]);
    for (const lane of ['api', 'remote', 'chat_ui']) assert.equal(lanes[lane], 'true', file + ' -> ' + lane);
    if (file.startsWith('packages/')) assert.equal(lanes.global, 'false', file);
  }
});

test('skills change selects the api lane through the documented runtime edge', () => {
  const lanes = computeLanes(report({ workspaces: ['packages/skills'], files: ['packages/skills/src/index.ts'] }));
  assert.equal(lanes.skills, 'true');
  assert.equal(lanes.api, 'true');
});

test('cluster-mesh change selects the llm_gateway lane (gateway host suite)', () => {
  const lanes = computeLanes(report({ workspaces: ['packages/cluster-mesh'], files: ['packages/cluster-mesh/src/index.ts'] }));
  assert.equal(lanes.cluster_mesh, 'true');
  assert.equal(lanes.llm_gateway, 'true');
});

test('apps/llm-gateway change selects both api and llm_gateway (B3 regression)', () => {
  // B3 (Helium review): apps/llm-gateway depends on @sentropic/llm-gateway,
  // so the consumer-wards closure does NOT add packages/llm-gateway. Without
  // the llm_gateway edge, validate-llm-gateway (test-llm-gateway-process,
  // gated on the llm_gateway lane) was skipped for gateway host changes.
  const lanes = computeLanes(report({ workspaces: ['apps/llm-gateway'], files: ['apps/llm-gateway/src/index.ts'] }));
  assert.equal(lanes.api, 'true');
  assert.equal(lanes.llm_gateway, 'true');
});

test('app manifest changes select both api and ui (cross image hash inputs)', () => {
  const apiManifest = computeLanes(report({ workspaces: ['api'], files: ['api/package.json'] }));
  assert.equal(apiManifest.api, 'true');
  assert.equal(apiManifest.ui, 'true');
  const uiManifest = computeLanes(report({ workspaces: ['ui'], files: ['ui/package.json'] }));
  assert.equal(uiManifest.api, 'true');
  assert.equal(uiManifest.ui, 'true');
  // A source-only api change does not select ui.
  const apiSource = computeLanes(report({ workspaces: ['api'], files: ['api/src/index.ts'] }));
  assert.equal(apiSource.ui, 'false');
});

test('comments change keeps the cluster-mesh peer qualification through the graph', () => {
  // cluster-mesh declares comments as an optional peer: the graph closure
  // contains both, so both lanes are selected without a hand-written edge.
  const lanes = computeLanes(report({ workspaces: ['packages/comments', 'packages/cluster-mesh'],
    files: ['packages/comments/src/index.ts'] }));
  assert.equal(lanes.comments, 'true');
  assert.equal(lanes.cluster_mesh, 'true');
});

test('mcp-broker change selects the memory_l5 lane', () => {
  const lanes = computeLanes(report({ workspaces: ['packages/mcp-broker'], files: ['packages/mcp-broker/src/index.ts'] }));
  assert.equal(lanes.memory_l5, 'true');
});

test('image input selects api and ui but not global (Q1 correction)', () => {
  const lanes = computeLanes(report({ image: true, files: ['api/Dockerfile'] }));
  assert.equal(lanes.api, 'true');
  assert.equal(lanes.ui, 'true');
  assert.equal(lanes.global, 'false');
  assert.equal(lanes.flow, 'false');
});

test('e2e, tools and non-ci scripts areas select global (fail closed)', () => {
  for (const area of ['e2e', 'tools', 'scripts']) {
    const lanes = computeLanes(report({ areas: [area], files: [`${area}/x.ts`] }));
    assert.equal(lanes.global, 'true', area);
    assert.equal(lanes.api, 'true', area);
  }
});

test('known API host apps select api only; sandbox-node and unknown apps select global', () => {
  for (const area of ['apps/auth-idp', 'apps/artifact-content', 'apps/instance']) {
    const lanes = computeLanes(report({ areas: [area], files: [`${area}/src/index.ts`] }));
    assert.equal(lanes.api, 'true', area);
    assert.equal(lanes.global, 'false', area);
  }
  for (const area of ['apps/sandbox-node', 'apps', 'apps/future-app']) {
    const lanes = computeLanes(report({ areas: [area], files: [`${area}/src/index.ts`] }));
    assert.equal(lanes.global, 'true', area);
  }
});

test('deploy/k8s executable inputs select global; other deploy files do not', () => {
  const exec = computeLanes(report({ areas: ['deploy'], files: ['deploy/k8s/overlays/prod/run.sh'] }));
  assert.equal(exec.global, 'true');
  const plain = computeLanes(report({ areas: ['deploy'], files: ['deploy/k8s/overlays/prod/kustomization.yaml'] }));
  assert.equal(plain.global, 'false');
  assert.equal(plain.api, 'false');
});

test('AI patterns match the ported filter list', () => {
  assert.equal(matchesPattern('api/src/services/chat/postgres.ts', 'api/src/services/chat/**'), true);
  assert.equal(matchesPattern('api/src/services/chat', 'api/src/services/chat/**'), true);
  assert.equal(matchesPattern('api/src/services/context-comments.ts', 'api/src/services/context-*.ts'), true);
  assert.equal(matchesPattern('api/src/services/other.ts', 'api/src/services/context-*.ts'), false);
  assert.equal(matchesPattern('api/src/config/default-matrix.ts', 'api/src/config/**'), true);
  assert.equal(isAiPath('api/tests/ai/chat-sync.test.ts'), true);
  assert.equal(isAiPath('packages/llm-mesh/src/index.ts'), true);
  assert.equal(isAiPath('api/src/services/database.ts'), false);
  assert.equal(AI_PATTERNS.length, 25);
});

test('ai lane follows AI files, AI workspaces or global only', () => {
  assert.equal(computeLanes(report({ files: ['api/src/services/tools.ts'], workspaces: ['api'] })).ai, 'true');
  assert.equal(computeLanes(report({ workspaces: ['packages/llm-mesh'] })).ai, 'true');
  assert.equal(computeLanes(report({ workspaces: ['api'], files: ['api/src/index.ts'] })).ai, 'false');
  assert.equal(computeLanes(report({ all: true })).ai, 'true');
});

test('boundaries coverage fails closed on an unmapped validation lane', () => {
  const lanes = computeLanes(report());
  const boundaries = { components: [
    { slug: 'flow', kind: 'library', validation: 'validate-flow' },
    { slug: 'mcp-connector-slack', kind: 'library', validation: null },
  ] };
  assert.equal(assertBoundariesCovered(boundaries, lanes), true);
  assert.throws(() => assertBoundariesCovered({ components: [
    { slug: 'future-package', kind: 'library', validation: 'validate-future-package' },
  ] }, lanes), /unmapped validation lane/);
  // App components own integration lanes gated on api/ui, not package keys.
  assert.equal(assertBoundariesCovered({ components: [
    { slug: 'api', kind: 'app', validation: 'test-api-unit-integration' },
  ] }, lanes), true);
});

test('every LANE_WORKSPACES key is emitted by computeLanes', () => {
  const lanes = computeLanes(report());
  for (const key of Object.keys(LANE_WORKSPACES)) {
    assert.ok(key in lanes, key);
    assert.ok(['true', 'false'].includes(lanes[key]), key);
  }
});

test('B2: an affected workspace with no lane and no lane-mapped consumer selects global', () => {
  // B2 (Helium review): the 13 packages/mcp-connector-* workspaces declare
  // validation: null ("changes select full blocking integration until one
  // exists") and have no workspace consumer; packages/mcp-connector-github
  // is not even in the boundaries inventory. Before the fix, computeLanes
  // emitted 'false' for every lane: zero CI checks even on push to main.
  const boundaries = { components: [
    { slug: 'mcp-connector-slack', kind: 'library', validation: null },
    { slug: 'flow', kind: 'library', validation: 'validate-flow' },
  ] };
  const unconsumed = computeLanes(report({
    workspaces: ['packages/mcp-connector-slack'],
    files: ['packages/mcp-connector-slack/src/index.ts'],
    consumers: { 'packages/mcp-connector-slack': [] },
  }), { boundaries });
  assert.equal(unconsumed.global, 'true', 'unconsumed lane-less workspace must select global');
  assert.equal(unconsumed.api, 'true');
  // Without consumer information the workspace is treated as uncovered
  // (fail safe), not as covered.
  const noInfo = computeLanes(report({
    workspaces: ['packages/mcp-connector-slack'],
    files: ['packages/mcp-connector-slack/src/index.ts'],
  }), { boundaries });
  assert.equal(noInfo.global, 'true');
  // A workspace whose own consumer chain reaches a lane-mapped consumer
  // keeps the narrower selection (the consumer lane runs the integration).
  const consumed = computeLanes(report({
    workspaces: ['packages/mcp-connector-slack', 'api'],
    files: ['packages/mcp-connector-slack/src/index.ts'],
    consumers: { 'packages/mcp-connector-slack': ['api'], api: [] },
  }), { boundaries });
  assert.equal(consumed.global, 'false');
  assert.equal(consumed.api, 'true');
  // An unrelated lane-mapped change in the same PR must not mask the
  // uncovered workspace: the check is per workspace over its OWN consumers.
  const masked = computeLanes(report({
    workspaces: ['packages/mcp-connector-slack', 'packages/flow'],
    files: ['packages/mcp-connector-slack/src/index.ts', 'packages/flow/src/index.ts'],
    consumers: { 'packages/mcp-connector-slack': [], 'packages/flow': [] },
  }), { boundaries });
  assert.equal(masked.global, 'true', 'unrelated mapped change must not mask the uncovered workspace');
  // Unaffected lane-less workspaces change nothing.
  const untouched = computeLanes(report({
    workspaces: ['packages/flow'], files: ['packages/flow/src/index.ts'],
    consumers: { 'packages/flow': [] },
  }), { boundaries });
  assert.equal(untouched.global, 'false');
});
