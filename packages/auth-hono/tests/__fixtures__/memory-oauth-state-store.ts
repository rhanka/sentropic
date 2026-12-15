import type {
  AuthCodePayload,
  OauthClientRecord,
  OauthStateStorePort,
  ServiceClientRecord,
  TokenMeta,
} from '../../src/index.js';

export interface MemoryOauthStateStorePort extends OauthStateStorePort {
  authCodes: Map<string, { expiresAt: Date; invalidatedAt?: Date; payload: AuthCodePayload; used: boolean }>;
  clients: Map<string, OauthClientRecord>;
  dpopProofs: Map<string, Date>;
  revokedTokens: Map<string, Date>;
  serviceClients: Map<string, ServiceClientRecord>;
  tokens: Map<string, { expiresAt: Date; meta: TokenMeta }>;
  upsertClient(client: OauthClientRecord): void;
  upsertServiceClient(client: ServiceClientRecord): void;
}

export const createMemoryOauthStateStore = (options: {
  clients?: OauthClientRecord[];
  now?: () => Date;
  serviceClients?: ServiceClientRecord[];
} = {}): MemoryOauthStateStorePort => {
  const now = options.now ?? (() => new Date());
  const store: MemoryOauthStateStorePort = {
    authCodes: new Map(),
    clients: new Map(options.clients?.map((client) => [client.clientId, client]) ?? []),
    dpopProofs: new Map(),
    revokedTokens: new Map(),
    serviceClients: new Map(options.serviceClients?.map((client) => [client.clientId, client]) ?? []),
    tokens: new Map(),
    async findAuthCode(code) {
      const entry = store.authCodes.get(code);
      return entry && !entry.used && !entry.invalidatedAt && entry.expiresAt > now() ? entry.payload : null;
    },

    async consumeAuthCode(code) {
      const entry = store.authCodes.get(code);
      if (!entry || entry.used || entry.invalidatedAt || entry.expiresAt <= now()) return null;
      entry.used = true;
      return entry.payload;
    },

    async invalidateAuthCode(code, at) {
      const entry = store.authCodes.get(code);
      if (entry && !entry.used) entry.invalidatedAt ??= at;
    },

    async findClient(clientId) {
      return store.clients.get(clientId) ?? null;
    },

    async findServiceClient(clientId) {
      const client = store.serviceClients.get(clientId);
      if (!client || client.revokedAt) return null;
      return client;
    },

    async findTokenMeta(jti) {
      const entry = store.tokens.get(jti);
      if (!entry || entry.expiresAt <= now()) return null;
      return entry.meta;
    },

    async isTokenRevoked(jti) {
      const expiresAt = store.revokedTokens.get(jti);
      return Boolean(expiresAt && expiresAt > now());
    },

    async purgeExpired() {
      let count = 0;
      for (const [code, entry] of store.authCodes) {
        if (entry.expiresAt < now()) {
          store.authCodes.delete(code);
          count += 1;
        }
      }
      for (const [jti, entry] of store.tokens) {
        if (entry.expiresAt < now()) {
          store.tokens.delete(jti);
          count += 1;
        }
      }
      for (const [jti, expiresAt] of store.dpopProofs) {
        if (expiresAt < now()) {
          store.dpopProofs.delete(jti);
          count += 1;
        }
      }
      for (const [jti, expiresAt] of store.revokedTokens) {
        if (expiresAt < now()) {
          store.revokedTokens.delete(jti);
          count += 1;
        }
      }
      return count;
    },

    async recordDpopJti(jti, expiresAt) {
      if (store.dpopProofs.has(jti)) return false;
      store.dpopProofs.set(jti, expiresAt);
      return true;
    },

    async revokeToken(jti) {
      store.revokedTokens.set(jti, store.tokens.get(jti)?.expiresAt ?? now());
      return true;
    },

    async saveAuthCode(code, payload, ttlSec) {
      store.authCodes.set(code, {
        expiresAt: new Date(now().getTime() + ttlSec * 1000),
        payload,
        used: false,
      });
    },

    async saveTokenMeta(jti, meta, ttlSec) {
      store.tokens.set(jti, {
        expiresAt: new Date(now().getTime() + ttlSec * 1000),
        meta,
      });
    },

    upsertClient(client) {
      store.clients.set(client.clientId, client);
    },

    upsertServiceClient(client) {
      store.serviceClients.set(client.clientId, client);
    },
  };

  return store;
};
