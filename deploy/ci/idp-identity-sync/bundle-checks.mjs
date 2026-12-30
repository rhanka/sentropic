import assert from 'node:assert/strict';
export const postgresImage = 'postgres:17-alpine@sha256:b0f9560a2de083e2cc7382e75f808c7381a32852a7ec49117deedb300e552b24';
export const s5cmdImage = 'peakcom/s5cmd:v2.2.2@sha256:6e551552f7c6ffde461e3cfe6fab82cd3345b574bd256193194081fd9022da4a';
// The registration collector reuses the sync's pinned Node 24 image (no new image).
export const nodeImage = 'node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6';
// Two-phase G7 bundle (a4-cm-gaps-r2 §9.2): the CM replica runners execute from the
// api image. Prod uses the serving API digest (the frozen G7 pin lacks the
// replica runners); preprod follows its parent overlay pin. Bind the exact
// reference to the two runner containers only.
export const apiImage = 'ghcr.io/rhanka/sentropic-api:main';
export const prodApiImage = 'ghcr.io/rhanka/sentropic-api@sha256:ae4fd7ff6990f30f4bbe1b7a0083117a778d96f5e902839f4ff2d14fc79634de';
// s5cmd v2.2.2 argv contract: `cp` takes exactly one source and one
// destination, `run` takes exactly one command file. Anything else (several
// sources in one `cp`, a missing file argument, another subcommand) fails at
// run time. `$(VAR)` references in args are expanded by Kubernetes from the
// same container's env, so every referenced name must be defined there.
export function checkS5cmdArgv(containers) {
  for (const c of containers.filter(c => c.image === s5cmdImage)) {
    assert(!c.command, `s5cmd container "${c.name}" must not assume a shell`);
    const args = c.args ?? [];
    const sub = args.find(a => a === 'cp' || a === 'run');
    assert(sub, `s5cmd container "${c.name}" must run exactly one cp or run subcommand`);
    assert.equal(args.filter(a => a === 'cp' || a === 'run').length, 1, `s5cmd container "${c.name}" must carry a single subcommand`);
    const head = args.slice(0, args.indexOf(sub));
    assert.equal(head.length % 2, 0, `s5cmd container "${c.name}" carries flag/value pairs before the subcommand`);
    head.forEach((a, i) => { if (i % 2 === 0) assert.match(a, /^--/, `s5cmd container "${c.name}" global flag must start with --`); });
    const positional = args.slice(args.indexOf(sub) + 1);
    assert(positional.length, `s5cmd container "${c.name}" needs positional arguments after ${sub}`);
    for (const a of positional) assert.doesNotMatch(a, /^-/, `s5cmd container "${c.name}" takes no per-command flags here`);
    if (sub === 'cp') assert.equal(positional.length, 2, `s5cmd cp takes exactly one source and one destination (container "${c.name}")`);
    else assert.equal(positional.length, 1, `s5cmd run takes exactly one command file (container "${c.name}")`);
    const names = new Set((c.env ?? []).map(e => e.name));
    for (const a of args) for (const [, name] of a.matchAll(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g)) assert(names.has(name), `s5cmd container "${c.name}" references undefined env $(${name})`);
  }
}
// Anti-drift: the prod export runner must be the image the prod API serves.
// Callers pass the already-loaded `${tier}-parent.yaml` objects so no new
// plumbing is needed; the api Deployment pin in the rendered parent is the source.
export function checkProdRunnerMatchesServingApi(parentObjects, runnerImage = prodApiImage) {
  const api = parentObjects.find(o => o.kind === 'Deployment' && o.metadata.name === 'api');
  assert(api, 'prod parent must expose the api Deployment');
  const serving = api.spec.template.spec.containers[0].image;
  assert.equal(serving, prodApiImage, 'prodApiImage must match the prod serving API pin');
  assert.equal(runnerImage, serving, 'export runner must use the prod serving API image');
}
const runnerContainers = ['export-replica', 'replica-sync'];
export const envValue = (container, name) => container.env.find(e => e.name === name)?.value;
export function checkBundle(objects, tier) {
  const prod = tier === 'prod', namespace = prod ? 'sentropic' : 'sentropic-preprod';
  const runnerImage = prod ? prodApiImage : apiImage;
  const get = (kind, name) => { const hits = objects.filter(o => o.kind === kind && o.metadata.name === name); assert.equal(hits.length, 1, `${kind}/${name}`); return hits[0]; };
  for (const o of objects) assert.equal(o.metadata.namespace, namespace);
  assert(!objects.some(o => ['Secret', 'ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding'].includes(o.kind)), 'bundle must not own secret values or admission policies');
  const component = prod ? 'idp-identity-export' : 'idp-identity-sync';
  const sa = prod ? 'sentropic-idp-export' : 'sentropic-idp-sync';
  assert.equal(get('ServiceAccount', sa).automountServiceAccountToken, false);
  const cj = get('CronJob', `sentropic-${component}`);
  assert.equal(cj.spec.schedule, prod ? '0 4 * * *' : '40 4 * * *');
  assert.equal(cj.spec.timeZone, 'UTC'); assert.equal(cj.spec.suspend, true);
  assert.equal(cj.spec.concurrencyPolicy, 'Forbid'); assert.equal(cj.spec.startingDeadlineSeconds, 600);
  const job = cj.spec.jobTemplate.spec, pod = job.template.spec;
  assert.equal(job.backoffLimit, 0); assert(job.activeDeadlineSeconds > 0); assert(job.ttlSecondsAfterFinished > 0);
  assert.equal(pod.serviceAccountName, sa); assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false); assert.equal(pod.restartPolicy, 'Never');
  assert.equal(pod.securityContext.runAsNonRoot, true); assert.equal(pod.securityContext.runAsUser, 70);
  assert.equal(pod.securityContext.fsGroup, 70); assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.equal(job.template.metadata.labels['app.kubernetes.io/component'], component);
  assert(!pod.hostNetwork && !pod.hostPID && !pod.hostIPC);
  const volumes = pod.volumes.filter(v => v.emptyDir);
  assert(volumes.length); for (const v of volumes) { assert.equal(v.emptyDir.medium, 'Memory'); assert(v.emptyDir.sizeLimit); }
  const containers = [...pod.initContainers, ...pod.containers];
  for (const c of containers) {
    assert([postgresImage, s5cmdImage, runnerImage, nodeImage].includes(c.image), 'image must match the approved pinned images');
    if (c.image === runnerImage) assert(runnerContainers.includes(c.name), 'api image is reserved for the CM replica runners');
    if (c.image === nodeImage) assert.equal(c.name, 'collect-registration', 'node image is reserved for the registration collector');
    assert.equal(c.securityContext.allowPrivilegeEscalation, false); assert.deepEqual(c.securityContext.capabilities.drop, ['ALL']);
    for (const budget of ['requests', 'limits']) for (const resource of ['cpu', 'memory']) assert(c.resources[budget][resource]);
    assert(!c.envFrom, 'explicit env only');
    if (c.image === s5cmdImage) { assert(!c.command, 's5cmd must not assume a shell'); assert(c.args.includes('--endpoint-url')); }
    // The CM replica runners carry one inert SCW_TEM_SECRET_KEY literal so the
    // shared env schema parse at module load passes; the runners never send
    // mail, so the value is never read. It must stay a literal, never a real
    // secret and never a Secret ref (least privilege).
    for (const e of c.env ?? []) if (/PASSWORD|SECRET|ACCESS_KEY/.test(e.name)) {
      if (e.name === 'SCW_TEM_SECRET_KEY' && e.value === 'unused-by-identity-replica-runner' && e.valueFrom === undefined) continue;
      assert(e.valueFrom?.secretKeyRef, 'credential must use a Secret ref');
    }
  }
  // Every s5cmd argv in the pod must satisfy the v2.2.2 contract (one
  // source per cp, one file per run) and expand only env defined alongside.
  checkS5cmdArgv(containers);
  const secretNames = containers.flatMap(c => (c.env ?? []).flatMap(e => e.valueFrom?.secretKeyRef?.name ?? []));
  const expectedSecrets = prod ? ['sentropic-idp-identity-reader', 'sentropic-idp-relay-writer', 'sentropic-identity-budgets'] : ['sentropic-postgres', 'sentropic-pgbackup', 'sentropic-idp-relay-reader', 'immo-mcp-workload', 'sentropic-identity-budgets'];
  assert.deepEqual([...new Set(secretNames)].sort(), expectedSecrets.sort(), 'tier credential separation');
  const network = get('NetworkPolicy', prod ? 'allow-idp-export-to-postgres' : 'allow-idp-sync-to-postgres');
  assert.deepEqual(network.spec.podSelector.matchLabels, { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': 'postgres' });
  assert.deepEqual(network.spec.policyTypes, ['Ingress']);
  assert.deepEqual(network.spec.ingress, [{ from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/component': component } } }], ports: [{ protocol: 'TCP', port: 5432 }] }]);
  if (prod) {
    assert.deepEqual(pod.initContainers.map(c => c.name), ['export-sql', 'export-replica', 'build-upload-run', 'upload-run']); assert.deepEqual(pod.containers.map(c => c.name), ['upload-pointer']);
    const sqlLeg = pod.initContainers[0];
    assert.equal(sqlLeg.image, postgresImage);
    assert.deepEqual(sqlLeg.command, ['sh', '/sql/export-prod.sh']);
    // The run id is the export Job name: the shell leg records it in LATEST.
    assert.deepEqual(sqlLeg.env.find(e => e.name === 'JOB_NAME').valueFrom, { fieldRef: { fieldPath: "metadata.labels['job-name']" } });
    const sqlEarly = get('ConfigMap', 'sentropic-idp-identity-export-sql').data;
    assert(sqlEarly['export-prod.sh'].includes('/work/LATEST'), 'the shell leg records the run pointer');
    const replicaLeg = pod.initContainers[1];
    assert.equal(replicaLeg.image, runnerImage);
    assert(replicaLeg.command.join(' ').includes('node /workspace/api/dist/scripts/identity-replica-export.js'), 'runner entrypoint');
    assert.equal(envValue(replicaLeg, 'SOURCE_PLACEMENT'), 'prod');
    assert(replicaLeg.env.some(e => e.name === 'CM_IDENTITY_DELETION_BUDGETS_JSON' && e.valueFrom?.secretKeyRef?.name === 'sentropic-identity-budgets'), 'runner budgets');
    assert.equal(envValue(replicaLeg, 'SCW_TEM_SECRET_KEY'), 'unused-by-identity-replica-runner', 'runner carries the inert TEM placeholder');
    assert.equal(replicaLeg.env.find(e => e.name === 'SCW_TEM_SECRET_KEY').valueFrom, undefined, 'the TEM placeholder is a literal, never a Secret ref');
    const sql = sqlEarly;
    assert(sql['export-prod.sql'].includes("FROM oauth_consents")); assert(sql['export-prod.sql'].includes('FROM oauth_clients'));
    for (const legacy of ['FROM users', 'webauthn', 'GREATEST(', 'rekey']) assert(!sql['export-prod.sql'].includes(legacy), 'no legacy identity leg');
    assert(!sql['export-prod.sh'].includes('SHA256SUMS'), 'the runner writes the manifest, not the SQL leg');
    assert(!Object.hasOwn(sql, 'client-map.csv'));
    // Atomic publish: the run files land under runs/<run_id>/ first, the
    // LATEST pointer is uploaded last. The old in-place latest/ path is gone.
    // s5cmd cp takes a single source, so the six files cannot travel in one
    // cp: the builder shell writes one cp per file into /work/upload.s5cmd
    // (fail-closed when any run file is missing) and upload-run executes it
    // with `s5cmd run`, mirroring the preprod fetch pattern.
    const builder = pod.initContainers[2];
    assert.equal(builder.image, postgresImage);
    assert.deepEqual(builder.command, ['sh', '/sql/build-upload-run.sh']);
    assert(builder.env.some(e => e.name === 'S3_BUCKET' && e.valueFrom?.secretKeyRef?.name === 'sentropic-idp-relay-writer'), 'builder reads the relay bucket from the writer Secret');
    assert.deepEqual(builder.env.find(e => e.name === 'JOB_NAME').valueFrom, { fieldRef: { fieldPath: "metadata.labels['job-name']" } });
    assert(!builder.volumeMounts.find(m => m.name === 'work')?.readOnly, 'builder writes the command file to /work');
    const buildScript = get('ConfigMap', 'sentropic-idp-identity-export-sql').data['build-upload-run.sh'];
    assert.match(buildScript, /^set -eu$/m, 'builder fails closed like resolve-pointer.sh');
    assert.match(buildScript, /: "\$\{S3_BUCKET:\?/, 'builder requires the relay bucket from env');
    assert.match(buildScript, /: "\$\{JOB_NAME:\?/, 'builder requires the run id from env');
    assert.match(buildScript, /printf 'cp \/work\/%s s3:\/\/%s\/idp-identity\/runs\/%s\/%s\\n'/, 'builder writes one single-source cp per file');
    for (const file of ['identity-replica-batch.json', 'replica-users.csv', 'consents.csv', 'clients.csv', 'snapshot.csv', 'SHA256SUMS']) {
      // Each file appears three times: once in the fail-closed existence
      // gate, once in the command-file loop, once in the post-write exact
      // line check (s5cmd v2.2.2 `run` exits 0 on an unknown command line).
      // A file queued without a gate (or gated without being queued or
      // verified) fails this count.
      assert.equal(buildScript.split(file).length - 1, 3, `builder gates, queues and verifies ${file}`);
    }
    assert.match(buildScript, /idp-identity\/runs\//, 'run files land under the run prefix');
    assert.doesNotMatch(buildScript, /\$\(S3_BUCKET\)|\$\(JOB_NAME\)/, 'no Kubernetes expansion inside the shell script');
    const uploadRun = pod.initContainers[3];
    assert.equal(uploadRun.image, s5cmdImage);
    assert.deepEqual(uploadRun.args.slice(-2), ['run', '/work/upload.s5cmd']);
    assert(!uploadRun.env.some(e => e.name === 'JOB_NAME'), 'run upload needs no run id of its own');
    assert.deepEqual(pod.containers[0].args.slice(-2), ['/work/LATEST', 's3://$(S3_BUCKET)/idp-identity/LATEST']);
    assert(!JSON.stringify(pod).includes('idp-identity/latest'), 'no in-place latest/ relay path remains');
    get('ConfigMap', 'sentropic-idp-identity-export-sql'); get('ConfigMap', 'sentropic-idp-reader-role-sql');
    assert.equal(get('ServiceAccount', 'sentropic-ci-trigger-idp-export').automountServiceAccountToken, false);
    const role = get('Role', 'sentropic-ci-trigger-idp-export');
    assert.deepEqual(role.rules, [
      { apiGroups: ['batch'], resources: ['cronjobs'], verbs: ['get', 'patch'], resourceNames: ['sentropic-idp-identity-export'] },
      { apiGroups: ['batch'], resources: ['jobs'], verbs: ['get', 'list', 'watch'] },
      { apiGroups: [''], resources: ['pods'], verbs: ['get', 'list'] },
    ]);
    const binding = get('RoleBinding', role.metadata.name);
    assert.deepEqual(binding.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: role.metadata.name });
    assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: role.metadata.name, namespace }]);
  } else {
    assert(!objects.some(o => ['Role', 'RoleBinding'].includes(o.kind) || o.kind === 'ServiceAccount' && o.metadata.name !== sa), 'no preprod trigger delegation yet');
    assert.deepEqual(pod.initContainers.map(c => c.name), ['collect-registration', 'pre-sync-dump', 'pre-sync-upload', 'fetch-pointer', 'resolve-pointer', 'fetch-run', 'replica-sync']);
    assert.deepEqual(pod.containers.map(c => c.name), ['import-preprod']);
    // The collector runs first, before any database backup or replica execution.
    const collector = pod.initContainers[0];
    assert.equal(collector.image, nodeImage);
    assert.deepEqual(collector.command, ['node', '/sql/registration-collector.mjs']);
    assert(!collector.env.some(e => e.name === 'REGISTRATION_NAMESPACE'), 'the registrations namespace is fixed in code, not env');
    assert.equal(envValue(collector, 'REGISTRATION_DIR'), '/registration');
    const collectorMounts = Object.fromEntries(collector.volumeMounts.map(m => [m.name, m]));
    assert.equal(collectorMounts.registration.mountPath, '/registration');
    assert.notEqual(collectorMounts.registration.readOnly, true, 'the collector writes the snapshot');
    assert.equal(collectorMounts.sql.readOnly, true);
    assert.equal(collectorMounts['api-token'].mountPath, '/var/run/secrets/kubernetes.io/serviceaccount');
    assert.equal(collectorMounts['api-token'].readOnly, true);
    const tokenVolume = pod.volumes.find(v => v.name === 'api-token');
    assert(tokenVolume.projected.sources.some(s => s.serviceAccountToken?.path === 'token' && Number(s.serviceAccountToken.expirationSeconds) > 0), 'projected short-lived SA token');
    assert(tokenVolume.projected.sources.some(s => s.configMap?.name === 'kube-root-ca.crt'), 'projected cluster CA');
    const regVolume = pod.volumes.find(v => v.name === 'registration');
    assert.equal(regVolume.emptyDir.medium, 'Memory'); assert.equal(regVolume.emptyDir.sizeLimit, '8Mi');
    for (const c of [...pod.initContainers, ...pod.containers]) if (c.name !== 'collect-registration')
      assert(!c.volumeMounts?.some(m => m.name === 'api-token'), 'API token is mounted exclusively into the collector');
    const importer = pod.containers[0];
    assert.equal(Object.fromEntries(importer.volumeMounts.map(m => [m.name, m])).registration.readOnly, true, 'read-only registration mount in the SQL importer');
    assert.equal(envValue(importer, 'DRY_RUN'), '0');
    assert(!importer.env.some(e => e.name === 'ALLOWED_REKEY'), 'no rekey allowlist in the two-phase sync');
    assert.equal(envValue(importer, 'ALLOWED_CLIENTS'), '');
    assert.deepEqual(importer.env.find(e => e.name === 'IMMO_MCP_WORKLOAD_CLIENT_SECRET').valueFrom.secretKeyRef,
      { name: 'immo-mcp-workload', key: 'IMMO_MCP_WORKLOAD_CLIENT_SECRET', optional: true });
    assert.equal(envValue(importer, 'MAX_SNAPSHOT_AGE_S'), '3600');
    assert.deepEqual(importer.command, ['sh', '/sql/import-preprod.sh']);
    const initByName = name => pod.initContainers.find(c => c.name === name);
    assert(initByName('pre-sync-dump').args[0].includes('pg_dump -Fc'));
    assert(initByName('pre-sync-dump').args[0].includes('pre-idp-sync/%s.dump'));
    assert(initByName('pre-sync-upload').args.includes('run')); assert(initByName('pre-sync-upload').args.includes('/work/rb/upload.s5cmd'));
    // Split pointer fetch: the LATEST pointer is fetched first, validated by
    // the resolve shell, then the addressed run prefix is fetched. The old
    // latest/ wildcard is gone; the importer never reads a partial prefix.
    assert.deepEqual(initByName('fetch-pointer').args.slice(-2), ['s3://$(S3_BUCKET)/idp-identity/LATEST', '/work/in/LATEST']);
    assert.equal(initByName('fetch-pointer').image, s5cmdImage);
    const resolve = initByName('resolve-pointer');
    assert.deepEqual(resolve.command, ['sh', '/sql/resolve-pointer.sh']);
    assert(resolve.env.some(e => e.name === 'S3_BUCKET' && e.valueFrom?.secretKeyRef?.name === 'sentropic-idp-relay-reader'), 'resolve reads the relay bucket from the reader Secret');
    assert.deepEqual(initByName('fetch-run').args.slice(-2), ['run', '/work/fetch.s5cmd']);
    assert.equal(initByName('fetch-run').image, s5cmdImage);
    assert(!JSON.stringify(pod).includes('idp-identity/latest'), 'no in-place latest/ relay path remains');
    const replicaSync = pod.initContainers[6];
    assert.equal(replicaSync.image, apiImage);
    assert.deepEqual(replicaSync.command.slice(0, 2), ['node', '-e']);
    assert.deepEqual(replicaSync.args, ['/workspace/api/dist/scripts/identity-replica-sync.js', '--relay-dir=/work/in']);
    assert(replicaSync.command.join(' ').includes('/work/cm-sync.log'), 'phase-1 log feeds the phase-2 shell');
    assert.equal(envValue(replicaSync, 'DRY_RUN'), '0');
    assert.equal(envValue(replicaSync, 'MAX_SNAPSHOT_AGE_S'), '3600');
    assert(replicaSync.env.some(e => e.name === 'CM_IDENTITY_DELETION_BUDGETS_JSON' && e.valueFrom?.secretKeyRef?.name === 'sentropic-identity-budgets'), 'runner budgets');
    assert.equal(envValue(replicaSync, 'SCW_TEM_SECRET_KEY'), 'unused-by-identity-replica-runner', 'runner carries the inert TEM placeholder');
    assert.equal(replicaSync.env.find(e => e.name === 'SCW_TEM_SECRET_KEY').valueFrom, undefined, 'the TEM placeholder is a literal, never a Secret ref');
    const cm = get('ConfigMap', 'sentropic-idp-identity-sync-sql');
    assert(!Object.hasOwn(cm.data, 'client-map.csv'), 'no static client map in the SQL bundle');
    for (const mod of ['registration-collector.mjs', 'registration-kube.mjs', 'registration-validation.mjs', 'registration-snapshot.mjs', 'registration-verify.sh'])
      assert(Object.hasOwn(cm.data, mod), `collector module ${mod} ships in the SQL bundle`);
    // The resolve shell is the only pointer gate: strict run-id characters,
    // fail-closed on a missing pointer, fetch script bound to runs/<run_id>/.
    assert.match(cm.data['resolve-pointer.sh'], /\[\s*-f \/work\/in\/LATEST\s*\]/);
    assert.match(cm.data['resolve-pointer.sh'], /\*\[!A-Za-z0-9\._-\]\*/);
    assert.match(cm.data['resolve-pointer.sh'], /idp-identity\/runs\/%s\/\*/);
    const hosts = cm.data['host-map.csv'].trim().split('\n').slice(1).map(row => row.split(','));
    assert.equal(new Set(hosts.map(row => row[0])).size, hosts.length);
    for (const [prodHost, preprodHost] of hosts) assert.equal(preprodHost, `preprod.${prodHost}`);
    assert(cm.data['client-policy.sql'].includes("FROM 'clients.csv'"));
    assert(cm.data['import-preprod.sql'].includes("/registration/client-map.csv"), 'the importer reads the collected registration snapshot');
    assert(!cm.data['import-preprod.sql'].includes('/sql/client-map.csv'), 'no static client-map path remains');
    assert(cm.data['import-preprod.sh'].includes('registration-verify.sh'), 'the importer verifies the snapshot before SQL');
    assert(cm.data['import-preprod.sh'].includes('registration_integrity_failed'));
    assert(cm.data['import-preprod.sql'].includes('\\i /sql/client-postcondition.sql'));
    assert(cm.data['import-preprod.sql'].includes('register-workload.sql'));
    for (const command of ['sha256sum -c SHA256SUMS', 'MAX_SNAPSHOT_AGE_S', 'expected_accounts', 'expected_consents', '/dev/termination-log']) assert(cm.data['import-preprod.sh'].includes(command));
    for (const legacy of ['expected_users', 'expected_webauthn', 'ALLOWED_REKEY', "'rekeyed'"]) assert(!cm.data['import-preprod.sh'].includes(legacy), 'no legacy identity sync');
  }
  return cj;
}
