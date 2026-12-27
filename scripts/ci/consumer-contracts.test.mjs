// Consumer-contract selection fixtures (make test-ci-consumer-contracts).
// A change kind maps to the consumer validations that must run before any
// integration or deployment lane is omitted. Unknown or missing evidence
// selects full blocking integration; the tuple gate alone never omits work.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { computeLanes } from './ci-affected-set-lanes.mjs';
import { selectAffected } from './ci-affected-set.mjs';
import { classifyCompatibility } from './compatibility-classifier.mjs';
import {
  contractTestsFor,
  loadBoundaries,
  selectConsumers,
  verifyDispatch,
} from './consumer-contracts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const boundaries = loadBoundaries(path.join(root, 'scripts', 'ci', 'consumer-boundaries.json'));

const jobs = (verdict) => verdict.required.filter((row) => row.kind === 'job').map((row) => row.identity);
const tests = (verdict) => verdict.required.filter((row) => row.kind === 'test').map((row) => row.identity);

test('should retain full runtime integration for shell and SQL mounted by Kubernetes', () => {
  for (const name of ['export-prod.sh', 'export-prod.sql', 'reader-role.sql']) {
    const { kind } = classifyCompatibility({ files: [`deploy/k8s/overlays/prod/idp-identity-sync/${name}`] });
    const verdict = selectConsumers({ kind, slugs: [], boundaries });
    assert.equal(verdict.selection, 'full', name);
    assert.equal(verdict.fastPath, false, name);
    assert.ok(jobs(verdict).includes('test-e2e'), name);
    assert.ok(jobs(verdict).includes('test-api-unit-integration'), name);
  }
});

test('should require manifest validation and identical installed tuples for deployment-only changes', () => {
  const workflow = { jobs: { changes: {}, 'ci-gate': { needs: ['validate-idp-sync'] },
    'validate-idp-sync': { if: "needs.changes.outputs.idp_sync == 'true'" } } };
  const tuples = { before: { api: { digest: 'api' }, ui: { digest: 'ui' } },
    after: { api: { digest: 'api' }, ui: { digest: 'ui' } } };
  const input = { kind: 'deployment-only', boundaries, workflow, tuples, changes: { idp_sync: 'true' } };
  const good = verifyDispatch(input);
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  assert.deepEqual(jobs(good), ['validate-idp-sync']);
  assert.equal(verifyDispatch({ ...input, changes: { idp_sync: 'false' } }).ok, false);
  assert.equal(verifyDispatch({ ...input, workflow: { jobs: {} } }).ok, false);
  for (const evidence of [null, {}, { before: {}, after: {} },
    { ...tuples, after: { ...tuples.after, api: { digest: 'changed' } } }]) {
    assert.equal(verifyDispatch({ ...input, tuples: evidence }).ok, false, JSON.stringify(evidence));
  }
});

test('should load 47 inventoried components and their validation assignments', () => {
  assert.equal(boundaries.components.length, 47);
  const siteHeader = boundaries.components.find((row) => row.slug === 'site-header');
  assert.equal(siteHeader?.private, true);
  assert.equal(siteHeader.validation, 'validate-remote');
  const lanes = computeLanes({ workspaces: ['packages/site-header'] }, { boundaries });
  assert.equal(lanes.pages, 'true');
  assert.equal(lanes.remote, 'true');
  assert.equal(lanes.global, 'false');
  assert.equal(boundaries.components.find((row) => row.slug === 'pages')?.validation, 'validate-pages');
  assert.equal(boundaries.components.find((row) => row.slug === 'remote')?.validation, 'validate-remote');
  const kinds = new Set(boundaries.components.map((row) => row.kind));
  assert.deepEqual([...kinds].sort(), ['app', 'library']);
  const missing = boundaries.components.filter((row) => row.validation === null).map((row) => row.slug);
  assert.ok(missing.includes('ubo-contracts'), 'ubo-contracts must stay listed as missing');
  assert.ok(!missing.includes('mcp-broker'), 'mcp-broker must carry its owning validation');
  assert.equal(boundaries.components.find((row) => row.slug === 'mcp-broker')?.validation, 'memory-l5-qualification');
  assert.ok(missing.length >= 10, `expected the unvalidated tail, got ${missing.length}`);
});

