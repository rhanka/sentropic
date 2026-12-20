import { createHmac, createSecretKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { pageIdPattern } from '../shell/svelte/host.ts';
import type { ReaderGrantScope, ReaderTicketIssuerPort } from './ports.ts';

export const readerCookieAge = 55;
export const noncePattern = /^[A-Za-z0-9_-]{43}$/;
const releasePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const redeemedTicketLimit = 10_000;

type Grant = { pageId: string; releaseId: string; accessGrantId: string | null; exp: number };
type Ticket = Grant & { nonce: string };

export interface ReaderGrantVerifier {
  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  redeem(ticket: string, pageId: string, nonce: string): ({ value: string } & Pick<Grant, 'releaseId' | 'accessGrantId'>) | null;
  verifyGrant(grant: string, pageId: string): Pick<Grant, 'releaseId' | 'accessGrantId'> | null;
}

export function createReaderGrant(bytes: Uint8Array, now = Date.now) {
  if (bytes.byteLength !== 32) throw new Error('READER_TICKET_HMAC_KEY must be 32 bytes');
  const key = createSecretKey(bytes);
  // Only this issuer shares the verifier's spent-ticket map.
  const ticketKey = createHmac('sha256', key).update(randomBytes(32)).digest();
  const redeemedTickets = new Map<string, number>();
  let nextExpiry = Infinity;

  function sign(kind: 'ticket' | 'grant', payload: string) {
    return createHmac('sha256', kind === 'ticket' ? ticketKey : key).update(`${kind}.${payload}`).digest('base64url');
  }

  function seal(kind: 'ticket' | 'grant', claims: Grant | Ticket) {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sign(kind, payload)}`;
  }

  function open<T extends Grant>(kind: 'ticket' | 'grant', value: string, pageId: string, at: number): T | null {
    if (value.length > 2048) return null;
    const parts = value.split('.');
    const [payload, tag] = parts;
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(payload) || !noncePattern.test(tag)) return null;
    if (!timingSafeEqual(Buffer.from(tag), Buffer.from(sign(kind, payload)))) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
      return claims?.pageId === pageId && typeof claims.releaseId === 'string' && releasePattern.test(claims.releaseId) &&
        (claims.accessGrantId === null || (typeof claims.accessGrantId === 'string' && pageIdPattern.test(claims.accessGrantId))) &&
        Number.isSafeInteger(claims.exp) && claims.exp > at ? claims : null;
    } catch {
      return null;
    }
  }

  const issuer: ReaderTicketIssuerPort = {
    async mint({ pageId, releaseId, nonce, accessGrantId }: ReaderGrantScope) {
      return seal('ticket', { pageId, releaseId, nonce, accessGrantId, exp: now() + 30_000 });
    },
  };

  const verifier: ReaderGrantVerifier = {
    redeem(value, pageId, nonce) {
      if (!noncePattern.test(nonce)) return null;
      const at = now();
      const ticket = open<Ticket>('ticket', value, pageId, at);
      if (!ticket || ticket.nonce !== nonce) return null;

      if (at >= nextExpiry) {
        nextExpiry = Infinity;
        for (const [redeemed, expires] of redeemedTickets) {
          if (expires <= at) redeemedTickets.delete(redeemed);
          else nextExpiry = Math.min(nextExpiry, expires);
        }
      }
      // A full set refuses new redemptions so live tickets stay single-use.
      if (redeemedTickets.has(value) || redeemedTickets.size >= redeemedTicketLimit) return null;
      redeemedTickets.set(value, ticket.exp);
      nextExpiry = Math.min(nextExpiry, ticket.exp);
      const { releaseId, accessGrantId } = ticket;
      // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
      return { value: seal('grant', { pageId, releaseId, accessGrantId, exp: at + readerCookieAge * 1000 }), releaseId, accessGrantId };
    },
    verifyGrant(value, pageId) {
      const grant = open<Grant>('grant', value, pageId, now());
      return grant && { releaseId: grant.releaseId, accessGrantId: grant.accessGrantId };
    },
  };
  return { issuer, verifier };
}
