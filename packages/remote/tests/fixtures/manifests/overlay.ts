import assert from 'node:assert/strict';
// The source form of a tier configuration, for the suites that also run without
// a Kustomize render, and the lookups both forms share.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const overlays = new URL('../../../deploy/k8s/overlays/', import.meta.url);

/** An env file as Kustomize reads it: comments and blank lines skipped. */
export function readEnv(url: URL): Record<string, string> {
  return Object.fromEntries(readFileSync(url, 'utf8').split('\n')
    .filter((line) => line && !line.startsWith('#')).map((line) => line.split(/=(.*)/su, 2)));
}

/** The ConfigMap the overlay generates, before its name receives the content hash. */
export function overlayConfig(tier: string) {
  const directory = new URL(tier + '/', overlays);
  const [{ name, envs, options }] = parse(readFileSync(new URL('kustomization.yaml', directory), 'utf8')).configMapGenerator;
  const data = Object.assign({}, ...envs.map((file: string) => readEnv(new URL(file, directory)))) as Record<string, string>;
  return { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name } as { name: string; namespace?: string }, immutable: options.immutable, data };
}

/** The ConfigMap the application reads: the one its Deployment names. */
export function appConfig(documents: any[]) {
  const pod = documents.find(({ kind }) => kind === 'Deployment')?.spec.template.spec;
  const name = pod?.containers[0].envFrom[0].configMapRef.name;
  return documents.find(({ kind, metadata }) => kind === 'ConfigMap' && metadata.name === name);
}

/** What the platform receipt adds to a staged overlay before it can start. */
export const issuedExpiry = () => ({ REMOTE_V1_EXPIRES_AT: new Date(Date.now() + 7 * 86_400_000).toISOString() });

// Without Kustomize, apply only the two PROD append-only patches.
// Reject any other transformation. The manifest gate checks actual renders.
export function applyClockPatches(tier: string, docs: any[]) {
  const directory = new URL(tier + '/', overlays);
  const { patches } = parse(readFileSync(new URL('kustomization.yaml', directory), 'utf8'));
  const expected = tier === 'prod' ? [
    { target: { kind: 'Deployment', name: 'remote' }, path: 'clock-pod.yaml' },
    { target: { kind: 'NetworkPolicy', name: 'remote' }, path: 'clock-egress.yaml' },
  ] : undefined;
  assert.deepEqual(patches, expected);
  for (const { target, path } of patches ?? []) {
    const resource = docs.find(doc => doc.kind === target.kind && doc.metadata.name === target.name);
    if (!resource) continue;
    for (const change of parse(readFileSync(new URL(path, directory), 'utf8'))) {
      assert.equal(change.op, 'add');
      const parts = change.path.split('/').slice(1);
      assert.equal(parts.pop(), '-');
      parts.reduce((value, key) => value[key], resource).push(change.value);
    }
  }
}

export function podEnvironment(container, tier: string) {
  const down = container.env.filter(entry => entry.valueFrom);
  assert.deepEqual(down, tier === 'prod' ? [
    { name: 'REMOTE_CLOCK_NODE_NAME', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
    ...['inventory', 'revision'].map(key => ({
      name: 'REMOTE_CLOCK_' + key.toUpperCase(),
      valueFrom: { configMapKeyRef: { name: 'remote-clock-policy', key } },
    })),
  ] : []);
  return Object.fromEntries(container.env.map(({ name, value, valueFrom }) =>
    [name, value ?? (valueFrom.fieldRef ? 'node-1' : 'a'.repeat(64))]));
}
