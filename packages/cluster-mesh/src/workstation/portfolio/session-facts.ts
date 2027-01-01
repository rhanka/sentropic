/** The private facts of the live sessions, kept in memory and read beside the list: the list never waits for them. */
import { createHmac, randomBytes } from 'node:crypto';
import { findClaudeSession } from '../conversation/claude-session.js';
import { resolveLocalRepoPlacement } from '../local/h2a/runtime/onboarding-core.js';
import { PLACEMENT_MAX_ROWS, type SessionFacts } from './placement.js';
import type { PortfolioRecord } from './record.js';
import { readParents } from './register.js';
import { cachedGitBindings } from './seats-git.js';
import { readToolFolder } from './tool-process.js';
import { digestUlid } from './ulid.js';

/** One row of the list. The terminal host gives the name and the first process, never the h2a register. */
export interface LiveSession {
  readonly sid: string;
  readonly nativeId?: string;
  readonly pid?: number;
  readonly tool?: string | null;
  /** The conversation proven for the chat. For Claude, its own record is read here. */
  readonly conversationId?: string;
}

interface Live {
  readonly pid: number;
  readonly at: number;
  readonly folder?: string;
  readonly repository?: SessionFacts['repository'];
  readonly conversationId?: string;
}

export const FACTS_AGE_MS = 30_000;
const BATCH = 8;

/** Keep one instance for the life of the list. */
export class SessionFactsReader {
  private readonly key = randomBytes(32);
  private readonly bind = cachedGitBindings(resolveLocalRepoPlacement);
  private readonly live = new Map<string, Live>();
  private parents: ReadonlyMap<string, string> = new Map();
  private registerAt = -Infinity;
  private running = false;

  constructor(private readonly root: string, private readonly env: NodeJS.ProcessEnv,
    private readonly proc = '/proc', private readonly now = () => performance.now()) {}

  /**
   * One item per session, in the same order, from the last reading. It starts a new reading when one is due:
   * at once for a new session, else every 30 s. Nothing is read before the owner's yes or above 200 rows.
   */
  collect(record: PortfolioRecord | null, sessions: readonly LiveSession[]): SessionFacts[] {
    if (!record?.namesAllowedAt || sessions.length > PLACEMENT_MAX_ROWS) return sessions.map(({ sid }) => ({ sid }));
    if (!this.running && sessions.some(({ pid }) => pid !== undefined && pid > 1)) {
      this.running = true;
      void this.refresh(sessions).catch(() => {}).finally(() => { this.running = false; });
    }
    const sids = new Map(sessions.flatMap(({ sid, nativeId }) => nativeId ? [[nativeId, sid] as const] : []));
    return sessions.map(({ sid, nativeId, pid, conversationId: proven }) => {
      if (!nativeId) return { sid };
      const known = this.live.get(nativeId);
      const live = pid === undefined || known?.pid === pid ? known : undefined;
      const conversationId = live?.conversationId ?? proven;
      const parentSid = sids.get(this.parents.get(nativeId) ?? '');
      return { sid, ...(live?.folder ? { folder: live.folder } : {}), ...(live?.repository ? { repository: live.repository } : {}),
        ...(live && conversationId ? { conversationId } : {}), ...(parentSid ? { parentSid } : {}) };
    });
  }

  private async refresh(sessions: readonly LiveSession[]): Promise<void> {
    const names = new Set(sessions.map(item => item.nativeId));
    for (const name of this.live.keys()) if (!names.has(name)) this.live.delete(name);
    const now = this.now();
    if (now - this.registerAt >= FACTS_AGE_MS) {
      this.registerAt = now;
      this.parents = await readParents(this.root, this.env).catch(() => this.parents);
    }
    const due = sessions.flatMap(({ nativeId, pid, tool }) => {
      const known = nativeId ? this.live.get(nativeId) : undefined;
      const fresh = known?.pid === pid && known !== undefined && now - known.at < FACTS_AGE_MS;
      return nativeId && pid && pid > 1 && !fresh ? [{ nativeId, pid, tool }] : [];
    });
    const bindings = new Map<string, ReturnType<typeof this.bind>>();
    const bind = (folder: string) => {
      if (!bindings.has(folder)) bindings.set(folder, this.bind(folder, AbortSignal.timeout(2_000)).catch(() => undefined));
      return bindings.get(folder)!;
    };
    for (let i = 0; i < due.length; i += BATCH) {
      await Promise.all(due.slice(i, i + BATCH).map(async ({ nativeId, pid, tool }) => {
        const found = await this.look(bind, pid, tool);
        const known = this.live.get(nativeId);
        const facts = !found.folder && !found.conversationId && known?.pid === pid ? known : found;
        this.live.set(nativeId, { ...facts, pid, at: now });
      }));
    }
  }

  private async look(bind: (folder: string) => ReturnType<typeof this.bind>, pid: number, tool?: string | null): Promise<Omit<Live, 'pid' | 'at'>> {
    const claude = tool && tool !== 'claude' ? null
      : await findClaudeSession(pid, { env: this.env, proc: this.proc }).catch(() => null);
    const folder = claude ? claude.cwd : await readToolFolder(pid, this.proc);
    const found = { ...(folder ? { folder } : {}), ...(claude ? { conversationId: claude.sessionId } : {}) };
    const binding = folder ? await bind(folder) : undefined;
    if (!binding) return found;
    const id = digestUlid(createHmac('sha256', this.key).update(binding.gitCommonDir).digest());
    return { ...found, repository: { root: binding.repoMainRoot, id, linked: binding.isLinkedWorktree } };
  }
}
