import { z } from 'zod';
import { buildProductApps, InvalidCursorError, PRODUCT_APPS_STATUSES, type ProductCatalogApp } from './apps-catalog';
import { createCursorCodec, CURSOR_MAX_BYTES, CURSOR_MAX_LIMIT } from './cursor';
import { buildProductDoctor, type ProductDoctorIdentity, type ProductDoctorInput } from './doctor';
import { productErrorResponse, unavailable503, type ProductResponse } from './envelope';
import type { LiveFreshnessV1 } from './freshness';

type Identity = Omit<ProductDoctorIdentity, 'workspaceId' | 'workspaceRole'>;
export interface ProductReadPorts {
  tenant(sub: string, tid: string): Promise<string | null>;
  role(sub: string, workspaceId: string, tenantId: string): Promise<ProductDoctorIdentity['workspaceRole']>;
  server(): ProductDoctorInput['server'];
  backends(): ProductDoctorInput['backends'];
  freshness(): LiveFreshnessV1;
  apps(tenantId: string): readonly ProductCatalogApp[];
  cursorSecret: string;
  now?: () => Date;
}

const doctor = z.strictObject({
  workspaceId: z.string().min(1).max(128).regex(/\S/u).optional(),
});
const catalog = doctor.extend({
  status: z.enum(PRODUCT_APPS_STATUSES).optional(),
  limit: z.number().int().min(1).max(CURSOR_MAX_LIMIT).optional(),
  cursor: z.string().min(1).max(CURSOR_MAX_BYTES).optional(),
});

export const productUnavailable = () => unavailable503({
  code: 'PRODUCT_UNAVAILABLE', message: 'Product data is temporarily unavailable.', remediation: 'Retry later.',
});

/** Only authenticated callers reach this shared HTTP and MCP handler. */
export const createProductRead = (ports: ProductReadPorts) => {
  const codec = createCursorCodec(ports.cursorSecret);
  return async (operation: 'doctor' | 'apps', identity: Identity, input: unknown,
    boundWorkspace?: string): Promise<ProductResponse> => {
    const now = ports.now?.();
    const refuse = (status: number, code: string, message: string) => productErrorResponse({
      status, code, message, now, remediation: status === 403 ? 'stp whoami' : 'Check the request parameters.',
    });
    const invalidCursor = () => refuse(400, 'INVALID_CURSOR', 'The cursor is invalid for this list.');
    try {
      const { sub, tid, clientId, scopes } = identity;
      const tenantId = await ports.tenant(sub, tid);
      if (!tenantId) return refuse(403, 'TENANT_FORBIDDEN', 'An active tenant membership is required.');
      const parsed = (operation === 'doctor' ? doctor : catalog).safeParse(input);
      if (!parsed.success) {
        return operation === 'apps' && parsed.error.issues.some(issue => issue.path[0] === 'cursor')
          ? invalidCursor() : refuse(400, 'INVALID_INPUT', 'Invalid product parameters.');
      }
      const args: z.infer<typeof catalog> = parsed.data;
      if (boundWorkspace && args.workspaceId && args.workspaceId !== boundWorkspace) {
        return refuse(400, 'INVALID_INPUT', 'Conflicting workspace references.');
      }
      const workspaceId = boundWorkspace || args.workspaceId || null;
      const workspaceRole = workspaceId ? await ports.role(sub, workspaceId, tenantId) : null;
      if (workspaceId && !workspaceRole) {
        return refuse(403, 'WORKSPACE_FORBIDDEN', 'Workspace membership is required.');
      }
      const freshness = ports.freshness();
      if (operation === 'doctor') {
        return buildProductDoctor({
          identity: { sub, tid, clientId, scopes, workspaceId, workspaceRole },
          server: ports.server(), backends: ports.backends(), freshness, now,
        });
      }

      const apps: ProductCatalogApp[] = [];
      const memberships = new Map<string, boolean>();
      for (const app of ports.apps(tenantId)) {
        if (app.tenantId !== tenantId || (workspaceId && app.workspaceId !== workspaceId)) continue;
        if (!workspaceId && !memberships.has(app.workspaceId)) {
          memberships.set(app.workspaceId, Boolean(await ports.role(sub, app.workspaceId, tenantId)));
        }
        if (workspaceId || memberships.get(app.workspaceId)) apps.push(app);
      }
      return buildProductApps({ ...args, tenantId, workspaceId, apps, codec, freshness, now });
    } catch (error) {
      if (error instanceof InvalidCursorError) return invalidCursor();
      return productUnavailable();
    }
  };
};