test('should cover comments to API and cluster-mesh to API, IdP, and gateway', () => {
  const comments = boundaries.boundaries.find((row) => row.package === 'comments');
  assert.deepEqual(comments.consumers, ['api']);
  assert.deepEqual(comments.contracts, ['api/tests/contracts/comments-candidate.test.ts']);
  const mesh = boundaries.boundaries.find((row) => row.package === 'cluster-mesh');
  assert.deepEqual(mesh.consumers, ['api', 'auth-idp', 'llm-gateway']);
  assert.deepEqual(mesh.contracts, [
    'api/tests/contracts/cluster-candidate.test.ts',
    'apps/auth-idp/tests/cluster-candidate.test.ts',
    'apps/llm-gateway/tests/cluster-candidate.test.ts',
  ]);
});

test('should resolve contract tests per boundary package', () => {
  assert.deepEqual(contractTestsFor('comments', boundaries),
    ['api/tests/contracts/comments-candidate.test.ts']);
  assert.equal(contractTestsFor('cluster-mesh', boundaries).length, 3);
  assert.deepEqual(contractTestsFor('unknown-slug', boundaries), []);
});

test('should select full blocking integration for unknown evidence', () => {
  const verdict = selectConsumers({ kind: 'unknown', slugs: ['comments'], boundaries });
  assert.equal(verdict.selection, 'full');
  assert.equal(verdict.fastPath, false);
  assert.ok(jobs(verdict).includes('test-e2e'), 'full selection must include e2e');
  assert.ok(jobs(verdict).includes('test-api-unit-integration'), 'full selection must include api integration');
  assert.ok(jobs(verdict).includes('validate-comments'), 'full selection must include the boundary validation');
});

test('should select full blocking integration for breaking, runtime, and lock changes', () => {
  for (const kind of ['breaking', 'runtime-security', 'root-lock-toolchain']) {
    const verdict = selectConsumers({ kind, slugs: ['comments'], boundaries });
    assert.equal(verdict.selection, 'full', kind);
    assert.equal(verdict.fastPath, false, kind);
  }
});

test('should select boundary contracts with a tuple gate for additive and internal fixes', () => {
  for (const kind of ['additive', 'internal-fix']) {
    const verdict = selectConsumers({ kind, slugs: ['comments'], boundaries });
    assert.equal(verdict.selection, 'boundary', kind);
    assert.equal(verdict.fastPath, 'tuple-gated', kind);
    assert.deepEqual(tests(verdict), ['api/tests/contracts/comments-candidate.test.ts'], kind);
    assert.ok(jobs(verdict).includes('validate-comments'), kind);
  }
});

test('should retain cluster peer qualification for comments boundaries', () => {
  const verdict = selectConsumers({ kind: 'additive', slugs: ['comments'], boundaries });
  assert.ok(jobs(verdict).includes('validate-cluster-mesh'), 'comments peer qualification must be retained');
});

test('should select complete deterministic consumers for adopted upgrades', () => {
  const verdict = selectConsumers({ kind: 'explicit-adoption', slugs: ['cluster-mesh'], boundaries });
  assert.equal(verdict.selection, 'adopted');
  assert.equal(verdict.fastPath, false);
  assert.equal(tests(verdict).length, 3);
  assert.ok(jobs(verdict).includes('test-api-unit-integration'), 'adopters must run api integration');
  assert.ok(verdict.required.some((row) => row.identity === 'test-llm-gateway-process'),
    'adopters must run the gateway host suite');
});

test('should keep UI changes on the UI lane with preproduction while preserving the API digest', () => {
  const skipped = selectConsumers({ kind: 'ui-only', slugs: [], boundaries, ref: 'refs/heads/main' });
  assert.ok(!jobs(skipped).includes('deploy-preprod'), 'deploy-preprod is opt-in by default');
  const verdict = selectConsumers({ kind: 'ui-only', slugs: [], boundaries, ref: 'refs/heads/main',
    vars: { LEGACY_DEPLOY_PREPROD: 'enabled' } });
  assert.equal(verdict.selection, 'ui');
  assert.equal(verdict.fastPath, false);
  for (const job of ['test-ui', 'build-ui', 'smoke-idp-screens', 'deploy-preprod']) {
    assert.ok(jobs(verdict).includes(job), `ui selection must include ${job}`);
  }
  assert.match(verdict.reasons.join('\n'), /API digest/);
});

