import { sourceMatrices } from './source-matrices.mjs';
// Workflow and Makefile wiring assertions for the publishable manifest guard (make test-publishable-manifests).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOOTSTRAP_TARGETS, PACK_TARGETS, STEADY_STATE_PUBLISHERS, dependencyFloor, publishFilter, waitForVersion } from './publishable-manifests.mjs';
import { evaluateExpected, evaluateSelection, workflowExpected } from './ci-expected-results.mjs';
import { loadBoundaries, verifyDispatch } from './consumer-contracts.mjs';
import { tupleForApp } from './installed-tuple.mjs';
import { classifyCompatibility } from './compatibility-classifier.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const YAML = createRequire(path.join(process.env.MANIFEST_GUARD_TOOL_DIR, 'package.json'))('yaml');
const ci = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8'));
const makefile = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
const jobs = ci.jobs;
const CTX = {
  CI_MANIFEST_CONTEXT: '${{ toJSON(needs.changes.outputs) }}',
  CI_MANIFEST_EVENT: '${{ github.event_name }}',
  CI_MANIFEST_BOOTSTRAP_TARGET: "${{ inputs.bootstrap_publish_target || 'none' }}",
};
// Baseline lint evidence on base 28bfcf9f5 (BUILD Lot G-B0): wire a package lint only when it passed.
const LINT_BASELINE = { 'cluster-mesh': 'pass', 'llm-mesh': 'pass', 'llm-gateway': 'pass' };
const recipe = (target) => {
  const m = makefile.match(new RegExp(`^${target}:[^\\n]*\\n((?:\\t[^\\n]*\\n?)+)`, 'm'));
  return m ? m[1] : null;
};
const needsOf = (job) => [jobs[job].needs ?? []].flat();

const dailyTestFiles = fs.readdirSync(path.join(root, 'scripts/security/daily'))
  .filter((file) => file.endsWith('.test.mjs')).map((file) => `scripts/security/daily/${file}`);
const assertDailyRecipe = (line, files = dailyTestFiles) => {
  const scope = line.match(/\bSCOPE="([^"]*)"/)?.[1] ?? '';
  assert.deepEqual(scope.split(' ').sort(), [...files].sort(), 'every on-disk daily test must run exactly once');
  assert.equal(line.trim(), `@$(MAKE) test-publishable-manifests MANIFEST_GUARD_IMAGE="$(MEMORY_L5_NODE_IMAGE)" SCOPE="${scope}" ENV=$(ENV)`);
};

test('should reject a daily recipe that omits a newly discovered test file', () => {
  assert.throws(() => assertDailyRecipe(recipe('test-security-daily'),
    [...dailyTestFiles, 'scripts/security/daily/future.test.mjs']));
});

test('should reject a daily recipe that only echoes the complete inventory', () => {
  assert.throws(() => assertDailyRecipe(recipe('test-security-daily')
    .replace('@$(MAKE) test-publishable-manifests', '@echo')));
});

test('should require the complete daily security suite in one explicit credential-free CI step', () => {
  const job = jobs['validate-ci-capacity-metrics'];
  assert.equal(job.if, 'always() && !cancelled() && inputs.decision_fixtures_only != true');
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.deepEqual(needsOf('validate-ci-capacity-metrics'), ['changes']);
  assert.ok(!job['continue-on-error'] && !JSON.stringify(job).includes('secrets.'));
  const steps = job.steps.filter((step) => /\bmake test-security-daily\b/.test(step.run ?? ''));
  assert.equal(steps.length, 1);
  assert.equal(steps[0].run, 'make test-security-daily ENV=test-ci-capacity');
  assert.deepEqual(steps[0].env, { REGISTRY: '', ADMIN_EMAIL: '' });
  assert.ok(!steps[0].if && !steps[0]['continue-on-error']);
  assert.ok(needsOf('ci-gate').includes('validate-ci-capacity-metrics'));
  assertDailyRecipe(recipe('test-security-daily'));
});

const assertActionsPermissions = (workflow) => {
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'delete-transport-artifacts') {
      assert.deepEqual(job.permissions, { actions: 'write' });
    } else {
      assert.ok(job.permissions === undefined || typeof job.permissions === 'object', `${name}: explicit permission map required`);
      assert.ok([undefined, 'read', 'none'].includes(job.permissions?.actions), `${name}: actions write is cleanup-only`);
    }
  }
};

test('should restrict Actions write to the transport deletion job', () => {
  assertActionsPermissions(ci);
  for (const name of Object.keys(jobs).filter(name => name !== 'delete-transport-artifacts')) {
    const changed = structuredClone(ci);
    changed.jobs[name].permissions = { ...changed.jobs[name].permissions, actions: 'write' };
    assert.throws(() => assertActionsPermissions(changed), /actions write is cleanup-only/, name);
    changed.jobs[name].permissions = 'write-all';
    assert.throws(() => assertActionsPermissions(changed), /explicit permission map required/, name);
  }
  const changed = structuredClone(ci);
  changed.permissions.actions = 'write';
  assert.throws(() => assertActionsPermissions(changed));
  changed.permissions = ci.permissions;
  changed.jobs['delete-transport-artifacts'].permissions.contents = 'write';
  assert.throws(() => assertActionsPermissions(changed));
});
const siblingRecipe = makefile.split('pack-candidate-siblings:')[1].split('\npublishable-sibling-plan:')[0];

test('isolated MCP platform build guard admits test environments and refuses other projects', () => {
  const guard = recipe('immo-861-build-mcp-platform').split('\n')[0].replace(/^\t@/, '');
  for (const env of ['test-861-int', 'test-861-gaps', 'test-artifacts-021', 'test-artifacts-022',
    'test-mem-e11', 'test-mem-e11b', 'test-mem-release', 'dev', 'test-unrelated']) {
    const result = spawnSync('/bin/sh', ['-c', guard.replaceAll('$(ENV)', env)], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, ['dev', 'test-unrelated'].includes(env) ? 1 : 0, `${env}: ${result.stderr}`);
  }
});

test('E2 gates run for the final main PR and preserve the reviewed candidate proof', () => {
  const scope = jobs.changes.steps.find((s) => s.id === 'engram_e2_scope');
  const selected = scope.env.SELECTED.slice(3, -3);
  const evaluate = (base, head, changed) => Function('github', 'steps', `return (${selected});`)(
    { base_ref: base, head_ref: head }, { filter: { outputs: { engram_e2: changed } } });
  assert.equal(evaluate('main', 'feat/engram-e2-integration', 'true'), true);
  assert.equal(evaluate('feat/engram-e2-integration', 'feat/memory-lot', 'true'), true);
  assert.equal(evaluate('main', 'feat/unrelated', 'true'), false);
  assert.equal(evaluate('main', 'feat/engram-e2-integration', 'false'), false);
  const steps = jobs['qualify-engram-e2'].steps;
  assert.ok(steps.some((s) => s.run === 'make engram-e2-qualify ENV=test-e2-int'));
  const proof = steps.find((s) => s.name === 'Qualify E11 installed tuple and run generator checks');
  assert.equal(proof['working-directory'], 'tmp/engram-e11-reviewed');
  for (const gate of ['prepare', 'lock', 'installed', 'snapshot', 'generate', 'test', 'check']) {
    assert.ok(proof.run.includes(`memory-e11-${gate}`), `retained E11 ${gate} gate`);
  }
});

test('changes: computed affected-set step plus a retained dorny publish-guard step and a separate JSON list step', () => {
  const steps = jobs.changes.steps;
  const computed = steps.find((s) => s.id === 'filter');
  const publish = steps.find((s) => s.id === 'publish_filters');
  const files = steps.find((s) => s.id === 'publishable_files');
  // Lot 3: the lane selection is computed by the Node affected-set script;
  // any computation error selects every lane (fail closed).
  assert.ok(computed, 'changes has the computed filter step');
  assert.match(computed.run, /node scripts\/ci\/ci-affected-set\.mjs --lanes/);
  assert.match(computed.run, /--base "\$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.before \}\}"/);
  assert.match(computed.run, /--head "\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}"/);
  assert.equal(computed.env.PUBLISH_FILTERS_JSON, '${{ toJSON(steps.publish_filters.outputs) }}');
  // The retained dorny step keeps only the publish guards and *_publish
  // filters, passed through the computed step unchanged.
  assert.equal(publish.uses, 'dorny/paths-filter@ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d');
  assert.equal(files.uses, publish.uses);
  assert.equal(publish.with['list-files'], undefined);
  assert.equal(files.with['list-files'], 'json');
  assert.deepEqual(YAML.parse(files.with.filters), { publishable_package_files: ['packages/*/**'] });
  const comparison = (w) => Object.fromEntries(Object.entries(w).filter(([k]) => !['filters', 'list-files'].includes(k)));
  assert.deepEqual(comparison(files.with), comparison(publish.with), 'identical comparison inputs');
  // BR92-EX3: actions read only, for the same-tree pull_request run lookup.
  assert.deepEqual(jobs.changes.permissions, { contents: 'read', 'pull-requests': 'read', actions: 'read' });
  const out = jobs.changes.outputs;
  assert.equal(out.package_files, '${{ steps.publishable_files.outputs.publishable_package_files_files }}');
  assert.equal(out.matched_filters, '${{ steps.publish_filters.outputs.changes }}');
  assert.equal(out.manifest_guard, '${{ steps.filter.outputs.manifest_guard }}');
  // Every lane output still reads the computed step (id `filter`), so the
  // Makefile ci-expected-manifest context and downstream references hold.
  for (const key of ['global', 'api', 'ui', 'ai', 'llm_mesh', 'cluster_mesh', 'memory_l5', 'remote']) {
    assert.equal(out[key], `\${{ steps.filter.outputs.${key} }}`, key);
  }
});

