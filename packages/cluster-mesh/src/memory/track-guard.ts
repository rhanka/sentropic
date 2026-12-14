// Row 21 (6A-S1c): the Point 6A write gate at the /memory access port.
// cluster-mesh never overwrites a Track-controlled record on collision (the
// incumbent bytes stay and the incoming payload is staged as a non-authoritative
// proposal), and concurrent offline Track template versions are refused and
// routed to Track instead of picking a winner. Domain-blind (T-M-C): protection
// is read from the persisted marker aggregate and the record key only, never
// from a closed list of Track domain types, and it is enforced for every record
// key family, not only keys that parse as metamodel keys.
//
// Authority scope note: the witness checked here is structural (an embedded
// sentropic.h2a MANDATE envelope carrying the track:control right and the exact
// predecessor digest). A structural witness alone never authorizes a
// Track-controlled transition: the gate additionally requires the caller's
// cryptographically verified mandate (the row-20 H2AMandateTrustRootPort
// verification) to carry the track:control right — caller-supplied mandate data
// alone is never sufficient. The same requirement is re-enforced at
// storage-commit time inside the kernel transaction (assertMemoryTrackOverwrite
// in engram-memory, wired through the neutral handle), so a forged
// caller-controlled flag alone never authorizes a Track-lineage overwrite.

export type Sha256Digest = `sha256:${string}`;

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;

export const isSha256Digest = (value: unknown): value is Sha256Digest =>
  typeof value === 'string' && SHA256_DIGEST_RE.test(value);

export interface OntologyTemplateEnvelopeRef {
  readonly lineage: string;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly templateDigestSha256: Sha256Digest;
  readonly parentTemplateDigestSha256?: Sha256Digest;
}

/** One stored key/value row, as the guard reads it. */
export interface GuardRecordRow {
  readonly bytes: { readonly format: string; readonly data: string };
  readonly contentHash: string;
}

export interface GuardAggregateRow {
  readonly version: number;
  readonly value: { readonly format: string; readonly data: string };
}

/** Read-only store view the guard needs; satisfied by the scoped memory store. */
export interface TrackGuardRecordStore {
  readRecord(key: string): Promise<GuardRecordRow | null>;
  readAggregate(key: string): Promise<GuardAggregateRow | null>;
}

export interface GuardedWriteRecord {
  readonly recordId: string;
  readonly key: string;
  readonly payloadBytesUtf8Jcs: string;
  readonly payloadDigestSha256: Sha256Digest;
  readonly trackControlled: boolean;
  readonly idempotencyKey: string;
}

/** One template registration in the batch: the ref plus the canonical storage
 * key of the ontology_template record that carries it, so head advances are
 * derived exclusively from records the transaction actually accepts. */
export interface TemplateRegistration {
  readonly ref: OntologyTemplateEnvelopeRef;
  readonly recordKey: string;
}

/** The cryptographically verified authority of the caller (from the row-20
 * mandate verifier); the gate consumes only the verified right, never the
 * caller-supplied envelope. */
export interface TrackGuardAuthority {
  readonly hasTrackControlRight: boolean;
}

export interface RefusedConcurrentTemplate {
  readonly templateRef: OntologyTemplateEnvelopeRef;
  /** Canonical storage key of the refused registration record (decisions are
   * bound to record keys, never to a ref-identity projection). */
  readonly recordKey: string;
  readonly incumbentDigestSha256: Sha256Digest;
  readonly reason: 'divergent_digest_for_same_version' | 'concurrent_offline_template_head';
  readonly resolutionAuthority: 'track';
}

/** One record's transactional decision, bound to its canonical storage key. */
export interface TrackRecordDecision {
  readonly key: string;
  readonly recordId: string;
  readonly commit: boolean;
  /** Incumbent content hash observed for the key (null when absent); re-checked inside the commit transaction. */
  readonly incumbentContentHash: string | null;
  /** Observed version of the persisted protection marker aggregate for the key. */
  readonly markerVersion: number;
  /** A persisted protection marker exists for the key (authoritative protection). */
  readonly markerPresent: boolean;
  /** The incumbent payload itself is protected (or unparseable: fail closed). */
  readonly incumbentProtected: boolean;
}