test('should qualify auth-ui and exercise UI, IdP, both images, and preproduction for shared assets', () => {
  const skipped = selectConsumers({ kind: 'shared-asset', slugs: ['auth-ui'], boundaries, ref: 'refs/heads/main' });
  assert.ok(!jobs(skipped).includes('deploy-preprod'), 'deploy-preprod is opt-in by default');
  const verdict = selectConsumers({ kind: 'shared-asset', slugs: ['auth-ui'], boundaries, ref: 'refs/heads/main',
    vars: { LEGACY_DEPLOY_PREPROD: 'enabled' } });
  assert.equal(verdict.selection, 'shared');
  assert.equal(verdict.fastPath, false);
  for (const job of ['validate-auth-ui', 'test-ui', 'smoke-idp-screens', 'build-api-image', 'build-ui', 'deploy-preprod']) {
    assert.ok(jobs(verdict).includes(job), `shared selection must include ${job}`);
  }
});

test('should reject an unknown change kind and missing boundaries', () => {
  assert.throws(() => selectConsumers({ kind: 'nope', slugs: [], boundaries }), /unknown change kind/);
  assert.throws(() => selectConsumers({ kind: 'additive', slugs: [], boundaries: null }), /boundaries/);
});

test('should fail closed when a boundary package lacks a contract test', () => {
  const verdict = selectConsumers({ kind: 'additive', slugs: ['mcp-broker'], boundaries });
  assert.equal(verdict.selection, 'full', 'a package without a contract cannot take the fast path');
  assert.ok(jobs(verdict).includes('memory-l5-qualification'),
    'full selection must retain mcp-broker owning validation');
});

test('should prove dispatch on a synthetic workflow when every required consumer is selected', () => {
  const workflow = { jobs: {
    changes: {},
    'ci-gate': { needs: ['validate-comments', 'validate-cluster-mesh', 'test-e2e'] },
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'" },
    'validate-cluster-mesh': { if: "needs.changes.outputs.cluster_mesh == 'true'" },
    'test-e2e': { if: "needs.changes.outputs.api == 'true'" },
  } };
  const text = 'run suite: contracts for api/tests/contracts/comments-candidate.test.ts and validate-cluster-mesh';
  const good = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'true', api: 'false' } });
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  const unselected = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'false', api: 'false' } });
  assert.equal(unselected.ok, false);
  assert.ok(unselected.problems.some((row) => row.includes('validate-cluster-mesh') && row.includes('not selected')));
  const unwired = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: 'nothing relevant here', changes: { comments: 'true', cluster_mesh: 'true', api: 'true' } });
  assert.equal(unwired.ok, false);
  assert.ok(unwired.problems.some((row) => row.includes('not wired')));
});

test('should match matrix members by bare job identity', () => {
  const workflow = { jobs: {
    changes: {},
    'ci-gate': { needs: ['validate-comments', 'validate-cluster-mesh'] },
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'",
      strategy: { matrix: { include: [{ lane: 'unit' }, { lane: 'postgres' }] } } },
    'validate-cluster-mesh': { if: "needs.changes.outputs.cluster_mesh == 'true'" },
  } };
  const text = 'run suite: contracts for api/tests/contracts/comments-candidate.test.ts';
  const good = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'true' } });
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  const unselected = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'false' } });
  assert.equal(unselected.ok, false);
  assert.ok(unselected.problems.some((row) => row.includes('validate-cluster-mesh')));
});

