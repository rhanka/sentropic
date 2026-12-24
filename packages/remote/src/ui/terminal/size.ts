/** The size of a terminal, in letters. */
export interface Grid { readonly cols: number; readonly rows: number }

/** The largest grid that a page draws. The site lets no page ask for a larger one either. */
export const LARGEST: Grid = { cols: 1_000, rows: 500 };

const fits = (value: unknown, most: number): value is number => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= most;

/** A size that comes from outside. Nothing when no page can draw it: a terminal that nobody sized can say 65,535 for both. */
export function gridOf(size: unknown): Grid | undefined {
  const { cols, rows } = (size ?? {}) as Readonly<Record<keyof Grid, unknown>>;
  return fits(cols, LARGEST.cols) && fits(rows, LARGEST.rows) ? { cols, rows } : undefined;
}
