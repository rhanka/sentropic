import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { sessionTurnPaths, sessionTurnPayloadDigest, verifySessionTurnAuthority } from '../src/sessions/turn.js';

const fixture = JSON.parse(readFileSync(new URL('./conformance/session-turn.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const address = { sessionId: 'session-1', workspaceId: 'workspace-1', generationId: 'generation-1', turnId: 'turn-1' };
const authority = {
  tenantId: 'tenant-1',
  context: { generationId: address.generationId, principal: { principalId: 'actor-1' },
    workspace: { workspaceId: address.workspaceId } },
  binding: { ...address, tenantId: 'tenant-1', principalId: 'actor-1', status: 'attached' },
  generation: { generationId: address.generationId, status: 'active' },
  lease: { sessionRef: { sessionId: address.sessionId }, generationId: address.generationId, expiresAt: 200 },
} as const;

it('uses one versioned submit, resume and cancel contract for web and CLI', () => {
  expect(fixture.version).toBe(1);
  expect(manifest.exports['./sessions/turn'].import).toBe('./dist/sessions/turn.js');
  for (const client of [fixture.web, fixture.cli]) {
    expect(client.request.path).toBe('/api/v1/auth' + sessionTurnPaths.submit);
    expect(client.request.body).toMatchObject(address);
    expect(client.request.body.payloadDigest).toBe(sessionTurnPayloadDigest(client.request.body.task));
    expect(verifySessionTurnAuthority(client.request.body, authority, 100)).toBe(true);
  }
  expect(fixture.web.request).toEqual(fixture.cli.request);
  expect(fixture.web.response).toEqual(fixture.cli.response);
  expect(fixture.stream.request.path).toBe('/api/v1/auth' + sessionTurnPaths.stream);
  expect(fixture.cancel.request.path).toBe('/api/v1/auth' + sessionTurnPaths.cancel);
});

it('refuses expired, unbound or stale authority before any dispatch', () => {
  const dispatch = vi.fn();
  for (const [request, proof, now] of [
    [address, authority, 200],
    [{ ...address, workspaceId: 'other' }, authority, 100],
    [{ ...address, generationId: 'stale' }, authority, 100],
    [address, { ...authority, tenantId: 'other' }, 100],
    [address, { ...authority, binding: { ...authority.binding, principalId: 'other' } }, 100],
    [address, { ...authority, binding: { ...authority.binding, status: 'detached' } }, 100],
    [address, { ...authority, lease: { ...authority.lease, generationId: 'stale' } }, 100],
  ] as const) {
    if (verifySessionTurnAuthority(request, proof, now)) dispatch();
  }
  expect(dispatch).not.toHaveBeenCalled();
});