test('dedicated manifest_guard filter and computed global lane: scripts/ci changes select global qualification', () => {
  // Lot 3: the lane filters are computed by ci-affected-set.mjs; the
  // retained dorny step keeps only the publish guards. scripts/ci/** is a
  // global path in the computed selection (GLOBAL_PATTERNS), which the
  // guard replay asserts over the real graph.
  const publishFilters = YAML.parse(jobs.changes.steps.find((s) => s.id === 'publish_filters').with.filters);
  assert.deepEqual(publishFilters.manifest_guard, ['scripts/ci/**']);
  const candidateGuards = ['package-candidate.mjs', 'package-candidate.test.mjs', 'package-qualification-dag.test.mjs',
    'publishable-manifests.mjs', 'publishable-manifests.test.mjs', 'publishable-pack.test.mjs',
    'qualify-published-install.mjs', 'qualify-published-install.test.mjs'].map(name => `scripts/ci/${name}`);
  assert.deepEqual(publishFilters.package_candidates, candidateGuards);
  // No computed lane key may survive in the retained dorny filters: the
  // computed step is the single source for global/api/ui/ai and the
  // per-package validation lanes.
  const computedKeys = ['global', 'api', 'ui', 'ai', 'llm_mesh', 'cluster_mesh', 'llm_gateway',
    'chat_ui', 'cited_source_viewer', 'cowork_bridge', 'cowork_desktop', 'oauth_verify', 'mcp_auth',
    'mcp_platform', 'connector_host', 'memory_l5', 'auth_hono', 'auth_client', 'auth_ui', 'chat_core',
    'chat_server', 'comments', 'skills', 'events', 'contracts', 'flow', 'artifacts', 'harness',
    'local_scheduler', 'pages', 'remote', 'live_speech'];
  for (const key of computedKeys) {
    assert.ok(!(key in publishFilters), `${key} must be computed, not a retained dorny filter`);
  }
  // The computed selection sends scripts/ci/** to global: replay it.
  return import('./ci-affected-set-lanes.mjs').then(async ({ lanesForFiles }) => {
    for (const file of ['scripts/ci/image-receipt.mjs', 'scripts/ci/consumer-contracts.mjs',
      'scripts/ci/ci-affected-set.mjs', 'scripts/ci/ci-affected-set-lanes.mjs']) {
      const lanes = await lanesForFiles(root, [file]);
      assert.equal(lanes.global, 'true', `${file} must select global`);
    }
  });
});

test('inventory job is always scheduled, credential-free and never a publisher/bootstrap dependency', () => {
  const job = jobs['validate-publishable-manifests'];
  assert.deepEqual(needsOf('validate-publishable-manifests'), ['changes', 'package-candidates']);
  assert.equal(job.if, 'always() && !cancelled() && inputs.decision_fixtures_only != true');
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job.env.CI_MANIFEST_CHANGES_RESULT, '${{ needs.changes.result }}');
  for (const [k, v] of Object.entries(CTX)) assert.equal(job.env[k], v);
  const runs = job.steps.map((s) => s.run).filter(Boolean);
  assert.ok(runs.includes('make test-publishable-manifests test-qualify-published-install ENV=test-ci-manifests'));
  assert.ok(runs.includes('make check-publishable-manifests ENV=test-ci-manifests'));
  const upload = job.steps.find((s) => s.uses === 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
  assert.equal(upload.if, 'always()');
  assert.equal(upload.with['retention-days'], 7);
  assert.ok(!JSON.stringify(job).includes('secrets.'), 'no registry credentials or OIDC token');
  assert.ok(needsOf('ci-gate').includes('validate-publishable-manifests'), 'the aggregate gate enforces inventory validation');
  assert.ok(needsOf('delete-transport-artifacts').includes('validate-publishable-manifests'), 'cleanup must preserve artifacts after inventory failure');
  for (const name of Object.keys(jobs)) {
    if (['ci-gate', 'ci-capacity-receipts', 'delete-transport-artifacts'].includes(name)) continue;
    assert.ok(!needsOf(name).includes('validate-publishable-manifests'), `${name} must not need the inventory job`);
    assert.ok(!String(jobs[name].if ?? '').includes('validate-publishable-manifests'), `${name} must not gate on the inventory job`);
  }
});

test('ci-gate aggregates every PR validation and cleanup follows its verdict', () => {
  const mainOnly = ['bootstrap-publish', 'verify-train-lock-integrity', 'deploy-preprod'];
  const excluded = (name) => ['ci-gate', 'delete-transport-artifacts'].includes(name) || name.startsWith('publish-') || mainOnly.includes(name);
  const gate = jobs['ci-gate'];
  assert.equal(gate.if, 'always()');
  assert.equal(gate.name, undefined, 'the required context must stay ci-gate');
  assert.deepEqual(gate.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual([...needsOf('ci-gate')].sort(), Object.keys(jobs).filter((name) => !excluded(name)).sort(), 'every PR job must be in ci-gate.needs');
  for (const name of Object.keys(jobs)) {
    if (name === 'delete-transport-artifacts') assert.ok(needsOf(name).includes('ci-gate'));
    else assert.ok(!needsOf(name).includes('ci-gate'), `${name} must not need ci-gate`);
    if (excluded(name) && !['ci-gate', 'delete-transport-artifacts'].includes(name)) assert.match(String(jobs[name].if ?? ''), /github\.ref == 'refs\/heads\/main'/, `${name} must stay main-only to be excluded`);
  }
});

test('Decision offline mode is explicit, credential-free and cannot publish, while normal gates remain selected', () => {
  const offline = jobs['decision-offline'];
  assert.deepEqual(offline.permissions, { contents: 'read' });
  assert.ok(!JSON.stringify(offline).includes('secrets.'));
  for (const key of ['OPENAI_API_KEY', 'JEV_API_KEY']) assert.equal(offline.env[key], '');
  for (const value of [undefined, false, true]) {
    const lookup = (key) => key === 'inputs.decision_fixtures_only' ? value ?? 'none'
      : key === 'github.event_name' ? 'workflow_dispatch' : key === 'github.ref' ? 'refs/heads/main'
      : key === 'inputs.bootstrap_publish_target' ? 'llm-mesh' : '';
    assert.equal(evaluateSelection(offline.if, lookup), value === true);
    assert.equal(evaluateSelection(jobs['ci-gate'].if, lookup), true, 'the required gate must always run');
    for (const name of ['changes', 'validate-publishable-manifests', 'bootstrap-publish']) {
      assert.equal(evaluateSelection(jobs[name].if, lookup), value !== true, name);
    }
    const releaseLookup = (key) => key === 'needs.changes.result' ? 'success'
      : key === 'vars.LEGACY_DEPLOY_PREPROD' ? ''
      : /^needs\..+\.result$/.test(key) ? 'success' : lookup(key);
    assert.equal(evaluateSelection(jobs['verify-train-lock-integrity'].if, releaseLookup), value !== true, 'verify-train-lock-integrity');
    // BR1294-EX2: deploy-preprod stays skipped unless LEGACY_DEPLOY_PREPROD == 'enabled'.
    assert.equal(evaluateSelection(jobs['deploy-preprod'].if, releaseLookup), false, 'deploy-preprod default off');
    const enabledReleaseLookup = (key) => key === 'vars.LEGACY_DEPLOY_PREPROD' ? 'enabled' : releaseLookup(key);
    assert.equal(evaluateSelection(jobs['deploy-preprod'].if, enabledReleaseLookup), value !== true, 'deploy-preprod enabled');
    // Skipped publishers must still deploy ordinary main changes when enabled, never fixtures or when disabled.
    const skippedLookup = (key) => key === 'vars.LEGACY_DEPLOY_PREPROD' ? ''
      : /^needs\..+\.result$/.test(key) ? 'skipped' : lookup(key);
    assert.equal(evaluateSelection(jobs['deploy-preprod'].if, skippedLookup), false);
    const enabledSkippedLookup = (key) => key === 'vars.LEGACY_DEPLOY_PREPROD' ? 'enabled' : skippedLookup(key);
    assert.equal(evaluateSelection(jobs['deploy-preprod'].if, enabledSkippedLookup), value !== true);
  }
  for (const expression of Object.values(ci.env).filter((value) => value.includes('secrets.'))) {
    assert.match(expression, /inputs\.decision_fixtures_only != true && secrets\./);
  }
  const fixtureLookup = (key) => key === 'inputs.decision_fixtures_only' ? true
    : key === 'github.ref' ? 'refs/heads/main' : key === 'github.event_name' ? 'workflow_dispatch'
    : key.endsWith('.result') ? 'skipped' : '';
  for (const [name, job] of Object.entries(jobs)) {
    if (!JSON.stringify(job).includes('secrets.') && !name.startsWith('publish-')) continue;
    assert.equal(evaluateSelection(job.if, fixtureLookup), false, `${name}: fixture dispatch cannot access secrets or publish`);
  }
});

test('Decision fixture dispatch fails the required ci-gate before checkout or artifact access', () => {
  const gate = jobs['ci-gate'];
  assert.equal(gate.if, 'always()');
  assert.equal(gate['continue-on-error'], undefined);
  const refusal = gate.steps[0];
  assert.equal(refusal.if, 'inputs.decision_fixtures_only == true');
  assert.equal(refusal['continue-on-error'], undefined);
  assert.equal(refusal.shell, 'bash');
  for (const ref of ['refs/heads/main', 'refs/heads/feat/decision-host-h1']) {
    for (const value of [undefined, false, true]) {
      const lookup = (key) => key === 'inputs.decision_fixtures_only' ? value ?? 'none'
        : key === 'github.ref' ? ref : key === 'github.event_name' ? 'workflow_dispatch'
        : key.endsWith('.result') ? 'skipped' : '';
      assert.equal(evaluateSelection(gate.if, lookup), true);
      assert.equal(evaluateSelection(refusal.if, lookup), value === true);
    }
  }
  const result = spawnSync('bash', ['-e', '-c', refusal.run], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /::error::Fixture-only run is not merge evidence/);
});

test('Decision provisioning passes names through Compose and optional Kubernetes secret references without credentials or activation defaults', () => {
  const compose = YAML.parse(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
  const deployment = YAML.parseAllDocuments(fs.readFileSync(path.join(root, 'deploy/k8s/base/30-api.yaml'), 'utf8'))
    .map((doc) => doc.toJSON()).find((doc) => doc.kind === 'Deployment');
  const api = deployment.spec.template.spec.containers.find((container) => container.name === 'api');
  for (const [name, variable] of [['JEV_API_KEY', 'JEV'], ['DECISION_EXECUTION_PROFILE', 'DECISION_PROFILE']]) {
    assert.ok(compose.services.api.environment.includes(name === 'JEV_API_KEY' ? `${name}=\${${name}:-}` : name));
    assert.deepEqual(api.env.find((entry) => entry.name === name), {
      name, valueFrom: { secretKeyRef: { name: 'sentropic-api', key: name, optional: true } },
    });
    assert.ok(recipe('k8s-bundle-secret').includes(`${variable}=$$(get ${name})`));
    assert.ok(recipe('k8s-bundle-secret').includes(`--from-literal=${name}="$$${variable}"`));
  }
});

test('publication filters: only packages/<slug>/** triggers a publisher, never root package.json or lockfile', () => {
  const filters = YAML.parse(jobs.changes.steps.find((s) => s.id === 'publish_filters').with.filters);
  const publish = Object.keys(filters).filter((n) => n.endsWith('_publish'));
  assert.ok(publish.length >= STEADY_STATE_PUBLISHERS.length);
  for (const name of publish) {
    const slug = name.slice(0, -'_publish'.length).replace(/_/g, '-');
    assert.deepEqual(filters[name], [`packages/${slug}/**`], name);
  }
  for (const slug of STEADY_STATE_PUBLISHERS) assert.ok(filters[publishFilter(slug)], `${publishFilter(slug)} exists`);
});

test('steady-state publisher mapping and bootstrap expansion match ci.yml', () => {
  const npmPublishers = Object.keys(jobs).filter((n) => /^publish-/.test(n) && !/-image$/.test(n)).map((n) => n.slice('publish-'.length)).sort();
  assert.deepEqual(npmPublishers, [...STEADY_STATE_PUBLISHERS].sort());
  for (const slug of STEADY_STATE_PUBLISHERS) {
    assert.ok(String(jobs[`publish-${slug}`].if).includes(`needs.changes.outputs.${publishFilter(slug)} == 'true'`), `publish-${slug} uses ${publishFilter(slug)}`);
  }
  const bootstrapSteps = jobs['bootstrap-publish'].steps.map((s) => s.run?.match(/^make publish-([a-z-]+)-token /)?.[1]).filter(Boolean);
  assert.deepEqual(bootstrapSteps, BOOTSTRAP_TARGETS);
  const options = ci.on.workflow_dispatch.inputs.bootstrap_publish_target.options.filter((o) => o !== 'none');
  assert.deepEqual([...options].sort(), [...BOOTSTRAP_TARGETS].sort());
  assert.ok(!needsOf('bootstrap-publish').length, 'bootstrap keeps its existing (absent) needs');
});

test('bootstrap publish requires exactly one explicit target: no all option, one declared option per step', () => {
  const input = ci.on.workflow_dispatch.inputs.bootstrap_publish_target;
  assert.ok(!input.options.includes('all'), 'no all option');
  assert.match(input.description, /exactly one explicit package/);
  const declared = input.options.filter((o) => o !== 'none');
  const job = jobs['bootstrap-publish'];
  for (const cond of [job.if, ...job.steps.map((s) => s.if)]) assert.ok(!String(cond ?? '').includes("'all'"), `no condition references all: ${cond}`);
  const guard = job.steps[0];
  assert.equal(guard.name, 'Require one explicit bootstrap target');
  assert.equal(guard.env.BOOTSTRAP_TARGET, '${{ inputs.bootstrap_publish_target }}');
  assert.ok(!guard.run.includes('${{'), 'guard reads the target from env only');
  const allowed = guard.run.match(/^\s*([a-z|-]+)\) ;;$/m)?.[1].split('|');
  assert.deepEqual([...allowed].sort(), [...declared].sort(), 'guard allow-list equals declared options');
  assert.match(guard.run, /\*\) echo "::error[^\n]*exit 1 ;;/);
  const conditioned = job.steps.filter((s) => String(s.if ?? '').includes('bootstrap_publish_target'));
  assert.ok(conditioned.length >= declared.length);
  for (const step of conditioned) {
    const m = String(step.if).match(/^inputs\.bootstrap_publish_target == '([a-z-]+)'$/);
    assert.ok(m, `${step.name}: condition is a single equality`);
    assert.ok(declared.includes(m[1]), `${step.name}: ${m[1]} is a declared option`);
    if (step.run?.startsWith('make publish-')) assert.equal(step.run.match(/^make publish-([a-z-]+)-token /)[1], m[1], `${step.name}: condition matches its target`);
  }
  for (const slug of declared) {
    assert.equal(job.steps.filter((s) => s.if === `inputs.bootstrap_publish_target == '${slug}'` && s.run?.startsWith(`make publish-${slug}-token `)).length, 1, `${slug}: one publish step`);
  }
});

// Owner freeze: these packages must not be published by any path until the owner decides (see rules/workflow.md).
const FROZEN = ['auth-hono'];

test('frozen packages are not bootstrap targets: absent from options, guard allow-list, steps and BOOTSTRAP_TARGETS', () => {
  const job = jobs['bootstrap-publish'];
  const options = ci.on.workflow_dispatch.inputs.bootstrap_publish_target.options;
  const allowed = job.steps[0].run.match(/^\s*([a-z|-]+)\) ;;$/m)?.[1].split('|');
  for (const slug of FROZEN) {
    assert.ok(!options.includes(slug), `${slug}: no dispatch option`);
    assert.ok(!allowed.includes(slug), `${slug}: not in guard allow-list`);
    assert.ok(!BOOTSTRAP_TARGETS.includes(slug), `${slug}: not in BOOTSTRAP_TARGETS`);
    for (const step of job.steps) {
      assert.ok(!String(step.if ?? '').includes(`'${slug}'`), `${slug}: no step condition (${step.name})`);
      assert.ok(!String(step.run ?? '').includes(`publish-${slug}`), `${slug}: no publish step (${step.name})`);
    }
  }
});

