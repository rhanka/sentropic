/** The comments are late when nothing has arrived for this long. */
export const COMMENTS_QUIET_MS = 4_500;
/** They are late in any case after this long: each new cursor is one more
 * answer, so a server that never ends its listing would hide a failure.
 * A listing of 32 threads takes 5 to 8 s; this leaves room for about 120. */
export const COMMENTS_LIMIT_MS = 30_000;

export interface CommentsWait {
  /** Wait for a context or a listing: each one has its whole time, also after a late one.
   * For each version the page starts one listing by itself, after its context; any other
   * needs an act of the reader, so no chain of them can hide a failure for ever. */
  begin(): void;
  /** An answer of the current reading arrived: wait again from now, up to the limit. */
  answered(): void;
  /** The reading ended or nobody expects it any more. */
  end(): void;
  /** Between `begin` and `end`, also once late. */
  running(): boolean;
}

export function createCommentsWait(onLate: () => void): CommentsWait {
  let state: 'idle' | 'waiting' | 'late' = 'idle';
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(quiet);
    clearTimeout(limit);
  };
  const late = () => {
    clear();
    state = 'late';
    onLate();
  };
  return {
    begin() {
      clear();
      state = 'waiting';
      quiet = setTimeout(late, COMMENTS_QUIET_MS);
      limit = setTimeout(late, COMMENTS_LIMIT_MS);
    },
    answered() {
      if (state !== 'waiting') return;
      clearTimeout(quiet);
      quiet = setTimeout(late, COMMENTS_QUIET_MS);
    },
    end() {
      clear();
      state = 'idle';
    },
    running: () => state !== 'idle',
  };
}
