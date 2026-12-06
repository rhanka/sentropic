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
type Peer = { podSelector?: { matchLabels?: Labels; matchExpressions?: unknown[] }; namespaceSelector?: { matchLabels?: Labels } };
type Policy = {
  kind: string;
  metadata: { name: string; labels?: Labels };
  spec: { podSelector: { matchLabels?: Labels }; policyTypes: string[]; ingress: { from: Peer[]; ports: { protocol: string; port: number }[] }[] };
};

const policies = yaml.loadAll(readFileSync(REMOTE_FILE, 'utf8')) as Policy[];
const byName = (name: string): Policy => {
  const found = policies.find((p) => p.metadata.name === name);
  if (!found) throw new Error(`NetworkPolicy ${name} is missing from ${REMOTE_FILE}`);
  return found;
};
const only = (peers: Peer[]): Peer => {
  expect(peers).toHaveLength(1);
  return peers[0];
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
    expect(policy.spec.ingress).toHaveLength(1);
    const rule = policy.spec.ingress[0];
    const peer = only(rule.from);
    expect(peer.podSelector?.matchLabels).toEqual({ 'app.kubernetes.io/name': 'remote' });
    expect(peer.namespaceSelector).toBeUndefined();
    expect(peer.podSelector?.matchExpressions).toBeUndefined();
    expect(rule.ports).toEqual([{ protocol: 'TCP', port: 5432 }]);
  });

  it('should admit only the traefik namespace to remote 8080, never 9090', () => {
    const policy = byName('allow-traefik-to-remote');
    expect(policy.spec.podSelector.matchLabels).toEqual({ 'app.kubernetes.io/name': 'remote' });
    expect(policy.spec.policyTypes).toEqual(['Ingress']);
    const rules = policy.spec.ingress;
    expect(rules).toHaveLength(1);
    const peer = only(rules[0].from);
    expect(peer.namespaceSelector?.matchLabels).toEqual({ 'kubernetes.io/metadata.name': 'traefik' });
    expect(peer.podSelector).toBeUndefined();
    expect(peer.namespaceSelector?.matchLabels).not.toHaveProperty('matchExpressions');
    expect(rules[0].ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
    const ports = policies.flatMap((p) => p.spec.ingress.flatMap((r) => r.ports.map((x) => x.port)));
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
});
