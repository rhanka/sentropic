/** The comments are late when nothing has arrived for this long. */
export const COMMENTS_QUIET_MS = 4_500;
/** They are late in any case after this long: each new cursor is one more
 * answer, so a server that never ends its listing would hide a failure.
 * A listing of 32 threads takes 5 to 8 s; this leaves room for about 120. */
export const COMMENTS_LIMIT_MS = 30_000;

export interface CommentsWait {
  /** Wait for a context or a listing. A wait already running keeps its times. */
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
      if (state !== 'idle') return;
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
