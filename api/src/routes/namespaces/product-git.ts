import { Hono } from 'hono';
import { z } from 'zod';
import { CodeWorkspaceDenied, PostgresLiveDeclarationStore } from '../../services/cluster-mesh/live-declarations';
import { createCursorCodec } from '../../services/product/cursor';
import { productErrorResponse, type ProductResponse } from '../../services/product/envelope';
import { change, declare, refuse } from '../../services/product/git-declarations';
import { gitInputs, type GitOperation } from '../../services/product/git-input';
import { gitStatus, listDeclarations } from '../../services/product/git-reads';
import { slocPrDetail, slocPrs, slocSeries, slocSummary } from '../../services/product/git-sloc';
import { gitSlocInputs, type GitSlocOperation } from '../../services/product/git-sloc-input';
import { productUnavailable, type ProductReadPorts } from '../../services/product/read';
import { resolveOAuthIssuer } from '../auth/oauth';
import { defaultCodeWorkspaceBindingAuthorizer as authorizer } from './code-git-ports';
import type { ProductRouterPorts } from './product';

export const PRODUCT_GIT_PATH = '/api/v1/git/v1';
export type ProductGitOperation = GitOperation | GitSlocOperation;
const SLOC_OPS = new Set<ProductGitOperation>(['slocSummary', 'slocSeries', 'slocPrs', 'slocPrDetail']);
const store = new PostgresLiveDeclarationStore(undefined, authorizer);
const invalid = (operation: ProductGitOperation) => refuse(
  400,
  SLOC_OPS.has(operation) ? 'INVALID_SLOC_QUERY' : operation === 'withdraw' ? 'INVALID_WITHDRAWAL' : 'INVALID_DECLARATION',
);

export function createProductGit(ports: ProductReadPorts) {
  const codec = createCursorCodec(ports.cursorSecret);
  return async (operation: ProductGitOperation, { tid, sub }: { tid: string; sub: string },
    input: unknown, workspaceRef?: string): Promise<ProductResponse> => {
    try {
      const tenantId = await ports.tenant(sub, tid);
      if (!tenantId) return refuse(403, 'TENANT_FORBIDDEN');
      const caller = { tenant: tid, principal: sub, authorizer, store,
        enabled: process.env.LIVE_GIT_ENABLED === '1', issuer: resolveOAuthIssuer };

      if (workspaceRef && (operation === 'list' || operation === 'status' || SLOC_OPS.has(operation))) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid(operation);
        if ('workspaceId' in input && input.workspaceId !== undefined && input.workspaceId !== workspaceRef) {
          return SLOC_OPS.has(operation) ? refuse(403, 'WORKSPACE_FORBIDDEN') : invalid(operation);
        }
        input = { ...input, workspaceId: workspaceRef };
      }
      switch (operation) {
        case 'declare': {
          const args = gitInputs.declare.parse(input);
          if (workspaceRef && args.serverWorkspaceId !== workspaceRef) return refuse(403, 'WORKSPACE_FORBIDDEN');
          return await declare(caller, args);
        }
        case 'revise': {
          const args = gitInputs.revise.parse(input);
          await authorizer.authorizeProductBinding({ tenant: tenantId, principal: sub });
          if (workspaceRef && args.patch.serverWorkspaceId !== undefined && args.patch.serverWorkspaceId !== workspaceRef) {
            return refuse(403, 'WORKSPACE_FORBIDDEN');
          }
          return await change(caller, args, workspaceRef);
        }
        case 'withdraw': {
          const args = gitInputs.withdraw.parse(input);
          await authorizer.authorizeProductBinding({ tenant: tenantId, principal: sub });
          return await change(caller, args, workspaceRef);
        }
        case 'list': {
          const args = gitInputs.list.parse(input);
          if (args.workspaceId) await authorizer.authorizeViewer(tenantId, sub, args.workspaceId);
          else await authorizer.authorizeProductBinding({ tenant: tenantId, principal: sub });
          return await listDeclarations(caller, tenantId, args, codec);
        }
        case 'status': {
          const args = gitInputs.status.parse(input);
          await authorizer.authorizeViewer(tenantId, sub, args.workspaceId);
          return await gitStatus(caller, args);
        }
        case 'slocSummary': {
          const args = gitSlocInputs.slocSummary.parse(input);
          if (args.workspaceId) await authorizer.authorizeViewer(tenantId, sub, args.workspaceId);
          else await authorizer.authorizeProductBinding({ tenant: tenantId, principal: sub });
          return await slocSummary(caller, tenantId, args);
        }
        case 'slocSeries': {
          const args = gitSlocInputs.slocSeries.parse(input);
          if (args.workspaceId) await authorizer.authorizeViewer(tenantId, sub, args.workspaceId);
          else await authorizer.authorizeProductBinding({ tenant: tenantId, principal: sub });
          return await slocSeries(caller, tenantId, args, codec);
        }
        case 'slocPrs': {
          const args = gitSlocInputs.slocPrs.parse(input);
          if (args.workspaceId) await authorizer.authorizeViewer(tenantId, sub, args.workspaceId);
          else await authorizer.authorizeProductBinding({ tenant: tenantId, principal: sub });
          return await slocPrs(caller, tenantId, args, codec);
        }
        case 'slocPrDetail': {
          const args = gitSlocInputs.slocPrDetail.parse(input);
          await authorizer.authorizeViewer(tenantId, sub, args.workspaceId);
          return await slocPrDetail(caller, tenantId, args);
        }
      }
    } catch (error) {
      if (error instanceof CodeWorkspaceDenied) return refuse(403, error.code);
      if (error instanceof z.ZodError) {
        if (error.issues.some(issue => issue.path[0] === 'cursor')) return refuse(400, 'INVALID_CURSOR');
        return invalid(operation);
      }
      return productUnavailable();
    }
  };
}