/** One durable template-head advance for an accepted registration. */
export interface TrackHeadUpdate {
  readonly key: string;
  readonly observedVersion: number;
  readonly templateVersion: string;
  readonly templateDigestSha256: Sha256Digest;
}

export interface TrackControlWriteGuardResult {
  readonly committedRecordIds: readonly string[];
  /** Point 6A: authoritative Track-controlled records left untouched on collision/conflict. */
  readonly preservedTrackControlledIds: readonly string[];
  /** Canonical storage identities of the staged proposals (never a colon join). */
  readonly stagedConflictProposalIds: readonly string[];
  /** Point 6A: concurrent offline template versions refused and routed to Track. */
  readonly refusedConcurrentTemplates: readonly RefusedConcurrentTemplate[];
  /** Per-record decisions keyed by canonical storage key, so batch filtering can never mix identities. */
  readonly recordDecisions: readonly TrackRecordDecision[];
  /** Durable template-head advances with the observed aggregate version (in-transaction CAS). */
  readonly templateHeadUpdates: readonly TrackHeadUpdate[];
}

/** Durable template-head aggregate key for one (lineage, templateId). */
export const templateHeadKey = (lineage: string, templateId: string): string =>
  JSON.stringify(['memory-ontology-template-head-v1', lineage, templateId]);

/** Durable protection-marker aggregate key for one record key. The marker is
 * persisted independently of the caller-controlled payload bytes, so an
 * envelope with trackControlled: true is protected even when its payload omits
 * the property. */
export const trackControlMarkerKey = (recordKey: string): string =>
  JSON.stringify(['memory-track-control-marker-v1', recordKey]);

/** Canonical storage identity of a staged conflict proposal (a JSON tuple,
 * never a colon join: record ids and idempotency keys may contain ':'). */
export const conflictProposalKey = (recordId: string, idempotencyKey: string): string =>
  JSON.stringify(['memory-record-v1', 'proposal', recordId, idempotencyKey]);

export interface TrackTemplateHead {
  readonly templateVersion: string;
  readonly templateDigestSha256: Sha256Digest;
}

/** Persisted protection metadata is malformed: protection cannot be
 * established, so callers fail closed (treat the record as protected). */
export class TrackGuardError extends Error {
  readonly code = 'track_guard_invalid_state' as const;
  constructor(message: string) {
    super(message);
    this.name = 'TrackGuardError';
  }
}

const parseJsonObject = (data: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
};

const parseTemplateHead = (data: string, lineage: string, templateId: string): TrackTemplateHead => {
  const value = parseJsonObject(data);
  if (value === null
    || typeof value['templateVersion'] !== 'string' || value['templateVersion'].length === 0
    || !isSha256Digest(value['templateDigestSha256'])) {
    throw new TrackGuardError(`malformed persisted template head for ${lineage}/${templateId}`);
  }
  return { templateVersion: value['templateVersion'], templateDigestSha256: value['templateDigestSha256'] };
};

/** Read the incumbent template head. Absent aggregate -> null; a malformed
 * persisted head throws TrackGuardError (fail closed, never treated as absent). */
export const readTrackTemplateHead = async (
  store: TrackGuardRecordStore,
  lineage: string,
  templateId: string,
): Promise<TrackTemplateHead | null> => {
  const row = await store.readAggregate(templateHeadKey(lineage, templateId));
  if (!row) return null;
  return parseTemplateHead(row.value.data, lineage, templateId);
};

/** Template version grammar (M1/N13): canonical decimal, no leading zeros, no
 * signs, within the safe integer range. Numerically equivalent spellings
 * ('01', '1.0', ' 1') are malformed and fail closed; comparison is numeric over
 * the canonical spellings only. */
