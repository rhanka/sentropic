import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, readSync, writeSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import {
  SESSION_FILE_MAX_BYTES, SESSION_FILE_MAX_COUNT, SESSION_FILE_PIECE_BYTES, SESSION_IMAGE_MAX_BYTES,
  type SessionFilePiece, type SessionFileRefusal, type SessionFileReply, type SessionFileStart, type SessionFileType,
} from '../../../../../trunk/session-files.js';
import type { Cli } from '../../../../conversation/adapters/contract.js';
import { screened } from '../../../../conversation/masking.js';
import { attachmentLine, sessionAttachmentTypes } from '../../../../conversation/session-file-text.js';
import { AttachmentDirectory } from './file-directory.js';
import { cleanAttachmentName, identifyAttachment } from './file-types.js';

const MAX_STORED_BYTES = 50 * 1024 * 1024;
const IDLE_UPLOAD_MS = 30_000;
const UNSENT_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
const TYPED_MS = 24 * HOUR_MS;
export const attachmentShare = (revision: string) => createHash('sha256').update(revision).digest('hex').slice(0, 16);

export type FileBinding = {
  sid: string; shareRevision: string; generation: string; incarnation: string; epoch: number;
};
const bindingKey = (b: FileBinding) => JSON.stringify([b.sid, b.shareRevision, b.generation, b.incarnation, b.epoch]);
type Upload = {
  key: string; binding: FileBinding; upload: string; id: string; share: string; size: number; expires: number;
};
type Pending = Upload & { fd: number; first: SessionFileStart; next: number; of: number; bytes: number };
type Receipt = { digest: string; submitted: boolean };
type Kept = Upload & { name: string; stat: Stats; type: SessionFileType; sha256: string; receipt?: Receipt };
export type AttachedMessage = {
  line: string;
  receipt: Receipt;
  alreadyWritten: boolean;
  valid(): boolean;
  reserve(): boolean;
  rollback(): void;
};
type Options = {
  liveShares(): ReadonlyMap<string, string> | null;
  shareAt?(sid: string, generation: string, incarnation: string): string | undefined;
  now?: () => number;
  hasSpace?: () => boolean;
};

export class SessionFileStore {
  readonly #pending = new Map<symbol, Pending>();
  readonly #kept = new Map<string, Kept>();
  readonly #times = new Map<string, number[]>();
  readonly #now: () => number;
  readonly #hasSpace: () => boolean;
  readonly #timer: NodeJS.Timeout;

  constructor(private readonly directory: AttachmentDirectory, private readonly options: Options) {
    this.#now = options.now ?? Date.now;
    this.#hasSpace = options.hasSpace ?? (() => directory.free());
    this.clean();
    this.#timer = setInterval(() => this.clean(), 1000);
    this.#timer.unref();
  }

  ready(shareRevision: string): boolean {
    try { this.directory.ready(attachmentShare(shareRevision)); return true; }
    catch { return false; }
  }

  grant(channel: symbol, upload: string): SessionFileStart | undefined {
    const pending = this.#pending.get(channel);
    if (pending?.upload === upload) return pending.first;
  }

  drop(channel: symbol, upload?: string): void {
    const pending = this.#pending.get(channel);
    if (!pending || (upload !== undefined && upload !== pending.upload)) return;
    this.#pending.delete(channel);
    closeSync(pending.fd);
    this.#remove(pending);
  }

