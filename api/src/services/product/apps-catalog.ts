import { keysetPage, type CursorCodec, type CursorPageV1 } from './cursor';
import { productResponse, type ProductResponse } from './envelope';
import type { LiveFreshnessV1 } from './freshness';

// CLI5 Interface 3 — `GET /api/v1/product/apps` and `product_apps_list`.
//
// Member-accessible (never `authorizeAdminApp`): the catalog is filtered to the apps this member
// can actually open, ordered by `appInstanceId`, paginated with an opaque keyset cursor and pinned
// with `pinnedGenerationId: null` because an app registration is not a live-git snapshot.

export const PRODUCT_APPS_CURSOR_DOMAIN = 'product.apps' as const;
export const PRODUCT_APPS_STATUSES = ['available', 'degraded', 'unsupported', 'all'] as const;
export type ProductAppsStatus = (typeof PRODUCT_APPS_STATUSES)[number];
export const PRODUCT_APP_AVAILABILITY = ['available', 'degraded', 'unsupported'] as const;
export type ProductAppAvailability = (typeof PRODUCT_APP_AVAILABILITY)[number];

export interface ProductCatalogApp {
  readonly appInstanceId: string;
  readonly appSlug: string;
  readonly displayName: string;
  readonly environment: 'preprod' | 'prod';
  readonly controlEnvironment: 'prod' | 'preview' | 'local';
  readonly availability: ProductAppAvailability;
  readonly unsupportedReason: string | null;
  readonly mcpResource: string | null;
  readonly webUrl: string | null;
  readonly capabilities: readonly string[];
  readonly freshness: LiveFreshnessV1 | null;
  readonly tenantId: string;
  readonly workspaceId: string;
}

export interface ProductAppsInput {
  readonly apps: readonly ProductCatalogApp[];
  readonly tenantId: string;
  readonly workspaceId: string | null;
  readonly status?: ProductAppsStatus;
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly codec: CursorCodec;
  readonly freshness: LiveFreshnessV1;
  readonly now?: Date;
}

export interface ProductAppsResult {
  readonly items: readonly ProductCatalogApp[];
  readonly page: CursorPageV1;
}

export const parseProductAppsStatus = (value: unknown): ProductAppsStatus => {
  if (value === undefined) return 'all';
  if (typeof value === 'string' && (PRODUCT_APPS_STATUSES as readonly string[]).includes(value)) {
    return value as ProductAppsStatus;
  }
  throw new Error('status must be one of available|degraded|unsupported|all');
};

/** `pages` reads as `Pages`: the catalog shows a name even before a registration carries one. */
export const displayNameForSlug = (slug: string): string =>
  slug.split('-').filter((part) => part.length > 0)
    .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`).join(' ');

export const selectProductApps = (input: ProductAppsInput): ProductAppsResult => {
  const status = input.status ?? 'all';
  const visible = input.apps.filter((app) =>
    app.tenantId === input.tenantId
    && (input.workspaceId === null || app.workspaceId === input.workspaceId)
    && (status === 'all' || app.availability === status));

  try {
    return keysetPage({
      items: visible,
      sortKeyOf: (app) => app.appInstanceId,
      codec: input.codec,
      domain: PRODUCT_APPS_CURSOR_DOMAIN,
      pinnedGenerationId: null,
      limit: input.limit,
      cursor: input.cursor ?? null,
    });
  } catch (error) {
    // A refused cursor is a caller error, never a silent first page.
    if (error instanceof Error && error.message === 'invalid_cursor') throw new InvalidCursorError();
    throw error;
  }
};

export class InvalidCursorError extends Error {
  constructor() {
    super('INVALID_CURSOR');
    this.name = 'InvalidCursorError';
  }
}

export const buildProductApps = (input: ProductAppsInput): ProductResponse => {
  const { items, page } = selectProductApps(input);
  return productResponse(200, {
    status: 'ok',
    items: items.map(({ tenantId: _tenant, workspaceId: _workspace, ...item }) => item),
    page,
    freshness: input.freshness,
  }, { now: input.now });
};
