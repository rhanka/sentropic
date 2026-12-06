import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Shared helpers for the remote NetworkPolicy contract tests (M-SEN-3 / RX-W11). These
// selftests live under deploy/ci (not api/tests/unit) because the CI api toolbox
// container mounts no deploy/ tree: deploy-manifest contracts run in the
// test-artifact-content-manifests container, which mounts the repo at /workspace.
export const root = fileURLToPath(new URL('../../../', import.meta.url));
const { parseAllDocuments } = createRequire(process.env.A4_YAML_PACKAGE ?? join(root, 'package.json'))('yaml');
// eemeli/yaml reports errors on a few non-NetworkPolicy sources (e.g. the multi-line
// quoted PLACEHOLDER in base/40-ui.yaml) that js-yaml accepts; only NetworkPolicy
// documents must parse cleanly, everything else just must not be a NetworkPolicy.
export const parseAll = text => parseAllDocuments(text).map(doc => ({ errors: doc.errors, value: doc.toJS() }));
export const strictAll = text => parseAll(text).map(({ errors, value }) => {
  assert.deepEqual(errors, []);
  return value;
}).filter(Boolean);
export const load = text => strictAll(text)[0];
export const loadAll = text => strictAll(text);

export const K8S = join(root, 'deploy/k8s');
export const ROOT = join(K8S, 'base');
export const REMOTE_FILE = join(ROOT, '17-networkpolicy-remote-to-postgres.yaml');
export const POST = { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': 'postgres' };

export const read = path => readFileSync(path, 'utf8');
export const policies = loadAll(read(REMOTE_FILE));
export const byName = name => {
  const found = policies.find(p => p.metadata.name === name);
  if (!found) throw new Error(`NetworkPolicy ${name} is missing from ${REMOTE_FILE}`);
  return found;
};
export const only = peers => {
  assert.equal(peers?.length, 1);
  return (peers ?? [])[0];
};

// The CI network gate (deploy/ci/artifact-content/network.selftest.mjs) models peers with
// matchLabels plus Exists-only matchExpressions, so a committed policy must not carry any
// matchExpressions at all: this guard has to fire on the first smuggled expression.
export const expectNoMatchExpressions = selector => {
  assert.equal(selector?.matchExpressions, undefined);
};

// Rendered-overlay evaluation: walk each a4 overlay's kustomize resource graph, keep the
// NetworkPolicy documents and stamp the overlay namespace — an offline render limited to
// NetworkPolicies (the overlays and their components apply no NetworkPolicy patches, which
// the walker asserts). The operator-owned default-deny is not part of the rendered bundle.
export const loadKustomization = dir => load(read(join(dir, 'kustomization.yaml')));

export const collectNetworkPolicies = (dir, seen) => {
  const real = resolve(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  const kustomization = loadKustomization(real);
  for (const patch of kustomization.patches ?? []) {
    assert.notEqual(patch.target?.kind, 'NetworkPolicy');
    const docs = patch.patch !== undefined
      ? parseAll(patch.patch)
      : parseAll(read(join(real, patch.path ?? '')));
    for (const doc of docs) {
      assert.notEqual(doc.value?.kind, 'NetworkPolicy');
    }
  }
  const found = [];
  for (const entry of [...(kustomization.resources ?? []), ...(kustomization.components ?? [])]) {
    const full = join(real, entry);
    if (statSync(full).isDirectory()) {
      found.push(...collectNetworkPolicies(full, seen));
    } else if (/\.ya?ml$/.test(entry)) {
      for (const doc of parseAll(read(full))) {
        if (doc.errors.length) assert.notEqual(doc.value?.kind, 'NetworkPolicy');
        else if (doc.value?.kind === 'NetworkPolicy') found.push(doc.value);
      }
    }
  }
  return found;
};

export const renderOverlay = (overlay, namespace) => {
  const dir = join(K8S, 'overlays', overlay);
  assert.equal(loadKustomization(dir).namespace, namespace);
  return collectNetworkPolicies(dir, new Set())
    .map(policy => ({ ...policy, metadata: { ...policy.metadata, namespace } }));
};

// Peer evaluation with the full matchExpressions operator set, so negative flows are judged
// with cluster semantics (mirrors network.selftest.mjs, extended to In/NotIn).
const expressionMatches = (expression, labels) => {
  const value = labels[expression.key];
  switch (expression.operator) {
    case 'In': return value !== undefined && (expression.values ?? []).includes(value);
    case 'NotIn': return value === undefined || !(expression.values ?? []).includes(value);
    case 'Exists': return value !== undefined;
    case 'DoesNotExist': return value === undefined;
  }
};
export const selectorMatches = (selector, labels) =>
  Object.entries(selector?.matchLabels ?? {}).every(([key, value]) => labels[key] === value) &&
  (selector?.matchExpressions ?? []).every(expression => expressionMatches(expression, labels));
export const peerMatches = (peer, ownerNamespace, candidate) => {
  if (peer.ipBlock) return true;
  const namespaceOk = peer.namespaceSelector
    ? selectorMatches(peer.namespaceSelector, { 'kubernetes.io/metadata.name': candidate.namespace })
    : candidate.namespace === ownerNamespace;
  return namespaceOk && (!peer.podSelector || selectorMatches(peer.podSelector, candidate.labels));
};
export const ingressAllows = (rendered, local, from, port, protocol = 'TCP') => {
  const selected = rendered.filter(policy => selectorMatches(policy.spec.podSelector, local.labels) &&
    (policy.spec.policyTypes ?? ['Ingress']).includes('Ingress'));
  if (selected.length === 0) return true; // the operator-owned default-deny is not rendered
  return selected.some(policy => (policy.spec.ingress ?? []).some(rule =>
    (rule.from === undefined || rule.from.some(peer => peerMatches(peer, local.namespace, from))) &&
    (rule.ports === undefined || rule.ports.some(p => p.port === port && (p.protocol ?? 'TCP') === protocol))));
};

export const appPod = (namespace, component) => ({
  namespace,
  labels: { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': component },
});
export const remotePod = namespace => ({ namespace, labels: { 'app.kubernetes.io/name': 'remote' } });
export const traefikPod = { namespace: 'traefik', labels: { 'app.kubernetes.io/name': 'traefik' } };
