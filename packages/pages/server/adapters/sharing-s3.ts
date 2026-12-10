import { createHash, randomUUID } from 'node:crypto';
import type { GrantRecord } from '@sentropic/artifacts/server/access';
import { createKeyMutex, maskEmailHint, type DirectoryPerson, type KeyMutex } from '@sentropic/artifacts/server/ports';
import { normalizeEmail } from '../../core/src/email.ts';
import type { ShareRole } from '../../core/src/ports/pages.ts';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { PageAccessPort, SiteActor, SiteObjectStorePort } from '../ports.ts';
import { pagePrefix, userKeyFor } from './s3.ts';

type DirectoryRow = DirectoryPerson & { iss: string; sub: string; verifiedEmailAt?: number };
type GrantAudit = { createdAt: number; grantedBy: string; grantedVia: 'directory' | 'email' };
type BoundGrant = GrantRecord & { grant: 'read' };
type PendingGrant = { email: string; expiresAt?: number };
type Grant = (BoundGrant | PendingGrant) & Partial<GrantAudit> & { role?: ShareRole };

const PENDING_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const resultLimit = 10;
const batchSize = 20;
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const principalId = ({ iss, sub }: Pick<DirectoryRow, 'iss' | 'sub'>) => userKeyFor(iss, sub);
const personError = (code = 'person_not_shareable') => Object.assign(new Error(code), { code });
const roleOf = (grant: Grant): ShareRole => grant.role === 'viewer' ? 'viewer' : 'commenter';

function isRow(row: unknown): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null;
}

function isPerson(row: unknown): row is DirectoryRow {
  return isRow(row) && typeof row.userRef === 'string' && pageIdPattern.test(row.userRef) &&
    typeof row.displayName === 'string' && typeof row.email === 'string' &&
    (row.email === '' || normalizeEmail(row.email) !== undefined) &&
    typeof row.iss === 'string' && typeof row.sub === 'string';
}

function isGrant(row: unknown): row is Grant {
  return isRow(row) && ('email' in row
    ? typeof row.email === 'string' && normalizeEmail(row.email) !== undefined && !('principalId' in row)
    : typeof row.principalId === 'string' && /^[a-f0-9]{64}$/.test(row.principalId) && row.grant === 'read');
}

const emailHint = ({ email }: DirectoryPerson) => email ? maskEmailHint(email) : '';
const publicIdentity = (person: DirectoryPerson) => JSON.stringify([fold(person.displayName), emailHint(person)]);