const json = ({ body, status, headers }: ProductResponse) => Response.json(body, { status, headers });

export function createProductGitRouter(ports: ProductRouterPorts) {
  const router = new Hono();
  const execute = createProductGit(ports);
  const routes = [
    ['POST', '/declarations', 'declare'],
    ['PATCH', '/declarations/:declarationId', 'revise'],
    ['POST', '/declarations/:declarationId/withdraw', 'withdraw'],
    ['GET', '/declarations', 'list'],
    ['GET', '/status', 'status'],
    ['GET', '/sloc/summary', 'slocSummary'],
    ['GET', '/sloc/series', 'slocSeries'],
    ['GET', '/sloc/prs', 'slocPrs'],
    ['GET', '/sloc/prs/:prNumber', 'slocPrDetail'],
  ] as const;
  for (const [method, path, operation] of routes) {
    router.on(method, path, async c => {
      try {
        const read = method === 'GET';
        const auth = await ports.authenticate(c.req.raw, [read ? 'git:live:read' : 'git:live:write']);
        if (!auth.ok) {
          if (auth.kind === 'challenge') return auth.response;
          return json(productErrorResponse({ status: 403, code: 'INSUFFICIENT_SCOPE',
            message: 'The token lacks a required Git Live scope.', remediation: 'stp login',
            details: { missingScopes: auth.missing } }));
        }
        const query = Object.entries(c.req.queries());
        if (read) {
          const input: Record<string, unknown> = Object.fromEntries(query.map(([key, values]) => {
            const value = values[0]!;
            if (values.length !== 1) return [key, values];
            if (key === 'limit' && /^\d+$/u.test(value)) return [key, Number(value)];
            if (key === 'includeWithdrawn' && ['true', 'false'].includes(value)) return [key, value === 'true'];
            return [key, value];
          }));
          if (operation === 'slocPrDetail') {
            if ('prNumber' in input) return json(invalid(operation));
            const rawPr = c.req.param('prNumber');
            input.prNumber = /^\d+$/u.test(rawPr) ? Number(rawPr) : rawPr;
          }
          return json(await execute(operation, auth.principal, input));
        }
        const input = await c.req.json<unknown>().catch(() => null);
        if (query.length || !input || typeof input !== 'object' || Array.isArray(input)) return json(invalid(operation));
        if (operation === 'declare') return json(await execute(operation, auth.principal, input));
        if ('declarationId' in input) return json(invalid(operation));
        return json(await execute(operation, auth.principal, { ...input, declarationId: c.req.param('declarationId') }));
      } catch {
        return json(productUnavailable());
      }
    });
  }
  return router;
}
