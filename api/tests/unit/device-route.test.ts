import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
  approveDeviceCode: vi.fn(),
  completeDeviceAttachment: vi.fn(),
  createSession: vi.fn(),
  ensureDeviceAttachmentAvailable: vi.fn(),
  pollDeviceCode: vi.fn(),
  selectLimit: vi.fn(),
  validateSession: vi.fn(),
}));

vi.mock('../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: undefined } }));

vi.mock('../../src/services/session-manager', () => ({
  createSession: doubles.createSession,
  validateSession: doubles.validateSession,
}));

vi.mock('../../src/services/cluster-mesh-adapter', () => ({
  clusterMeshAdapter: {
    completeDeviceAttachment: doubles.completeDeviceAttachment,
    ensureDeviceAttachmentAvailable: doubles.ensureDeviceAttachmentAvailable,
    devices: {
      approveDeviceCode: doubles.approveDeviceCode,
      issueDeviceCode: vi.fn(),
      pollDeviceCode: doubles.pollDeviceCode,
    },
  },
}));

vi.mock('../../src/db/client', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: doubles.selectLimit })),
      })),
    })),
  },
}));

import { sessionDeviceHandlers } from '../../src/routes/namespaces/session-device';

const deviceRouter = new Hono().post('/poll', sessionDeviceHandlers.poll);
const approveRouter = new Hono().post('/approve', sessionDeviceHandlers.approve);

describe('device enrollment route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    doubles.ensureDeviceAttachmentAvailable.mockResolvedValue(undefined);
    doubles.pollDeviceCode.mockReturnValue({
      status: 'approved',
      userId: 'deleted-user',
      role: 'editor',
      deviceName: 'Orphan Laptop',
    });
    doubles.createSession.mockResolvedValue({
      sessionToken: 'session-token',
      refreshToken: 'refresh-token',
      expiresAt: new Date('2026-08-16T00:00:00Z'),
    });
    doubles.selectLimit.mockResolvedValue([]);
    doubles.validateSession.mockResolvedValue({ userId: 'approver-1', role: 'editor' });
    doubles.approveDeviceCode.mockReturnValue({ ok: true });
  });

  it('does not attach an approved workstation when the user lookup returns no row', async () => {
    const response = await deviceRouter.request('/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_code: 'approved-code' }),
    });

    expect(response.status).toBe(500);
    expect(doubles.createSession).not.toHaveBeenCalled();
    expect(doubles.completeDeviceAttachment).not.toHaveBeenCalled();
  });

  it('should refuse a fenced generation before consuming the device code or creating a session', async () => {
    doubles.ensureDeviceAttachmentAvailable.mockRejectedValueOnce(
      new Error('cluster_mesh_generation_unavailable'),
    );

    const response = await deviceRouter.request('/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_code: 'approved-code' }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'cluster_mesh_generation_unavailable' });
    expect(doubles.pollDeviceCode).not.toHaveBeenCalled();
    expect(doubles.createSession).not.toHaveBeenCalled();
    expect(doubles.completeDeviceAttachment).not.toHaveBeenCalled();
  });

  it('refuses the 11th device approval for one account in 10 minutes', async () => {
    doubles.validateSession.mockResolvedValue({ userId: 'approver-limit', role: 'editor' });
    const approve = () => approveRouter.request('/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=token' },
      body: JSON.stringify({ user_code: 'PAIR-ABCD' }),
    });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await approve()).status).toBe(200);
    }
    const refused = await approve();
    expect(refused.status).toBe(429);
    const body = await refused.json();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.error.retryAfterSeconds).toBeLessThanOrEqual(600);
    expect(refused.headers.get('retry-after')).toBe(String(body.error.retryAfterSeconds));
    expect(doubles.approveDeviceCode).toHaveBeenCalledTimes(10);

    doubles.validateSession.mockResolvedValue({ userId: 'approver-other', role: 'editor' });
    expect((await approve()).status).toBe(200);
    expect(doubles.approveDeviceCode).toHaveBeenCalledTimes(11);
  });

  it('does not count approvals without a valid session', async () => {
    doubles.validateSession.mockResolvedValue(null);
    const response = await approveRouter.request('/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=bad' },
      body: JSON.stringify({ user_code: 'PAIR-ABCD' }),
    });
    expect(response.status).toBe(401);
    expect(doubles.approveDeviceCode).not.toHaveBeenCalled();
  });
});