// Release train (BRDP-EX10): a train upstream counts as skipped only when its own publish filter is false.
const strictWait = (sibling, filter) => `(needs.${sibling}.result == 'success' || (needs.${sibling}.result == 'skipped' && needs.changes.outputs.${filter} != 'true'))`;
const TRAIN_VALIDATES = [['validate-llm-mesh', 'llm_mesh'], ['validate-llm-gateway', 'llm_gateway'], ['validate-cluster-mesh', 'cluster_mesh']];
const TRAIN_UPSTREAMS = {
  'publish-llm-mesh': [],
  'publish-llm-gateway': [['publish-llm-mesh', 'llm_mesh_publish']],
  'publish-cluster-mesh': [['publish-llm-mesh', 'llm_mesh_publish'], ['publish-llm-gateway', 'llm_gateway_publish'], ['publish-chat-core', 'chat_core_publish'], ['publish-events', 'events_publish'], ['publish-contracts', 'contracts_publish'], ['publish-mcp-platform', 'mcp_platform_publish'], ['publish-artifacts', 'artifacts_publish']],
};

test('publisher ordering: gateway waits for mesh; N1 lockstep siblings gate mcp-auth and cluster-mesh', () => {
  const waits = (job, sibling) => {
    assert.ok(needsOf(job).includes(sibling), `${job} needs ${sibling}`);
    assert.ok(jobs[job].if.includes(`(needs.${sibling}.result == 'success' || needs.${sibling}.result == 'skipped')`));
    assert.ok(jobs[job].if.startsWith('always() &&'));
  };
  waits('publish-mcp-auth', 'publish-oauth-verify');
  for (const [job, upstreams] of Object.entries({ ...TRAIN_UPSTREAMS,
    'publish-artifacts': [['publish-mcp-platform', 'mcp_platform_publish']],
  })) {
    for (const [sibling, filter] of upstreams) {
      assert.ok(needsOf(job).includes(sibling), `${job} needs ${sibling}`);
      assert.ok(jobs[job].if.includes(strictWait(sibling, filter)), `${job} waits strictly for ${sibling}`);
      assert.ok(!jobs[job].if.includes(`needs.${sibling}.result == 'skipped')`), `${job}: no bare skipped for ${sibling}`);
    }
  }
  assert.ok(jobs['publish-mcp-auth'].if.includes("needs.validate-mcp-auth.result == 'success'"));
  assert.ok(jobs['publish-cluster-mesh'].if.includes("needs.validate-cluster-mesh.result == 'success'"));
  for (const slug of STEADY_STATE_PUBLISHERS) {
    assert.deepEqual(jobs[`publish-${slug}`].permissions, { contents: 'read', 'id-token': 'write' });
    assert.ok(needsOf(`publish-${slug}`).includes(`validate-${slug}`));
  }
});

test('every validation pack step receives the CI context and an explicit ENV', () => {
  let count = 0;
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      const validation = name.startsWith('validate-') || name === 'artifacts-qualification';
      if (!/\bpack-[a-z-]+/.test(step.run ?? '') || !validation || /pack-candidate-siblings/.test(step.run)) continue;
      for (const [k, v] of Object.entries(CTX)) assert.equal(step.env?.[k], v, `${name}: ${k}`);
      assert.match(step.run, / ENV=test-ci-[a-z-]+$/);
      // The installed-pair core pack duplicates validate-chat-core's own pack for the
      // pair qualification; it still carries the CI context and ENV above.
      if (/make pack-chat-core PACK_DESTINATION=tmp\/chat-pair\//.test(step.run)) continue;
      count += 1;
    }
  }
  // Live speech uses the shared inventory's BLOCK pack and a separate deterministic workflow.
  assert.equal(count, PACK_TARGETS.filter((slug) => !['live-speech', 'cluster-mesh'].includes(slug)).length);
  const producer = jobs['package-candidates'];
  for (const [k, v] of Object.entries(CTX)) assert.equal(producer.env[k], v);
  assert.deepEqual(needsOf('package-candidates'), ['changes']);
  assert.ok(producer.steps.some(step => step.run === 'make ci-package-candidate ENV=test-ci-br80'));
  assert.match(recipe('ci-package-candidate'), /CM_ACTION=candidate CI_PACKAGE_CANDIDATES=tmp\/ci-package-candidates/);
  const prepare = fs.readFileSync(path.join(root, 'packages/cluster-mesh/tests/storage/cold-workspace.sh'), 'utf8');
  assert.match(prepare, /package-candidate\.mjs produce "\$CI_PACKAGE_CANDIDATES" cluster-mesh/);
  assert.ok(PACK_TARGETS.includes('live-speech'));
  assert.ok(jobs['validate-publishable-manifests'].steps.some((step) =>
    step.run === 'make check-publishable-manifests ENV=test-ci-manifests'));
  const speech = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows/live-speech.yml'), 'utf8'));
  const speechRuns = speech.jobs['validate-live-speech'].steps.map((step) => step.run);
  for (const gate of ['typecheck', 'lint', 'test', 'build']) {
    assert.ok(speechRuns.includes(`make ${gate}-live-speech ENV=test-stt-l2`));
  }
});

test('lint wiring follows baseline evidence, independently per package, before typecheck', () => {
  for (const [slug, baseline] of Object.entries(LINT_BASELINE)) {
    const steps = jobs[`validate-${slug}`].steps;
    const runs = slug === 'cluster-mesh' ? recipe('ci-package-qualification') : steps.map(s => s.run ?? '').join('\n');
    const lint = runs.indexOf(`lint-${slug}`);
    const typecheck = runs.indexOf(slug === 'cluster-mesh' ? 'typecheck-cluster-mesh' : `CM_ACTION=${slug === 'llm-mesh' ? 'mesh' : 'gateway'}-check`);
    if (baseline === 'pass') {
      assert.ok(lint > 0 && lint < typecheck, `${slug} lint wired before typecheck`);
      const step = steps.find(s => s.run?.includes(slug === 'cluster-mesh' ? 'make ci-package-qualification ' : `make lint-${slug} `));
      assert.equal(step.env, undefined);
      assert.equal(step['continue-on-error'], undefined);
      if (slug === 'cluster-mesh') {
        assert.ok(jobs['validate-cluster-mesh'].strategy.matrix.include.some(row => row.lane.split(' ').includes('source')));
        assert.match(runs, /source\).*lint-cluster-mesh typecheck-cluster-mesh ENV/);
        assert.match(runs, /unit-1\|unit-2\).*cluster-mesh-workspace CM_ACTION=\$\(PACKAGE_LANE\)/);
      } else {
        const prepare = fs.readFileSync(path.join(root, 'packages/cluster-mesh/tests/storage/cold-workspace.sh'), 'utf8');
        assert.match(prepare, /mesh-check\|gateway-check\)[\s\S]*"\$tsc" --noEmit -p tsconfig\.json/);
        assert.match(prepare, /"\$tsc" --noEmit -p tsconfig\.json[\s\S]*vitest run tests/);
      }
    } else assert.equal(lint, -1, `${slug} failed baseline must stay unwired`);
    assert.ok(new RegExp(`^lint-llm-mesh lint-llm-gateway lint-cluster-mesh: lint-%:`, 'm').test(makefile));
  }
});

