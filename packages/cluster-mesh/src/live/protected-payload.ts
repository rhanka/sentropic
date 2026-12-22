// Row 20 (L3a-L2) & Row 21 (L4b-S) — Protected private payload encryption seam,
// deterministic pre-persistence secret/path policy, sanitized diagnostic emitter,
// and disposable keyed fingerprints with strict no-plaintext fallback
// (SPEC_L3A §5.1; SPEC_LIVE §§8, 10; plan/09 L4b-S).
// Keys remain strictly outside SQLite via an injected ContentProtectionKeyPort.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { StorageDeniedError, StorageInvalidCommandError } from '../storage/errors.js';
import {
  createInMemoryPrivateKeyProvider,
  type SqlitePrivateKeyProvider,
} from '../storage/sqlite/generations.js';
import {
  LOCAL_SEAL_ALGORITHMS,
  type LocalSealAlgorithm,
  type LocalSnapshotMetadataReason,
  type SealedSnapshotPayloadDto,
} from './codecs.js';

/**
 * Contract wire seal algorithm tag from `@sentropic/engram-live@0.2.0-pre.1`
 * (`LOCAL_SEAL_ALGORITHMS = ['fake-seal/1']`). Underlying key custody uses
 * authenticated AES-256-GCM encryption outside SQLite.
 */
export const LIVE_SEAL_ALGORITHM: LocalSealAlgorithm = LOCAL_SEAL_ALGORITHMS[0];
const INTERNAL_CIPHER = 'aes-256-gcm' as const;

export type LiveSealedPayloadEnvelope = Extract<SealedSnapshotPayloadDto, { readonly state: 'sealed' }>;
export type LiveMetadataOnlyPayload = Extract<SealedSnapshotPayloadDto, { readonly state: 'metadata-only' }>;
export type LiveProtectedPayloadResult = SealedSnapshotPayloadDto;
export type { LocalSnapshotMetadataReason };

export interface ContentPolicyMatch {
  readonly excluded: boolean;
  readonly rule: string | null;
  readonly surface: 'path' | 'content' | 'term' | null;
}

export interface LiveStorageDiagnosticEvent {
  readonly event: string;
  readonly timestamp: string;
  readonly scopeKey: string;
  readonly cloneId?: string;
  readonly worktreeId?: string;
  readonly state?: string;
  readonly reason?: string;
  readonly rule?: string;
}

// Deterministic protected path patterns (independent of .gitignore, SPEC_LIVE §10).
const PROTECTED_PATH_RULES: readonly { readonly rule: string; readonly test: (normalizedPath: string, base: string) => boolean }[] = [
  { rule: 'path:dotenv', test: (_p, base) => base === '.env' || base.startsWith('.env.') },
  { rule: 'path:private-key-ext', test: (_p, base) => /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i.test(base) },
  { rule: 'path:ssh-private-key', test: (_p, base) => /^id_(rsa|dsa|ecdsa|ed25519)$/i.test(base) },
  { rule: 'path:credentials-file', test: (p, base) => base === '.netrc' || base === '.npmrc' || base === '.pypirc' || /(^|\/)\.aws\/credentials$/i.test(p) || /(^|\/)credentials(\.json)?$/i.test(p) },
  { rule: 'path:secret-file', test: (_p, base) => /\.secret$/i.test(base) || /^secrets?\./i.test(base) },
];

