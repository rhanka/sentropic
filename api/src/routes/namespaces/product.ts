import { Hono } from 'hono';
import { productErrorResponse, type ProductResponse } from '../../services/product/envelope';
import { createProductRead, productUnavailable, type ProductReadPorts } from '../../services/product/read';
import { PRODUCT_API_REQUIRED_SCOPE, type ProductAuthenticator } from './product-auth';

export const PRODUCT_BASE_PATH = '/api/v1/product';
export const PRODUCT_PATHS = ['/doctor', '/apps'] as const;

export interface ProductRouterPorts extends ProductReadPorts {
  authenticate: ProductAuthenticator['authenticate'];
}

const json = ({ body, status, headers }: ProductResponse) => Response.json(body, { status, headers });

export const createProductRouter = (ports: ProductRouterPorts): Hono => {
  const router = new Hono();
  const read = createProductRead(ports);
  for (const operation of ['doctor', 'apps'] as const) {
    router.get('/' + operation, async c => {
      try {
        const outcome = await ports.authenticate(c.req.raw, [PRODUCT_API_REQUIRED_SCOPE]);
        if (!outcome.ok) {
          if (outcome.kind === 'challenge') return outcome.response;
          return json(productErrorResponse({
            status: 403, code: 'INSUFFICIENT_SCOPE', message: 'The token lacks a required product scope.',
            remediation: 'stp login', details: { missingScopes: outcome.missing }, now: ports.now?.(),
          }));
        }
        const query = Object.fromEntries(Object.entries(c.req.queries()).map(([key, values]) => {
          if (values.length !== 1) return [key, values];
          const value = values[0]!;
          return [key, key === 'limit' && /^\d+$/u.test(value) ? Number(value) : value];
        }));
        return json(await read(operation, outcome.principal, query));
      } catch {
        return json(productUnavailable());
      }
    });
  }
  return router;
};