test('chat pair qualifies both archives emitted by their guarded pack steps', () => {
  const steps = jobs['validate-chat-ui'].steps;
  const qualify = steps.find((step) => step.run?.startsWith('make qualify-chat-pair '));
  for (const kind of ['ui', 'core']) {
    const pack = steps.find((step) => step.run?.startsWith('make pack-chat-' + kind + ' '));
    assert.ok(pack?.id, kind + ' pack output must have a step identity');
    assert.match(pack.run, /PACK_OUTPUT_FILE="\$GITHUB_OUTPUT"/);
    assert.ok(qualify?.run.includes(kind.toUpperCase() + '_ARCHIVE="${{ steps.' + pack.id + '.outputs.tarball }}"'));
    assert.ok(steps.indexOf(pack) < steps.indexOf(qualify));
  }
  assert.equal(qualify.if, undefined);
  assert.equal(qualify['continue-on-error'], undefined);
});

// Release train (BRDP-EX10): every cluster-mesh leaf imports its optional peers (release-matrix tuple).
const CLUSTER_MESH_PEERS = ' PEERS=@sentropic/llm-mesh@0.38.25,@sentropic/llm-gateway@0.26.7,@sentropic/mcp-auth@0.2.1,@sentropic/auth-hono@0.17.0,@sentropic/artifacts@0.2.0,jose@5.10.0,@sentropic/comments@0.3.1,@sentropic/engram@0.38.0,@sentropic/auth-ui@0.9.0,@sentropic/design-system-svelte@0.34.75,@sentropic/chat-core@0.3.7';

test('cluster-mesh qualification installs all optional Sentropic peers except the unpublished Bash peer', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/cluster-mesh/package.json'), 'utf8'));
  // Remove this exception and add Bash to all three tuples when 0.1.0-rc.0 is published.
  const unpublishedPeer = '@sentropic/bash';
  assert.equal(manifest.peerDependencies[unpublishedPeer], '0.1.0-rc.0');
  assert.equal(manifest.peerDependenciesMeta?.[unpublishedPeer]?.optional, true);
  const required = Object.keys(manifest.peerDependencies).filter((name) =>
    name.startsWith('@sentropic/') && name !== unpublishedPeer && manifest.peerDependenciesMeta?.[name]?.optional);
  const steps = [
    { name: 'Cluster Mesh candidate install lane', run: recipe('ci-package-qualification').match(/install\) exec (.*) ;;/)?.[1] },
    jobs['publish-cluster-mesh'].steps.find((s) => s.run?.includes('make qualify-published-install PKG=')),
    jobs['bootstrap-publish'].steps.find((s) => s.name === 'Qualify bootstrap-published cluster-mesh'),
  ];
  for (const step of steps) {
    const peers = step.run.match(/\bPEERS=(\S+)/)?.[1].split(',') ?? [];
    assert.equal(` PEERS=${peers.join(',')}`, CLUSTER_MESH_PEERS, `${step.name}: complete release tuple`);
    assert.ok(!peers.some((spec) => spec.startsWith('@sentropic/mcp-platform@')), 'platform resolves transitively');
    for (const name of required) {
      assert.ok(peers.some((spec) => spec.startsWith(`${name}@`)), `${step.name}: missing optional peer ${name}`);
    }
  }
});

test('candidate and post-publication qualification for mcp-auth and cluster-mesh', () => {
  for (const [slug, peers] of [['mcp-auth', ' PEERS=hono@4.13.17'], ['cluster-mesh', CLUSTER_MESH_PEERS]]) {
    const steps = jobs[`validate-${slug}`].steps;
    if (slug === 'cluster-mesh') {
      assert.deepEqual(needsOf('validate-cluster-mesh'), ['changes', 'package-candidates']);
      assert.equal(jobs['validate-cluster-mesh'].env.CI_PACKAGE_CANDIDATES, 'tmp/ci-package-candidates');
      const verify = steps.findIndex(s => s.run === 'make ci-package-verify ENV=test-ci-br80');
      const siblings = steps.findIndex(s => s.run === 'make pack-candidate-siblings PACKAGE=cluster-mesh SIBLING_DIR=tmp/ci-manifest-guard/siblings/cluster-mesh ENV=test-ci-br80');
      const qualify = steps.findIndex(s => s.run?.includes('make ci-package-qualification PACKAGE_LANE="$lane" ENV=test-ci-br80-$lane'));
      assert.ok(verify >= 0 && verify < siblings && siblings < qualify);
      for (const index of [verify, siblings]) assert.equal(steps[index].if, undefined);
      assert.equal(steps[qualify].if, "!startsWith(matrix.lane, 'node')");
      assert.match(recipe('ci-package-qualification'), /install\) exec \$\(MAKE\) qualify-published-install TARBALL="\$\$tarball" SIBLING_ARCHIVES_FILE=tmp\/ci-manifest-guard\/siblings\/cluster-mesh\/receipts\.json/);
    } else {
      const pack = steps.find((s) => s.id === 'pack');
      assert.equal(pack.run, `make pack-${slug} PACK_DESTINATION=tmp/ci-manifest-guard/candidate/${slug} PACK_OUTPUT_FILE="$GITHUB_OUTPUT" ENV=test-ci-${slug}`);
      const siblings = steps.find((s) => s.run?.startsWith('make pack-candidate-siblings '));
      const qualify = steps.find((s) => s.run?.startsWith('make qualify-published-install TARBALL='));
      assert.equal(siblings.run, `make pack-candidate-siblings PACKAGE=${slug} SIBLING_DIR=tmp/ci-manifest-guard/siblings/${slug} ENV=test-ci-${slug}`);
      assert.equal(siblings.if, "steps.pack.outputs.manifest_mode == 'block'");
      for (const [key, value] of Object.entries(CTX)) assert.equal(siblings.env[key], value);
      assert.ok(steps.indexOf(pack) < steps.indexOf(siblings) && steps.indexOf(siblings) < steps.indexOf(qualify), `${slug}: pack candidate and siblings before qualification`);
      assert.equal(qualify.if, "steps.pack.outputs.manifest_mode == 'block'");
      assert.equal(qualify.env.CANDIDATE_TARBALL, '${{ steps.pack.outputs.tarball }}');
      assert.equal(qualify.run, `make qualify-published-install TARBALL="$CANDIDATE_TARBALL" SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/${slug}/receipts.json${peers} REPORT_DIR=tmp/ci-manifest-guard/qualify-${slug} ENV=test-ci-${slug}`);
    }
    const publish = jobs[`publish-${slug}`].steps;
    const at = publish.findIndex((s) => s.run === `make publish-${slug}`);
    assert.match(publish[at + 1].run, new RegExp(`publish/${slug}\\.publish-output`));
    // Release train (BRDP-EX10, BRCIW-EX3 for mcp-auth): an equal-integrity conflict is qualified at once; a plain
    // skip is healed only on a re-run, after a cache-busted, retried presence check, with the run id so that a
    // version published by an earlier run is a stale skip (notice) rather than a red provenance check.
    const run = publish[at + 1].run;
    assert.match(run, /conflict="\$\(sed -n 's\/\^conflict=\/\/p' "\$receipt"\)"\n\s*provenance_run=\n/, `${slug}: reads the conflict kind`);
    assert.match(run, /case "\$status" in\n\s*published\) ;;\n\s*skipped\)\n\s*if \[ "\$conflict" = equal-integrity \]; then echo "::notice [^\n]*"\n\s*else\n\s*if \[ "\$GITHUB_RUN_ATTEMPT" -le 1 \]; then echo "::notice [^\n]*"; exit 0; fi\n/, `${slug}: first attempt: a plain skip is a prior publication`);
    assert.match(run, /if ! curl -fsS --retry 3 --retry-all-errors -o \/dev\/null -H 'cache-control: no-cache' "https:\/\/registry\.npmjs\.org\/[^\n]*\?cachebust=\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT\}-\$\(date \+%s\)"; then echo "::error [^\n]*absent from the registry"; exit 1; fi\n\s*provenance_run="\$GITHUB_RUN_ID"\n/, `${slug}: cache-busted presence check, then run-scoped heal`);
    assert.ok(!run.includes('qualify-report.json'), 'no dead report existence test');
    const reportDir = slug === 'cluster-mesh' ? 'REPORT_DIR="\\$report_dir"' : `REPORT_DIR=tmp\\/ci-manifest-guard\\/qualify-${slug}`;
    const wait = slug === 'cluster-mesh' ? ' QUALIFY_WAIT_ATTEMPTS=36' : '';
    assert.match(run, new RegExp(`\\*\\) echo "::error [^\\n]*unexpected publication outcome"; exit 1 ;;\\n\\s*esac\\n\\s*make qualify-published-install PKG="\\$pkg" PEERS=\\S+ QUALIFY_MODE=post-publication ${reportDir}${wait} QUALIFY_PROVENANCE_SHA="\\$GITHUB_SHA" QUALIFY_PROVENANCE_RUN="\\$provenance_run" ENV=test-ci-${slug}\\n?$`), `${slug}: exact qualification command`);
    if (slug === 'cluster-mesh') assert.match(run, /\n\s*report_dir=tmp\/ci-manifest-guard\/qualify-cluster-mesh\n/);
    assert.ok(run.includes(`make qualify-published-install PKG="$pkg"${peers} QUALIFY_MODE=post-publication `), 'post-publication qualification imports every leaf with its optional peers');
    const bootstrap = jobs['bootstrap-publish'].steps.find((s) => s.name === `Qualify bootstrap-published ${slug}`);
    assert.ok(bootstrap.run.includes(`make qualify-published-install PKG="$pkg"${peers} QUALIFY_MODE=post-publication `), 'bootstrap qualification uses the same optional peers');
    assert.ok(!/SIBLING_ARCHIVES_FILE|TARBALL=/.test(publish[at + 1].run), 'registry-only after publication');
    assert.equal(publish[at + 2].if, 'always()');
  }
});

