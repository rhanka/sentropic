import type { CommentLayerFrameSource, FrameSourceGeometry, FrameSourceGeometryListener } from '@sentropic/design-system-svelte';
import type { ReviewAnchor, Point } from '../../../../core/src/review/anchor.ts';
import type { Item, Box, SelectionPort } from './port.ts';
import { resolveItem } from './blocks.js';
import { locate as projectLocation } from './locations.js';

export interface Location { box: Box; points?: Point[]; index: number }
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
export function geometrySource(base: CommentLayerFrameSource, port: SelectionPort, frame: HTMLIFrameElement,
  anchorFor: (handle: number) => ReviewAnchor | undefined) {
  let items: Item[] | undefined;
  let snapshotLimited = false;
  let legacy: FrameSourceGeometry[] = [];
  const capacity = 128;
  const drawings = new Map<number, ReviewAnchor>();
  const windowed = (handle:number) => drawings.get(handle)?.elements[0].path.startsWith(':scope > ');
  let watched: number[] = [];
  let promoted: number | undefined;
  const listeners = new Set<FrameSourceGeometryListener>();
  function emit() {
    // A drawing selected from the list takes the last slot until the next
    // selection. Leave the agent's original block subscription intact.
    const active = promoted === undefined ? watched : [...watched.slice(0,-1),promoted];
    const rows = legacy.filter(row => !drawings.has(row.handle)).slice(0,capacity-active.length);
    if (items) for (const handle of active) {
      const location = locate(items, drawings.get(handle)!);
      if (!location) {
        const outside = windowed(handle) && legacy.some(row => row.handle === handle && row.state === 'hidden');
        rows.push({ handle, state: snapshotLimited || outside ? 'hidden' : 'missing' });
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
      // Keep the base agent's reveal path for rows beyond the local viewport.
      const admission = base.setWatch(limited.filter(e => block(e) || windowed(e.handle)));
      return {
        accepted: [...admission.accepted.filter(block),...entries.filter(e => !block(e))],
        dropped: [...admission.dropped.filter(block),...entries.slice(capacity).filter(block).map(({handle}) => ({handle, reason: 'over-budget' as const}))],
      };
    },
    subscribeGeometry(listener) {
      listeners.add(listener);
      const unsubscribe = base.subscribeGeometry(rows => { legacy = rows; emit(); });
      return () => { listeners.delete(listener); unsubscribe(); };
    },
    reveal(handle) {
      const anchor = drawings.get(handle);
      const next = anchor && !watched.includes(handle) ? handle : undefined;
      if (next !== promoted) {
        promoted = next;
        emit();
      }
      if (!anchor) return base.reveal(handle);
      const target = items && locate(items, anchor);
      if (!target && windowed(handle)) return base.reveal(handle);
      if (!target || !items) return;
      // Center the whole column when it fits above the phone sheet. Centering
      // its first cell alone can leave the bottom of the drawing hidden.
      const first = anchor.elements[0];
      if (first.table && (first.role === 'column' || anchor.elements.length > 1)) {
        const table = items.findIndex(item => item.path === first.table?.path);
        if (table >= 0 && items[table].box.height <= frame.clientHeight) {
          port.reveal(table);
          return;
        }
      }
      port.reveal(target.index);
    },
  };
  return { source, update(next: Item[], limited: boolean) { items = next; snapshotLimited = limited; emit(); } };
}
