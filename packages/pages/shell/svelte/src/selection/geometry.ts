import type { CommentLayerFrameSource, FrameSourceGeometry, FrameSourceGeometryListener } from '@sentropic/design-system-svelte';
import type { ReviewAnchor, Point } from '../../../../core/src/review/anchor.ts';
import type { Item, Box, SelectionPort } from './port.ts';
import { resolveItem, structuralPath } from './blocks.js';
import { locate as projectLocation } from './locations.js';

export interface Location { box: Box; points?: Point[]; index: number }
export function tableIndex(items: Item[], path: string) {
  const structural = structuralPath(path);
  return items.findIndex(item => item.path === path || item.path === structural);
}

// A fresh pick carries one-time boxes (`near`) captured by the gesture.
// Once the frame also tracks its anchor (see ReviewCapture), every scroll,
// resize or viewport change delivers that element's current box in `items`.
// Carry the neighbours by the affine map that sends the picked element's
// captured box to its current one: a pure scroll is a translation, a
// viewport change additionally scales. Shape outlines are reprojected by
// `locate` from these boxes, so they follow too, and clip away off-view.
export function refreshedNear(items: Item[], near: Item[] | undefined, anchor: ReviewAnchor): Item[] | undefined {
  if (!near) return;
  const fresh = locate(items, anchor), stale = locate(near, anchor);
  if (!fresh || !stale || !stale.box.width || !stale.box.height) return near;
  const scaleX = fresh.box.width / stale.box.width, scaleY = fresh.box.height / stale.box.height;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) return near;
  if (scaleX === 1 && scaleY === 1 && fresh.box.left === stale.box.left && fresh.box.top === stale.box.top)
    return near;
  return near.map(item => ({ ...item, box: {
    left: fresh.box.left + (item.box.left - stale.box.left) * scaleX,
    top: fresh.box.top + (item.box.top - stale.box.top) * scaleY,
    width: item.box.width * scaleX, height: item.box.height * scaleY,
  } }));
}

export function locate(items: Item[], anchor: ReviewAnchor): Location | undefined {
  const saved = anchor.elements[0];
  const view = { items };
  const item = resolveItem(view, saved);
  if (!item) return;
  const index = items.findIndex(i => i.path === item.path);
  const location = projectLocation(view, anchor.kind === "block" ? { anchor: saved } : { shape: anchor });
  if (!location || location.points?.some(p => p.some(n => !Number.isFinite(n) || Math.abs(n) > 1e7))) return;
  return { box: location.box, points: location.points, index };
}

// Join the DS watch stream to portable annotations in the trusted shell.
// The frame receives only an index in its own snapshot when revealing a pin.
export function geometrySource(base: CommentLayerFrameSource, port: Pick<SelectionPort,'reveal'> & { revealPage?: () => void }, frame: HTMLIFrameElement,
  anchorFor: (handle: number) => ReviewAnchor | 'page' | undefined) {
  let items: Item[] | undefined;
  let pending = true;
  let requested: number | undefined;
  let legacy: FrameSourceGeometry[] = [];
  const capacity = 128;
  const drawings = new Map<number, ReviewAnchor | 'page'>();
  let watched: number[] = [];
  let promoted: number | undefined;
  const listeners = new Set<FrameSourceGeometryListener>();
  function emit() {
    // A drawing selected from the list takes the last slot until the next
    // selection. Leave the agent's original block subscription intact.
    const active = promoted === undefined ? watched : [...watched.slice(0,-1),promoted];
    const rows = legacy.filter(row => !drawings.has(row.handle)).slice(0,capacity-active.length);
    for (const handle of active) {
      const anchor = drawings.get(handle);
      if (anchor === 'page') {
        // A whole-page comment resolves on any release. Never infer its
        // bounds from author metadata or wait for a DOM survey.
        const width = frame.clientWidth, height = frame.clientHeight;
        rows.push(width && height
          ? { handle, state: 'visible', rect: { x:0, y:0, width, height } }
          : { handle, state: 'hidden' });
        continue;
      }
      if (!items || !anchor) continue;
      const location = locate(items, anchor);
      if (!location) {
        rows.push({ handle, state: pending ? 'hidden' : 'missing' });
        continue;
      }
      const { left, top, width, height } = location.box;
      const x = Math.max(0, left), y = Math.max(0, top);
      const w = Math.min(frame.clientWidth, left + width) - x;
      const h = Math.min(frame.clientHeight, top + height) - y;
      rows.push(w > 0 && h > 0
        ? { handle, state: 'visible', rect: { x, y, width: w, height: h } }
        : { handle, state: 'hidden' });
    }
    for (const listener of listeners) listener(rows);
  }
  const source: CommentLayerFrameSource = {
    ...base,
    setWatch(entries) {
      drawings.clear();
      promoted = undefined;
      for (const {handle} of entries) {
        const anchor = anchorFor(handle);
        if (anchor) drawings.set(handle,anchor);
      }
      // Extra drawings stay pending in the panel, never orphaned merely
      // because their handle is beyond the frame's watch budget.
      const limited = entries.slice(0,capacity);
      const block = ({handle}: {handle:number}) => !drawings.has(handle);
      watched = limited.filter(e => !block(e)).map(e => e.handle);
      const admission = base.setWatch(limited.filter(block));
      return {
        accepted: [...admission.accepted.filter(block),...entries.filter(e => !block(e))],
        dropped: [...admission.dropped.filter(block),...entries.slice(capacity).filter(block).map(({handle}) => ({handle, reason: 'over-budget' as const}))],
      };
    },
    subscribeGeometry(listener) {
      listeners.add(listener);
      const unsubscribe = base.subscribeGeometry(rows => { legacy = rows; emit(); });
      const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(emit);
      resize?.observe(frame);
      emit();
      return () => { listeners.delete(listener); resize?.disconnect(); unsubscribe(); };
    },
    reveal(handle) {
      const anchor = drawings.get(handle);
      const next = anchor && !watched.includes(handle) ? handle : undefined;
      if (next !== promoted) {
        promoted = next;
        emit();
      }
      requested = undefined;
      if (!anchor) return base.reveal(handle);
      if (anchor === 'page') return port.revealPage?.();
      if (pending) {
        requested = handle;
        return;
      }
      const target = items && locate(items, anchor);
      if (!target || !items) return;
      // Center the whole column when it fits above the phone sheet. Centering
      // its first cell alone can leave the bottom of the drawing hidden.
      const first = anchor.elements[0];
      if (first.table && (first.role === 'column' || anchor.elements.length > 1)) {
        const table = tableIndex(items,first.table.path);
        if (table >= 0 && items[table].box.height <= frame.clientHeight) {
          port.reveal(table);
          return;
        }
      }
      const block = items[target.index]?.box;
      const y = target.box.top + target.box.height / 2;
      port.reveal(target.index, block && (anchor.kind !== 'block' || block.height > frame.clientHeight) ?
        Math.max(0, Math.min(1, (y - block.top) / block.height)) : undefined);
    },
  };
  return { source, update(next: Item[], waiting: boolean) {
    items = next;
    pending = waiting;
    emit();
    if (!pending && requested !== undefined) source.reveal(requested);
  } };
}
