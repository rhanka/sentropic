import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { byName, expectNoMatchExpressions, loadAll, only, policies, POST, read, REMOTE_FILE, ROOT } from './remote-networkpolicy-lib.mjs';

// M-SEN-3 / RX-W11: Remote v1 runs in the shared `sentropic-preprod` / `sentropic`
// namespaces behind `default-deny-ingress`. It needs (a) an explicit hop to the shared
// PostgreSQL 17 on 5432 (audit sink + `/readyz`) and (b) a Traefik peer on 8080 only.
// Static contract over the committed manifests, mirroring `16-networkpolicy-pages-to-postgres.yaml`.

test('should be registered in the base kustomization', () => {
  assert.ok(existsSync(REMOTE_FILE));
  const kustomization = read(join(ROOT, 'kustomization.yaml'));
  assert.ok(kustomization.includes('- 17-networkpolicy-remote-to-postgres.yaml'));
});

test('should admit only same-namespace remote pods to postgres 5432', () => {
  const policy = byName('allow-remote-to-postgres');
  assert.equal(policy.kind, 'NetworkPolicy');
  assert.deepEqual(policy.spec.podSelector.matchLabels, POST);
  assert.deepEqual(policy.spec.policyTypes, ['Ingress']);
  assert.equal(policy.spec.ingress?.length, 1);
  const rule = (policy.spec.ingress ?? [])[0];
  const peer = only(rule.from);
  assert.deepEqual(peer.podSelector?.matchLabels, { 'app.kubernetes.io/name': 'remote' });
  assert.equal(peer.namespaceSelector, undefined);
  expectNoMatchExpressions(peer.podSelector);
  assert.deepEqual(rule.ports, [{ protocol: 'TCP', port: 5432 }]);
});

test('should admit only the traefik namespace to remote 8080, never 9090', () => {
  const policy = byName('allow-traefik-to-remote');
  assert.deepEqual(policy.spec.podSelector.matchLabels, { 'app.kubernetes.io/name': 'remote' });
  assert.deepEqual(policy.spec.policyTypes, ['Ingress']);
  const rules = policy.spec.ingress ?? [];
  assert.equal(rules.length, 1);
  const peer = only(rules[0].from);
  assert.deepEqual(peer.namespaceSelector?.matchLabels, { 'kubernetes.io/metadata.name': 'traefik' });
  assert.equal(peer.podSelector, undefined);
  expectNoMatchExpressions(peer.namespaceSelector);
  assert.deepEqual(rules[0].ports, [{ protocol: 'TCP', port: 8080 }]);
  const ports = policies.flatMap(p => (p.spec.ingress ?? []).flatMap(r => (r.ports ?? []).map(x => x.port)));
  assert.ok(!ports.includes(9090));
  assert.ok(!ports.includes(80));
});

test('should declare exactly the two remote policies and leave the pages policy alone', () => {
  assert.deepEqual(policies.map(p => p.metadata.name), ['allow-remote-to-postgres', 'allow-traefik-to-remote']);
  const pages = read(join(ROOT, '16-networkpolicy-pages-to-postgres.yaml'));
  assert.ok(pages.includes('name: allow-pages-to-postgres'));
  assert.ok(!pages.includes('9090'));
  // 15-networkpolicy.yaml must stay free of any remote-app grant. Match the parsed
  // policies and peers, not the bare word: main's bootstrap Job comment there mentions
  // "remote databases", which is not a grant.
  for (const policy of loadAll(read(join(ROOT, '15-networkpolicy.yaml')))) {
    assert.ok(!policy.metadata.name.includes('remote'), policy.metadata.name);
    for (const rule of [...(policy.spec.ingress ?? []), ...(policy.spec.egress ?? [])]) {
      for (const peer of [...(rule.from ?? []), ...(rule.to ?? [])]) {
        assert.notEqual(peer.podSelector?.matchLabels?.['app.kubernetes.io/name'], 'remote');
      }
    }
  }
});

test('should fail the guard when a matchExpressions expression is smuggled into a peer selector', () => {
  const smuggled = {
    namespaceSelector: {
      matchLabels: { 'kubernetes.io/metadata.name': 'traefik' },
      matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: ['traefik', 'sentropic'] }],
    },
  };
  assert.throws(() => expectNoMatchExpressions(smuggled.namespaceSelector));
});
