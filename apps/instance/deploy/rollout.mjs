import { dirname } from 'node:path';
import { files as remote } from '../uses/remote.ts';
import { files as pages } from '../uses/pages.ts';

const labels = { 'app.kubernetes.io/name': 'remote' };
const entry = '/workspace/host/main.mjs';
const file = '/run/instance/config.json';
const quantities = ({ cpuMilli, memoryMi }) => ({ cpu: cpuMilli + 'm', memory: memoryMi + 'Mi' });
const tcp = port => ({ protocol: 'TCP', port });
const ns = name => ({ matchLabels: { 'kubernetes.io/metadata.name': name } });
const cpuMilliOf = value => {
  if (typeof value !== 'string') return undefined;
  const milli = /^([0-9]+)m$/.exec(value);
  if (milli) return Number(milli[1]);
  if (/^[0-9]+$/.test(value)) return Number(value) * 1000;
  if (/^[0-9]*\.[0-9]+$/.test(value)) return Math.round(Number(value) * 1000);
  return undefined;
};

function policy(namespace, ports) {
  return {
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'remote', namespace },
    spec: {
      podSelector: { matchLabels: labels }, policyTypes: ['Ingress', 'Egress'],
      ingress: [{ from: [{ namespaceSelector: ns('traefik') }], ports: ports.map(tcp) }],
      egress: [
        { to: [{ namespaceSelector: ns('kube-system'), podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
          ports: [{ protocol: 'UDP', port: 53 }, tcp(53)] },
        { to: [{ podSelector: { matchLabels: { 'app.kubernetes.io/component': 'postgres' } } }], ports: [tcp(5432)] },
        { ports: [tcp(443)] },
        { to: [{ namespaceSelector: ns('traefik'), podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } } }],
          ports: [tcp(8443)] },
      ],
    },
  };
}

export function rollout(namespace, digest, text, { hash, host, modules: [control, site] }, nginx) {
  if (nginx !== undefined && (typeof nginx !== 'object' || nginx === null || !nginx.container ||
      !Array.isArray(nginx.volumes) || !Array.isArray(nginx.documents) ||
      !Number.isSafeInteger(nginx.cpuMilli) || nginx.cpuMilli < 0 ||
      cpuMilliOf(nginx.container.resources?.limits?.cpu) !== nginx.cpuMilli)) throw Error('invalid nginx part');
  if (host.cpuMilli + site.limits.cpuMilli + (nginx?.cpuMilli ?? 0) > 1000) throw Error('pod cpu limit above 1000m');
  const name = 'remote-config-' + hash.slice(0, 16);
  const config = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace },
    immutable: true, data: { 'config.json': text } };
  const volumes = [
    { name: 'instance', configMap: { name, defaultMode: 0o440 } },
    { name: 'socket', emptyDir: {} },
  ];
  function container(slot, files, limits, requests) {
    const volumeMounts = [
      { name: 'instance', mountPath: file, subPath: 'config.json', readOnly: true },
      { name: 'socket', mountPath: dirname(site.relay.socketPath) },
    ];
    for (const [binding, keys] of Object.entries(files)) {
      const name = slot.bindings[binding];
      const secret = { name, items: keys.map(key => ({ key, path: key })) };
      volumes.push({ name, projected: { defaultMode: 0o440, sources: [{ secret }] } });
      volumeMounts.push({ name, mountPath: '/run/instance/secrets/' + name, readOnly: true });
    }
    return {
      name: slot.use, image: 'ghcr.io/rhanka/sentropic-api@' + digest, command: ['node'],
      args: [entry, slot.relay ? 'worker' : 'serve', '--config', file, ...(slot.relay ? ['--slot', slot.id] : [])],
      env: [
        { name: 'INSTANCE_ROLE', value: 'core' },
        // Preload the same entry to veto the image's API CMD before Node loads it.
        { name: 'NODE_OPTIONS', value: '--import=' + entry + ' --max-old-space-size=' + slot.limits.oldMi },
      ],
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      resources: { requests: quantities(requests), limits: quantities(limits) },
      volumeMounts,
    };
  }
  const httpGet = { path: '/livez', port: 'health' };
  const server = {
    ...container(control, remote, host, host.requests),
    ports: [
      { name: 'http', containerPort: control.port },
      { name: 'pages', containerPort: site.port },
      { name: 'health', containerPort: host.health },
    ],
    readinessProbe: { httpGet, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 2 },
    livenessProbe: { httpGet, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 3 },
  };
  const worker = container(site, pages, site.limits, site.requests);
  if (site.options.PAGES_OWN_DOMAINS) {
    const name = 'pages-domain-routes';
    volumes.push({ name, projected: { defaultMode: 0o440, sources: [
      { serviceAccountToken: { expirationSeconds: 3600, path: 'token' } },
      { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
    ] } });
    worker.volumeMounts.push({ name, mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true });
  }
  if (nginx) volumes.push(...nginx.volumes);
  const deployment = {
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'remote', namespace },
    spec: {
      replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: {
        serviceAccountName: 'remote', enableServiceLinks: false, automountServiceAccountToken: false,
        terminationGracePeriodSeconds: 30,
        securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000,
          seccompProfile: { type: 'RuntimeDefault' } },
        containers: [server, worker, ...(nginx ? [nginx.container] : [])], volumes,
      } },
    },
  };
  const service = ({ use, port }, spec) => ({
    apiVersion: 'v1', kind: 'Service', metadata: { name: use, namespace }, spec: { selector: labels, ...spec,
      ports: [use === 'remote' ? { name: 'http', port, targetPort: 'http' } : { port, targetPort: 'pages' }] },
  });
  return [
    policy(namespace, [control.port, site.port]), config,
    service(control, { type: 'ClusterIP', publishNotReadyAddresses: true }), service(site, {}),
    ...(nginx ? nginx.documents : []), deployment,
  ].map(doc => JSON.stringify(doc, null, 2)).join('\n---\n') + '\n';
}
