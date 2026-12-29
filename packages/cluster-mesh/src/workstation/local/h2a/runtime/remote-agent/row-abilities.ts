import type { Cli } from "../../../../conversation/adapters/contract.js";

export interface RowFacts {
  /** The session is in the share list, under the revision of its row. */
  readonly shared: boolean;
  /** False once the session is over. Undefined in a state that passes, such as a late list. */
  readonly running?: boolean;
  readonly tool?: Cli | null;
  /** The owner's agreement covers reading this conversation. */
  readonly agreed: boolean;
  /** The last proof found the agreed conversation. Undefined before the first proof. */
  readonly proven?: boolean;
  /** The Claude plugin is in this session, and the agreement covers answers. */
  readonly answers: boolean;
}

export interface RowAbilities {
  readonly canSend?: boolean;
  readonly canAnswer?: boolean;
  readonly canRead?: boolean;
}

/** Besides Claude, the tools that take one line from the chat. */
const ONE_LINE: ReadonlySet<Cli> = new Set<Cli>(["codex", "vibe", "muse"]);

/** What the page can offer on a row, whatever the turn. For display only: each action keeps its own checks. */
export function rowAbilities({ shared, running, tool, agreed, proven, answers }: RowFacts): RowAbilities {
  if (!shared || running === false || !agreed || !tool) return { canSend: false, canAnswer: false, canRead: false };
  // Not known yet, or not for the moment: absent.
  const canRead = running ? proven : undefined;
  const claude = tool === "claude";
  // A failed check of Claude can pass, so it gives no answer rather than a refusal.
  const canSend = !claude ? canRead === true && ONE_LINE.has(tool) : running && proven !== false ? true : undefined;
  return {
    ...(canSend === undefined ? {} : { canSend }),
    ...(canRead === undefined ? {} : { canAnswer: canRead && claude && answers, canRead })
  };
}