test('should fail tuple proof only for selections that omit consumer work', () => {
  const workflow = { jobs: {
    changes: {},
    'ci-gate': { needs: ['validate-comments', 'validate-cluster-mesh'] },
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'" },
    'validate-cluster-mesh': { if: "needs.changes.outputs.cluster_mesh == 'true'" },
  } };
  const text = 'run suite: contracts for api/tests/contracts/comments-candidate.test.ts';
  const tuples = { before: { api: { digest: 'a' } }, after: { api: { digest: 'b' } } };
  const gated = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'true' }, tuples });
  assert.equal(gated.ok, false);
  assert.ok(gated.problems.some((row) => row.includes('installed tuple changed for api')));
  const same = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'true' },
    tuples: { before: { api: { digest: 'a' } }, after: { api: { digest: 'a' } } } });
  assert.equal(same.ok, true, JSON.stringify(same.problems));
  const full = verifyDispatch({ kind: 'breaking', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: {}, tuples });
  assert.ok(!full.problems.some((row) => row.includes('installed tuple')),
    'full integration omits nothing so tuple drift stays informational');
});

test('should fail closed when an affected package owns no validation or contract', () => {
  const workflow = { jobs: {
    changes: {},
    'ci-gate': { needs: ['validate-comments', 'memory-l5-qualification'] },
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'" },
    'memory-l5-qualification': { if: "needs.changes.outputs.memory_l5 == 'true'" },
  } };
  const verdict = verifyDispatch({ kind: 'breaking', slugs: ['mcp-connector-slack'], boundaries,
    workflow, workflowText: '', changes: { mcp_connector_slack: 'true' } });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((row) => row.includes('no owning validation for mcp-connector-slack')));
  for (const [slug, changes] of [['comments', { comments: 'true' }], ['mcp-broker', { memory_l5: 'true' }]]) {
    const covered = verifyDispatch({ kind: 'breaking', slugs: [slug], boundaries,
      workflow, workflowText: '', changes });
    assert.ok(!covered.problems.some((row) => row.includes('no owning validation')),
      `${slug}: ${JSON.stringify(covered.problems)}`);
  }
  const unselected = verifyDispatch({ kind: 'breaking', slugs: ['mcp-broker'], boundaries,
    workflow, workflowText: '', changes: { memory_l5: 'false' } });
  assert.equal(unselected.ok, false);
  assert.ok(unselected.problems.some((row) => row.includes('memory-l5-qualification') && row.includes('not selected')));
});

test('should carry the workflow-visible lane on every boundary contract', () => {
  const verdict = selectConsumers({ kind: 'additive', slugs: ['comments', 'cluster-mesh'], boundaries });
  for (const item of verdict.required.filter((row) => row.kind === 'test')) {
    assert.ok(item.via, `${item.identity} must declare its workflow-visible lane`);
    assert.equal(item.via, boundaries.contractLanes[item.identity]);
  }
});

test('should approve omission on identical qualified tuples', () => {
  const workflow = { jobs: {
    changes: {},
    'ci-gate': { needs: ['validate-comments', 'validate-cluster-mesh'] },
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'" },
    'validate-cluster-mesh': { if: "needs.changes.outputs.cluster_mesh == 'true'" },
  } };
  const text = 'run suite: contracts for api/tests/contracts/comments-candidate.test.ts';
  const sha = 'a'.repeat(64);
  const closure = { hono: { version: '4.13.14', integrity: 'sha512-x' },
    '@sentropic/comments': { version: '0.3.2', candidate: sha, qualified: true } };
  const identical = { before: { api: { closure, docker: {} } }, after: { api: { closure, docker: {} } } };
  const verdict = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'true' }, tuples: identical });
  assert.equal(verdict.ok, true, JSON.stringify(verdict.problems));
});

test('should refuse omission on identical but unqualified tuples', () => {
  const workflow = { jobs: {
    changes: {},
    'ci-gate': { needs: ['validate-comments', 'validate-cluster-mesh'] },
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'" },
    'validate-cluster-mesh': { if: "needs.changes.outputs.cluster_mesh == 'true'" },
  } };
  const text = 'run suite: contracts for api/tests/contracts/comments-candidate.test.ts';
  const closure = { hono: { version: '4.13.14' },
    '@sentropic/comments': { version: '0.3.1', qualified: false } };
  const identical = { before: { api: { closure, docker: {} } }, after: { api: { closure, docker: {} } } };
  const verdict = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries,
    workflow, workflowText: text, changes: { comments: 'true', cluster_mesh: 'true' }, tuples: identical });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((row) => row.includes('without candidate bytes')));
});