const TEMPLATE_VERSION_RE = /^(0|[1-9][0-9]*)$/u;
export const parseTemplateVersion = (version: string): number | null => {
  if (!TEMPLATE_VERSION_RE.test(version)) return null;
  const numeric = Number(version);
  return Number.isSafeInteger(numeric) ? numeric : null;
};

/** Structural authority witness (Point 6A): the incoming payload must embed a
 * sentropic.h2a MANDATE envelope carrying the track:control right, a non-empty
 * signature list and the exact incumbent predecessor digest. This structure
 * alone is NOT sufficient: the caller must also present the cryptographically
 * verified mandate with the track:control right (see TrackGuardAuthority). */
export const hasTrackAuthorityWitness = (
  payload: Record<string, unknown>,
  incumbentContentHash: string,
): boolean => {
  if (payload['trackControlled'] !== true) return false;
  const control = payload['trackControl'];
  if (typeof control !== 'object' || control === null) return false;
  const controlRecord = control as Record<string, unknown>;
  if (controlRecord['expectedRevisionDigestSha256'] !== incumbentContentHash) return false;
  const mandate = controlRecord['mandate'];
  if (typeof mandate !== 'object' || mandate === null) return false;
  const mandateRecord = mandate as Record<string, unknown>;
  const body = mandateRecord['body'];
  const rights = typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)['rights']
    : undefined;
  return mandateRecord['protocol'] === 'sentropic.h2a'
    && mandateRecord['artifactKind'] === 'MANDATE'
    && Array.isArray(rights) && rights.includes('track:control')
    && Array.isArray(mandateRecord['signatures']) && mandateRecord['signatures'].length > 0;
};

/**
 * Point 6A guard over one write batch. Records are decided FIRST; template
 * heads advance only for registrations whose record the transaction accepts.
 * Every record is inspected through the persisted protection marker (any key
 * family) and the incumbent row: a Track-controlled incumbent colliding with an
 * incoming write is preserved byte-for-byte unless the incoming operation
 * carries BOTH the structural Track authority witness with an exact causal
 * predecessor match AND the cryptographically verified track:control right.
 * Competing template successors are detected BEFORE any simulated head
 * advance, so the batch never picks a first-candidate winner: same version with
 * divergent digests, or distinct successors claiming the same incumbent
 * predecessor, are ALL refused and routed to Track. Malformed or stale versions
 * and advances without a linear supersedes chain fail closed the same way.
 */
