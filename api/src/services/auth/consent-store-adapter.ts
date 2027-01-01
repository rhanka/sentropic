import { hasOfflineCoverage, type AuthHonoConsentGrant, type AuthHonoConsentStorePort, type OAuthConnectionsStore } from '@sentropic/auth-hono';
import { IdentityCustodyErrorV1, oauthTenantStoreV1 } from '@sentropic/cluster-mesh';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';

import { authorizationCodes, oauthClients, oauthConsents, oauthRefreshTokens } from '../../db/schema';
import { bindCmAppDatabase, runCmIdentityWrite, type CmIdentityTransaction } from '../identity/cm-transaction';
import { lockOAuthRefresh } from './oauth-refresh-adapter';
import { issueCmOAuthTid, isCmTenantRefusal, requireCmOAuthTransaction } from '../identity/cm-oauth-tenancy';
import { cmOAuthConsentId } from '../identity/cm-import-tenancy';
import { cmTenantlessOAuthConsentId } from './oauth-consent-key';

interface CreateConsentStoreAdapterOptions {
  transaction?: CmIdentityTransaction;
  now?: () => Date;
}

/** Protocol key (`tid` slug or null), CM authority tenant (registry id) and CM consent id. */
interface ConsentKey { readonly tid: string | null; readonly tenantId: string; readonly consentId: string }

/** A tenant claim keys on the user's approved membership; a refusal propagates. */
async function tenantConsentKey(tx: CmIdentityTransaction, userId: string, clientId: string,
  tenantSlug: string): Promise<ConsentKey> {
  const claim = await issueCmOAuthTid(tx, userId, tenantSlug);
  return { tid: claim.tid, tenantId: claim.tenantId, consentId: cmOAuthConsentId(userId, clientId, claim.tenantId) };
}

/**
 * Without a tenant claim, only a tenant-optional client keys a consent, governed by the client's own
 * active registry tenant; any other client returns null: unkeyable, no authority is conferred.
 */
async function resolveConsentKey(tx: CmIdentityTransaction, userId: string, clientId: string,
  tenantSlug: string | undefined): Promise<ConsentKey | null> {
  if (tenantSlug) return tenantConsentKey(tx, userId, clientId, tenantSlug);
  const [client] = await bindCmAppDatabase(tx)
    .select({ requireTenant: oauthClients.requireTenant, tenantId: oauthClients.tenantId })
    .from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
  if (!client || client.requireTenant || !client.tenantId) return null;
  const tenant = await tx.stores.tenants.findTenantBySlug(client.tenantId);
  if (!tenant || tenant.status !== 'active') return null;
  return { tid: null, tenantId: tenant.tenantId, consentId: cmTenantlessOAuthConsentId(userId, clientId) };
}

const grantFilter = (userId: string, clientId: string, tid: string | null): SQL => and(
  eq(oauthConsents.userId, userId), eq(oauthConsents.clientId, clientId),
  tid === null ? isNull(oauthConsents.tenantId) : eq(oauthConsents.tenantId, tid)) as SQL;

/**
 * The subject comes from verified application authority; no request selects another owner. Without a
 * tenant, the tenant-less key is withdrawn whatever the client policy is now (withdrawal needs no authority).
 */
export const revokeCmOAuthConsent = (input: { userId: string; clientId: string; tenantId?: string }): Promise<boolean> =>
  runCmIdentityWrite(async tx => {
    await tx.lockSubject(input.userId);
    const database = bindCmAppDatabase(tx);
    await lockOAuthRefresh(database, input);
    const key = input.tenantId ? await tenantConsentKey(tx, input.userId, input.clientId, input.tenantId)
      : { tid: null, consentId: cmTenantlessOAuthConsentId(input.userId, input.clientId) };
    const at = new Date().toISOString();
    const changed = await tx.stores.oauth.revokeConsent(key.consentId, at);
    await database.delete(oauthConsents).where(grantFilter(input.userId, input.clientId, key.tid));
    await tx.advanceSubjectRevision(input.userId, at, false);
    return changed;
  });