test('should reject omission claims outside tuple-gated boundaries and missing workflows', () => {
  const claim = verifyDispatch({ kind: 'ui-only', slugs: [], boundaries, expectOmission: true });
  assert.equal(claim.ok, false);
  assert.ok(claim.problems.some((row) => row.includes('only tuple-gated boundaries may omit')));
  const missing = verifyDispatch({ kind: 'additive', slugs: ['comments'], boundaries });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((row) => row.includes('workflow is missing')));
});

test('should keep owning validations for chat-core, the gateway host, mcp-broker, and ubo-contracts', () => {
  assert.equal(boundaries.owningValidations['chat-core'].make, 'test-pkg-chat-core');
  assert.equal(boundaries.owningValidations['llm-gateway-host'].make, 'test-llm-gateway-process');
  assert.equal(boundaries.owningValidations['mcp-broker'].make, 'test-mcp-broker');
  assert.equal(boundaries.owningValidations['mcp-broker'].job, 'memory-l5-qualification');
  assert.equal(boundaries.owningValidations['ubo-contracts'].test,
    'api/tests/object-registry/object-type-registry.test.ts');
  for (const file of ['api/tests/object-registry/object-type-registry.test.ts']) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} must exist: delegation is not passing evidence`);
  }
});

test('should reject omitted or missing full-integration consumers even without changed package slugs', () => {
  const names = ['test-api-unit-integration', 'test-api-sut', 'test-ui', 'test-e2e', 'e2e-vscode', 'smoke-idp-screens'];
  const workflow = { jobs: { changes: {}, 'ci-gate': { needs: names },
    ...Object.fromEntries(names.map(name => [name, { if: "needs.changes.outputs.global == 'true'" }])) } };
  for (const kind of ['unknown', 'breaking', 'runtime-security', 'root-lock-toolchain']) {
    const good = verifyDispatch({ kind, boundaries, workflow, changes: { global: 'true' } });
    assert.equal(good.ok, true, JSON.stringify(good.problems));
    const omitted = verifyDispatch({ kind, boundaries, workflow, changes: { global: 'false' } });
    assert.equal(omitted.ok, false, `${kind} must not erase unselected consumers`);
    assert.ok(omitted.problems.some(problem => problem.includes('test-ui') && problem.includes('not selected')));
    const missing = structuredClone(workflow);
    delete missing.jobs['test-ui'];
    assert.equal(verifyDispatch({ kind, boundaries, workflow: missing, changes: { global: 'true' } }).ok, false);
  }
});

test('should reject an unselected owning validation on the full path', () => {
  const names = ['test-api-unit-integration', 'test-api-sut', 'test-ui', 'test-e2e', 'e2e-vscode', 'smoke-idp-screens'];
  const workflow = { jobs: { changes: {}, 'ci-gate': { needs: [...names, 'validate-comments'] },
    ...Object.fromEntries(names.map(name => [name, {}])),
    'validate-comments': { if: "needs.changes.outputs.comments == 'true'" } } };
  const result = verifyDispatch({ kind: 'breaking', slugs: ['comments'], boundaries,
    workflow, changes: { comments: 'false' } });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.includes('validate-comments') && problem.includes('not selected')));
});

test('Q4 + merge train: heavy suites are deferred on unlabeled pull_request, required when labeled and on push', () => {
  // A synthetic workflow where every integration lane is selected by `global`
  // and the heavy lanes are additionally gated by event and the merge-train
  // label, mirroring the real ci.yml Q4 + FIX ROUND 3 condition.
  const names = ['test-api-unit-integration', 'test-api-sut', 'test-ui', 'test-e2e', 'e2e-vscode', 'smoke-idp-screens'];
  const heavy = ['test-e2e', 'e2e-vscode', 'smoke-idp-screens'];
  const workflow = { jobs: { changes: {}, 'ci-gate': { needs: names },
    ...Object.fromEntries(names.map(name => [name, {
      if: heavy.includes(name)
        ? "(github.event_name != 'pull_request' || needs.changes.outputs.merge_train == 'true') && needs.changes.outputs.global == 'true'"
        : "needs.changes.outputs.global == 'true'",
    }])) } };
  for (const kind of ['unknown', 'breaking', 'runtime-security', 'root-lock-toolchain']) {
    // Unlabeled pull_request: the heavy lanes are deselected and deferred;
    // the remaining integration lanes stay required and selected.
    const pr = verifyDispatch({ kind, boundaries, workflow, changes: { global: 'true' }, event: 'pull_request' });
    assert.equal(pr.ok, true, `${kind} pull_request: ${JSON.stringify(pr.problems)}`);
    assert.ok(!pr.required.some(row => heavy.includes(row.identity)),
      `${kind}: no heavy lane required on an unlabeled pull_request`);
    // Labeled pull_request (merge-train): the heavy lanes are selected by the
    // workflow and required again at full strength.
    const labeled = verifyDispatch({ kind, boundaries, workflow,
      changes: { global: 'true', merge_train: 'true' }, event: 'pull_request' });
    assert.equal(labeled.ok, true, `${kind} labeled pull_request: ${JSON.stringify(labeled.problems)}`);
    for (const lane of heavy) {
      assert.ok(labeled.required.some(row => row.identity === lane),
        `${kind}: ${lane} required on a merge-train labeled pull_request`);
    }
    // A labeled pull_request that deselects a heavy lane still fails closed.
    const labeledOmitted = verifyDispatch({ kind, boundaries, workflow,
      changes: { global: 'false', merge_train: 'true' }, event: 'pull_request' });
    assert.equal(labeledOmitted.ok, false, `${kind}: labeled pull_request must not erase unselected consumers`);
    assert.ok(labeledOmitted.problems.some(problem => problem.includes('test-e2e') && problem.includes('not selected')),
      `${kind}: labeled pull_request rejects the test-e2e omission`);
    // Unlabeled pull_request with the remaining lanes unselected still fails closed.
    const prOmitted = verifyDispatch({ kind, boundaries, workflow, changes: { global: 'false' }, event: 'pull_request' });
    assert.equal(prOmitted.ok, false, `${kind}: pull_request must not erase unselected consumers`);
    assert.ok(prOmitted.problems.some(problem => problem.includes('test-ui') && problem.includes('not selected')));
    // push: the heavy lanes are required again at full strength.
    const pushed = verifyDispatch({ kind, boundaries, workflow, changes: { global: 'true' }, event: 'push' });
    assert.equal(pushed.ok, true, `${kind} push: ${JSON.stringify(pushed.problems)}`);
    for (const lane of heavy) {
      assert.ok(pushed.required.some(row => row.identity === lane), `${kind} push: ${lane} required`);
    }
    const pushOmitted = verifyDispatch({ kind, boundaries, workflow, changes: { global: 'false' }, event: 'push' });
    assert.equal(pushOmitted.ok, false, `${kind} push: must not erase unselected consumers`);
    assert.ok(pushOmitted.problems.some(problem => problem.includes('test-e2e') && problem.includes('not selected')),
      `${kind} push: test-e2e omission rejected`);
  }
});

test('should deduplicate required jobs in fullSelection', () => {
  const verdict = selectConsumers({ kind: 'unknown', slugs: ['remote'], boundaries });
  assert.equal(verdict.selection, 'full');
  const keys = verdict.required.map((row) => `${row.kind}:${row.identity}`);
  assert.equal(keys.length, new Set(keys).size, `duplicate entries in fullSelection: ${keys.join(', ')}`);
  for (const lane of ['test-api-unit-integration', 'test-ui', 'smoke-idp-screens']) {
    assert.equal(keys.filter((k) => k === `job:${lane}`).length, 1, lane);
  }
});

test('should require only the owning validation for a private zero-edge package', () => {
  const verdict = selectConsumers({ kind: 'internal-fix', slugs: ['remote'], boundaries });
  assert.equal(verdict.selection, 'boundary');
  assert.equal(verdict.fastPath, false);
  assert.deepEqual(jobs(verdict), ['validate-remote']);
  // Mixing with an unowned or non-standalone package stays fail-closed (full).
  for (const extra of ['mcp-connector-slack', 'mcp-broker']) {
    const mixed = selectConsumers({ kind: 'internal-fix', slugs: ['remote', extra], boundaries });
    assert.equal(mixed.selection, 'full', extra);
  }
  const workflow = { jobs: { changes: {}, 'ci-gate': { needs: ['validate-remote'] },
    'validate-remote': { if: "needs.changes.outputs.remote == 'true'" } } };
  const ok = verifyDispatch({ kind: 'internal-fix', slugs: ['remote'], boundaries,
    workflow, changes: { remote: 'true', api: 'false' } });
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));
  const missing = verifyDispatch({ kind: 'internal-fix', slugs: ['remote'], boundaries,
    workflow, changes: { remote: 'false', api: 'false' } });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((p) => p.includes('validate-remote') && p.includes('not selected')));
});

test('should verify standalone locks against dispatch and reject a missing owning job', () => {
  for (const slug of ['pages', 'remote']) {
    const dir = `packages/${slug}`;
    const files = [`${dir}/package-lock.json`];
    const graph = { workspaceDirs: [dir], consumers: new Map() };
    const manifest = { name: `@sentropic/${slug}`, version: '0.1.0', private: true };
    const packages = [{ slug, published: manifest, candidate: manifest }];
    const { kind } = classifyCompatibility({ files, packages, boundaries });
    const changes = computeLanes(selectAffected({ graph, changedFiles: files }), { boundaries });
    const job = `validate-${slug}`;
    const workflow = { jobs: { changes: {}, 'ci-gate': { needs: [job] },
      [job]: { if: `needs.changes.outputs.${slug} == 'true'` } } };
    const input = { kind, slugs: [slug], boundaries, workflow, changes };
    const verdict = verifyDispatch(input);
    assert.equal(verdict.ok, true, verdict.problems.join('\n'));
    assert.deepEqual(jobs(verdict), [`validate-${slug}`]);
    const missed = verifyDispatch({ ...input, changes: { ...changes, [slug]: 'false' } });
    assert.equal(missed.ok, false);
    assert.ok(missed.problems.includes(`required consumer validate-${slug} is not selected for this change`));
  }
});

test('should retain required app jobs when a root lock diff reaches app dependencies', () => {
  const integration = { 'test-api-unit-integration': 'api', 'test-api-sut': 'api', 'test-ui': 'ui' };
  const gates = { 'validate-remote': 'remote', ...integration };
  const workflow = { jobs: { changes: {}, 'ci-gate': { needs: Object.keys(gates) },
    ...Object.fromEntries(Object.entries(gates).map(([job, flag]) =>
      [job, { if: `needs.changes.outputs.${flag} == 'true'` }])) } };
  const dir = 'packages/remote';
  const files = ['package-lock.json'];
  const graph = { workspaceDirs: [dir, 'api', 'ui'], consumers: new Map() };
  const manifest = { name: '@sentropic/remote', version: '0.1.0', private: true };
  const packages = [{ slug: 'remote', published: manifest, candidate: manifest }];
  const base = { packages: { '': {}, [dir]: { version: '0.1.0' } } };
  const head = { packages: { ...base.packages, [dir]: { version: '0.1.1' } } };
  const scoped = classifyCompatibility({ files, packages, boundaries, rootLock: { base, head, graph } });
  const changes = computeLanes(selectAffected({ graph, changedFiles: files, baseLock: base, headLock: head }),
    { boundaries });
  const input = { slugs: [scoped.rootLockOwner], boundaries, workflow, changes };
  const narrow = verifyDispatch({ ...input, kind: scoped.kind });
  assert.deepEqual(jobs(narrow), ['validate-remote']);
  assert.equal(narrow.ok, true);

  const appGraph = { ...graph, consumers: new Map([[dir, new Set(['api', 'ui'])]]) };
  const full = classifyCompatibility({ files, packages, boundaries, rootLock: { base, head, graph: appGraph } });
  const verdict = verifyDispatch({ ...input, kind: full.kind });
  assert.equal(verdict.selection, 'full');
  assert.equal(verdict.ok, false);
  for (const job of Object.keys(integration)) {
    assert.ok(verdict.problems.includes(`required consumer ${job} is not selected for this change`));
  }
});
