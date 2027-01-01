import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '../../db/client';
import { oauthClients } from '../../db/schema';
import { revokeOAuthClientGrants } from './revoke-oauth-client-grants';

export const OAUTH_WORKSTATION_CLIENTS_ENV = 'OAUTH_WORKSTATION_CLIENTS_JSON';
/** The configuration owns a row only if its id is exactly this prefix followed by its client id. */
export const CONFIGURED_CLIENT_ID_PREFIX = 'config:';

const isResource = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password &&
    !/[\\?#]/u.test(value) && !value.endsWith('/') && (url.href === value || url.href === `${value}/`);
};
const clientSchema = z.strictObject({
  clientId: z.string().regex(/^remote-workstation(-[a-z0-9]{1,32})?$/u),
  resource: z.string().refine(isResource),
});
export type WorkstationClient = z.infer<typeof clientSchema>;

/** Parse the variable. Absent means no workstation client; anything invalid throws, named by index. */
export const parseWorkstationClients = (text: string | undefined): WorkstationClient[] => {
  if (text === undefined) return [];
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    input = undefined;
  }
  if (!Array.isArray(input) || input.length > 8) {
    throw new Error(`${OAUTH_WORKSTATION_CLIENTS_ENV} must be a JSON array of at most eight {clientId, resource} objects.`);
  }
  const seen = new Set<string>();
  return input.map((item: unknown, index) => {
    const at = `${OAUTH_WORKSTATION_CLIENTS_ENV}[${index}]`;
    const parsed = clientSchema.safeParse(item);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      throw new Error(field === 'clientId' ? `${at}.clientId must be remote-workstation, with an optional -suffix.`
        : field === 'resource' ? `${at}.resource must be an https URL without credentials, query, fragment or trailing slash.`
          : `${at} must be an object with exactly clientId and resource.`);
    }
    if (seen.has(parsed.data.clientId)) throw new Error(`${at}.clientId is already used by another entry.`);
    seen.add(parsed.data.clientId);
    return parsed.data;
  });
};

/**
 * Values of an `oauth_clients` row, as `buildOAuthClientRegistration` gives them (a unit test compares both).
 * That builder lives in a script that registers a client when it is the process entry point, and a bundled
 * service is its own entry point, so the service cannot import it. The columns that the builder leaves to
 * other writers are null here, so that every start restores the whole row.
 */
const registration = (clientId: string, redirectUri: string, scope: string, resources: string[]) => ({
  allowedScopes: [scope],
  allowedUserIds: [] as string[],
  clientId,
  clientMetadataCheckedAt: null,
  clientMetadataDocumentDigest: null,
  clientMetadataDocumentUrl: null,
  clientSecretHash: null,
  dpopBoundAccessTokens: false,
  grantTypes: ['authorization_code'],
  magicLinkSignIn: false,
  name: 'Remote workstation',
  ownerUserId: null,
  redirectUris: [redirectUri],
  refreshMaxSessionAgeSeconds: null,
  requirePkce: true,
  requireTenant: false,
  requiredAcr: null,
  resourceIndicators: resources,
  responseTypes: ['code'],
  tenantId: 'sentropic',
  tokenEndpointAuthMethod: 'none',
});
type Registration = ReturnType<typeof registration>;
type Row = typeof oauthClients.$inferSelect;

export const workstationClientValues = ({ clientId, resource }: WorkstationClient): Registration =>
  registration(clientId, 'http://127.0.0.1/callback', 'openid', [resource]);

/** The disabled form of `buildDisabledOAuthClientDocumentEnv`: no usable callback, scope or resource. */
export const disabledWorkstationClientValues = (row: Pick<Row, 'clientId' | 'redirectUris' | 'resourceIndicators'>): Registration => {
  const known = row.resourceIndicators[0] ?? row.redirectUris[0] ?? '';
  const origin = URL.canParse(known) ? new URL(known).origin : 'https://pages.invalid';
  return registration(row.clientId, `${origin}/mcp-disabled`, 'disabled', []);
};

const differs = (row: Row, values: Registration): boolean =>
  (Object.keys(values) as (keyof Registration)[]).some((key) => JSON.stringify(row[key]) !== JSON.stringify(values[key]));

const ownedRow = sql`${oauthClients.id} = ${CONFIGURED_CLIENT_ID_PREFIX}::text || ${oauthClients.clientId}`;

/**
 * Write the configured workstation clients as ordinary `oauth_clients` rows, in one transaction. Concurrent
 * starts wait for each other. An owned row that left the configuration is disabled and its grants revoked.
 */
export const syncWorkstationClients = async (clients: readonly WorkstationClient[]): Promise<void> => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('oauth-workstation-clients'))`);
    const update = (row: Row, values: Registration) =>
      tx.update(oauthClients).set({ ...values, updatedAt: new Date() }).where(eq(oauthClients.id, row.id));
    for (const client of clients) {
      const id = CONFIGURED_CLIENT_ID_PREFIX + client.clientId;
      const values = workstationClientValues(client);
      // A row that exists, or that another writer commits meanwhile, is read below and never overwritten here.
      const [stored] = await tx.select().from(oauthClients).where(eq(oauthClients.clientId, client.clientId)).limit(1);
      const created = stored ? [] : await tx.insert(oauthClients).values({ id, ...values })
        .onConflictDoNothing().returning({ id: oauthClients.id });
      if (stored?.id === id) {
        if (differs(stored, values)) await update(stored, values);
      } else if (created.length === 0) {
        throw new Error(`${OAUTH_WORKSTATION_CLIENTS_ENV}: client ${client.clientId} or row ${id} is already registered outside this configuration.`);
      }
    }
    const configured = new Set(clients.map((client) => client.clientId));
    for (const row of await tx.select().from(oauthClients).where(ownedRow)) {
      if (configured.has(row.clientId)) continue;
      const values = disabledWorkstationClientValues(row);
      if (differs(row, values)) await update(row, values);
      await revokeOAuthClientGrants(tx, row.clientId);
    }
  });
};

/** PostgreSQL 42P01, on the error itself or on the cause that the query builder wraps. */
const isMissingTable = (error: unknown): boolean => {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  return code === '42P01' || cause?.code === '42P01';
};

/**
 * Apply the variable before the service listens. Absent, it only withdraws rows that an earlier configuration
 * left: with none, or on a fresh database without the table, there is nothing to do. Any other failure to read
 * the table stops the start.
 */
export const startWorkstationClients = async (text: string | undefined): Promise<void> => {
  const clients = parseWorkstationClients(text);
  if (text === undefined) {
    try {
      if ((await db.select({ id: oauthClients.id }).from(oauthClients).where(ownedRow).limit(1)).length === 0) return;
    } catch (error) {
      if (isMissingTable(error)) return;
      throw error;
    }
  }
  await syncWorkstationClients(clients);
};
