import { createHmac, randomBytes } from 'node:crypto';
import type { ClaudeFinal } from '#cluster-mesh/trunk';
import type { ChatAdmission, ChatView } from '../broker/broker.ts';

export type Disposition = 'pending' | 'applied' | 'refused' | 'uncertain';
export interface Receipt {
  disposition: Disposition;
  inputId?: string;
  approvalId?: string;
  reason?: string;
}
export interface Reply {
  status: ChatAdmission | 200 | 400 | 401;
  receipt?: Receipt | ClaudeFinal | { orderId: string; disposition: 'pending' };
  reason?: string;
}
export interface Reservation {
  readonly digest: string;
  readonly view: string;
  /** The terminal channel of the view: a view that resumes it keeps the receipts of its answers. */
  readonly lineage?: string;
  readonly owner?: string;
  readonly scope: string;
  readonly createdAt: number;
  claim?: Claim;
  completedAt?: number;
  reply?: Reply;
}

/** The request an answer is for, and its expiry as the workstation told it. */
export interface Request {
  readonly messageId: string;
  readonly displayId: string;
  readonly requestId: string;
  readonly until: number;
}

interface Claim {
  readonly request: string;
  readonly owner?: string;
  /** Hashed display → turn. Empty after retirement, when only the native ID is fenced. */
  readonly displays: Map<string, string>;
  dispatched?: boolean;
  /** Moves later each time a view sees the request told again as open. */
  until: number;
}

/** A request as a view sees it told: its request ID only when the workstation relays its choices. */
export interface Told {
  readonly messageId: string;
  readonly displayId: string;
  readonly requestId?: string;
  readonly expiresAt: number;
}

/** What one view learns of an offer that the other views of its session instance must follow. */
export type OfferChange =
  | { readonly kind: 'claimed'; readonly requestId: string }
  | { readonly kind: 'card'; readonly messageId: string; readonly displayId: string; readonly sequence: number }
  | { readonly kind: 'retired'; readonly messageId: string; readonly displayId?: string }
  | { readonly kind: 'revision'; readonly producer: string; readonly revision: number };

/** A live view of a session instance: it withdraws or restores its own handles. */
export interface Peer {
  readonly closed: boolean;
  hear(change: OfferChange): void;
  restore(now: number): void;
}

export interface CommandStore {
  reserve(view: ChatView, route: string, key: string, body: readonly unknown[], now: number, owner?: string): Reservation | Reply;
  /** One answer per request of a session instance, from all its views, until the request ends. */
  claim(row: Reservation, request: Request, now: number): 'won' | 'taken' | 'full';
  /** Whether a view holds the request, optionally only after an answer has reached dispatch. */
  claimed(view: ChatView, told: Told, now: number, dispatchedOnly?: boolean): boolean;
  owns(row: Reservation): boolean;
  /** Release the live slot and all displays, retaining the consumed native ID. */
  retire(view: ChatView, messageId: string, displayId?: string, requestIds?: readonly string[]): void;
  complete(row: Reservation, reply: Reply): Reply;
  /** Follow the offers of the other views of this session instance until the peer closes. */
  attach(view: ChatView, peer: Peer): void;
  /** Tell the other views of this session instance what this one saw. */
  tell(view: ChatView, change: OfferChange): void;
  /** A claim was released before dispatch: every view reconsiders the offers it suppressed. */
  restore(view: ChatView, now: number): void;
  receipts(view: ChatView, now: number): Receipt[];
}

export function refuse(status: Exclude<Reply['status'], 200 | 202>, reason: string): Reply {
  return { status, reason };
}

/** A site session holds at most this many replies at once: one viewer cannot fill the shared rows. */
const PER_OWNER = 64;
// Leave room for completed requests independently of the smaller live limit.
const HISTORY_FACTOR = 32;
const MAX_DISPLAYS = 64;