/** CM owns consent authority; app protocol evidence joins the same transaction. */
export const createConsentStoreAdapter = (
  options: CreateConsentStoreAdapterOptions = {}
): AuthHonoConsentStorePort => {
  const now = options.now ?? (() => new Date());
  /** CM consent authority through the P4 finder; a revoked or re-homed row confers no authority. */
  const hasAuthority = async (tx: CmIdentityTransaction, key: ConsentKey) => {
    const record = await oauthTenantStoreV1(tx).findConsent(key.consentId);
    return record !== null && record.revokedAt === undefined && record.tenantId === key.tenantId;
  };

  return {
    async getGrant(userId, clientId, tenantId, resource): Promise<AuthHonoConsentGrant | null> {
      const tx = requireCmOAuthTransaction(options.transaction);
      let key;
      try { key = await resolveConsentKey(tx, userId, clientId, tenantId); }
      catch (error) { if (isCmTenantRefusal(error)) return null; throw error; }
      if (!key || !await hasAuthority(tx, key)) return null;
      const [row] = await bindCmAppDatabase(tx)
        .select()
        .from(oauthConsents)
        .where(grantFilter(userId, clientId, key.tid))
        .limit(1);
      if (!row || !row.scopes.some(scope => scope.startsWith(evidencePrefix))) return row ?? null;
      const evidence = readEvidence(row.scopes);
      const agreement = evidence.find(item => item.resource === resource);
      if (agreement && !agreement.agreedAt) return null;
      return { ...row, scopes: agreement?.scopes ?? plainScopes(row.scopes) };
    },

    async saveGrant(userId, clientId, scopes, tenantId, offline, agreement): Promise<void> {
      const identity = requireCmOAuthTransaction(options.transaction);
      if (identity.mode !== 'write') throw new IdentityCustodyErrorV1('identity_transaction_unbound');
      await identity.lockSubject(userId);
      const key = await resolveConsentKey(identity, userId, clientId, tenantId);
      // An unkeyable consent (tenant-bound client, no tenant claim) persists nothing: login
      // proceeds and consent is shown every time. No authority is conferred.
      if (!key) return;
      const tx = bindCmAppDatabase(identity);
      const timestamp = now();
      // Concurrent approvals serialize on the user row before reading the generic scope union.
      const [existing] = await tx
        .select()
        .from(oauthConsents)
        .where(grantFilter(userId, clientId, key.tid))
        .limit(1);
      const live = await hasAuthority(identity, key);
      const oldScopes = live ? existing?.scopes ?? [] : [];
      const merged = [...oldScopes, ...scopes.filter(scope => !oldScopes.includes(scope))];
      if (agreement) {
        const previous = live && existing ? await agreements(tx, existing) : [];
        const same = previous.find(item => item.resource === agreement.resource);
        const agreedScopes = [...new Set([...(same?.scopes ?? []), ...scopes])];
        const tracked = readEvidence(oldScopes).length > 0;
        if (!tracked || !same || same.returnUris[0] !== agreement.redirectUri || agreedScopes.length !== same.scopes.length) {
          merged.push(...(tracked ? [] : previous.map(encodeEvidence)),
            encodeEvidence({ resource: agreement.resource, returnUris: [agreement.redirectUri],
              agreedAt: timestamp.toISOString(), scopes: agreedScopes }));
        }
      }
      // An approval that the live offline grant already covers keeps its epoch: a new one would revoke the
      // renewals of the account's other agents that share this client (0022). A wider approval replaces
      // the offline set and epoch; online unions confer no offline authority.
      const covered = offline !== undefined && live && hasOfflineCoverage(existing ?? null,
        { issuer: offline.issuer, resource: offline.resource, scope: scopes.join(' ') });
      const evidence = offline && !covered ? {
        offlineGrantId: randomUUID(), offlineIssuer: offline.issuer, offlineScopes: scopes,
        approvedResources: offline.resource ? [offline.resource] : [],
        defaultAudienceApproved: offline.resource === null, offlineConsentedAt: timestamp,
      } : live ? {} : {
        offlineGrantId: null, offlineIssuer: null, offlineScopes: [], approvedResources: [],
        defaultAudienceApproved: false, offlineConsentedAt: null,
      };
      await tx
        .insert(oauthConsents)
        .values({
          clientId,
          createdAt: timestamp,
          scopes: merged,
          updatedAt: timestamp,
          userId,
          ...evidence,
          tenantId: key.tid,
        })
        .onConflictDoUpdate({
          set: { scopes: merged, updatedAt: timestamp, ...evidence },
          target: [oauthConsents.userId, oauthConsents.clientId, oauthConsents.tenantId],
        });
      await identity.stores.oauth.grantConsent({ consentId: key.consentId,
        userId, clientId, tenantId: key.tenantId, grantedAt: timestamp.toISOString() });
    },
  };
};

