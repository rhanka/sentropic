import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

/** M-SEN-3 / RX-W11: Remote v1 runs in the shared `sentropic-preprod` / `sentropic`
 * namespaces behind `default-deny-ingress`. It needs (a) an explicit hop to the shared
 * PostgreSQL 17 on 5432 (audit sink + `/readyz`) and (b) a Traefik peer on 8080 only.
 * Static contract over the committed manifests, mirroring `16-networkpolicy-pages-to-postgres.yaml`. */
const K8S = join(dirname(fileURLToPath(import.meta.url)), '../../../deploy/k8s');
const ROOT = join(K8S, 'base');
const REMOTE_FILE = join(ROOT, '17-networkpolicy-remote-to-postgres.yaml');
const POST = { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': 'postgres' };

type Labels = Record<string, string>;
type MatchExpression = { key: string; operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist'; values?: string[] };
type Selector = { matchLabels?: Labels; matchExpressions?: MatchExpression[] };
type Peer = { podSelector?: Selector; namespaceSelector?: Selector; ipBlock?: { cidr: string } };
type Port = { protocol?: string; port: number };
type Rule = { from?: Peer[]; to?: Peer[]; ports?: Port[] };
type Policy = {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Labels };
  spec: { podSelector: Selector; policyTypes?: string[]; ingress?: Rule[]; egress?: Rule[] };
};
type Kustomization = {
  namespace?: string;
  resources?: string[];
  components?: string[];
  patches?: { path?: string; patch?: string; target?: { kind?: string } }[];
};
type Pod = { namespace: string; labels: Labels };
const policies = yaml.loadAll(readFileSync(REMOTE_FILE, 'utf8')) as Policy[];
const byName = (name: string): Policy => {
  const found = policies.find((p) => p.metadata.name === name);
  if (!found) throw new Error(`NetworkPolicy ${name} is missing from ${REMOTE_FILE}`);
  return found;
};
const only = (peers: Peer[] | undefined): Peer => {
  expect(peers).toHaveLength(1);
  return (peers ?? [])[0];
};

// The CI network gate (deploy/ci/artifact-content/network.selftest.mjs) models peers with
// matchLabels plus Exists-only matchExpressions, so a committed policy must not carry any
// matchExpressions at all: this guard has to fire on the first smuggled expression.
const expectNoMatchExpressions = (selector: Selector | undefined): void => {
  expect(selector?.matchExpressions).toBeUndefined();
};

describe('k8s: shared-namespace remote network policies (M-SEN-3)', () => {
  it('should be registered in the base kustomization', () => {
    expect(existsSync(REMOTE_FILE)).toBe(true);
    const kustomization = readFileSync(join(ROOT, 'kustomization.yaml'), 'utf8');
    expect(kustomization).toContain('- 17-networkpolicy-remote-to-postgres.yaml');
  });

  it('should admit only same-namespace remote pods to postgres 5432', () => {
    const policy = byName('allow-remote-to-postgres');
    expect(policy.kind).toBe('NetworkPolicy');
    expect(policy.spec.podSelector.matchLabels).toEqual(POST);
    expect(policy.spec.policyTypes).toEqual(['Ingress']);
    expect(policy.spec.ingress ?? []).toHaveLength(1);
    const rule = (policy.spec.ingress ?? [])[0];
    const peer = only(rule.from);
    expect(peer.podSelector?.matchLabels).toEqual({ 'app.kubernetes.io/name': 'remote' });
    expect(peer.namespaceSelector).toBeUndefined();
    expectNoMatchExpressions(peer.podSelector);
    expect(rule.ports).toEqual([{ protocol: 'TCP', port: 5432 }]);
  });

  it('should admit only the traefik namespace to remote 8080, never 9090', () => {
    const policy = byName('allow-traefik-to-remote');
    expect(policy.spec.podSelector.matchLabels).toEqual({ 'app.kubernetes.io/name': 'remote' });
    expect(policy.spec.policyTypes).toEqual(['Ingress']);
    const rules = policy.spec.ingress ?? [];
    expect(rules).toHaveLength(1);
    const peer = only(rules[0].from);
    expect(peer.namespaceSelector?.matchLabels).toEqual({ 'kubernetes.io/metadata.name': 'traefik' });
    expect(peer.podSelector).toBeUndefined();
    expectNoMatchExpressions(peer.namespaceSelector);
    expect(rules[0].ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
    const ports = policies.flatMap((p) => (p.spec.ingress ?? []).flatMap((r) => (r.ports ?? []).map((x) => x.port)));
    expect(ports).not.toContain(9090);
    expect(ports).not.toContain(80);
  });

  it('should declare exactly the two remote policies and leave the pages policy alone', () => {
    expect(policies.map((p) => p.metadata.name)).toEqual(['allow-remote-to-postgres', 'allow-traefik-to-remote']);
    const pages = readFileSync(join(ROOT, '16-networkpolicy-pages-to-postgres.yaml'), 'utf8');
    expect(pages).toContain('name: allow-pages-to-postgres');
    expect(pages).not.toContain('9090');
    expect(readFileSync(join(ROOT, '15-networkpolicy.yaml'), 'utf8')).not.toContain('remote');
  });

  it('should fail the guard when a matchExpressions expression is smuggled into a peer selector', () => {
    const smuggled: Peer = {
      namespaceSelector: {
        matchLabels: { 'kubernetes.io/metadata.name': 'traefik' },
        matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: ['traefik', 'sentropic'] }],
      },
    };
    expect(() => expectNoMatchExpressions(smuggled.namespaceSelector)).toThrow();
  });
});