// Deterministic secret-content detectors (SPEC_LIVE §10, L4b-2).
const SECRET_TEXT_RULES: readonly { readonly rule: string; readonly regex: RegExp }[] = [
  { rule: 'secret:private-key-pem', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'secret:aws-access-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'secret:github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { rule: 'secret:api-sk-token', regex: /\bsk-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { rule: 'secret:slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { rule: 'secret:jwt-bearer', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    rule: 'secret:credential-assignment',
    regex: /\b(?:api_secret|secret_key|private_key|auth_token|access_token|client_secret|db_password|database_password)\s*[:=]\s*['"]?[A-Za-z0-9/+_.-]{12,}/i,
  },
];

export const isProtectedLocalPath = (
  rawPath: string,
): { readonly protected: boolean; readonly rule: string | null } => {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return Object.freeze({ protected: false, rule: null });
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const segments = normalized.split('/');
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  const lower = normalized.toLowerCase();
  for (const entry of PROTECTED_PATH_RULES) {
    if (entry.test(lower, base)) {
      return Object.freeze({ protected: true, rule: entry.rule });
    }
  }
  return Object.freeze({ protected: false, rule: null });
};

export const matchSecretRule = (text: string): string | null => {
  if (typeof text !== 'string' || text.length === 0) return null;
  for (const entry of SECRET_TEXT_RULES) {
    if (entry.regex.test(text)) return entry.rule;
  }
  return null;
};

export const containsSecretText = (text: string): boolean => matchSecretRule(text) !== null;

/** What replaces a masked passage. No secret rule matches it. */
export const SECRET_MASK = '[masked]';

export interface MaskedSecretText {
  readonly text: string;
  readonly masked: number;
  /** The text held a private key: its body cannot be masked by a rule on its header. */
  readonly privateKey: boolean;
}

/** Replace every match of every secret rule. Overlapping matches become one passage, so no part of a value stays. */
export const maskSecretText = (text: string): MaskedSecretText => {
  const spans: [number, number][] = [];
  let privateKey = false;
  for (const { rule, regex } of SECRET_TEXT_RULES) {
    for (const match of text.matchAll(new RegExp(regex.source, `${regex.flags}g`))) {
      const from = match.index ?? 0;
      spans.push([from, from + match[0].length]);
      if (rule === 'secret:private-key-pem') privateKey = true;
    }
  }
  if (spans.length === 0) return { text, masked: 0, privateKey: false };
  let [out, end, masked] = ['', 0, 0];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (masked === 0 || from >= end) {
      out += text.slice(end, from) + SECRET_MASK;
      masked += 1;
    }
    end = Math.max(end, to);
  }
  const rest = maskSecretText(out + text.slice(end)); // what is left must match no rule
  return { text: rest.text, masked: masked + rest.masked, privateKey };
};

export const evaluatePrePersistencePolicy = (input: {
  readonly path?: string;
  readonly previousPath?: string;
  readonly plaintext?: Uint8Array;
  readonly terms?: readonly string[];
}): ContentPolicyMatch => {
  for (const candidatePath of [input.path, input.previousPath]) {
    if (candidatePath !== undefined) {
      const pathCheck = isProtectedLocalPath(candidatePath);
      if (pathCheck.protected) {
        return Object.freeze({ excluded: true, rule: pathCheck.rule, surface: 'path' });
      }
      const pathSecret = matchSecretRule(candidatePath);
      if (pathSecret !== null) {
        return Object.freeze({ excluded: true, rule: pathSecret, surface: 'path' });
      }
    }
  }
  if (input.plaintext && input.plaintext.byteLength > 0) {
    const decoded = Buffer.from(
      input.plaintext.buffer,
      input.plaintext.byteOffset,
      input.plaintext.byteLength,
    ).toString('utf8');
    const rule = matchSecretRule(decoded);
    if (rule !== null) {
      return Object.freeze({ excluded: true, rule, surface: 'content' });
    }
  }
  if (input.terms) {
    for (const term of input.terms) {
      const rule = matchSecretRule(term);
      if (rule !== null) {
        return Object.freeze({ excluded: true, rule, surface: 'term' });
      }
    }
  }
  return Object.freeze({ excluded: false, rule: null, surface: null });
};

const safeTokenField = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  if (containsSecretText(value) || value.length > 160) return 'redacted';
  if (value.includes('/') || value.includes('\\') || isProtectedLocalPath(value).protected) return 'redacted';
  return value;
};

/** GL4-FIX1 F6: closed diagnostic vocabularies. Caller-supplied free text (for
 * example an unstable-capture reason carrying a protected path) must never
 * reach the log sink verbatim; only named codes pass, anything else is dropped. */
export const LIVE_DIAGNOSTIC_EVENTS: ReadonlySet<string> = Object.freeze(
  new Set([
    'sqlite-backup-created',
    'private-unregister-purged',
    'private-snapshot-unstable',
    'private-snapshot-policy-withheld',
    'private-snapshot-sealed',
    'private-snapshot-key-unavailable',
  ]),
);
export const LIVE_DIAGNOSTIC_STATES: ReadonlySet<string> = Object.freeze(
  new Set(['unstable', 'metadata-only', 'sealed', 'complete', 'pending', 'held', 'failed', 'current', 'unavailable']),
);
export const isLiveDiagnosticCode = (value: string | undefined): boolean =>
  value !== undefined &&
  value.length <= 64 &&
  /^[a-z][a-z0-9_-]*(:[a-z0-9][a-z0-9_-]*)*$/.test(value) &&
  !containsSecretText(value);

/** Allowlist-only diagnostic sanitizer: guarantees logs never contain plaintext,
 * keys, raw protected paths or secret tokens. */
export const sanitizeLiveDiagnostic = (event: LiveStorageDiagnosticEvent): LiveStorageDiagnosticEvent =>
  Object.freeze({
    event: LIVE_DIAGNOSTIC_EVENTS.has(event.event) ? event.event : 'unknown',
    timestamp: event.timestamp,
    scopeKey: safeTokenField(event.scopeKey) ?? 'redacted',
    ...(event.cloneId !== undefined ? { cloneId: safeTokenField(event.cloneId) } : {}),
    ...(event.worktreeId !== undefined ? { worktreeId: safeTokenField(event.worktreeId) } : {}),
    ...(event.state !== undefined && LIVE_DIAGNOSTIC_STATES.has(event.state) ? { state: event.state } : {}),
    ...(event.reason !== undefined && isLiveDiagnosticCode(event.reason) ? { reason: event.reason } : {}),
    ...(event.rule !== undefined && isLiveDiagnosticCode(event.rule) ? { rule: event.rule } : {}),
  });

export interface ContentProtectionKeyPort {
  isAvailable(): boolean;
  seal(targetKey: string, plaintext: Uint8Array): Promise<LiveSealedPayloadEnvelope | null>;
  open(envelope: LiveSealedPayloadEnvelope): Promise<Uint8Array>;
  openSync?(envelope: LiveSealedPayloadEnvelope): Uint8Array;
  revokeKeyRef(keyRef: string): Promise<void>;
  revokeTarget(targetKey: string): Promise<void>;
  disposableFingerprint(viewKey: string, data: Uint8Array): Promise<string | null>;
  revokeViewKey(viewKey: string): Promise<void>;
  /** Optional external disposable key provider seam for SQLite private generation E2/E3/metadata (Row 22 L4b-H). */
  readonly privateKeyProvider?: SqlitePrivateKeyProvider;
}

export interface InMemoryKeyProtectionPort extends ContentProtectionKeyPort {
  setAvailable(available: boolean): void;
  activeKeyCount(): number;
  readonly privateKeyProvider: SqlitePrivateKeyProvider;
}

/**
 * Host-side in-memory AES-256-GCM key custody implementation (keys stay outside SQLite).
 * Each seal mints a fresh keyRef (or rotates per target) so revoking a superseded keyRef
 * immediately revokes decryptability without affecting newer snapshots.
 */
export const createInMemoryKeyProtectionPort = (): InMemoryKeyProtectionPort => {
  let available = true;
  const keysByRef = new Map<string, Buffer>();
  const refsByTarget = new Map<string, Set<string>>();
  const viewHmacKeys = new Map<string, Buffer>();
  const privateKeyProvider = createInMemoryPrivateKeyProvider();

  const packAesGcm = (iv: Buffer, tag: Buffer, encrypted: Buffer): Uint8Array =>
    new Uint8Array(Buffer.concat([iv, tag, encrypted]));

  const unpackAesGcm = (packed: Uint8Array): { iv: Buffer; tag: Buffer; encrypted: Buffer } => {
    const buf = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
    if (buf.byteLength < 28) {
      throw new StorageInvalidCommandError('malformed sealed ciphertext envelope');
    }
    return {
      iv: buf.subarray(0, 12),
      tag: buf.subarray(12, 28),
      encrypted: buf.subarray(28),
    };
  };

  const openSyncImpl = (envelope: LiveSealedPayloadEnvelope): Uint8Array => {
    if (!available) {
      throw new StorageDeniedError('content protection key provider is unavailable');
    }
    if (envelope.algorithm !== LIVE_SEAL_ALGORITHM) {
      throw new StorageInvalidCommandError(`unsupported seal algorithm: ${envelope.algorithm}`);
    }
    const key = keysByRef.get(envelope.keyRef);
    if (!key) {
      throw new StorageDeniedError(`decryption denied: keyRef ${envelope.keyRef} is missing or revoked`);
    }
    let targetKey: string | null = null;
    for (const [candidate, refs] of refsByTarget.entries()) {
      if (refs.has(envelope.keyRef)) {
        targetKey = candidate;
        break;
      }
    }
    if (targetKey === null) {
      throw new StorageDeniedError(`decryption denied: target binding for ${envelope.keyRef} was revoked`);
    }
    const { iv, tag, encrypted } = unpackAesGcm(envelope.ciphertext);
    const decipher = createDecipheriv(INTERNAL_CIPHER, key, iv);
    decipher.setAAD(Buffer.from(targetKey, 'utf8'));
    decipher.setAuthTag(tag);
    try {
      const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      return new Uint8Array(plain);
    } catch {
      throw new StorageDeniedError('decryption failed: ciphertext authentication error');
    }
  };

  return {
    privateKeyProvider,
    setAvailable(next: boolean): void {
      available = next;
    },
    activeKeyCount(): number {
      return keysByRef.size;
    },
    isAvailable(): boolean {
      return available;
    },
    async seal(targetKey: string, plaintext: Uint8Array): Promise<LiveSealedPayloadEnvelope | null> {
      if (!available) return null;
      const key = randomBytes(32);
      const iv = randomBytes(12);
      const keyRef = `key:${randomUUID()}`;
      const cipher = createCipheriv(INTERNAL_CIPHER, key, iv);
      cipher.setAAD(Buffer.from(targetKey, 'utf8'));
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();

      keysByRef.set(keyRef, key);
      let set = refsByTarget.get(targetKey);
      if (!set) {
        set = new Set<string>();
        refsByTarget.set(targetKey, set);
      }
      set.add(keyRef);

      return Object.freeze({
        state: 'sealed',
        algorithm: LIVE_SEAL_ALGORITHM,
        keyRef,
        ciphertext: packAesGcm(iv, tag, encrypted),
      });
    },
    async open(envelope: LiveSealedPayloadEnvelope): Promise<Uint8Array> {
      return openSyncImpl(envelope);
    },
    openSync(envelope: LiveSealedPayloadEnvelope): Uint8Array {
      return openSyncImpl(envelope);
    },
    async revokeKeyRef(keyRef: string): Promise<void> {
      const existing = keysByRef.get(keyRef);
      if (existing) {
        existing.fill(0);
        keysByRef.delete(keyRef);
      }
      for (const [target, refs] of refsByTarget.entries()) {
        refs.delete(keyRef);
        if (refs.size === 0) refsByTarget.delete(target);
      }
    },
    async revokeTarget(targetKey: string): Promise<void> {
      const refs = refsByTarget.get(targetKey);
      if (!refs) return;
      for (const ref of refs) {
        const k = keysByRef.get(ref);
        if (k) {
          k.fill(0);
          keysByRef.delete(ref);
        }
      }
      refsByTarget.delete(targetKey);
    },
    async disposableFingerprint(viewKey: string, data: Uint8Array): Promise<string | null> {
      if (!available) return null;
      let key = viewHmacKeys.get(viewKey);
      if (!key) {
        key = randomBytes(32);
        viewHmacKeys.set(viewKey, key);
      }
      return createHmac('sha256', key).update(data).digest('hex');
    },
    async revokeViewKey(viewKey: string): Promise<void> {
      const existing = viewHmacKeys.get(viewKey);
      if (existing) {
        existing.fill(0);
        viewHmacKeys.delete(viewKey);
      }
    },
  };
};

export class LiveProtectedPayloadStore {
  constructor(private readonly keyPort?: ContentProtectionKeyPort) {}

  async sealForTarget(targetKey: string, plaintext: Uint8Array): Promise<LiveProtectedPayloadResult> {
    if (!this.keyPort || !this.keyPort.isAvailable()) {
      return Object.freeze({ state: 'metadata-only', reason: 'metadata:no-key' });
    }
    const sealed = await this.keyPort.seal(targetKey, plaintext);
    if (!sealed) {
      return Object.freeze({ state: 'metadata-only', reason: 'metadata:no-key' });
    }
    return sealed;
  }

  /** Applies pre-persistence secret/path exclusion BEFORE sealing. Excluded content
   * never reaches keyPort.seal() and returns metadata:policy-withheld. */
  async sealProtectedContent(
    targetKey: string,
    plaintext: Uint8Array,
    policyInput?: { readonly path?: string; readonly previousPath?: string; readonly terms?: readonly string[] },
  ): Promise<LiveProtectedPayloadResult & { readonly policyRule?: string | null }> {
    const check = evaluatePrePersistencePolicy({
      path: policyInput?.path,
      previousPath: policyInput?.previousPath,
      plaintext,
      terms: policyInput?.terms,
    });
    if (check.excluded) {
      return Object.freeze({
        state: 'metadata-only' as const,
        reason: 'metadata:policy-withheld' as const,
        policyRule: check.rule,
      });
    }
    return this.sealForTarget(targetKey, plaintext);
  }

  async openSealed(envelope: LiveSealedPayloadEnvelope): Promise<Uint8Array> {
    if (!this.keyPort || !this.keyPort.isAvailable()) {
      throw new StorageDeniedError('content protection key provider is unavailable');
    }
    return this.keyPort.open(envelope);
  }

  openSealedSync(envelope: LiveSealedPayloadEnvelope): Uint8Array | null {
    if (!this.keyPort || !this.keyPort.isAvailable() || !this.keyPort.openSync) {
      return null;
    }
    try {
      return this.keyPort.openSync(envelope);
    } catch {
      return null;
    }
  }

  async revokeKeyRef(keyRef: string): Promise<void> {
    if (this.keyPort) await this.keyPort.revokeKeyRef(keyRef);
  }

  async revokeTarget(targetKey: string): Promise<void> {
    if (this.keyPort) await this.keyPort.revokeTarget(targetKey);
  }

  async disposableFingerprint(viewKey: string, data: Uint8Array): Promise<string | null> {
    if (!this.keyPort) return null;
    return this.keyPort.disposableFingerprint(viewKey, data);
  }

  async revokeViewKey(viewKey: string): Promise<void> {
    if (this.keyPort) await this.keyPort.revokeViewKey(viewKey);
  }
}