// Only hashes, opaque correlation IDs and outcomes survive the synchronous request.
// Fail closed at capacity rather than evicting an in-flight command or its fence.
export class VolatileCommands implements CommandStore {
  readonly #secret = randomBytes(32);
  readonly #rows = new Map<string, Reservation>();
  /** One entry per native request, including retired IDs until their last advertised expiry. */
  readonly #claims = new Map<string, Claim>();
  readonly #displays = new Map<string, Claim>();
  /** Scope → view → peer. Only live views: a closed one is pruned at the next change. */
  readonly #peers = new Map<string, Map<string, Peer>>();
  readonly #limit: number;

  constructor(limit = 2048) { this.#limit = limit; }

  #hash(fields: readonly unknown[]) {
    return createHmac('sha256', this.#secret).update(JSON.stringify(fields)).digest('base64url');
  }

  #scope(view: ChatView) {
    return this.#hash([view.tenantId, view.userId, view.meshId, view.nodeId, view.sid, view.generation, view.incarnation]);
  }

  #lineage(view: ChatView, scope: string) {
    return this.#hash([scope, view.connectionId, view.channelId, view.enrolmentRef, view.shareRevision]);
  }

  // A reply is kept two minutes for the same key. A claim is not: it stays until its request ends.
  #expire(now: number) {
    for (const [key, row] of this.#rows) {
      if (row.reply && row.reply.status !== 202 && now - (row.completedAt ?? row.createdAt) >= 120_000) this.#rows.delete(key);
    }
    for (const claim of this.#claims.values()) if (claim.until <= now) this.#drop(claim);
  }

  #retire(claim: Claim) {
    for (const display of claim.displays.keys()) this.#displays.delete(display);
    claim.displays.clear();
  }

  #drop(claim: Claim) {
    this.#retire(claim);
    if (this.#claims.get(claim.request) === claim) this.#claims.delete(claim.request);
  }

  reserve(view: ChatView, route: string, key: string, body: readonly unknown[], now: number, owner?: string): Reservation | Reply {
    this.#expire(now);
    const scope = this.#scope(view);
    const index = this.#hash([scope, route, key]);
    const digest = this.#hash(body);
    const previous = this.#rows.get(index);
    if (previous) {
      if (previous.digest !== digest || previous.view !== view.chatViewRef) return refuse(409, 'conflict');
      return previous.reply ?? refuse(409, 'in-progress');
    }
    if (this.#rows.size >= this.#limit) return refuse(503, 'capacity');
    const held = owner === undefined ? undefined : this.#hash([owner]);
    if (held && [...this.#rows.values()].filter(row => row.owner === held).length >= PER_OWNER) return refuse(503, 'capacity');
    const row = { scope, digest, view: view.chatViewRef,
      ...(route === 'sx.permission' ? { lineage: this.#lineage(view, scope) } : {}),
      ...(held ? { owner: held } : {}), createdAt: now };
    this.#rows.set(index, row);
    return row;
  }

  // Stable display identity survives a native request alias refresh or controller transfer.
  claim(row: Reservation, { messageId, displayId, requestId, until }: Request, now: number) {
    this.#expire(now);
    const display = this.#hash([row.scope, messageId, displayId]);
    const request = this.#hash([row.scope, requestId]);
    if (row.claim || this.#displays.has(display) || this.#claims.has(request)) return 'taken';
    let live = 0, owned = 0, ownedLive = 0;
    for (const held of this.#claims.values()) {
      if (held.displays.size) live++;
      if (row.owner && held.owner === row.owner) {
        owned++;
        if (held.displays.size) ownedLive++;
      }
    }
    if (live >= this.#limit || ownedLive >= PER_OWNER ||
        this.#claims.size >= this.#limit * HISTORY_FACTOR || owned >= PER_OWNER * HISTORY_FACTOR) return 'full';
    const displays = new Map([[display, this.#hash([row.scope, messageId])]]);
    const claim = { displays, request, until, owner: row.owner };
    this.#displays.set(display, claim);
    this.#claims.set(request, claim);
    row.claim = claim;
    // Every other view loses its handle at once: none can be tapped while this answer may leave.
    this.#broadcast(row.scope, row.view, { kind: 'claimed', requestId });
    return 'won';
  }

  owns(row: Reservation) {
    return !!row.claim?.displays.size && this.#claims.get(row.claim.request) === row.claim;
  }

  claimed(view: ChatView, { messageId, displayId, requestId, expiresAt }: Told, now: number, dispatchedOnly = false) {
    this.#expire(now);
    const scope = this.#scope(view);
    const display = this.#hash([scope, messageId, displayId]);
    const native = requestId === undefined ? undefined : this.#claims.get(this.#hash([scope, requestId]));
    const claim = native ?? this.#displays.get(display);
    if (claim) {
      if (Number.isSafeInteger(expiresAt) && expiresAt > claim.until) claim.until = expiresAt;
      // Cap alias metadata without ever giving up the native fence.
      if (claim.displays.size && claim.displays.size < MAX_DISPLAYS && !this.#displays.has(display)) {
        claim.displays.set(display, this.#hash([scope, messageId]));
        this.#displays.set(display, claim);
      }
    }
    return claim !== undefined && (!dispatchedOnly || claim.dispatched === true);
  }

  retire(view: ChatView, messageId: string, displayId?: string, requestIds: readonly string[] = []) {
    const scope = this.#scope(view);
    // The native IDs the view knew there: an alias past the display cap still releases its slot.
    for (const requestId of requestIds) {
      const claim = this.#claims.get(this.#hash([scope, requestId]));
      if (claim) this.#retire(claim);
    }
    const message = this.#hash([scope, messageId]);
    const display = displayId === undefined ? undefined : this.#hash([scope, messageId, displayId]);
    for (const claim of new Set(this.#displays.values())) {
      if (display ? claim.displays.has(display) : [...claim.displays.values()].includes(message)) this.#retire(claim);
    }
    // A resolution or turn end seen by one view ends the offer in all of them, before their own closure.
    this.#broadcast(scope, view.chatViewRef, { kind: 'retired', messageId, ...(displayId === undefined ? {} : { displayId }) });
  }

  #broadcast(scope: string, from: string | undefined, change: OfferChange) {
    this.#each(scope, from, peer => peer.hear(change));
  }

  #each(scope: string, from: string | undefined, act: (peer: Peer) => void) {
    const peers = this.#peers.get(scope);
    if (!peers) return;
    for (const [ref, peer] of peers) {
      if (peer.closed) peers.delete(ref);
      else if (ref !== from) act(peer);
    }
    if (!peers.size) this.#peers.delete(scope);
  }

  attach(view: ChatView, peer: Peer) {
    for (const [scope, peers] of this.#peers) {
      for (const [ref, held] of peers) if (held.closed) peers.delete(ref);
      if (!peers.size) this.#peers.delete(scope);
    }
    const scope = this.#scope(view);
    const peers = this.#peers.get(scope) ?? new Map<string, Peer>();
    peers.set(view.chatViewRef, peer);
    this.#peers.set(scope, peers);
  }

  tell(view: ChatView, change: OfferChange) {
    this.#broadcast(this.#scope(view), view.chatViewRef, change);
  }

  restore(view: ChatView, now: number) {
    this.#each(this.#scope(view), undefined, peer => peer.restore(now));
  }

  complete(row: Reservation, reply: Reply): Reply {
    if (row.claim) {
      if (reply.receipt) row.claim.dispatched = true;
      else {
        // Only a refusal proven to precede dispatch releases the request.
        this.#drop(row.claim);
        delete row.claim;
      }
    }
    row.reply = reply;
    return reply;
  }

  receipts(view: ChatView, now: number): Receipt[] {
    this.#expire(now);
    const lineage = this.#lineage(view, this.#scope(view));
    const receipts: Receipt[] = [];
    for (const row of this.#rows.values()) {
      const receipt = row.reply?.receipt;
      if ((row.view === view.chatViewRef || row.lineage === lineage) && receipt && !('orderId' in receipt)) receipts.push(receipt);
    }
    return receipts.slice(-64);
  }
}