export const guardTrackControlledWrite = async (input: {
  readonly records: readonly GuardedWriteRecord[];
  readonly templates?: readonly TemplateRegistration[];
  readonly store: TrackGuardRecordStore;
  readonly authority?: TrackGuardAuthority | undefined;
}): Promise<TrackControlWriteGuardResult> => {
  const preserved: string[] = [];
  const staged: string[] = [];
  const decisions: TrackRecordDecision[] = [];

  // Records pass FIRST: template participation is derived from the records the
  // transaction accepts, so a refused registration can never advance a head and
  // a dependent advance whose predecessor was refused dies with it.
  for (const record of input.records) {
    const markerRow = await input.store.readAggregate(trackControlMarkerKey(record.key));
    const markerProtected = markerRow !== null; // present => protected; malformed => fail closed
    const incumbentRow = await input.store.readRecord(record.key);
    let payloadProtected = false;
    if (incumbentRow) {
      const incumbentPayload = parseJsonObject(incumbentRow.bytes.data);
      payloadProtected = incumbentPayload === null || incumbentPayload['trackControlled'] === true;
    }
    const incumbentContentHash = incumbentRow?.contentHash ?? null;
    let commit = false;
    if (!incumbentRow) {
      commit = true; // creation (absence is re-enforced by the in-transaction guard)
    } else if (!markerProtected && !payloadProtected) {
      commit = true; // unprotected incumbent
    } else if (incumbentRow.contentHash === record.payloadDigestSha256
      && incumbentRow.bytes.data === record.payloadBytesUtf8Jcs) {
      commit = true; // identical replay
    } else {
      const payload = parseJsonObject(record.payloadBytesUtf8Jcs);
      // The witness path requires the cryptographically verified track:control
      // right in addition to the structural witness (B6: fail closed).
      commit = record.trackControlled === true && payload !== null
        && hasTrackAuthorityWitness(payload, incumbentRow.contentHash)
        && input.authority?.hasTrackControlRight === true;
    }
    decisions.push({
      key: record.key,
      recordId: record.recordId,
      commit,
      incumbentContentHash,
      markerVersion: markerRow?.version ?? 0,
      markerPresent: markerProtected,
      incumbentProtected: payloadProtected,
    });
    if (!commit) {
      preserved.push(record.recordId);
      staged.push(conflictProposalKey(record.recordId, record.idempotencyKey));
    }
  }
  const decisionByKey = new Map(decisions.map((decision) => [decision.key, decision]));

  // Template pass: only registrations whose record the transaction accepts may
  // participate; the rest are already staged as proposals by the record pass.
  const participating = (input.templates ?? []).filter((registration) =>
    decisionByKey.get(registration.recordKey)?.commit === true);
  // Refusals are bound to the registration MEMBER (its canonical record key),
  // never to a ref-identity projection: later refusals cannot leak onto a
  // distinct registration that merely shares a version and digest.
  interface Member {
    readonly ref: OntologyTemplateEnvelopeRef;
    readonly recordKey: string;
  }
  const refusedMembers = new Map<Member, { incumbentDigestSha256: Sha256Digest; reason: RefusedConcurrentTemplate['reason'] }>();
  const refuse = (
    member: Member,
    incumbentDigestSha256: Sha256Digest,
    reason: RefusedConcurrentTemplate['reason'],
  ): void => {
    if (!refusedMembers.has(member)) refusedMembers.set(member, { incumbentDigestSha256, reason });
  };
  const isRefused = (member: Member): boolean => refusedMembers.has(member);

  // Group the participating registrations by head key; each head is read once.
  const members = new Map<string, Member[]>();
  const heads = new Map<string, { head: TrackTemplateHead | null; observedVersion: number }>();
  for (const registration of participating) {
    if (registration.ref.lineage !== 'track') continue;
    const key = templateHeadKey(registration.ref.lineage, registration.ref.templateId);
    if (!heads.has(key)) {
      const row = await input.store.readAggregate(key);
      const head = row === null ? null : parseTemplateHead(row.value.data, registration.ref.lineage, registration.ref.templateId);
      heads.set(key, { head, observedVersion: row?.version ?? 0 });
    }
    if (!members.has(key)) members.set(key, []);
    (members.get(key) as Member[]).push({ ref: registration.ref, recordKey: registration.recordKey });
  }

  const simHeads = new Map<string, TrackTemplateHead | null>();
  for (const [key, group] of members) {
    const persisted = heads.get(key)?.head ?? null;
    const incumbentDigest = persisted?.templateDigestSha256 ?? `sha256:${'0'.repeat(64)}` as Sha256Digest;
    simHeads.set(key, persisted);
    // Malformed incoming versions fail closed first (M1/N13), genesis included.
    for (const member of group) {
      if (parseTemplateVersion(member.ref.templateVersion) === null) {
        refuse(member, incumbentDigest, 'concurrent_offline_template_head');
      }
    }
    // A malformed PERSISTED head version fails closed for the whole group: no
    // successor is accepted against a head the guard cannot interpret (N13).
    if (persisted !== null && parseTemplateVersion(persisted.templateVersion) === null) {
      for (const member of group) refuse(member, incumbentDigest, 'concurrent_offline_template_head');
      continue;
    }
    const persistedNumeric = persisted === null ? null : parseTemplateVersion(persisted.templateVersion);

    // Logical lineage nodes keyed by (version, digest). Identical duplicates
    // are one node; the same identity carrying DISTINCT predecessor claims is
    // an inconsistent duplicate — every member refused, no winner.
    interface Node {
      readonly version: string;
      readonly numeric: number;
      readonly digest: Sha256Digest;
      readonly parent: Sha256Digest | undefined;
      readonly members: Member[];
      inconsistent: boolean;
    }
    const nodes = new Map<string, Node>();
    for (const member of group) {
      if (isRefused(member)) continue;
      const nodeKey = JSON.stringify([member.ref.templateVersion, member.ref.templateDigestSha256]);
      const existing = nodes.get(nodeKey);
      if (existing) {
        if (existing.parent !== member.ref.parentTemplateDigestSha256) existing.inconsistent = true;
        existing.members.push(member);
      } else {
        nodes.set(nodeKey, {
          version: member.ref.templateVersion,
          numeric: parseTemplateVersion(member.ref.templateVersion) as number,
          digest: member.ref.templateDigestSha256,
          parent: member.ref.parentTemplateDigestSha256,
          members: [member],
          inconsistent: false,
        });
      }
    }
    const eligible = [...nodes.values()].filter((node) => !node.inconsistent);
    const dead = new Set<Node>([...nodes.values()].filter((node) => node.inconsistent));
    const refuseNode = (node: Node, reason: RefusedConcurrentTemplate['reason']): void => {
      dead.add(node);
      for (const member of node.members) refuse(member, incumbentDigest, reason);
    };
    for (const node of dead) {
      for (const member of node.members) refuse(member, incumbentDigest, 'concurrent_offline_template_head');
    }

    // Competing sets are computed over the ORIGINAL eligible lineage, before
    // any candidate is removed, so an early conflict can never conceal a
    // later competing successor (B9): (b) distinct nodes claiming the same
    // predecessor — persisted head, intermediate node, or genesis — all refused.
    const byParent = new Map<string, Node[]>();
    for (const node of eligible) {
      const parentKey = node.parent ?? '';
      byParent.set(parentKey, [...(byParent.get(parentKey) ?? []), node]);
    }
    for (const siblings of byParent.values()) {
      if (siblings.length > 1) for (const node of siblings) refuseNode(node, 'concurrent_offline_template_head');
    }
    // (a) same version with divergent digests — all refused; a node at the
    // persisted version with a divergent digest likewise, and a stale node
    // below the persisted version fails closed.
    const byVersion = new Map<string, Node[]>();
    for (const node of eligible) {
      byVersion.set(node.version, [...(byVersion.get(node.version) ?? []), node]);
    }
    for (const sameVersion of byVersion.values()) {
      if (sameVersion.length > 1) {
        for (const node of sameVersion) refuseNode(node, 'divergent_digest_for_same_version');
      }
    }
    for (const node of eligible) {
      if (persisted === null || persistedNumeric === null) break;
      if (node.numeric === persistedNumeric && node.digest !== persisted.templateDigestSha256) {
        refuseNode(node, 'divergent_digest_for_same_version');
      } else if (node.numeric < persistedNumeric
        && !(node.version === persisted.templateVersion && node.digest === persisted.templateDigestSha256)) {
        refuseNode(node, 'concurrent_offline_template_head');
      }
    }

    // Chain validation in predecessor order (topological), never input order:
    // a node advances the head only when its claimed predecessor is the
    // persisted head, an accepted lineage node with a strictly smaller
    // version, or — with no persisted head — the single genesis node.
    // Children of refused or unknown predecessors, cycles and competing
    // genesis claims fail closed.
    const byDigest = new Map<Sha256Digest, Node[]>();
    for (const node of eligible) {
      byDigest.set(node.digest, [...(byDigest.get(node.digest) ?? []), node]);
    }
    const accepted = new Set<Node>();
    const pending = new Set<Node>(eligible.filter((node) => !dead.has(node)));
    let sim = persisted;
    const accept = (node: Node): void => {
      accepted.add(node);
      if (!(persisted !== null && node.version === persisted.templateVersion
        && node.digest === persisted.templateDigestSha256)) {
        sim = { templateVersion: node.version, templateDigestSha256: node.digest };
      }
    };
    let progress = true;
    while (progress && pending.size > 0) {
      progress = false;
      for (const node of [...pending]) {
        const isReplay = persisted !== null && node.version === persisted.templateVersion
          && node.digest === persisted.templateDigestSha256;
        if (isReplay) {
          accept(node); pending.delete(node); progress = true; continue;
        }
        if (node.parent === undefined) {
          if (persisted === null) accept(node);
          else refuseNode(node, 'concurrent_offline_template_head');
          pending.delete(node); progress = true; continue;
        }
        if (persisted !== null && node.parent === persisted.templateDigestSha256) {
          if (persistedNumeric !== null && node.numeric > persistedNumeric) accept(node);
          else refuseNode(node, 'concurrent_offline_template_head');
          pending.delete(node); progress = true; continue;
        }
        const parents = byDigest.get(node.parent) ?? [];
        if (parents.length !== 1) {
          refuseNode(node, 'concurrent_offline_template_head');
          pending.delete(node); progress = true; continue;
        }
        const parentNode = parents[0] as Node;
        if (dead.has(parentNode)) {
          refuseNode(node, 'concurrent_offline_template_head');
          pending.delete(node); progress = true; continue;
        }
        if (accepted.has(parentNode)) {
          if (node.numeric > parentNode.numeric) accept(node);
          else refuseNode(node, 'concurrent_offline_template_head');
          pending.delete(node); progress = true;
        }
      }
    }
    for (const node of pending) refuseNode(node, 'concurrent_offline_template_head');
    simHeads.set(key, sim);
  }
  const headUpdates: TrackHeadUpdate[] = [];
  for (const [key, sim] of simHeads) {
    const persisted = heads.get(key)?.head ?? null;
    if (sim && (!persisted || persisted.templateVersion !== sim.templateVersion
      || persisted.templateDigestSha256 !== sim.templateDigestSha256)) {
      headUpdates.push({
        key,
        observedVersion: heads.get(key)?.observedVersion ?? 0,
        templateVersion: sim.templateVersion,
        templateDigestSha256: sim.templateDigestSha256,
      });
    }
  }

  const refusedConcurrentTemplates: RefusedConcurrentTemplate[] = [...refusedMembers.entries()]
    .map(([member, refusal]) => ({
      templateRef: member.ref,
      recordKey: member.recordKey,
      incumbentDigestSha256: refusal.incumbentDigestSha256,
      reason: refusal.reason,
      resolutionAuthority: 'track' as const,
    }));

  // Final acceptance set (M2/A11): a registration refused in the template
  // pass loses its record too, even when the record pass provisionally
  // accepted it. Decisions, committed ids and staged proposals are all
  // derived from this one finalized set — a refused template can never
  // appear committed in any field.
  const refusedRecordKeys = new Set([...refusedMembers.keys()].map((member) => member.recordKey));
  const finalDecisions = decisions.map((decision, index) => {
    const record = input.records[index] as GuardedWriteRecord;
    return refusedRecordKeys.has(record.key) ? { ...decision, commit: false } : decision;
  });
  const finalCommitted = input.records
    .filter((record, index) => finalDecisions[index]?.commit === true)
    .map((record) => record.recordId);
  input.records.forEach((record, index) => {
    if (decisions[index]?.commit === true && finalDecisions[index]?.commit === false) {
      staged.push(conflictProposalKey(record.recordId, record.idempotencyKey));
    }
  });

  return Object.freeze({
    committedRecordIds: Object.freeze(finalCommitted),
    preservedTrackControlledIds: Object.freeze(preserved),
    stagedConflictProposalIds: Object.freeze(staged),
    refusedConcurrentTemplates: Object.freeze(refusedConcurrentTemplates),
    recordDecisions: Object.freeze(finalDecisions),
    templateHeadUpdates: Object.freeze(headUpdates),
  });
};