export function createPageAccess(store: SiteObjectStorePort, prefix: string, pageWrites: KeyMutex, now = Date.now,
  { readOnly = false } = {}): PageAccessPort & {
  readerRole(id: string, actor: SiteActor): Promise<ShareRole | undefined>;
  commentLabels(id: string, owner: string, principals: ReadonlySet<string>): Promise<Record<string, string>>;
} {
  const peoplePrefix = `${prefix}/directory/`;
  const personKey = (principal: string) => `${peoplePrefix}${principal}.json`;
  const grantsPrefix = (id: string) => `${pagePrefix(prefix, id)}/access/`;
  const grantKey = (id: string, grantId: string) => `${grantsPrefix(id)}${grantId}.json`;
  const pendingPrefix = (email: string) => `${prefix}/pending-access/${createHash('sha256').update(email).digest('hex')}/`;
  const pendingKey = (email: string, id: string, grantId: string) => `${pendingPrefix(email)}${id}/${grantId}`;
  const signIns = createKeyMutex();

  async function read<T>(key: string, valid: (row: unknown) => row is T): Promise<T | undefined> {
    const object = await store.get(key);
    if (!object) return;
    let row: unknown;
    try {
      row = JSON.parse(Buffer.from(object.bytes).toString('utf8'));
    } catch {
      return;
    }
    if (valid(row)) return row;
  }

  function put(key: string, row: object) {
    return store.put(key, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(row)) });
  }

  async function* entries<T>(dir: string, valid: (row: unknown) => row is T) {
    const keys = await store.list(dir);
    for (let start = 0; start < keys.length; start += batchSize) {
      const batch = keys.slice(start, start + batchSize);
      const rows = await Promise.all(batch.map((key) => read(key, valid)));
      for (const [i, row] of rows.entries()) {
        if (row) yield { id: batch[i].slice(dir.length, -'.json'.length), row };
      }
    }
  }

  async function findPeople(match: (person: DirectoryRow) => boolean, limit: number) {
    const matches: DirectoryRow[] = [];
    for await (const { row } of entries(peoplePrefix, isPerson)) {
      if (match(row)) matches.push(row);
      if (matches.length >= limit) break;
    }
    return matches;
  }

  function hasFreshVerification(person: DirectoryRow, time: number) {
    const verifiedAt = person.verifiedEmailAt;
    return typeof verifiedAt === 'number' && verifiedAt <= time && verifiedAt > time - PENDING_GRANT_TTL_MS;
  }

  function isExpired(grant: PendingGrant) {
    return typeof grant.expiresAt !== 'number' || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= now();
  }

  async function removePending(id: string, grantId: string, email: string) {
    await store.delete(pendingKey(email, id, grantId));
    await store.delete(grantKey(id, grantId));
  }

  // TEMPORARY (M2a): share the read-only bound-grant scan with comments authority.
  async function findReaderGrant(id: string, actor: Pick<SiteActor, 'iss' | 'sub'>) {
    const principal = principalId(actor);
    for await (const entry of entries(grantsPrefix(id), isGrant)) {
      if ('principalId' in entry.row && entry.row.principalId === principal && entry.row.grant === 'read') return entry;
    }
  }

  async function readerGrant(id: string, actor: Pick<SiteActor, 'iss' | 'sub'>) {
    return (await findReaderGrant(id, actor))?.id;
  }

  async function bindPending(person: DirectoryRow) {
    const { email } = person;
    const dir = pendingPrefix(email);
    const pointers = await store.list(dir);
    if (pointers.length === 0) return;
    const [duplicate] = await findPeople((row) => row.userRef !== person.userRef && normalizeEmail(row.email) === email, 1);
    for (const pointer of pointers) {
      const [id, grantId] = pointer.slice(dir.length).split('/');
      if (!pageIdPattern.test(id) || !pageIdPattern.test(grantId)) continue;
      await pageWrites.runSerialized(id, async () => {
        const key = grantKey(id, grantId);
        const grant = await read(key, isGrant);
        if (grant && 'email' in grant && grant.email === email) {
          if (isExpired(grant)) return removePending(id, grantId, email);
          if (duplicate || !hasFreshVerification(person, now())) return;
          const alreadyShared = await readerGrant(id, person);
          if (isExpired(grant)) return removePending(id, grantId, email);
          if (!hasFreshVerification(person, now())) return;
          const { createdAt, grantedBy, grantedVia } = grant;
          if (alreadyShared) await store.delete(key);
          else await put(key, { principalId: principalId(person), grant: 'read', role: roleOf(grant), createdAt, grantedBy, grantedVia });
        }
        await store.delete(pointer);
      });
    }
  }

  async function share(principal: string, grants: Grant[], key: string, audit: GrantAudit, role: ShareRole) {
    if (grants.some((row) => 'principalId' in row && row.principalId === principal)) return;
    await put(key, { principalId: principal, grant: 'read', role, ...audit });
  }

  return {
    readerGrant,
    // TEMPORARY (M2a): read the role from the same row as the reader grant.
    async readerRole(id, actor) {
      const grant = await findReaderGrant(id, actor);
      return grant && roleOf(grant.row);
    },
    // TEMPORARY (M2a): project display names for the owner and bound grantees only.
    async commentLabels(id, owner, principals) {
      const eligible = new Set(principals.has(owner) ? [owner] : []);
      for await (const { row } of entries(grantsPrefix(id), isGrant)) {
        if ('principalId' in row && principals.has(row.principalId)) eligible.add(row.principalId);
      }
      const labels: Record<string, string> = {};
      for (const principal of eligible) {
        const name = (await read(personKey(principal), isPerson))?.displayName.trim();
        if (name && !name.includes('@')) labels[principal] = name;
      }
      return labels;
    },
    async hasReaderGrant(id, grantId) {
      const grant = await read(grantKey(id, grantId), isGrant);
      return !!grant && 'principalId' in grant && grant.grant === 'read';
    },
    async recordSignIn(session) {
      const { iss, sub } = session;
      const principal = principalId(session);
      const email = (session.emailVerified && normalizeEmail(session.email)) || '';
      const name = session.name.trim();
      const displayName = name && !name.includes('@') && name !== sub ? name : 'Membre';
      await signIns.runSerialized(`principal:${principal}`, async () => {
        const key = personKey(principal);
        const existing = await read(key, isPerson);
        const person = { iss, sub, displayName, email, userRef: existing?.userRef ?? randomUUID() };
        if (!email) return put(key, person);
        await signIns.runSerialized(`email:${email}`, async () => {
          const verified = { ...person, verifiedEmailAt: now() };
          await put(key, verified);
          await bindPending(verified);
        });
      });
    },
    async lookupPeople(query) {
      const email = normalizeEmail(query);
      const name = fold(query.trim());
      if (!email && (name.length < 2 || name.length > 120 || name.includes('@'))) return [];
      const terms = name.split(/\s+/u);
      const candidates: DirectoryRow[] = [];
      const collisions = new Map<string, boolean>();
      for await (const { row } of entries(peoplePrefix, isPerson)) {
        const identity = publicIdentity(row);
        collisions.set(identity, collisions.has(identity));
        if (candidates.length >= resultLimit) continue;
        const words = fold(row.displayName).split(/\s+/u);
        if (email ? normalizeEmail(row.email) === email : terms.every((term) => words.some((word) => word.startsWith(term)))) {
          candidates.push(row);
        }
      }
      return candidates.map((person) => {
        const { userRef, displayName, email } = person;
        return collisions.get(publicIdentity(person))
          ? { userRef, displayName, emailHint: emailHint(person), requiresEmail: true }
          : { userRef, displayName, emailHint: emailHint(person) };
      });
    },
    async listAccess(id, ownerPrincipal) {
      return pageWrites.runSerialized(id, async () => {
        const access = [];
        for await (const { id: grantId, row } of entries(grantsPrefix(id), isGrant)) {
          if ('email' in row) {
            if (isExpired(row)) {
              if (!readOnly) await removePending(id, grantId, row.email);
              continue;
            }
            access.push({ grantId, displayName: '', emailHint: maskEmailHint(row.email), pending: true, role: roleOf(row) });
          } else if (row.principalId !== ownerPrincipal) {
            const person = await read(personKey(row.principalId), isPerson);
            access.push({ grantId, displayName: person?.displayName ?? 'Membre', emailHint: person ? emailHint(person) : '', pending: false, role: roleOf(row) });
          }
        }
        return access;
      });
    },
    async setAccess(id, change, actor, ownerPrincipal) {
      if ('revoke' in change || 'grantId' in change) {
        const grantId = 'revoke' in change ? change.revoke : change.grantId;
        const key = grantKey(id, grantId);
        const row = await read(key, isGrant);
        if (!row) return;
        if ('email' in row && ('revoke' in change || isExpired(row))) await removePending(id, grantId, row.email);
        else if ('revoke' in change) await store.delete(key);
        else if (!('principalId' in row) || row.principalId !== ownerPrincipal) await put(key, { ...row, role: change.role });
        return;
      }

      const role = change.role ?? 'commenter';
      const grants: Grant[] = [];
      for await (const { id: grantId, row } of entries(grantsPrefix(id), isGrant)) {
        if ('email' in row && isExpired(row)) await removePending(id, grantId, row.email);
        else grants.push(row);
      }
      const grantId = randomUUID();
      const key = grantKey(id, grantId);
      const grantedBy = principalId(actor);
      if ('userRef' in change) {
        const [person] = await findPeople((row) => row.userRef === change.userRef, 1);
        if (!person) throw personError();
        const identity = publicIdentity(person);
        const [collision] = await findPeople((row) => row.userRef !== person.userRef && publicIdentity(row) === identity, 1);
        if (collision) throw personError();
        const principal = principalId(person);
        if (principal !== ownerPrincipal) await share(principal, grants, key, { grantedBy, createdAt: now(), grantedVia: 'directory' }, role);
        return;
      }

      const email = normalizeEmail(change.email);
      if (!email) throw personError('invalid_email');
      if (grants.some((row) => 'email' in row && normalizeEmail(row.email) === email)) return;
      const pointer = pendingKey(email, id, grantId);
      // Index first: a concurrent verified login either finds this pointer under the page lock,
      // or its directory entry is already visible to this lookup. The grant is the authority.
      await put(pointer, {});
      const matches = await findPeople((row) => normalizeEmail(row.email) === email, 2);
      if (matches.length > 1) {
        await store.delete(pointer);
        throw personError('person_not_shareable');
      }
      const createdAt = now();
      const audit = { createdAt, grantedBy, grantedVia: 'email' } as const;
      const [person] = matches;
      if (person && (principalId(person) === ownerPrincipal || hasFreshVerification(person, createdAt))) {
        const principal = principalId(person);
        if (principal !== ownerPrincipal) await share(principal, grants, key, audit, role);
        await store.delete(pointer);
      } else {
        await put(key, { email, expiresAt: createdAt + PENDING_GRANT_TTL_MS, role, ...audit });
      }
    },
  };
}