// Append product evidence without shrinking the scope union, which would revoke all
// renewal families for the consent. The space separates evidence from OAuth scopes.
const evidencePrefix = 'agreement ';
type ConsentRow = typeof oauthConsents.$inferSelect;
interface AgreementEvidence {
  resource: string | null;
  returnUris: string[];
  scopes: string[];
  agreedAt: string;
}
const encodeEvidence = (item: AgreementEvidence): string => evidencePrefix + JSON.stringify(item);
const plainScopes = (scopes: string[]) => scopes.filter(scope => !scope.startsWith(evidencePrefix));
const readEvidence = (scopes: string[]): AgreementEvidence[] => {
  const latest = new Map<string | null, AgreementEvidence>();
  for (const scope of scopes.filter(value => value.startsWith(evidencePrefix))) {
    try {
      const item = JSON.parse(scope.slice(evidencePrefix.length)) as AgreementEvidence | null;
      if (item && (item.resource === null || typeof item.resource === 'string') &&
          typeof item.agreedAt === 'string' && Array.isArray(item.returnUris) && Array.isArray(item.scopes) &&
          [...item.returnUris, ...item.scopes].every(value => typeof value === 'string') &&
          (item.agreedAt === '' ? !item.returnUris.length && !item.scopes.length : Number.isFinite(Date.parse(item.agreedAt)))) {
        latest.set(item.resource, item);
      }
    } catch {
      continue;
    }
  }
  return [...latest.values()];
};

const codeResource = sql<string | null>`(${authorizationCodes.payload} ->> 'resource')`;
const agreements = async (db: ReturnType<typeof bindCmAppDatabase>, row: ConsentRow): Promise<AgreementEvidence[]> => {
  const stored = readEvidence(row.scopes);
  if (stored.length) return stored.filter(item => item.agreedAt);
  const [client] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, row.clientId));
  const now = new Date();
  const codes = await db.select({ resource: codeResource, uri: authorizationCodes.redirectUri })
    .from(authorizationCodes).where(and(eq(authorizationCodes.userId, row.userId),
      eq(authorizationCodes.clientId, row.clientId), sql`${authorizationCodes.tenantId} IS NOT DISTINCT FROM ${row.tenantId}`,
      isNull(authorizationCodes.usedAt), gt(authorizationCodes.expiresAt, now)));
  const renewals = await db.select({ resource: oauthRefreshTokens.resource }).from(oauthRefreshTokens)
    .where(and(eq(oauthRefreshTokens.userId, row.userId), eq(oauthRefreshTokens.clientId, row.clientId),
      sql`${oauthRefreshTokens.tenantId} IS NOT DISTINCT FROM ${row.tenantId}`,
      isNull(oauthRefreshTokens.revokedAt), isNull(oauthRefreshTokens.consumedAt),
      gt(oauthRefreshTokens.expiresAt, now), gt(oauthRefreshTokens.familyExpiresAt, now)));
  const resources = new Set([...codes, ...renewals].map(item => item.resource));
  for (const resource of row.approvedResources) resources.add(resource);
  if (row.defaultAudienceApproved) resources.add(null);
  if (!resources.size) resources.add(client?.resourceIndicators?.[0] ?? null);
  const scopes = plainScopes(row.scopes);
  const agreedAt = row.updatedAt.toISOString();
  return [...resources].map(resource => {
    const uris = codes.filter(code => code.resource === resource).map(code => code.uri);
    return { resource, scopes, agreedAt, returnUris: uris.length ? [...new Set(uris)] : client?.redirectUris ?? [] };
  });
};