// Rendered-overlay evaluation: walk each a4 overlay's kustomize resource graph, keep the
// NetworkPolicy documents and stamp the overlay namespace — an offline render limited to
// NetworkPolicies (the overlays and their components apply no NetworkPolicy patches, which
// the walker asserts). The operator-owned default-deny is not part of the rendered bundle.
const loadKustomization = (dir: string): Kustomization =>
  yaml.load(readFileSync(join(dir, 'kustomization.yaml'), 'utf8')) as Kustomization;

const collectNetworkPolicies = (dir: string, seen: Set<string>): Policy[] => {
  const real = resolve(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  const kustomization = loadKustomization(real);
  for (const patch of kustomization.patches ?? []) {
    expect(patch.target?.kind).not.toBe('NetworkPolicy');
    const docs = patch.patch !== undefined
      ? yaml.loadAll(patch.patch)
      : yaml.loadAll(readFileSync(join(real, patch.path ?? ''), 'utf8'));
    for (const doc of docs) {
      expect((doc as { kind?: string } | null)?.kind).not.toBe('NetworkPolicy');
    }
  }
  const found: Policy[] = [];
  for (const entry of [...(kustomization.resources ?? []), ...(kustomization.components ?? [])]) {
    const full = join(real, entry);
    if (statSync(full).isDirectory()) {
      found.push(...collectNetworkPolicies(full, seen));
    } else if (/\.ya?ml$/.test(entry)) {
      for (const doc of yaml.loadAll(readFileSync(full, 'utf8')) as Policy[]) {
        if (doc?.kind === 'NetworkPolicy') found.push(doc);
      }
    }
  }
  return found;
};

const renderOverlay = (overlay: string, namespace: string): Policy[] => {
  const dir = join(K8S, 'overlays', overlay);
  expect(loadKustomization(dir).namespace).toBe(namespace);
  return collectNetworkPolicies(dir, new Set())
    .map((policy) => ({ ...policy, metadata: { ...policy.metadata, namespace } }));
};

// Peer evaluation with the full matchExpressions operator set, so negative flows are judged
// with cluster semantics (mirrors network.selftest.mjs, extended to In/NotIn).
const expressionMatches = (expression: MatchExpression, labels: Labels): boolean => {
  const value = labels[expression.key];
  switch (expression.operator) {
    case 'In': return value !== undefined && (expression.values ?? []).includes(value);
    case 'NotIn': return value === undefined || !(expression.values ?? []).includes(value);
    case 'Exists': return value !== undefined;
    case 'DoesNotExist': return value === undefined;
  }
};
const selectorMatches = (selector: Selector | undefined, labels: Labels): boolean =>
  Object.entries(selector?.matchLabels ?? {}).every(([key, value]) => labels[key] === value) &&
  (selector?.matchExpressions ?? []).every((expression) => expressionMatches(expression, labels));
const peerMatches = (peer: Peer, ownerNamespace: string, candidate: Pod): boolean => {
  if (peer.ipBlock) return true;
  const namespaceOk = peer.namespaceSelector
    ? selectorMatches(peer.namespaceSelector, { 'kubernetes.io/metadata.name': candidate.namespace })
    : candidate.namespace === ownerNamespace;
  return namespaceOk && (!peer.podSelector || selectorMatches(peer.podSelector, candidate.labels));
};
const ingressAllows = (rendered: Policy[], local: Pod, from: Pod, port: number, protocol = 'TCP'): boolean => {
  const selected = rendered.filter((policy) => selectorMatches(policy.spec.podSelector, local.labels) &&
    (policy.spec.policyTypes ?? ['Ingress']).includes('Ingress'));
  if (selected.length === 0) return true; // the operator-owned default-deny is not rendered
  return selected.some((policy) => (policy.spec.ingress ?? []).some((rule) =>
    (rule.from === undefined || rule.from.some((peer) => peerMatches(peer, local.namespace, from))) &&
    (rule.ports === undefined || rule.ports.some((p) => p.port === port && (p.protocol ?? 'TCP') === protocol))));
};

const appPod = (namespace: string, component: string): Pod => ({
  namespace,
  labels: { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': component },
});
const remotePod = (namespace: string): Pod => ({ namespace, labels: { 'app.kubernetes.io/name': 'remote' } });
const traefikPod: Pod = { namespace: 'traefik', labels: { 'app.kubernetes.io/name': 'traefik' } };

describe('k8s: rendered preprod-a4 / prod-a4 overlays enforce the remote flow matrix (M-SEN-3)', () => {
  const overlays: [string, string][] = [['preprod-a4', 'sentropic-preprod'], ['prod-a4', 'sentropic']];
  for (const [overlay, namespace] of overlays) {
    it(`should render ${overlay} into ${namespace} and allow only the contracted remote flows`, () => {
      const rendered = renderOverlay(overlay, namespace);
      expect(rendered.some((p) => p.metadata.name === 'allow-ui-to-api')).toBe(true);
      const remoteNames = rendered.filter((p) => p.metadata.name.includes('remote'))
        .map((p) => `${p.metadata.namespace}/${p.metadata.name}`).sort();
      expect(remoteNames).toEqual([`${namespace}/allow-remote-to-postgres`, `${namespace}/allow-traefik-to-remote`].sort());
      const other = namespace === 'sentropic' ? 'sentropic-preprod' : 'sentropic';
      // Positive flows: same-namespace remote -> postgres 5432, traefik namespace -> remote 8080.
      expect(ingressAllows(rendered, appPod(namespace, 'postgres'), remotePod(namespace), 5432)).toBe(true);
      expect(ingressAllows(rendered, remotePod(namespace), traefikPod, 8080)).toBe(true);
      // Negative flows: cross-namespace remote, remote -> api/auth-idp, admin port, forged traefik.
      expect(ingressAllows(rendered, appPod(namespace, 'postgres'), remotePod(other), 5432)).toBe(false);
      expect(ingressAllows(rendered, appPod(namespace, 'api'), remotePod(namespace), 8787)).toBe(false);
      expect(ingressAllows(rendered, appPod(namespace, 'auth-idp'), remotePod(namespace), 8787)).toBe(false);
      expect(ingressAllows(rendered, remotePod(namespace), traefikPod, 9090)).toBe(false);
      expect(ingressAllows(rendered, remotePod(namespace), { ...traefikPod, namespace }, 8080)).toBe(false);
    });
  }
});