test('release train: validation barrier, strict chain, serialization, lock-sync and lock integrity (BRDP-EX10)', () => {
  // BR92-EX3: a validation also counts as skipped on a tested tree, and only
  // with the candidates of this run produced (they are what gets published).
  const validated = TRAIN_VALIDATES.map(([job, filter]) => `(needs.${job}.result == 'success' || (needs.${job}.result == 'skipped' && needs.changes.outputs.${filter} != 'true' && needs.changes.outputs.global != 'true') || (needs.${job}.result == 'skipped' && needs.changes.outputs.tested_tree == 'true' && needs.package-candidates.result == 'success'))`);
  for (const [job, upstreams] of Object.entries(TRAIN_UPSTREAMS)) {
    const cond = jobs[job].if.replaceAll("(github.ref == 'refs/heads/main' || inputs.capacity_publish_dry_run == true)", "github.ref == 'refs/heads/main'");
    const slug = job.slice('publish-'.length);
    // `!cancelled()` instead of design section 5's `always()`: a manual cancel stops the train.
    assert.ok(cond.startsWith(`!cancelled() && needs.changes.result == 'success' && github.ref == 'refs/heads/main' && needs.changes.outputs.${publishFilter(slug)} == 'true' && `), `${job}: barrier prefix`);
    assert.equal(cond, [cond.slice(0, cond.indexOf(' && (')), ...validated, ...upstreams.map(([s, f]) => strictWait(s, f))].join(' && '), `${job}: exact condition`);
    assert.deepEqual(needsOf(job), ['changes', 'package-candidates', ...TRAIN_VALIDATES.map(([v]) => v), ...upstreams.map(([s]) => s)], `${job}: needs`);
    assert.deepEqual(jobs[job].concurrency, { group: 'npm-publish-train', 'cancel-in-progress': false }, `${job}: concurrency`);
  }
  for (const name of Object.keys(jobs)) {
    if (!(name in TRAIN_UPSTREAMS)) assert.notEqual(jobs[name].concurrency?.group, 'npm-publish-train', `${name}: not in the train group`);
  }
  const sync = jobs.changes.steps.find((s) => s.name === 'Assert train package versions match the root lockfile');
  assert.ok(jobs.changes.steps.indexOf(sync) < jobs.changes.steps.findIndex((s) => s.id === 'filter'), 'lock-sync before the filters');
  assert.match(sync.run, /for slug in llm-mesh llm-gateway cluster-mesh; do/);
  assert.match(sync.run, /jq -r --arg key "packages\/\$\{slug\}" '\.packages\[\$key\]\.version \/\/ "missing"' package-lock\.json/);
  assert.match(sync.run, /if \[ "\$manifest" != "\$locked" \]; then\n\s*echo "::error [^\n]*"\n\s*exit 1/);
  const verify = jobs['verify-train-lock-integrity'];
  assert.deepEqual(needsOf('verify-train-lock-integrity'), ['changes', 'publish-llm-mesh', 'publish-llm-gateway']);
  assert.equal(verify.if, "!cancelled() && inputs.decision_fixtures_only != true && needs.changes.result == 'success' && github.ref == 'refs/heads/main' && (needs.publish-llm-mesh.result == 'success' || needs.publish-llm-gateway.result == 'success')");
  assert.deepEqual(verify.permissions, { contents: 'read' });
  const check = verify.steps.find((s) => /check-train-lock-integrity/.test(s.run ?? ''));
  assert.deepEqual(check.env, { LLM_MESH_PUBLISH_RESULT: '${{ needs.publish-llm-mesh.result }}', LLM_GATEWAY_PUBLISH_RESULT: '${{ needs.publish-llm-gateway.result }}' });
  assert.match(check.run, /if \[ "\$LLM_MESH_PUBLISH_RESULT" = success \]; then required="@sentropic\/llm-mesh"; fi/);
  assert.match(check.run, /if \[ "\$LLM_GATEWAY_PUBLISH_RESULT" = success \]; then required="[^\n]*@sentropic\/llm-gateway"; fi/);
  assert.match(check.run, /make -f packages\/cluster-mesh\/packaging\.mk check-train-lock-integrity SIBLING_ARCHIVES_FILE=tmp\/ci-manifest-guard\/siblings\/cluster-mesh\/receipts\.json REQUIRE_PUBLISHED="\$required" ENV=test-ci-cluster-mesh$/m);
  const lockCheck = fs.readFileSync(path.join(root, 'packages/cluster-mesh/packaging.mk'), 'utf8').split('\ncheck-train-lock-integrity:\n')[1];
  const tool = lockCheck.indexOf('export MANIFEST_GUARD_TOOL_DIR=');
  assert.ok(tool > lockCheck.indexOf('locked-tools.mjs --prefix') && tool < lockCheck.indexOf('siblings.mjs verify'), 'the sibling check has its pinned semver');
  assert.ok(lockCheck.includes('[ -n "$${CLUSTER_MESH_SIBLING_RECEIPTS:-}" ]'), 'the shell reads the receipts path');
  assert.ok(needsOf('delete-transport-artifacts').includes('verify-train-lock-integrity'), 'cleanup must preserve artifacts after integrity failure');
  for (const name of Object.keys(jobs).filter(name => name !== 'delete-transport-artifacts')) {
    assert.ok(!needsOf(name).includes('verify-train-lock-integrity'), `${name}: integrity check never stops the chain`);
  }
  const steps = jobs['validate-cluster-mesh'].steps;
  const index = (pattern) => steps.findIndex((s) => pattern.test(s.run ?? ''));
  const qualify = index(/make ci-package-qualification /);
  assert.ok(index(/make ci-package-verify /) >= 0 && index(/make ci-package-verify /) < index(/make pack-candidate-siblings /)
    && index(/make pack-candidate-siblings /) < qualify, 'candidate and siblings verified before every qualification lane');
  const dispatch = recipe('ci-package-qualification');
  assert.match(dispatch, /lazy\).*packaging\.mk test-lazy-package SIBLING_ARCHIVES_FILE=tmp\/ci-manifest-guard\/siblings\/cluster-mesh\/receipts\.json ENV=\$\(ENV\)/);
  for (const target of ['cluster-mesh-comments-installed', 'cluster-mesh-pg-major-upgrade']) {
    assert.ok(dispatch.includes(`target=${target}`), target);
  }
  assert.match(dispatch, /"\$\$target" CM_COMMENTS_TARBALL="\$\$tarball" SIBLING_ARCHIVES_FILE=tmp\/ci-manifest-guard\/siblings\/cluster-mesh\/receipts\.json/);
  assert.equal(steps[qualify].if, "!startsWith(matrix.lane, 'node')");
  for (const lane of ['lazy', 'installed', 'major', 'install']) {
    assert.ok(jobs['validate-cluster-mesh'].strategy.matrix.include.some(row => row.lane.split(' ').includes(lane)), lane);
  }
});

test('Makefile: every pack lane is a real guarded pack; no dry-run or raw publish remains', () => {
  for (const slug of PACK_TARGETS) assert.match(recipe(`pack-${slug}`) ?? '', new RegExp(`\\$\\(call manifest_guard_pack,${slug}[,)]`), `pack-${slug}`);
  assert.ok(!/npm pack --dry-run/.test(makefile));
  assert.match(recipe('pack-chat-ui'), /manifest_guard_pack,chat-ui,\$\(MANIFEST_DIST_FORM\)/);
  assert.match(recipe('pack-cited-source-viewer'), /manifest_guard_pack,cited-source-viewer,\$\(MANIFEST_DIST_FORM\)/);
  const publishRecipes = [...makefile.matchAll(/^(publish-[a-z-]+):[^\n]*\n((?:\t[^\n]*\n?)+)/gm)].filter(([, n]) => !/-image$/.test(n));
  assert.equal(publishRecipes.length, STEADY_STATE_PUBLISHERS.length * 2, 'OIDC + token recipe per package');
  for (const [, name, body] of publishRecipes) {
    const slug = name.replace(/^publish-/, '').replace(/-token$/, '');
    assert.match(body, new RegExp(`\\$\\(call manifest_guard_publish,${slug},--access public`), name);
    assert.ok(!/npm publish/.test(body), `${name} never publishes a directory`);
    if (name.endsWith('-token')) assert.match(body, /NPM_TOKEN_FILE/);
    else assert.match(body, /-e ACTIONS_ID_TOKEN_REQUEST_TOKEN/);
  }
  for (const slug of STEADY_STATE_PUBLISHERS) {
    assert.match(recipe(`publish-${slug}-token`) ?? '', new RegExp(`\\$\\(call manifest_guard_publish,${slug},--access public --provenance=false\\)`), `publish-${slug}-token disables provenance on the token path`);
    assert.doesNotMatch(recipe(`publish-${slug}`) ?? '', /provenance/, `publish-${slug} keeps provenance for OIDC publishes`);
  }
  assert.match(recipe('publish-chat-ui'), /make-publish-pkgjson.mjs --write; export MANIFEST_ORIGINAL_SOURCE=/);
});

