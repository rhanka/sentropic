import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

/** M-SEN-3 / RX-W11: Remote v1 runs in the shared `sentropic-preprod` / `sentropic`
 * namespaces behind `default-deny-ingress`. It needs (a) an explicit hop to the shared
 * PostgreSQL 17 on 5432 (audit sink + `/readyz`) and (b) a Traefik peer on 8080 only.
 * Static contract over the committed manifests, mirroring `16-networkpolicy-pages-to-postgres.yaml`. */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../deploy/k8s/base');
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
