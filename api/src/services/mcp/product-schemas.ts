import { PRODUCT_API_VERSION, PRODUCT_SCHEMA_VERSION } from '../product/envelope';

const closedObject = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object', properties, required, additionalProperties: false }) as const;

const workspaceId = { type: 'string', minLength: 1, maxLength: 128,
  description: 'Workspace to scope the answer to; omitted keeps the answer tenant-wide.' } as const;

export const PRODUCT_DOCTOR_INPUT = closedObject({ workspaceId });
const envelope = {
  apiVersion: { const: PRODUCT_API_VERSION },
  schemaVersion: { const: PRODUCT_SCHEMA_VERSION },
  requestId: { type: 'string' },
  generatedAt: { type: 'string', format: 'date-time' },
};
export const PRODUCT_DOCTOR_OUTPUT = closedObject({
  ...envelope,
  status: { type: 'string', enum: ['ok', 'degraded', 'unsupported'] },
  identity: closedObject({
    sub: { type: 'string' }, tid: { type: 'string' }, clientId: { type: 'string' },
    scopes: { type: 'array', items: { type: 'string' } },
    workspaceId: { type: ['string', 'null'] },
    workspaceRole: { type: ['string', 'null'] },
  }),
  server: closedObject({
    apiVersion: { type: 'string' }, clusterId: { type: ['string', 'null'] },
    runtimeGenerationId: { type: 'string' },
    modules: { type: 'array', items: closedObject({ namespace: { type: 'string' },
      enabled: { type: 'boolean' } }) },
  }),
  checks: { type: 'array', items: closedObject({
    app: { type: 'string', enum: ['git', 'memory', 'remote', 'pages', 'mcp', 'auth'] },
    status: { type: 'string', enum: ['ok', 'degraded', 'unsupported'] },
    code: { type: 'string' }, reason: { type: ['string', 'null'] },
    remediation: { type: ['string', 'null'] }, freshness: { type: ['object', 'null'] } }) },
  freshness: { type: 'object' },
}, [...Object.keys(envelope), 'status', 'identity', 'server', 'checks', 'freshness']);

export const PRODUCT_APPS_INPUT = closedObject({
  workspaceId,
  status: { type: 'string', enum: ['available', 'degraded', 'unsupported', 'all'] },
  limit: { type: 'integer', minimum: 1, maximum: 100 },
  cursor: { type: 'string', minLength: 1, maxLength: 1024 },
});

export const PRODUCT_APPS_OUTPUT = closedObject({
  ...envelope,
  status: { type: 'string', enum: ['ok'] },
  items: { type: 'array', items: closedObject({
    appSlug: { type: 'string' }, appInstanceId: { type: 'string' },
    displayName: { type: 'string' }, environment: { type: 'string', enum: ['preprod', 'prod'] },
    controlEnvironment: { type: 'string', enum: ['prod', 'preview', 'local'] },
    availability: { type: 'string', enum: ['available', 'degraded', 'unsupported'] },
    unsupportedReason: { type: ['string', 'null'] }, mcpResource: { type: ['string', 'null'] },
    webUrl: { type: ['string', 'null'] }, capabilities: { type: 'array', items: { type: 'string' } },
    freshness: { type: ['object', 'null'] } }) },
  page: closedObject({
    limit: { type: 'integer' }, cursor: { type: ['string', 'null'] },
    nextCursor: { type: ['string', 'null'] }, hasMore: { type: 'boolean' },
    pinnedGenerationId: { type: ['string', 'null'] },
  }),
  freshness: { type: 'object' },
}, [...Object.keys(envelope), 'status', 'items', 'page', 'freshness']);
