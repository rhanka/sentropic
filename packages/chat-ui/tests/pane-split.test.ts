import { describe, expect, it } from 'vitest';
import {
  PANE_SPLIT_DEFAULT,
  PANE_SPLIT_MAX,
  PANE_SPLIT_MIN,
  PANE_SPLIT_STEP,
  PANE_SPLIT_STORAGE_KEY,
  clampSplit,
  loadSplit,
  saveSplit,
  splitFromPointer,
  type SplitStorage,
} from '../src/pane/split.js';

function mem(initial: Record<string, string> = {}, throws = false): SplitStorage & { dump: () => Record<string, string> } {
  const store = { ...initial };
  return {
    dump: () => ({ ...store }),
    getItem: (key: string): string | null => {
      if (throws) throw new Error('storage denied');
      return store[key] ?? null;
    },
    setItem: (key: string, value: string): void => {
      if (throws) throw new Error('storage denied');
      store[key] = value;
    },
  };
}

describe('pane split — owner 30 % rule', () => {
  it('defaults to 30 % between a 20 % floor and a 50 % ceiling', () => {
    expect(PANE_SPLIT_DEFAULT).toBe(30);
    expect(PANE_SPLIT_MIN).toBe(20);
    expect(PANE_SPLIT_MAX).toBe(50);
    expect(PANE_SPLIT_STEP).toBe(5);
    expect(typeof PANE_SPLIT_STORAGE_KEY).toBe('string');
  });
  it('clamps out-of-range proportions to 20 and 50', () => {
    expect(clampSplit(30)).toBe(30);
    expect(clampSplit(20)).toBe(20);
    expect(clampSplit(50)).toBe(50);
    expect(clampSplit(10)).toBe(20);
    expect(clampSplit(0)).toBe(20);
    expect(clampSplit(-40)).toBe(20);
    expect(clampSplit(60)).toBe(50);
    expect(clampSplit(100)).toBe(50);
  });
  it('derives the split from pointer height with terminal-pane geometry', () => {
    // Pane 400 px tall starting at top 0: grabbing 280 px from the top leaves 30 %.
    expect(splitFromPointer(280, 0, 400)).toBe(30);
    expect(splitFromPointer(240, 0, 400)).toBe(40);
    expect(splitFromPointer(200, 0, 400)).toBe(50);
    expect(splitFromPointer(320, 0, 400)).toBe(20);
    // Out-of-pane grabs clamp instead of escaping the 20-50 band.
    expect(splitFromPointer(400, 0, 400)).toBe(20);
    expect(splitFromPointer(0, 0, 400)).toBe(50);
    expect(splitFromPointer(120, 100, 400)).toBe(50);
  });
  it('loads 30 when storage is missing, foreign or unreadable', () => {
    expect(loadSplit(mem())).toBe(30);
    expect(loadSplit(null)).toBe(30);
    expect(loadSplit(mem({}, true))).toBe(30);
    expect(loadSplit(mem({ [PANE_SPLIT_STORAGE_KEY]: 'not-a-number' }))).toBe(30);
    expect(loadSplit(mem({ [PANE_SPLIT_STORAGE_KEY]: '' }))).toBe(30);
    expect(loadSplit(mem({ [PANE_SPLIT_STORAGE_KEY]: '99' }))).toBe(50);
    expect(loadSplit(mem({ [PANE_SPLIT_STORAGE_KEY]: '5' }))).toBe(20);
    expect(loadSplit(mem({ [PANE_SPLIT_STORAGE_KEY]: '35' }))).toBe(35);
  });
  it('remembers the proportion across loads and clamps what it stores', () => {
    const storage = mem();
    saveSplit(35, storage);
    expect(loadSplit(storage)).toBe(35);
    saveSplit(99, storage);
    expect(loadSplit(storage)).toBe(50);
    saveSplit(5, storage);
    expect(loadSplit(storage)).toBe(20);
  });
  it('never throws when persistence is unavailable', () => {
    const denied = mem({}, true);
    expect(() => saveSplit(35, denied)).not.toThrow();
    expect(() => saveSplit(35, null)).not.toThrow();
    expect(() => loadSplit(denied)).not.toThrow();
  });
});
