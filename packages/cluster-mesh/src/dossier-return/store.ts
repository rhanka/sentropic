import { randomBytes } from 'node:crypto';
import {
  DEFAULT_DOSSIER_RETURN_RETENTION_MS, type DossierReturnAuthContext, type DossierReturnCloseResult,
  type DossierReturnGetResult, type DossierReturnRegisterResult, type DossierReturnSqlRunner,
} from './contracts.js';
import { runRegisterMutation } from './store-register.js';
import { loadRegistration } from './store-rows.js';
import { releaseFingerprint, validateRegisterInput } from './validation.js';

export interface DossierReturnStoreOptions {
  readonly runner: DossierReturnSqlRunner;
  /** Configurable design default (NOT an owner decision): 14 days max retention. */
  readonly retentionMs?: number;
  readonly now?: () => Date;
  readonly id?: (kind: 'registration' | 'mailbox') => string;
  readonly onBindMailboxOwner?: (mailboxId: string, ownerPrincipalId: string) => Promise<void>;
  readonly onPurgeRegistration?: (registrationId: string) => Promise<{
    readonly ok: boolean; readonly purgedDeliveries?: number; readonly purgedMessages?: number;
  }>;
}

const defaultId = (kind: 'registration' | 'mailbox'): string =>
  `${kind === 'registration' ? 'drg' : 'dmb'}_${randomBytes(12).toString('base64url')}`;

const validContext = (ctx: unknown): ctx is DossierReturnAuthContext =>
  ctx !== null && typeof ctx === 'object'
  && typeof (ctx as DossierReturnAuthContext).principalId === 'string'
  && (ctx as DossierReturnAuthContext).principalId.trim().length > 0;

export class DossierReturnRegistrationStore {
  readonly retentionMs: number;
  private readonly now: () => Date;
  private readonly id: (kind: 'registration' | 'mailbox') => string;

  constructor(private readonly opts: DossierReturnStoreOptions) {
    const retentionMs = opts.retentionMs ?? DEFAULT_DOSSIER_RETURN_RETENTION_MS;
    if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) {
      throw new RangeError('Invalid dossier-return retentionMs');
    }
    this.retentionMs = retentionMs;
    this.now = opts.now ?? (() => new Date());
    this.id = opts.id ?? defaultId;
  }

  async register(input: { readonly context: DossierReturnAuthContext; readonly input: unknown }): Promise<DossierReturnRegisterResult> {
    if (!validContext(input.context)) return { ok: false, reason: 'forbidden' };
    const parsed = validateRegisterInput(input.input);
    if (!parsed) return { ok: false, reason: 'invalid_input' };
    const nowMs = this.now().getTime();
    if (!Number.isFinite(nowMs)) return { ok: false, reason: 'unavailable' };
    const result = await runRegisterMutation({
      runner: this.opts.runner, ownerPrincipalId: input.context.principalId, parsed,
      fingerprint: releaseFingerprint(parsed), nowIso: new Date(nowMs).toISOString(),
      closeAfter: new Date(nowMs + this.retentionMs).toISOString(), mintId: this.id,
    });
    if (result.ok && this.opts.onBindMailboxOwner) {
      await this.opts.onBindMailboxOwner(result.registration.mailboxId, input.context.principalId);
    }
    return result;
  }

  async get(input: { readonly context: DossierReturnAuthContext; readonly registrationId: string }): Promise<DossierReturnGetResult> {
    if (!validContext(input.context)) return { ok: false, reason: 'forbidden' };
    if (typeof input.registrationId !== 'string' || !input.registrationId.trim()) return { ok: false, reason: 'invalid_input' };
    const found = await this.opts.runner.run(true, (s) => loadRegistration(this.opts.runner, s, input.registrationId));
    if (!found) return { ok: false, reason: 'not_found' };
    return found.ownerPrincipalId === input.context.principalId ? { ok: true, registration: found } : { ok: false, reason: 'forbidden' };
  }

  async hasOpenRegistration(input: { readonly ownerPrincipalId: string; readonly relay: string }): Promise<boolean> {
    if (!input.ownerPrincipalId || !input.relay) return false;
    const r = this.opts.runner;
    const row = await r.run(true, async (s) => (await s.execute({
      text: `SELECT 1 AS ok FROM ${r.table('cm_dossier_registrations')} WHERE "owner_principal_id"=$1 AND "relay"=$2 AND "open"=1 LIMIT 1`,
      values: [input.ownerPrincipalId, input.relay],
    })).rows[0]);
    return row !== undefined;
  }

  async incrementOtherComments(registrationId: string): Promise<void> {
    const r = this.opts.runner;
    await r.run(false, async (s) => {
      await s.execute({
        text: `UPDATE ${r.table('cm_dossier_registrations')} SET "other_comments"="other_comments"+1 WHERE "registration_id"=$1`,
        values: [registrationId],
      });
    });
  }

  async closeRegistration(input: { readonly context: DossierReturnAuthContext; readonly registrationId: string }): Promise<DossierReturnCloseResult> {
    if (!validContext(input.context)) return { ok: false, reason: 'forbidden' };
    if (typeof input.registrationId !== 'string' || !input.registrationId.trim()) return { ok: false, reason: 'invalid_input' };
    const nowIso = this.now().toISOString();
    const r = this.opts.runner;
    const updated = await r.run(false, async (s) => {
      const row = (await s.execute({
        text: `SELECT "owner_principal_id","mailbox_id","open","closed_at" FROM ${r.table('cm_dossier_registrations')} WHERE "registration_id"=$1`,
        values: [input.registrationId],
      })).rows[0];
      if (!row) return { ok: false as const, reason: 'not_found' as const };
      if (String(row['owner_principal_id']) !== input.context.principalId) return { ok: false as const, reason: 'forbidden' as const };
      if (Number(row['open']) !== 1) {
        return { ok: true as const, outcome: 'already_closed' as const, mailboxId: String(row['mailbox_id']), closedAt: String(row['closed_at'] ?? nowIso) };
      }
      await s.execute({
        text: `UPDATE ${r.table('cm_dossier_registrations')} SET "open"=0,"closed_at"=$2,"updated_at"=$2 WHERE "registration_id"=$1`,
        values: [input.registrationId, nowIso],
      });
      return { ok: true as const, outcome: 'closed' as const, mailboxId: String(row['mailbox_id']), closedAt: nowIso };
    });
    if (!updated.ok) return updated;
    const purge = this.opts.onPurgeRegistration
      ? await this.opts.onPurgeRegistration(input.registrationId)
      : { ok: true, purgedDeliveries: 0, purgedMessages: 0 };
    if (!purge.ok) return { ok: false, reason: 'unavailable' };
    return {
      ok: true, outcome: updated.outcome, registrationId: input.registrationId,
      mailboxId: updated.mailboxId, closedAt: updated.closedAt,
      purgedDeliveries: purge.purgedDeliveries ?? 0, purgedMessages: purge.purgedMessages ?? 0,
    };
  }

  async close(): Promise<void> { await this.opts.runner.close(); }
}
