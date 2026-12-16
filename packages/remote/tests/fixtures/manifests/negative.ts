// Each fixture changes one field or adds one object to an otherwise valid render.
export const negativeFixtures = [
  {
    violation: 'replicas must equal 1',
    change: ({ deployment }) => { deployment.spec.replicas = 2; },
  },
  {
    // The Kubernetes default injects the links when the field is absent.
    violation: 'the application pod must disable service links',
    change: ({ deployment }) => { delete deployment.spec.template.spec.enableServiceLinks; },
  },
  {
    violation: 'the application must run as remote without an API token',
    change: ({ deployment }) => { deployment.spec.template.spec.serviceAccountName = 'default'; },
  },
  {
    // An absent name falls back to the namespace `default` ServiceAccount.
    violation: 'the migration Job must run as remote-migration without an API token',
    change: ({ job }) => { delete job.spec.template.spec.serviceAccountName; },
  },
  {
    violation: 'the migration Job must run as remote-migration without an API token',
    change: ({ job }) => { job.spec.template.spec.automountServiceAccountToken = true; },
  },
  {
    violation: 'HPA is forbidden',
    change: ({ resources, deployment }) => {
      resources.push({
        apiVersion: 'autoscaling/v2',
        kind: 'HorizontalPodAutoscaler',
        metadata: { name: 'remote', namespace: deployment.metadata.namespace },
        spec: {
          scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'remote' },
          minReplicas: 1,
          maxReplicas: 2,
        },
      });
    },
  },
  {
    violation: 'Service cannot expose port 9090',
    change: ({ service }) => { service.spec.ports.push({ name: 'admin', port: 80, targetPort: 'health' }); },
  },
  {
    violation: 'the site-login allowlist must include the tier owner',
    change: ({ config }) => { config.data.REMOTE_AUTH_ALLOWED_USER_IDS = 'someone-else'; },
  },
  {
    violation: 'the step-up return paths must include the done page',
    change: ({ config }) => { config.data.REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS = '/elsewhere'; },
  },
  {
    violation: 'the OIDC redirect must equal the tier origin callback',
    change: ({ config }) => { config.data.REMOTE_OIDC_REDIRECT_URI = 'https://remote.sent-tech.ca/auth/callback'; },
  },
  {
    violation: 'MMDB is forbidden',
    change: ({ config }) => { config.data.REMOTE_GEOIP_FILE = '/opt/remote/asn.mmdb'; },
  },
  {
    violation: 'anomaly salt is forbidden',
    change: ({ config }) => { config.data.REMOTE_ANOMALY_HASH_SALT_REF = 'forbidden-salt'; },
  },
  {
    violation: 'missing REMOTE_REFRESH_NONCE_KEY binding',
    change: ({ deployment }) => {
      const sources = deployment.spec.template.spec.volumes[0].projected.sources;
      deployment.spec.template.spec.volumes[0].projected.sources =
        sources.filter(({ secret }) => secret.name !== 'remote-refresh');
    },
  },
  {
    // Volume mount: the migration Secret projected into the app pod, by name.
    // The item key and destination are unrelated to the migration DSN, so
    // rejection comes exclusively from the Secret name.
    violation: 'the schema-owning migration credential must not be mounted on the app pod',
    change: ({ deployment }) => {
      deployment.spec.template.spec.volumes[0].projected.sources.push({
        secret: {
          name: 'remote-db-migration',
          items: [{ key: 'UNRELATED_KEY', path: 'unrelated-destination' }],
        },
      });
    },
  },
  {
    // Any key, optional or not: the migration Secret name alone is rejected.
    violation: 'the schema-owning migration credential must not be mounted on the app pod',
    change: ({ deployment }) => {
      deployment.spec.template.spec.volumes[0].projected.sources.push({
        secret: {
          name: 'remote-db-migration',
          optional: true,
          items: [{ key: 'OTHER_KEY', path: 'other' }],
        },
      });
    },
  },
  {
    // Indirect env injection: valueFrom.secretKeyRef exposes the migration
    // Secret without a mount, from any application container of the app pod —
    // initContainers included.
    violation: 'the schema-owning migration credential must not be mounted on the app pod',
    change: ({ deployment }) => {
      deployment.spec.template.spec.initContainers = [{
        name: 'migration-env',
        env: [{
          name: 'REMOTE_DB_MIGRATION_URL',
          valueFrom: { secretKeyRef: { name: 'remote-db-migration', key: 'REMOTE_DB_MIGRATION_URL' } },
        }],
      }];
    },
  },
  {
    // envFrom.secretRef injects every key of the migration Secret as env.
    violation: 'the schema-owning migration credential must not be mounted on the app pod',
    change: ({ deployment }) => {
      deployment.spec.template.spec.containers[0].envFrom.push({ secretRef: { name: 'remote-db-migration' } });
    },
  },
  {
    // The postgres DSN projection must not be optional. `optional` belongs to
    // the Secret projection (projected.sources[].secret.optional), not to
    // individual items, so the DSN moves into its own optional source.
    violation: 'missing REMOTE_AUDIT_DB_URL binding',
    change: ({ deployment }) => {
      const sources = deployment.spec.template.spec.volumes[0].projected.sources;
      const audit = sources.find(({ secret }) => secret.name === 'remote-audit');
      const index = audit.secret.items.findIndex(({ key }) => key === 'REMOTE_AUDIT_DB_URL');
      sources.push({ secret: { name: 'remote-audit', optional: true, items: audit.secret.items.splice(index, 1) } });
    },
  },
  {
    // The postgres DSN must come from the Secret the env reference names.
    violation: 'missing REMOTE_AUDIT_DB_URL binding',
    change: ({ deployment }) => {
      const sources = deployment.spec.template.spec.volumes[0].projected.sources;
      const audit = sources.find(({ secret }) => secret.name === 'remote-audit');
      const index = audit.secret.items.findIndex(({ key }) => key === 'REMOTE_AUDIT_DB_URL');
      sources.push({ secret: { name: 'remote-audit-dsn', items: audit.secret.items.splice(index, 1) } });
    },
  },
  {
    // A second projection writing the same destination file would shadow the
    // postgres DSN the REMOTE_AUDIT_DB_URL_REF env points at.
    violation: 'conflicting projection path REMOTE_AUDIT_DB_URL in the credentials volume',
    change: ({ deployment }) => {
      deployment.spec.template.spec.volumes[0].projected.sources.push({
        secret: { name: 'remote-audit-shadow', items: [{ key: 'OTHER_KEY', path: 'REMOTE_AUDIT_DB_URL' }] },
      });
    },
  },
  {
    // A Secret projection without `items` exposes every key of the Secret,
    // including a potential REMOTE_AUDIT_DB_URL.
    violation: 'a Secret projection in the credentials volume must list its items explicitly',
    change: ({ deployment }) => {
      deployment.spec.template.spec.volumes[0].projected.sources.push({
        secret: { name: 'remote-audit-shadow' },
      });
    },
  },
  {
    // A ConfigMap (or any non-Secret) projection may target the DSN file.
    violation: 'the credentials volume must project Secrets only',
    change: ({ deployment }) => {
      deployment.spec.template.spec.volumes[0].projected.sources.push({
        configMap: {
          name: 'remote-config-v1',
          items: [{ key: 'REMOTE_AUDIT_DB_URL', path: 'REMOTE_AUDIT_DB_URL' }],
        },
      });
    },
  },
  {
    violation: 'forbidden namespace sentropic',
    change: ({ service }) => { service.metadata.namespace = 'sentropic'; },
  },
  {
    violation: 'image must use the staged digest placeholder',
    change: ({ deployment }) => {
      deployment.spec.template.spec.containers[0].image =
        'ghcr.io/rhanka/sentropic-apps-remote@sha256:' + '1'.repeat(64);
    },
  },
  {
    violation: 'enrolment age must be 90 days',
    change: ({ deployment }) => {
      deployment.spec.template.spec.containers[0].env
        .find(({ name }) => name === 'REMOTE_MAX_ENROLMENT_AGE_DAYS').value = '91';
    },
  },
  {
    violation: 'termination grace must be between 1 and 30 seconds',
    change: ({ deployment }) => { deployment.spec.template.spec.terminationGracePeriodSeconds = 3600; },
  },
  {
    violation: 'resource budget must match the platform request',
    change: ({ deployment }) => { deployment.spec.template.spec.containers[0].resources.limits.memory = '8Gi'; },
  },
];