test('sibling directory guard derives the directory from the slug and rejects anything else before any deletion', () => {
  const script = path.join(root, 'scripts', 'ci', 'check-publishable-manifests.sh');
  const run = (dir, { slug = 'foo', gitIn } = {}) => {
    // Throwaway cwd with a sentinel under tmp/ and a `make` stub that logs and fails (no real make/Docker).
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-guard-'));
    try {
      fs.mkdirSync(path.join(work, 'tmp', 'keep'), { recursive: true });
      fs.writeFileSync(path.join(work, 'tmp', 'keep', 'sentinel'), 'x');
      if (gitIn) fs.mkdirSync(path.join(work, gitIn, '.git'), { recursive: true });
      fs.mkdirSync(path.join(work, 'bin'));
      fs.writeFileSync(path.join(work, 'bin', 'make'), '#!/bin/sh\necho "$*" >> "$MAKE_LOG"\nexit 1\n', { mode: 0o755 });
      const makeLog = path.join(work, 'make.log');
      const r = spawnSync('bash', [script, 'test-env', 'siblings', slug, dir], { cwd: work, encoding: 'utf8', env: { ...process.env, PATH: `${path.join(work, 'bin')}:${process.env.PATH}`, MAKE_LOG: makeLog } });
      return {
        ...r,
        made: fs.existsSync(makeLog) ? fs.readFileSync(makeLog, 'utf8') : '',
        sentinel: fs.existsSync(path.join(work, 'tmp', 'keep', 'sentinel')),
        gitKept: gitIn ? fs.existsSync(path.join(work, gitIn, '.git')) : true,
        receipts: fs.existsSync(path.join(work, 'tmp', 'ci-manifest-guard', 'siblings', 'foo', 'receipts')),
      };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  };
  const rejected = [
    ['tmp/'], ['tmp/.'], ['tmp//'], ['tmp/./x'], ['tmp/../x'], ['/tmp/x'], ['x'], ['tmp'], ['tmp/x/'], ['tmp/.hidden'], ['tmp/a b'],
    ['tmp/keep'], ['tmp/ci-manifest-guard'], ['tmp/cluster-mesh-lazy-surface'], ['tmp/ci-manifest-guard/siblings/bar'],
    ['tmp/\ntmp/x'], ['tmp/x\n/'], ['/\ntmp/x'], ['tmp/a*b'], ['tmp/a?x'], ['tmp/a[x]'],
    ['tmp/ci-manifest-guard/siblings/foo\n', { slug: 'foo\n' }], ['tmp/ci-manifest-guard/siblings/foo\ntmp', { slug: 'foo\ntmp' }],
    ['tmp/ci-manifest-guard/siblings/foo', { gitIn: 'tmp/ci-manifest-guard/siblings/foo' }],
  ];
  for (const [dir, opts] of rejected) {
    const label = JSON.stringify([dir, opts]);
    const r = run(dir, opts);
    assert.equal(r.status, 1, `${label} must be rejected`);
    assert.match(r.stdout, /ERROR: (sibling directory|invalid package slug)/, label);
    assert.ok(r.sentinel, `${label}: tmp/ must be untouched`);
    assert.ok(r.gitKept, `${label}: a checkout with .git must be untouched`);
    assert.equal(r.made, '', `${label}: rejected before any make call`);
  }
  const ok = run('tmp/ci-manifest-guard/siblings/foo');
  assert.equal(ok.status, 1, 'stubbed make fails after the guard');
  assert.doesNotMatch(ok.stdout, /ERROR: sibling directory/);
  assert.ok(ok.receipts);
  assert.ok(ok.sentinel);
  assert.match(ok.made, /^publishable-sibling-plan PACKAGE=foo SIBLING_DIR=tmp\/ci-manifest-guard\/siblings\/foo ENV=test-env$/m);
});

test('sibling Make targets gate PACKAGE/SIBLING_DIR on the host before docker and pass them as container env', () => {
  assert.match(makefile, /^SIBLING_ARGS_GATE = \$\(if \$\(and \$\(filter 1,\$\(words \$\(PACKAGE\)\)\),.*\$\(error /m);
  for (const target of ['pack-candidate-siblings', 'publishable-sibling-plan']) {
    assert.match(recipe(target).split('\n')[0], /^\t\$\(SIBLING_ARGS_GATE\)$/, `${target}: host gate is the first recipe line`);
  }
  assert.match(siblingRecipe, /siblings '\$\(PACKAGE\)' '\$\(SIBLING_DIR\)'/);
  assert.match(siblingRecipe, /ifneq \(\$\(CI_PACKAGE_CANDIDATES\),\)/);
  assert.match(siblingRecipe, /package-candidate\.mjs siblings "\$\(CI_PACKAGE_CANDIDATES\)" "\$\(PACKAGE\)" "\$\(SIBLING_DIR\)"/);
  const r = recipe('publishable-sibling-plan');
  assert.ok(r.indexOf("@case '$(PACKAGE)' in") < r.indexOf('$(ARTIFACTS_RUN)'), 'host slug check before container launch');
  assert.match(r, /-e PACKAGE="\$\(PACKAGE\)" -e SIBLING_DIR="\$\(SIBLING_DIR\)"/);
  const inner = r.slice(r.indexOf("sh -lc '"));
  assert.ok(!/\$\((?:PACKAGE|SIBLING_DIR)\)/.test(inner), 'no Make interpolation inside the container script');
  assert.match(inner, /--slug "\$\$PACKAGE"/);
  assert.match(inner, /\[ "\$\$SIBLING_DIR" = "tmp\/ci-manifest-guard\/siblings\/\$\$PACKAGE" \]/);
});

test('post-publication qualification fails on a missing or status-less receipt', () => {
  const steps = Object.values(jobs).flatMap((j) => j.steps ?? [])
    .filter((s) => /Qualify (published|bootstrap-published)/.test(s.name ?? ''));
  assert.equal(steps.length, 4);
  for (const s of steps) {
    assert.ok(!/:-missing/.test(s.run), s.name);
    assert.match(s.run, /if \[ ! -f "\$receipt" \]; then echo "::error title=Publication qualification::.*"; exit 1; fi/, s.name);
    assert.match(s.run, /if \[ -z "\$status" \]; then echo "::error title=Publication qualification::.*"; exit 1; fi/, s.name);
  }
});

// BRDP-EX11: run the host guard lines of qualify-published-install (before mkdir/docker) with sh, one shell per line as Make does.
const runQualifyGuards = (overrides) => {
  const vars = { QUALIFY_WAIT_ATTEMPTS: '18', QUALIFY_WAIT_SECONDS: '10', ...overrides };
  const lines = recipe('qualify-published-install').split('\n');
  const guards = lines.slice(0, lines.findIndex((l) => l.startsWith('\t@mkdir')));
  for (const line of guards) {
    const cmd = line.replace(/^\t@/, '').replace(/\$\(([A-Z_]+)\)/g, (_, k) => vars[k] ?? '').replaceAll('$$', '$');
    const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
    if (r.status !== 0) return { status: r.status, out: r.stdout + r.stderr };
  }
  return { status: 0, out: '' };
};

test('qualify-published-install: TARBALL mode without PEERS/QUALIFY_MODE passes the character guard; invalid PEERS still refused', () => {
  const tgz = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qguard-')), 'candidate.tgz');
  fs.writeFileSync(tgz, '');
  assert.deepEqual(runQualifyGuards({ TARBALL: tgz }), { status: 0, out: '' });
  const missing = runQualifyGuards({ TARBALL: `${tgz}.absent` });
  assert.equal(missing.status, 1);
  assert.match(missing.out, /ERROR: TARBALL .* is not a file/);
  const bad = runQualifyGuards({ TARBALL: tgz, PEERS: 'a@1;rm' });
  assert.equal(bad.status, 1);
  assert.match(bad.out, /ERROR: PKG\/PEERS\/QUALIFY_MODE contain unsupported characters/);
  assert.equal(runQualifyGuards({ TARBALL: tgz, PEERS: '@x/a@1.0.0,b@2.0.0', QUALIFY_MODE: 'registry' }).status, 0);
});

test('qualify-published-install: registry wait budget defaults to 18 x 10 s and only accepts integers', () => {
  assert.match(makefile, /^QUALIFY_WAIT_ATTEMPTS \?= 18$/m);
  assert.match(makefile, /^QUALIFY_WAIT_SECONDS \?= 10$/m);
  assert.match(recipe('qualify-published-install'), /--attempts "\$\(QUALIFY_WAIT_ATTEMPTS\)" --delay "\$\(QUALIFY_WAIT_SECONDS\)"/);
  const tgz = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qguard-')), 'candidate.tgz');
  fs.writeFileSync(tgz, '');
  for (const bad of [{ QUALIFY_WAIT_ATTEMPTS: '0' }, { QUALIFY_WAIT_ATTEMPTS: '1;x' }, { QUALIFY_WAIT_SECONDS: 'ten' }, { QUALIFY_WAIT_SECONDS: '' }]) {
    assert.match(runQualifyGuards({ TARBALL: tgz, ...bad }).out, /QUALIFY_WAIT_ATTEMPTS\/QUALIFY_WAIT_SECONDS must be integers/, JSON.stringify(bad));
  }
});

test('steady-state OIDC post-publication qualification checks the SLSA provenance commit; bootstrap token publishes do not', () => {
  for (const slug of ['mcp-auth', 'cluster-mesh']) {
    const publish = jobs[`publish-${slug}`].steps;
    const step = publish[publish.findIndex((s) => s.run === `make publish-${slug}`) + 1];
    assert.match(step.run, /make qualify-published-install PKG="\$pkg" [^\n]* QUALIFY_PROVENANCE_SHA="\$GITHUB_SHA" QUALIFY_PROVENANCE_RUN="\$provenance_run" ENV=test-ci-/, slug);
    const bootstrap = jobs['bootstrap-publish'].steps.find((s) => s.name === `Qualify bootstrap-published ${slug}`);
    assert.ok(!bootstrap.run.includes('QUALIFY_PROVENANCE_SHA'), `${slug}: bootstrap publishes carry no provenance`);
  }
  assert.match(recipe('qualify-published-install'), /\$\(if \$\(QUALIFY_PROVENANCE_SHA\),--provenance-commit "\$\(QUALIFY_PROVENANCE_SHA\)"\)/);
  const tgz = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qguard-')), 'candidate.tgz');
  fs.writeFileSync(tgz, '');
  assert.equal(runQualifyGuards({ TARBALL: tgz, QUALIFY_PROVENANCE_SHA: 'a'.repeat(40) }).status, 0);
  for (const bad of ['HEAD', 'A'.repeat(40), `${'a'.repeat(40)};x`]) {
    assert.match(runQualifyGuards({ TARBALL: tgz, QUALIFY_PROVENANCE_SHA: bad }).out, /QUALIFY_PROVENANCE_SHA must be a 40-hex commit SHA/, bad);
  }
  assert.match(recipe('qualify-published-install'), /\$\(if \$\(QUALIFY_PROVENANCE_RUN\),--provenance-run "\$\(QUALIFY_PROVENANCE_RUN\)"\)/);
  assert.equal(runQualifyGuards({ TARBALL: tgz, QUALIFY_PROVENANCE_RUN: '36222109704' }).status, 0);
  for (const bad of ['0', 'abc', '12;x']) {
    assert.match(runQualifyGuards({ TARBALL: tgz, QUALIFY_PROVENANCE_RUN: bad }).out, /QUALIFY_PROVENANCE_RUN must be a numeric run id/, bad);
  }
});

test('Cluster Mesh publication tolerates registry visibility beyond the old 18-read budget', async () => {
  const step = jobs['publish-cluster-mesh'].steps.find((s) => s.name === 'Qualify published Cluster Mesh from the registry');
  const attempts = Number(step.run.match(/QUALIFY_WAIT_ATTEMPTS=(\d+)/)?.[1]);
  assert.equal(attempts, 36);
  assert.match(makefile, /^QUALIFY_WAIT_SECONDS \?= 10$/m);
  for (const visibleAt of [20, Infinity]) {
    let reads = 0;
    const registry = { lookup: async (name, version, opts) => {
      assert.equal(name, '@sentropic/cluster-mesh');
      assert.equal(version, '0.21.3');
      assert.deepEqual(opts, { fresh: true });
      reads += 1;
      return { status: reads >= visibleAt ? 'present' : 'absent' };
    } };
    const found = await waitForVersion(registry, '@sentropic/cluster-mesh', '0.21.3', { attempts, delaySeconds: 0 });
    assert.equal(found.status, visibleAt === Infinity ? 'absent' : 'present');
    assert.equal(reads, Math.min(visibleAt, attempts));
  }
});

test('gateway mesh wait resolves a union range to an exact dependency floor', () => {
  for (const [range, expected] of [['^0.27.0', '0.27.0'], ['^0.27.0 || ^0.28.0', '0.27.0'],
    ['^0.28.0', '0.28.0'], ['>=0.28.1 <0.29.0', '0.28.1']]) assert.equal(dependencyFloor(range), expected);
  for (const range of ['', 'latest', 'file:../llm-mesh', '>2.0.0 <1.0.0']) {
    assert.throws(() => dependencyFloor(range));
  }
  const command = recipe('wait-llm-gateway-mesh-dependency').match(/version="\$\$\((.*?)\)"; node /)?.[1];
  assert.ok(command, 'execute the real Make version selector without polling the registry');
  const result = spawnSync('sh', ['-ec', command], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '0.28.0');
});

test('consumer contracts (BR-83): computed selection selects every boundary consumer lane', async () => {
  // Lot 3: the lanes are computed from the workspace graph plus the
  // documented LANE_EDGES; replay the real selection per boundary package.
  const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
  const selected = async (file) => (await lanesForFiles(root, [file]));
  // Shared AuthProviderGlyph: auth-ui changes select the UI lane (plus the
  // API lane through the documented glyph edge) with both images and
  // preproduction.
  const authUi = await selected('packages/auth-ui/src/glyph.ts');
  assert.equal(authUi.ui, 'true', 'auth-ui selects ui');
  assert.equal(authUi.api, 'true', 'auth-ui selects api (shared glyph)');
  assert.equal(authUi.auth_ui, 'true', 'auth-ui selects its own lane');
  // Comments is a cluster peer: comments changes retain peer qualification
  // through the graph (cluster-mesh optional peer dependency).
  const comments = await selected('packages/comments/src/index.ts');
  assert.equal(comments.cluster_mesh, 'true', 'comments selects cluster_mesh (peer)');
  assert.equal(comments.comments, 'true', 'comments selects its own lane');
  // The gateway host consumes cluster-mesh: cluster-mesh changes select it
  // through the documented LANE_EDGES entry.
  const mesh = await selected('packages/cluster-mesh/src/index.ts');
  assert.equal(mesh.llm_gateway, 'true', 'cluster-mesh selects llm_gateway (host suite)');
  assert.equal(mesh.cluster_mesh, 'true', 'cluster-mesh selects its own lane');
});

test('private product validations are dispatched and must all pass', async () => {
  const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
  const boundaries = loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json'));
  for (const slug of ['pages', 'remote', 'site-header']) {
    const validators = ['api-static', 'test-api-unit-integration'];
    const files = [slug === 'pages' ? 'packages/pages/server/router.ts' : `packages/${slug}/package.json`];
    const changes = await lanesForFiles(root, files);
    const input = { kind: 'internal-fix', slugs: [slug], boundaries, workflow: ci, changes };
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages', slug, 'package.json'), 'utf8'));
    const packages = [{ slug, published: manifest, candidate: manifest }];
    const result = spawnSync(process.execPath, ['scripts/ci/consumer-contracts.mjs', '--verify',
      '--files', JSON.stringify(files), '--packages', JSON.stringify(packages),
      '--changes', JSON.stringify(changes), '--event', 'pull_request'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const verdict = JSON.parse(result.stdout);
    assert.equal(verdict.selection, 'boundary', slug);

    // These sources also feed the shared image, which the API lane qualifies.
    assert.equal(changes.api, 'true', slug);
    const expected = workflowExpected(ci, { changes, event: 'pull_request' })
      .filter(({ job, selected }) => selected && validators.some(id => job.startsWith(id + ' (')) && /\((pages|remote)/.test(job));
    const members = expected.map(row => row.job);
    assert.deepEqual(verdict.required.map(({ identity }) => identity).sort(), [...members].sort());
    assert.equal(members.length, slug === 'pages' ? 4 : 10);
    assert.ok(expected.every(row => row.selected && row.required));
    const executed = members.map((job) => ({ job, conclusion: 'success' }));
    assert.equal(evaluateExpected({ expected, executed }).ok, true);
    for (const job of validators) {
      assert.ok(needsOf('ci-gate').includes(job), job);
      const workflow = structuredClone(ci);
      workflow.jobs[job].if = 'false';
      assert.equal(verifyDispatch({ ...input, workflow }).ok, false, job);
      assert.equal(members.filter(name => name.startsWith(job + ' (')).length, job === 'api-static' ? (slug === 'pages' ? 1 : 2) : (slug === 'pages' ? 3 : 8));
    }
    for (const job of members) {
      const others = executed.filter(row => row.job !== job);
      assert.equal(evaluateExpected({ expected, executed: others }).ok, false, job);
      for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral']) {
        assert.equal(evaluateExpected({ expected, executed: [...others, { job, conclusion }] }).ok, false, job);
      }
    }
  }
});

test('joint code changes select the Pages job and require its result', async () => {
  const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
  const changes = await lanesForFiles(root, ['apps/joint/src/main.ts']);
  const expected = workflowExpected(ci, { changes, event: 'pull_request' })
    .filter(({ job }) => /\(pages[-)]/.test(job));
  assert.equal(expected.length, 4);
  assert.ok(expected.every(row => row.selected));
  const executed = expected.map(({ job }) => ({ job, conclusion: 'success' }));
  assert.equal(evaluateExpected({ expected, executed }).ok, true);
  executed[0].conclusion = 'failure';
  assert.equal(evaluateExpected({ expected, executed }).ok, false);
});

test('a private product README beside API code does not demand the product validations', async () => {
  const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
  const files = ['api/src/index.ts', 'packages/pages/README.md'];
  const changes = await lanesForFiles(root, files);
  assert.notEqual(changes.pages, 'true');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/pages/package.json'), 'utf8'));
  const result = spawnSync(process.execPath, ['scripts/ci/consumer-contracts.mjs', '--verify',
    '--files', JSON.stringify(files), '--packages', JSON.stringify([{ slug: 'pages', published: manifest, candidate: manifest }]),
    '--changes', JSON.stringify(changes), '--event', 'pull_request'], { cwd: root, encoding: 'utf8' });
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.kind, 'runtime-security');
  assert.deepEqual(verdict.problems.filter((problem) => /\(pages[-)]/.test(problem)), []);
});

test('consumer contracts (BR-83): candidate contract lanes are wired into CI', () => {
  // The API contracts run in the new contracts suite of the API integration job.
  const matrix = sourceMatrices({ global: 'true' })['test-api-unit-integration'].map((row) => row.suite);
  assert.ok(matrix.includes('contracts'), 'api integration must run the contracts suite');
  const apiScripts = JSON.parse(fs.readFileSync(path.join(root, 'api', 'package.json'), 'utf8')).scripts;
  assert.ok(apiScripts['test:contracts'].includes('tests/contracts'),
    'test:contracts must cover api/tests/contracts');
  for (const file of ['api/tests/contracts/comments-candidate.test.ts',
    'api/tests/contracts/cluster-candidate.test.ts',
    'apps/auth-idp/tests/cluster-candidate.test.ts',
    'apps/llm-gateway/tests/cluster-candidate.test.ts']) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} must exist: delegation is not passing evidence`);
  }
  const boundaries = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'ci', 'consumer-boundaries.json'), 'utf8'));
  const workflowText = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  for (const [file, via] of Object.entries(boundaries.contractLanes)) {
    assert.ok(fs.existsSync(path.join(root, file)), `contract ${file} must exist`);
    assert.ok(workflowText.includes(via), `contract ${file} must be wired through ${via}`);
  }
  // The gateway host suite runs inside its consumer validation.
  const gatewaySteps = jobs['validate-llm-gateway'].steps.map((step) => step.run ?? '');
  assert.ok(gatewaySteps.some((run) => run.includes('make test-llm-gateway-process')),
    'validate-llm-gateway must run the gateway host process suite');
});

test('consumer contracts (BR-83): verifier job joins the complete verdict', () => {
  const job = jobs['consumer-contracts'];
  assert.ok(job, 'consumer-contracts job must exist');
  assert.deepEqual(job.needs, ['changes']);
  const runs = job.steps.map((step) => step.run ?? '').join('\n');
  assert.ok(runs.includes('test-ci-compatibility'), 'classifier gate must run');
  assert.ok(runs.includes('test-ci-consumer-contracts'), 'contract selection gate must run');
  assert.ok(runs.includes('test-ci-installed-tuple'), 'installed tuple gate must run');
  assert.ok(runs.includes('make consumer-contracts-verify'), 'live dispatch verify must run');
  assert.ok(needsOf('ci-gate').includes('consumer-contracts'), 'ci-gate must require the verifier');
  const bumpSteps = jobs['enforce-package-bump'].steps.map((step) => step.run ?? '').join('\n');
  assert.ok(bumpSteps.includes('consumer-boundaries.json'), 'package bump gate must check boundary inventory');
});

test('consumer contracts (BR-83): IdP consumer checks stay selected on api changes', () => {
  const smoke = jobs['smoke-idp-screens'];
  assert.equal(evaluateSelection(smoke.if, (key) => key === 'needs.changes.outputs.api' ? 'true'
    : key === 'needs.changes.outputs.global' ? 'false' : ''), true);
  const ui = jobs['test-ui'];
  assert.equal(evaluateSelection(ui.if, (key) => key === 'needs.changes.outputs.ui' ? 'true'
    : key === 'needs.changes.outputs.global' ? 'false' : ''), true);
});

test('consumer contracts: real UI dispatch qualifies PRs and retains main delivery', () => {
  const boundaries = loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json'));
  const workflowText = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  // Same real manifests, root lock, Dockerfiles and empty candidate input as
  // consumer-contracts-verify in CI. Linked dependencies remain unqualified.
  const installed = Object.fromEntries(['api', 'ui'].map(appDir =>
    [appDir, tupleForApp({ root, appDir, candidates: [] })]));
  assert.ok(Object.values(installed).every(tuple =>
    Object.values(tuple.closure).some(entry => entry.qualified === false)));
  const tuples = { before: installed, after: structuredClone(installed) };
  for (const ref of ['refs/pull/1/merge', 'refs/heads/main']) {
    for (const kind of ['ui-only', 'shared-asset']) {
      const shared = kind === 'shared-asset';
      const result = verifyDispatch({ kind, slugs: shared ? ['auth-ui'] : [], boundaries,
        workflow: ci, workflowText, tuples, ref, event: ref === 'refs/heads/main' ? 'push' : 'pull_request',
        changes: { global: 'false', ui: 'true', api: String(shared), auth_ui: String(shared) } });
      assert.equal(result.ok, true, `${kind} ${ref}: ${result.problems.join('; ')}`);
      assert.equal(result.required.some(row => row.identity === 'deploy-preprod'), false);
      const enabledResult = verifyDispatch({ kind, slugs: shared ? ['auth-ui'] : [], boundaries,
        workflow: ci, workflowText, tuples, ref, event: ref === 'refs/heads/main' ? 'push' : 'pull_request',
        vars: { LEGACY_DEPLOY_PREPROD: 'enabled' },
        changes: { global: 'false', ui: 'true', api: String(shared), auth_ui: String(shared) } });
      assert.equal(enabledResult.ok, true, `${kind} ${ref} enabled: ${enabledResult.problems.join('; ')}`);
      assert.equal(enabledResult.required.some(row => row.identity === 'deploy-preprod'), ref === 'refs/heads/main');
      const drift = structuredClone(tuples);
      Object.values(drift.after.api.closure).find(entry => typeof entry.integrity === 'string').integrity += '-changed';
      const changed = verifyDispatch({ kind, boundaries, workflow: ci, workflowText, tuples: drift,
        changes: { ui: 'true', api: String(shared), auth_ui: String(shared) } });
      assert.equal(changed.ok, false);
      assert.ok(changed.problems.some(problem => problem.includes('installed tuple changed for api')));
      assert.equal(verifyDispatch({ kind, boundaries, workflow: ci, workflowText, tuples,
        changes: { ui: 'true', api: String(shared), auth_ui: String(shared) }, expectOmission: true }).ok, false);
    }
  }
  const omission = verifyDispatch({ kind: 'internal-fix', slugs: ['comments'], boundaries,
    workflow: ci, workflowText, tuples, changes: { comments: 'true', cluster_mesh: 'true' }, expectOmission: true });
  assert.equal(omission.ok, false);
  assert.ok(omission.problems.some(problem => problem.includes('without candidate bytes')));
  for (const files of [['ui/src/routes/+page.svelte'], ['ui/src/routes/+page.svelte', 'BRANCH.md']]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'ui/package.json'), 'utf8'));
    const { kind } = classifyCompatibility({ files,
      packages: [{ slug: 'ui', scope: 'app', published: manifest, candidate: manifest }] });
    assert.equal(kind, 'ui-only');
    const result = verifyDispatch({ kind, boundaries, workflow: ci, workflowText, tuples,
      changes: { ui: 'true' }, event: 'pull_request', ref: 'refs/pull/1/merge' });
    assert.equal(result.ok, true, result.problems.join('; '));
  }
});

test('consumer contracts: Kubernetes-only dispatch requires manifest validation without application rebuilds', () => {
  const { kind } = classifyCompatibility({ files: ['BRANCH.md',
    'deploy/k8s/overlays/prod/kustomization.yaml', 'deploy/ci/artifact-content/bundle-checks.mjs'] });
  assert.equal(kind, 'deployment-only');
  const installed = Object.fromEntries(['api', 'ui'].map(appDir => [appDir, tupleForApp({ root, appDir })]));
  const input = { kind, boundaries: loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json')),
    workflow: ci, workflowText: fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'),
    tuples: { before: installed, after: structuredClone(installed) }, event: 'pull_request' };
  const result = verifyDispatch({ ...input, changes: { idp_sync: 'true', global: 'false', api: 'false', ui: 'false' } });
  assert.equal(result.ok, true, result.problems.join('; '));
  assert.deepEqual(result.required.map(row => row.identity), ['validate-idp-sync']);
  assert.equal(verifyDispatch({ ...input, changes: { idp_sync: 'false' } }).ok, false);
});

test('consumer contracts: API runtime changes select the complete integration set', () => {
  const result = verifyDispatch({ kind: 'runtime-security', boundaries: loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json')),
    workflow: ci, workflowText: fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'),
    changes: { global: 'false', api: 'true', ui: 'false' }, event: 'pull_request', ref: 'refs/pull/1/merge' });
  assert.equal(result.ok, true, result.problems.join('; '));
});

for (const [file, expectedKind] of [
  ['.security/vulnerability-register.yaml', 'runtime-security'],
  ['ui/Dockerfile', 'root-lock-toolchain'],
]) {
  test(`consumer contracts: ${file} selects integration and container scans`, async () => {
    const files = [file, 'BRANCH.md'];
    // Lot 3: the changes outputs are computed; replay the real selection.
    const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
    const changes = await lanesForFiles(root, files);
    const { kind } = classifyCompatibility({ files });
    assert.equal(kind, expectedKind);
    const result = verifyDispatch({ kind, changes,
      boundaries: loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json')),
      workflow: ci, workflowText: fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'),
      event: 'pull_request', ref: 'refs/pull/1/merge' });
    assert.equal(result.ok, true, result.problems.join('; '));
    for (const job of ['api', 'api-tool', 'ui', 'e2e'].map(app => `security-container-${app}`)) {
      assert.ok(evaluateSelection(jobs[job].if, key => changes[key.replace('needs.changes.outputs.', '')]), job);
    }
  });
}

test('consumer contracts: mcp-broker changes verify against memory-l5-qualification in real ci.yml', async () => {
  const boundaries = loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json'));
  const workflowText = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  // Lot 3: the memory_l5 lane is computed from the mcp-broker workspace.
  const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
  const computed = await lanesForFiles(root, ['packages/mcp-broker/src/index.ts']);
  assert.equal(computed.memory_l5, 'true',
    'computed selection must select memory_l5 for packages/mcp-broker/**');
  const l5Gate = jobs['memory-l5-qualification'].steps.map(step => step.run ?? '').join('\n');
  assert.match(l5Gate, /\bmake memory-l5-gate\b/);
  assert.match(makefile, /^memory-l5-gate:[\s\S]*?\btypecheck-mcp-broker\b[\s\S]*?\bmemory-l5-test\b/m);
  assert.match(makefile, /^memory-l5-test:[\s\S]*?\btest-mcp-broker\b/m);
  const result = verifyDispatch({ kind: 'root-lock-toolchain', slugs: ['mcp-broker'], boundaries,
    workflow: ci, workflowText,
    changes: { global: 'false', api: 'true', ui: 'true', memory_l5: 'true' },
    event: 'pull_request', ref: 'refs/pull/1089/merge' });
  assert.equal(result.ok, true, result.problems.join('; '));
  const missing = verifyDispatch({ kind: 'root-lock-toolchain', slugs: ['mcp-broker'], boundaries,
    workflow: ci, workflowText,
    changes: { global: 'false', api: 'true', ui: 'true', memory_l5: 'false' },
    event: 'pull_request', ref: 'refs/pull/1089/merge' });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some(problem => problem.includes('memory-l5-qualification') && problem.includes('not selected')));
});

test('consumer contracts: documentation-only PR agrees with real workflow dispatch', async () => {
  const boundaries = loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json'));
  const workflowText = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const { lanesForFiles } = await import('./ci-affected-set-lanes.mjs');
  const packages = boundaries.components.map(component => {
    const dir = component.kind === 'app' ? ({ api: 'api', ui: 'ui',
      'auth-idp': 'apps/auth-idp', 'llm-gateway': 'apps/llm-gateway' })[component.slug]
      : `packages/${component.slug}`;
    const manifest = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    return { slug: component.slug, scope: component.kind, published: manifest, candidate: manifest };
  });
  const installed = Object.fromEntries(['api', 'ui'].map(appDir =>
    [appDir, tupleForApp({ root, appDir, candidates: [] })]));
  const privateDocs = ['pages', 'remote', 'site-header'].flatMap(slug =>
    ['README.md', 'CHANGELOG.md'].map(file => [`packages/${slug}/${file}`]));
  for (const files of [['README.md'], ['docs/guide.md', 'BRANCH.md'], ['scripts/README.md'], ...privateDocs]) {
    const changes = await lanesForFiles(root, files);
    assert.ok(Object.values(changes).every(value => value === 'false' || value === ''),
      `documentation-only change selects no lane: ${JSON.stringify(changes)}`);
    const { kind } = classifyCompatibility({ files, packages });
    assert.equal(kind, 'documentation-only', files.join(', '));
    const result = verifyDispatch({ kind, boundaries, workflow: ci, workflowText, changes,
      tuples: { before: installed, after: installed }, event: 'pull_request', ref: 'refs/pull/1/merge' });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.deepEqual(result.required, []);
    assert.equal(result.fastPath, false);
  }
  for (const file of ['vendor/uncovered.ts', 'docs/runtime.ts', 'spec/runtime.js']) {
    const { kind } = classifyCompatibility({ files: ['README.md', file], packages });
    assert.equal(kind, 'unknown');
    // Q4 + FIX ROUND 3: on an unlabeled pull_request the heavy suites are
    // deferred to the conductor merge train, so the fail-closed proof names
    // a lane that stays required there; on a labeled PR and push the heavy
    // lanes are required again and test-e2e is named.
    const pr = verifyDispatch({ kind, boundaries, workflow: ci, workflowText, changes: {}, event: 'pull_request' });
    assert.equal(pr.ok, false);
    assert.ok(pr.problems.some(problem => problem.includes('test-api-unit-integration') && problem.includes('not selected')),
      `pull_request names a still-required lane: ${pr.problems.join('; ')}`);
    // A merge-train labeled pull_request requires the heavy lanes again.
    const labeled = verifyDispatch({ kind, boundaries, workflow: ci, workflowText,
      changes: { merge_train: 'true' }, event: 'pull_request' });
    assert.equal(labeled.ok, false);
    assert.ok(labeled.problems.some(problem => problem.includes('test-e2e') && problem.includes('not selected')),
      `labeled pull_request names test-e2e: ${labeled.problems.join('; ')}`);
    const main = verifyDispatch({ kind, boundaries, workflow: ci, workflowText, changes: {}, event: 'push', ref: 'refs/heads/main' });
    assert.equal(main.ok, false);
    assert.ok(main.problems.some(problem => problem.includes('test-e2e') && problem.includes('not selected')),
      `push names test-e2e: ${main.problems.join('; ')}`);
  }
});

test('llm-gateway registry waits bypass caches with the 18 x 10 s budget', () => {
  assert.match(makefile, /^LLM_MESH_REGISTRY_WAIT_ATTEMPTS \?= 18$/m);
  assert.match(makefile, /^LLM_MESH_REGISTRY_WAIT_SECONDS \?= 10$/m);
  const mesh = recipe('wait-llm-gateway-mesh-dependency');
  assert.match(mesh, /publishable-manifests\.mjs wait --spec "@sentropic\/llm-mesh@\$\$version"/);
  assert.ok(mesh.includes('dependencyFloor'), 'a union range resolves to its exact floor, never a caret-stripped fragment');
  assert.ok(!mesh.includes('npm view'), 'no cached npm view poll');
  assert.ok(!mesh.includes('#^'), 'the full declared range is resolved, never caret-stripped');
  assert.match(recipe('wait-llm-gateway-auth-dependencies'), /npm_config_prefer_online=true node scripts\/auth-registry\.mjs/);
  assert.match(makefile, /^manifest_guard_publish = .* publish --slug \$\(1\) --wait-attempts "\$\(LLM_MESH_REGISTRY_WAIT_ATTEMPTS\)" --wait-delay "\$\(LLM_MESH_REGISTRY_WAIT_SECONDS\)" -- \$\(2\)$/m, 'publish conflict re-read uses the Make wait budget');
});
