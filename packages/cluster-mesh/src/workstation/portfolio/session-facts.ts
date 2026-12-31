/** The private facts of the live sessions, kept in memory and read beside the list: the list never waits for them. */
import { existsSync } from 'node:fs';
import { findClaudeSession } from '../conversation/claude-session.js';
import { durableWorkspaceIdAsync } from '../local/h2a/runtime/identity/workspace-id.js';
import { PLACEMENT_MAX_ROWS, type SessionFacts } from './placement.js';
import type { PortfolioRecord } from './record.js';
import { readParents } from './register.js';
import { readToolFolder } from './tool-process.js';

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
  readonly gitId?: string;
  readonly conversationId?: string;
}

export const FACTS_AGE_MS = 30_000;
const BATCH = 8;

/** Keep one instance for the life of the list. */
export class SessionFactsReader {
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
    if (!this.running) {
      this.running = true;
      void this.refresh(record, sessions).catch(() => {}).finally(() => { this.running = false; });
    }
    const sids = new Map(sessions.flatMap(({ sid, nativeId }) => nativeId ? [[nativeId, sid] as const] : []));
    return sessions.map(({ sid, nativeId, pid, conversationId: proven }) => {
      if (!nativeId) return { sid };
      const known = this.live.get(nativeId);
      const live = known?.pid === pid ? known : undefined;
      const conversationId = live?.conversationId ?? proven;
      const parentSid = sids.get(this.parents.get(nativeId) ?? '');
      return { sid, ...(live?.folder ? { folder: live.folder } : {}), ...(live?.gitId ? { gitId: live.gitId } : {}),
        ...(live && conversationId ? { conversationId } : {}), ...(parentSid ? { parentSid } : {}) };
    });
  }

  private async refresh(record: PortfolioRecord, sessions: readonly LiveSession[]): Promise<void> {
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
    for (let i = 0; i < due.length; i += BATCH) {
      await Promise.all(due.slice(i, i + BATCH).map(async ({ nativeId, pid, tool }) => {
        this.live.set(nativeId, { pid, at: now, ...await this.look(record, pid, tool) });
      }));
    }
  }

  private async look(record: PortfolioRecord, pid: number, tool?: string | null): Promise<Omit<Live, 'pid' | 'at'>> {
    const claude = tool && tool !== 'claude' ? null
      : await findClaudeSession(pid, { env: this.env, proc: this.proc }).catch(() => null);
    const folder = claude ? claude.cwd : await readToolFolder(pid, this.proc);
    const found = { ...(folder ? { folder } : {}), ...(claude ? { conversationId: claude.sessionId } : {}) };
    // Git decides only for a folder that was renamed: no repository encloses it, and a recorded folder is gone.
    if (!folder || record.workspaces.some(item => folder === item.folder || folder.startsWith(`${item.folder}/`))) return found;
    const gone = record.workspaces.filter(item => item.gitId && !existsSync(item.folder));
    const gitId = gone.length > 0 ? await durableWorkspaceIdAsync(folder, { timeoutMs: 2_000 }).catch(() => undefined) : undefined;
    return gitId && gone.some(item => item.gitId === gitId) ? { ...found, gitId } : found;
  }
}
