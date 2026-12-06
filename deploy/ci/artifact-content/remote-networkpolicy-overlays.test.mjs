import assert from 'node:assert/strict';
import test from 'node:test';
import { appPod, ingressAllows, remotePod, renderOverlay, traefikPod } from './remote-networkpolicy-lib.mjs';

// Rendered preprod-a4 / prod-a4 overlays must enforce the remote flow matrix (M-SEN-3).
const overlays = [['preprod-a4', 'sentropic-preprod'], ['prod-a4', 'sentropic']];
for (const [overlay, namespace] of overlays) {
  test(`should render ${overlay} into ${namespace} and allow only the contracted remote flows`, () => {
    const rendered = renderOverlay(overlay, namespace);
    assert.ok(rendered.some(p => p.metadata.name === 'allow-ui-to-api'));
    const remoteNames = rendered.filter(p => p.metadata.name.includes('remote'))
      .map(p => `${p.metadata.namespace}/${p.metadata.name}`).sort();
    assert.deepEqual(remoteNames, [`${namespace}/allow-remote-to-postgres`, `${namespace}/allow-traefik-to-remote`].sort());
    const other = namespace === 'sentropic' ? 'sentropic-preprod' : 'sentropic';
    // Positive flows: same-namespace remote -> postgres 5432, traefik namespace -> remote 8080.
    assert.equal(ingressAllows(rendered, appPod(namespace, 'postgres'), remotePod(namespace), 5432), true);
    assert.equal(ingressAllows(rendered, remotePod(namespace), traefikPod, 8080), true);
    // Negative flows: cross-namespace remote, remote -> api/auth-idp, admin port, forged traefik.
    assert.equal(ingressAllows(rendered, appPod(namespace, 'postgres'), remotePod(other), 5432), false);
    assert.equal(ingressAllows(rendered, appPod(namespace, 'api'), remotePod(namespace), 8787), false);
    assert.equal(ingressAllows(rendered, appPod(namespace, 'auth-idp'), remotePod(namespace), 8787), false);
    assert.equal(ingressAllows(rendered, remotePod(namespace), traefikPod, 9090), false);
    assert.equal(ingressAllows(rendered, remotePod(namespace), { ...traefikPod, namespace }, 8080), false);
  });
}