  clean(): void {
    try { this.#sweep(this.#now()); } catch { /* No admission while storage or shares cannot be checked. */ }
  }

  close(): void {
    clearInterval(this.#timer);
    for (const channel of this.#pending.keys()) this.drop(channel);
    this.clean();
  }

  withdraw(sid: string, keep?: string, generation?: string, incarnation?: string): void {
    const matches = ({ binding }: Upload) => binding.sid === sid && binding.shareRevision !== keep &&
      (generation === undefined || generation === binding.generation) &&
      (incarnation === undefined || incarnation === binding.incarnation);
    const shares = new Set<string>();
    if (generation !== undefined && incarnation !== undefined) {
      const revision = this.options.shareAt?.(sid, generation, incarnation);
      if (revision && revision !== keep) shares.add(attachmentShare(revision));
    }
    for (const [channel, item] of this.#pending) {
      if (matches(item)) { shares.add(item.share); this.drop(channel); }
    }
    for (const item of this.#kept.values()) {
      if (matches(item)) { shares.add(item.share); this.#remove(item); }
    }
    for (const share of shares) {
      try { this.directory.remove(share); } catch { /* The next sweep checks it again. */ }
    }
    this.clean();
  }

  message(binding: FileBinding, ids: readonly string[], text: string, tool?: Cli | null):
      AttachedMessage | { reason: SessionFileRefusal | 'text-not-plain' } {
    const types = sessionAttachmentTypes(tool);
    if (!tool || !types) return { reason: 'file-type' };
    if (ids.length < 1 || ids.length > SESSION_FILE_MAX_COUNT || new Set(ids).size !== ids.length) return { reason: 'file-many' };
    const key = bindingKey(binding);
    const files: Kept[] = [];
    for (const id of ids) {
      const file = this.#kept.get(id);
      if (!file || file.key !== key) return { reason: 'file-gone' };
      if (!types.includes(file.type)) return { reason: 'file-type' };
      files.push(file);
    }
    const rendered = attachmentLine(text, files.map(file => join(this.directory.root, file.share, file.id, file.name)), tool);
    if ('reason' in rendered) return rendered;
    const digest = createHash('sha256').update(rendered.line).digest('hex');
    const previous = files[0]?.receipt;
    if (files.some(file => file.receipt !== previous) || (previous && previous.digest !== digest)) return { reason: 'file-gone' };
    const receipt = previous ?? { digest, submitted: false };
    const check = (file: Kept, expires?: number) => this.directory.check(file.share, file.id, file.name, file.stat, expires);
    const valid = () => {
      try {
        const now = this.#now();
        if (this.options.liveShares()?.get(binding.sid) !== binding.shareRevision ||
            files.some(file => this.#kept.get(file.id) !== file || file.expires <= now ||
              (file.receipt !== undefined && file.receipt !== receipt))) return false;
        for (const file of files) check(file);
        return true;
      } catch { return false; }
    };
    if (!valid()) return { reason: 'file-gone' };
    const priorExpiries = files.map(file => file.expires);
    const rollback = () => {
      if (previous) return;
      for (const [i, file] of files.entries()) {
        file.receipt = undefined;
        file.expires = priorExpiries[i]!;
        try { check(file, file.expires); } catch { /* A replaced file cannot be resolved again. */ }
      }
    };
    return {
      line: rendered.line, receipt, alreadyWritten: previous !== undefined, valid, rollback,
      reserve: () => {
        if (!valid()) return false;
        if (!previous) {
          try {
            const expires = this.#now() + TYPED_MS;
            for (const file of files) check(file, expires);
            for (const file of files) { file.receipt = receipt; file.expires = expires; }
          } catch { rollback(); return false; }
        }
        return true;
      }
    };
  }

  #remove({ share, id }: Upload): void {
    this.#kept.delete(id);
    try { this.directory.remove(share, id); } catch { /* Rechecked at the next sweep. */ }
  }

  #sweep(now: number): number {
    const shares = this.options.liveShares();
    if (!shares) throw new Error('attachment shares unavailable');
    for (const [channel, item] of this.#pending) {
      if (item.expires <= now || shares.get(item.binding.sid) !== item.binding.shareRevision) this.drop(channel);
    }
    for (const item of this.#kept.values()) {
      if (item.expires <= now || shares.get(item.binding.sid) !== item.binding.shareRevision) this.#remove(item);
    }
    for (const [sid, times] of this.#times) {
      const recent = times.filter(time => time > now - HOUR_MS);
      if (recent.length) this.#times.set(sid, recent);
      else this.#times.delete(sid);
    }
    const pending = [...this.#pending.values()];
    const retained = this.directory.retained(new Set([...shares.values()].map(attachmentShare)), now,
      new Set(pending.map(item => item.id)));
    return pending.reduce((size, item) => size + item.size, retained);
  }

  piece(channel: symbol, binding: FileBinding, piece: SessionFilePiece, types: readonly SessionFileType[]): SessionFileReply[] {
    const { upload } = piece;
    const refuse = (reason: SessionFileRefusal): SessionFileReply[] => {
      this.drop(channel, upload);
      return [{ kind: 'refused', upload, reason }];
    };
    const now = this.#now();
    const key = bindingKey(binding);
    let pending = this.#pending.get(channel);
    try {
      if (piece.n === 0 && 'size' in piece) {
        const total = this.#sweep(now);
        if (this.options.liveShares()?.get(binding.sid) !== binding.shareRevision) return refuse('excluded');
        const prior = [...this.#kept.values()].find(item => item.key === key && item.upload === upload);
        if (prior) {
          try {
            this.directory.check(prior.share, prior.id, prior.name, prior.stat);
            return prior.size === piece.size && prior.sha256 === piece.sha256.toLowerCase()
              ? [{ kind: 'kept', upload, file: prior.id, name: prior.name }] : refuse('file-cut');
          } catch { this.#remove(prior); }
        }
        if (piece.size > SESSION_FILE_MAX_BYTES) return refuse('file-large');
        if (piece.of !== Math.max(1, Math.ceil(piece.size / SESSION_FILE_PIECE_BYTES))) return refuse('file-cut');
        if ([...this.#pending.values()].some(item => item.binding.sid === binding.sid)) return refuse('file-cut');
        if (total + piece.size > MAX_STORED_BYTES || (this.#times.get(binding.sid)?.length ?? 0) >= 30 ||
            !this.#hasSpace()) return refuse('file-full');
        const id = randomBytes(16).toString('base64url');
        const share = attachmentShare(binding.shareRevision);
        const fd = this.directory.create(share, id);
        pending = { key, binding, upload, id, share, fd, first: piece, next: 0, bytes: 0,
          size: piece.size, of: piece.of, expires: now + IDLE_UPLOAD_MS };
        this.#pending.set(channel, pending);
      }
      if (!pending || key !== pending.key || pending.upload !== upload || pending.expires <= now ||
          piece.n !== pending.next || piece.of !== pending.of) return refuse('file-cut');
      const data = Buffer.from(piece.dataB64, 'base64');
      const bytes = Math.min(SESSION_FILE_PIECE_BYTES, pending.size - pending.bytes);
      if (data.length !== bytes || data.toString('base64') !== piece.dataB64 ||
          writeSync(pending.fd, data, 0, data.length, pending.bytes) !== data.length) return refuse('file-cut');
      pending.bytes += data.length;
      pending.expires = now + IDLE_UPLOAD_MS;
      const got = { kind: 'got', upload, next: ++pending.next } as const;
      if (pending.next < pending.of) return [got];
      if (!this.#hasSpace()) return refuse('file-full');
      const written = fstatSync(pending.fd);
      if (written.size !== pending.size) return refuse('file-cut');
      const content = Buffer.allocUnsafe(pending.size);
      if (readSync(pending.fd, content, 0, content.length, 0) !== content.length) return refuse('file-cut');
      const sha256 = createHash('sha256').update(content).digest('hex');
      if (sha256 !== pending.first.sha256.toLowerCase()) return refuse('file-cut');
      const format = identifyAttachment(content, pending.first.name);
      if (!format || !types.includes(format.type)) return refuse('file-type');
      if (format.type === 'image' && content.length > SESSION_IMAGE_MAX_BYTES) return refuse('file-large');
      const cleaned = cleanAttachmentName(pending.first.name, format.extension);
      const name = screened(cleaned) === cleaned ? cleaned : 'file.' + format.extension;
      const expires = now + UNSENT_MS;
      const stat = this.directory.keep(pending.share, pending.id, name, written, expires);
      const { id, share, size } = pending;
      this.#kept.set(id, { key, binding, upload, id, share, size, name, stat, sha256, type: format.type, expires });
      this.#pending.delete(channel);
      closeSync(pending.fd);
      this.#times.set(binding.sid, [...(this.#times.get(binding.sid) ?? []), now]);
      return [got, { kind: 'kept', upload, file: pending.id, name }];
    } catch { return refuse('file-full'); }
  }
}
