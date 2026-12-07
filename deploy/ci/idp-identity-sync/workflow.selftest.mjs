import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const { parse } = createRequire('/tmp/idp-tools/package.json')('yaml');
export function workflowTests(check, load) {
  const workflow = load('.github/workflows/idp-identity-sync.yml')[0];
  const ci = load('.github/workflows/ci.yml')[0];
  const workload = load('.github/workflows/idp-workload-secret.yml')[0];
  const workloadSteps = workload.jobs['materialize-preprod-workload-secret'].steps;
  const materialize = workloadSteps.find(s => s.env?.IMMO_MCP_WORKLOAD_CLIENT_SECRET);
  check('workload Secret workflow is dispatch-only, protected, main-only and always cleans up', () => {
    assert.deepEqual(Object.keys(workload.on), ['workflow_dispatch']);
    assert.deepEqual(Object.keys(workload.jobs), ['selftest', 'materialize-preprod-workload-secret']);
    assert.deepEqual(workload.jobs.selftest, workflow.jobs.selftest);
    assert.deepEqual(workload.jobs['materialize-preprod-workload-secret'].needs, ['selftest']);
    assert.equal(workload.jobs['materialize-preprod-workload-secret'].environment, 'sentropic-idp-run');
    assert.equal(workload.jobs['materialize-preprod-workload-secret'].if, "github.ref == 'refs/heads/main'");
    assert.deepEqual(workload.permissions, { contents: 'read' });
    assert.equal(workload.concurrency['cancel-in-progress'], false);
    // The identity sync no longer owns a run job: the materialization preamble
    // is pinned here instead of inheriting it from the sync workflow.
    const reference = [
      { uses: 'actions/checkout@v6' },
      { uses: 'actions/setup-node@v6', with: { 'node-version': '24' } },
      { uses: 'azure/setup-kubectl@v4', with: { version: 'v1.35.0' } },
    ];
    assert.deepEqual(workloadSteps.slice(0, 3), reference);
    assert.equal(workloadSteps[1].with['node-version'], '24');
    assert.deepEqual(workloadSteps[3], {
      name: 'Configure preprod identity', env: { KUBE_CONFIG_DATA: '${{ secrets.KUBE_CONFIG_DATA_PREPROD }}' },
      run: 'node deploy/ci/idp-identity-sync/run.mjs configure preprod',
    });
    assert.equal(materialize.env.IMMO_MCP_WORKLOAD_CLIENT_SECRET, '${{ secrets.IMMO_MCP_WORKLOAD_CLIENT_SECRET }}');
    assert.equal(workloadSteps.at(-1).if, 'always()');
    assert.equal(workloadSteps.at(-1).run, 'node deploy/ci/idp-identity-sync/run.mjs cleanup');
    for (const step of workloadSteps) assert.doesNotMatch(step.run || '', /\$\{\{|\becho\b|\bprintenv\b|set -x/);
  });
  check('workload materialization validates credentials, protects the manifest and suppresses diagnostics', () => {
    const source = /^node --input-type=module <<'NODE'\n([\s\S]+)\nNODE\n?$/.exec(materialize.run)?.[1];
    assert.ok(source, 'materialization must run in Node without shell value handling');
    const directory = mkdtempSync(join(tmpdir(), 'workload-selftest-'));
    try {
      const workdir = join(directory, 'private'), receipt = join(directory, 'receipt.json');
      mkdirSync(workdir, { mode: 0o700 });
      writeFileSync(join(directory, 'kubectl'), `#!${process.execPath}
        const fs = require('node:fs'), assert = require('node:assert/strict');
        const args = process.argv.slice(2), file = args.at(-1);
        assert.ok(args.includes('--server-side'), 'client-side Secret apply is forbidden');
        assert.deepEqual(args.slice(0, -1), ['--kubeconfig', process.env.IDP_SYNC_WORKDIR + '/kubeconfig', '-n', 'sentropic-preprod', 'apply', '--server-side', '--field-manager=idp-workload-secret', '-f']);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        fs.writeFileSync(process.env.RECEIPT, fs.readFileSync(file));
        if (process.env.APPLY_STATUS === 'failed') { console.error(process.env.IMMO_MCP_WORKLOAD_CLIENT_SECRET); process.exit(1); }
        console.log('secret/immo-mcp-workload ' + process.env.APPLY_STATUS);
      `, { mode: 0o700 });
      const value = 'ab'.repeat(32);
      const execute = (credential, status) => {
        rmSync(receipt, { force: true });
        const result = spawnSync(process.execPath, ['--input-type=module'], { input: source, encoding: 'utf8',
          env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, IDP_SYNC_WORKDIR: workdir,
            RECEIPT: receipt, APPLY_STATUS: status, IMMO_MCP_WORKLOAD_CLIENT_SECRET: credential } });
        assert.doesNotMatch(result.stdout + result.stderr, new RegExp(value));
        assert.deepEqual(readdirSync(workdir), [], 'temporary manifests must be removed');
        return result;
      };
      for (const status of ['serverside-applied']) {
        const result = execute(value, status);
        assert.equal(result.status, 0); assert.equal(result.stderr, '');
        assert.deepEqual(JSON.parse(result.stdout), { name: 'immo-mcp-workload', namespace: 'sentropic-preprod',
          status: 'configured',
          fingerprint: createHash('sha256').update(value).digest('hex').slice(0, 8) });
        assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), { apiVersion: 'v1', kind: 'Secret',
          metadata: { name: 'immo-mcp-workload', namespace: 'sentropic-preprod' }, type: 'Opaque',
          data: { IMMO_MCP_WORKLOAD_CLIENT_SECRET: Buffer.from(value).toString('base64') } });
      }
      for (const invalid of ['', value.toUpperCase(), value + '\n', value.slice(1), 'g'.repeat(64)]) {
        const result = execute(invalid, 'created');
        assert.equal(result.status, 1); assert.equal(result.stdout, '');
        assert.equal(result.stderr, 'workload_credential_invalid\n');
        assert.throws(() => readFileSync(receipt), { code: 'ENOENT' });
      }
      for (const status of ['failed', 'unexpected', 'created', 'configured', 'unchanged']) {
        const result = execute(value, status);
        assert.equal(result.status, 1); assert.equal(result.stdout, '');
        assert.equal(result.stderr, 'workload_secret_apply_failed\n');
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  function wiring(w) {
    // Cluster-free gate only: push-gated selftest, no schedule, no dispatch,
    // no environment, no shared concurrency group, read-only permissions.
    assert.deepEqual(Object.keys(w.on), ['push']);
    assert.deepEqual(w.on.push.branches, ['main']);
    assert.deepEqual(w.on.push.paths, ['deploy/k8s/overlays/prod/idp-identity-sync/**', 'deploy/ci/idp-identity-sync/**', '.github/workflows/idp-identity-sync.yml']);
    assert.deepEqual(Object.keys(w.jobs), ['selftest']);
    assert.deepEqual(w.permissions, { contents: 'read' });
    assert.equal(w.concurrency, undefined);
    assert.doesNotMatch(JSON.stringify(w), /KUBE_CONFIG_DATA|secrets\.|vars\.IDP_SYNC/);
    for (const job of Object.values(w.jobs)) {
      assert.equal(job.environment, undefined);
      for (const step of job.steps) assert.ok(!step.run?.includes('${{'), 'expressions belong in env, never shell commands');
    }
    assert.match(w.jobs.selftest.steps.find(s => s.run).run, /^make test-idp-sync-selftest ENV=test-idp-sync$/);
  }
  check('workflow is the cluster-free selftest only', () => wiring(workflow));
  check('reject expression injection in workflow run commands', () => {
    const copy = structuredClone(workflow); copy.jobs.selftest.steps.push({ run: 'echo ${{ secrets.KUBE_CONFIG_DATA_PREPROD }}' }); assert.throws(() => wiring(copy));
  });
  check('reject schedule, dispatch, extra jobs, environments and credential use', () => {
    const scheduled = structuredClone(workflow); scheduled.on.schedule = [{ cron: '40 4 * * *' }]; assert.throws(() => wiring(scheduled));
    const dispatched = structuredClone(workflow); dispatched.on.workflow_dispatch = { inputs: {} }; assert.throws(() => wiring(dispatched));
    const extra = structuredClone(workflow); extra.jobs.run = structuredClone(workflow.jobs.selftest); assert.throws(() => wiring(extra));
    const env = structuredClone(workflow); env.jobs.selftest.environment = 'sentropic-idp-run'; assert.throws(() => wiring(env));
    const grouped = structuredClone(workflow); grouped.concurrency = { group: 'idp-identity-sync', 'cancel-in-progress': false }; assert.throws(() => wiring(grouped));
  });
  check('CI gates SQL and bundles for deployment changes', () => {
    const filter = parse(ci.jobs.changes.steps.find(s => s.with?.filters).with.filters);
    assert.ok(filter.idp_sync.includes('deploy/**'));
    assert.ok(filter.idp_sync.includes('.github/workflows/idp-workload-secret.yml'));
    assert.ok(filter.idp_sync.includes('packages/auth-hono/src/**'));
    assert.ok(filter.idp_sync.includes('packages/auth-hono/package.json'));
    assert.deepEqual(ci.jobs['validate-idp-sync'].steps.filter(s => s.run).map(s => s.run), [
      'make test-idp-sync-selftest ENV=test-idp-sync',
      'make test-artifact-content-manifests ENV=test-app-w3d',
      'make test-idp-sync-sql ENV=test-idp-sync',
      'make test-preprod-a4 ENV=test-t3-gaps',
      'make test-t3-sql ENV=test-t3-gaps',
      'make test-t3-rehearsal-contract ENV=test-t3-gaps',
    ]);
  });
  check('bootstrap delegates only tenant resources and two existing Secrets', () => {
    const objects = load('deploy/ci/idp-identity-sync/rbac-ci-idp-bundle-prod.yaml');
    assert.ok(objects.every(o => o.metadata.namespace === 'sentropic'));
    const rules = objects.find(o => o.kind === 'Role').rules;
    assert.ok(rules.every(r => !JSON.stringify(r).includes('*') && !r.apiGroups.includes('admissionregistration.k8s.io')));
    const secrets = rules.find(r => r.resources.includes('secrets'));
    assert.deepEqual(secrets.verbs, ['get', 'update']); assert.equal(secrets.resourceNames.length, 2);
    const job = load('deploy/ci/idp-identity-sync/reader-role-provision-job.tmpl.yaml')[0];
    assert.equal(job.spec.backoffLimit, 0); assert.equal(job.spec.activeDeadlineSeconds, 300);
    assert.equal(job.spec.template.spec.automountServiceAccountToken, false);
    assert.equal(job.spec.template.spec.containers[0].env.find(e => e.name === 'RO_PASSWORD').valueFrom.secretKeyRef.name, 'sentropic-idp-identity-reader');
  });
  check('admission policy is platform-applied and denies any non-admin CronJob change', () => {
    const objects = load('deploy/ci/idp-identity-sync/vap-ci-trigger-suspend-only.yaml');
    assert.equal(objects[0].spec.failurePolicy, 'Fail'); assert.deepEqual(objects[1].spec.validationActions, ['Deny']);
    assert.match(readFileSync('deploy/ci/idp-identity-sync/vap-ci-trigger-suspend-only.yaml', 'utf8'), /platform-applied, never by CI/);
    const only = objects[0].spec.matchConditions.find(m => m.name === 'only-prod-export-cronjob');
    assert.match(only.expression, /sentropic-idp-identity-export/);
    assert.match(only.expression, /namespace == 'sentropic'/);
    assert.match(objects[0].spec.matchConditions.find(m => m.name === 'not-platform-admin').expression, /system:masters/);
    assert.ok(objects[0].spec.validations.some(v => v.expression === 'object.spec == oldObject.spec'));
    for (const field of ['labels', 'annotations']) {
      const validation = objects[0].spec.validations.find(v => v.message.includes(`${field} are immutable`));
      // Absent maps must not spuriously deny: both sides default to empty.
      assert.match(validation.expression, new RegExp(`has\\(object\\.metadata\\.${field}\\)`));
      assert.match(validation.expression, new RegExp(`has\\(oldObject\\.metadata\\.${field}\\)`));
    }
    assert.ok(objects[0].spec.validations.every(v => v.message.includes('platform admin')));
    assert.ok(!readFileSync('deploy/ci/idp-identity-sync/run.mjs', 'utf8').includes('vap-ci-trigger-suspend-only.yaml'));
  });
}
