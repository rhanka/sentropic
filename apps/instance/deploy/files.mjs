import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const labels = { 'app.kubernetes.io/name': 'remote' };
const image = 'ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70';

export function readNginxFiles(tier) {
  const installation = new URL('./files/' + tier + '/installation.conf', import.meta.url);
  if (!existsSync(installation)) return null;
  const generic = new URL('../../../packages/artifacts/nginx/', import.meta.url);
  const read = name => readFileSync(new URL(name, generic), 'utf8');
  return [read('nginx.conf'), read('private-files.conf'), read('private-object.conf'), readFileSync(installation, 'utf8')];
}

export function filesPart(namespace, texts, socketDir) {
  if (!Array.isArray(texts) || texts.length !== 4 || texts.some(text => typeof text !== 'string') ||
      typeof namespace !== 'string' || !namespace ||
      typeof socketDir !== 'string' || !socketDir.startsWith('/')) throw Error('invalid files');
  const [nginx, privateFiles, privateObject, installation] = texts;
  const name = 'pages-files-' + createHash('sha256').update(JSON.stringify(texts)).digest('hex').slice(0, 16);
  const configMap = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace }, immutable: true,
    data: { 'nginx.conf': nginx, 'private-files.conf': privateFiles, 'private-object.conf': privateObject, 'installation.conf': installation } };
  const probe = (periodSeconds, failureThreshold) => ({ httpGet: { path: '/livez', port: 'files-health' },
    periodSeconds, timeoutSeconds: 2, failureThreshold });
  const container = {
    name: 'pages-files', image,
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
    resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '200m', memory: '256Mi' } },
    volumeMounts: [
      { name: 'pages-files', mountPath: '/etc/nginx', readOnly: true },
      { name: 'pages-files-tmp', mountPath: '/tmp' },
      { name: 'socket', mountPath: socketDir, readOnly: true },
    ],
    ports: [
      { name: 'files', containerPort: 8082 },
      { name: 'files-health', containerPort: 9092 },
    ],
    readinessProbe: probe(5, 2),
    livenessProbe: probe(10, 3),
  };
  const service = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'pages-files', namespace },
    spec: { type: 'ClusterIP', selector: labels,
      ports: [{ name: 'files', port: 8082, targetPort: 'files' }] } };
  const policy = { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
    metadata: { name: 'pages-files', namespace },
    spec: { podSelector: { matchLabels: labels }, policyTypes: ['Ingress'],
      ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }],
        ports: [{ protocol: 'TCP', port: 8082 }] }] } };
  return { cpuMilli: 200, container,
    volumes: [
      { name: 'pages-files', configMap: { name, defaultMode: 0o440 } },
      { name: 'pages-files-tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } },
    ],
    documents: [configMap, service, policy] };
}
