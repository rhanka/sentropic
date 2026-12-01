/**
 * Owner 01/12 split state: the Decisions/Tracking zone defaults to 30 % of the
 * pane height and stays resizable between 20 % (min) and 50 % (max), mirroring
 * the terminal pane since its inc5.3. The proportion is remembered per user in
 * localStorage with a safe fallback to the default whenever persistence is
 * unavailable (SSR, denied storage, foreign values).
 *
 * Pure module (no Svelte, no DOM): unit-tested in the node suite. The component
 * owns the pointer/keyboard wiring and exposes the value to its stylesheet as
 * the `--pane-split` custom property; the height formula and clamp live there.
 */
export const PANE_SPLIT_DEFAULT = 30;
export const PANE_SPLIT_MIN = 20;
export const PANE_SPLIT_MAX = 50;
export const PANE_SPLIT_STEP = 5;
export const PANE_SPLIT_STORAGE_KEY = 'sentropic.chat-ui.pane.split';

/** Minimal storage surface so tests can inject fakes; localStorage satisfies it. */
export type SplitStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** Clamp a proportion to the 20-50 band; non-finite input falls back to 30. */
export function clampSplit(value: number): number {
  if (!Number.isFinite(value)) return PANE_SPLIT_DEFAULT;
  return Math.min(PANE_SPLIT_MAX, Math.max(PANE_SPLIT_MIN, value));
}

function defaultStorage(): SplitStorage | null {
  try {
    const store = globalThis.localStorage;
    return store ?? null;
  } catch {
    return null;
  }
}

/** Remembered proportion, or 30 when storage is missing, foreign or unreadable. */
export function loadSplit(storage: SplitStorage | null = defaultStorage()): number {
  try {
    const raw = storage?.getItem(PANE_SPLIT_STORAGE_KEY);
    if (raw === null || raw === undefined || raw.trim() === '') return PANE_SPLIT_DEFAULT;
    const value = Number.parseFloat(raw);
    if (!Number.isFinite(value)) return PANE_SPLIT_DEFAULT;
    return clampSplit(value);
  } catch {
    return PANE_SPLIT_DEFAULT;
  }
}

/** Persist a proportion (clamped); never throws — persistence is best-effort. */
export function saveSplit(value: number, storage: SplitStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(PANE_SPLIT_STORAGE_KEY, String(clampSplit(value)));
  } catch {
    // Best-effort: a denied store must never break the pane.
  }
}

/**
 * Split fraction for a pointer at clientY over a pane starting at `top` with
 * the given `height`: the activity zone fills from the grab point down to the
 * pane bottom. Out-of-pane grabs clamp to the 20-50 band.
 */
export function splitFromPointer(clientY: number, top: number, height: number): number {
  if (!Number.isFinite(clientY) || !Number.isFinite(top) || !Number.isFinite(height) || height <= 0) {
    return PANE_SPLIT_DEFAULT;
  }
  return clampSplit(((top + height - clientY) / height) * 100);
}