export const createOAuthConnectionsStore = (tx: CmIdentityTransaction): OAuthConnectionsStore => {
  const db = bindCmAppDatabase(tx);
  const rows = (userId: string) => db.select({ grant: oauthConsents, id: oauthClients.id, name: oauthClients.name })
    .from(oauthConsents).innerJoin(oauthClients, eq(oauthClients.clientId, oauthConsents.clientId))
    .where(eq(oauthConsents.userId, userId)).orderBy(desc(oauthConsents.updatedAt));
  return {
    async list(userId) {
      return (await Promise.all((await rows(userId)).map(async ({ grant, id, name }) =>
        (await agreements(db, grant)).map(item => ({ ...item, client: id, name }))))).flat();
    },
    async cut(userId, key) {
      await tx.lockSubject(userId);
      for (const { grant, id } of await rows(userId)) {
        if (id !== key.client) continue;
        const items = await agreements(db, grant);
        if (!items.some(item => item.resource === key.resource)) continue;
        const tracked = readEvidence(grant.scopes).length > 0;
        const remaining = tracked ? items.filter(item => item.resource !== key.resource) : [];
        const filter = grantFilter(userId, grant.clientId, grant.tenantId);
        await lockOAuthRefresh(db, { userId, clientId: grant.clientId });
        await db.delete(authorizationCodes).where(and(eq(authorizationCodes.userId, userId),
          eq(authorizationCodes.clientId, grant.clientId), sql`${authorizationCodes.tenantId} IS NOT DISTINCT FROM ${grant.tenantId}`,
          tracked ? sql`${codeResource} IS NOT DISTINCT FROM ${key.resource}` : undefined));
        await db.update(oauthRefreshTokens).set({ revokedAt: new Date(), revokedReason: 'consent_revoked' })
          .where(and(eq(oauthRefreshTokens.userId, userId), eq(oauthRefreshTokens.clientId, grant.clientId),
            sql`${oauthRefreshTokens.tenantId} IS NOT DISTINCT FROM ${grant.tenantId}`,
            tracked ? sql`${oauthRefreshTokens.resource} IS NOT DISTINCT FROM ${key.resource}` : undefined,
            isNull(oauthRefreshTokens.revokedAt)));
        if (remaining.length) {
          await db.update(oauthConsents).set({ scopes: [...grant.scopes,
            encodeEvidence({ resource: key.resource, agreedAt: '', returnUris: [], scopes: [] }),
          ] }).where(filter);
        } else {
          const tenant = grant.tenantId === null ? null : await tx.stores.tenants.findTenantBySlug(grant.tenantId);
          if (grant.tenantId === null || tenant) {
            const consentId = tenant ? cmOAuthConsentId(userId, grant.clientId, tenant.tenantId)
              : cmTenantlessOAuthConsentId(userId, grant.clientId);
            await tx.stores.oauth.revokeConsent(consentId, new Date().toISOString());
          }
          await db.delete(oauthConsents).where(filter);
        }
        await tx.advanceSubjectRevision(userId, new Date().toISOString(), false);
      }
    },
  };
};
