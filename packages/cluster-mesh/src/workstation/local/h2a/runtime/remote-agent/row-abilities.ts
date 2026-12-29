import type { Cli } from "../../../../conversation/adapters/contract.js";

export interface RowFacts {
  /** The session is in the share list, under the revision of its row. */
  readonly shared: boolean;
  readonly running: boolean;
  readonly tool?: Cli | null;
  /** The owner's agreement covers reading this conversation. */
  readonly agreed: boolean;
  /** The last proof found the agreed conversation. Undefined before the first proof. */
  readonly proven?: boolean;
  /** The Claude plugin is in this session, and the agreement covers answers. */
  readonly answers: boolean;
}

export interface RowAbilities {
  readonly canSend: boolean;
  readonly canAnswer?: boolean;
  readonly canRead?: boolean;
}

/** What the page can offer on a row. For display only: each action keeps its own checks. */
export function rowAbilities({ shared, running, tool, agreed, proven, answers }: RowFacts): RowAbilities {
  const canSend = shared && running;
  const covered = canSend && agreed && !!tool;
  // Not known yet: the page learns it when it opens the conversation.
  if (covered && proven === undefined) return { canSend };
  const canRead = covered && proven === true;
  return { canSend, canAnswer: canRead && tool === "claude" && answers, canRead };
}
