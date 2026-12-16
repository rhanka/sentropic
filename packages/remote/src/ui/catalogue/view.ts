import type { CatalogueRecord, CatalogueRow } from '../../catalogue/read-model.ts';
import { action } from '../session-controls/view.ts';

export function catalogueView(parent: HTMLElement, open: (nodeId: string, row: CatalogueRow) => void) {
  const document = parent.ownerDocument;
  const published = new Map<string, { section: HTMLElement; rows: Map<string, CatalogueRow>; omitted: number }>();
  const pending = new Map<string, { id: string; part: number; rows: Map<string, CatalogueRow> }>();
  let activeTarget: { nodeId: string; sid: string } | undefined;
  let seq = 0;

  function publish(nodeId: string, rows: Map<string, CatalogueRow>, omitted: number) {
    const section = document.createElement('section');
    section.className = 'remote-node';
    const label = document.createElement('h2');
    const dot = Object.assign(document.createElement('span'), { className: 'remote-live-dot' });
    dot.setAttribute('aria-hidden', 'true');
    const live = Object.assign(document.createElement('span'), { className: 'remote-badge remote-badge-live', textContent: 'live' });
    label.append(dot, document.createTextNode(nodeId), live);
    section.append(label);
    if (rows.size) {
      const list = document.createElement('ul');
      for (const row of rows.values()) {
        const item = document.createElement('li');
        const isActive = activeTarget?.nodeId === nodeId && activeTarget.sid === row.sid;
        item.className = isActive ? 'remote-row is-active' : 'remote-row';
        if (isActive) item.setAttribute('aria-current', 'true');
        const title = document.createElement('strong');
        title.textContent = row.name || 'Unnamed session';
        if (row.operable) {
          action(item, title.textContent, () => open(nodeId, row));
        } else {
          item.append(title);
        }
        const metadata = document.createElement('div');
        metadata.className = 'remote-row-meta';
        const badges: [string | undefined, string][] = [
          [row.cliHost, 'remote-badge remote-badge-host'],
          [row.workStatus, /work|run|travail|busy|active/i.test(row.workStatus) ? 'remote-badge remote-badge-status is-working' : 'remote-badge remote-badge-status'],
          [row.workspaceLabel, 'remote-badge'],
          [row.operable ? '' : 'Terminal unavailable', 'remote-badge remote-badge-unavailable'],
        ];
        for (const [value, className] of badges) {
          if (value) metadata.append(Object.assign(document.createElement('span'), { className, textContent: value }));
        }
        item.append(metadata);
        list.append(item);
      }
      section.append(list);
    } else {
      section.append(document.createTextNode('No sessions'));
    }
    if (omitted) {
      const note = document.createElement('p');
      note.textContent = omitted + (omitted === 1 ? ' session omitted' : ' sessions omitted');
      section.append(note);
    }
    const previous = published.get(nodeId);
    if (previous) previous.section.replaceWith(section);
    else parent.append(section);
    published.set(nodeId, { section, rows, omitted });
  }

  return {
    receive(record: CatalogueRecord) {
      const { nodeId } = record;
      if (record.catSeq !== ++seq) return false;
      switch (record.t) {
        case 'cat.snapshot.part': {
          const stage = record.part === 0
            ? { id: record.snapId, part: 0, rows: new Map<string, CatalogueRow>() }
            : pending.get(nodeId);
          if (!stage || stage.id !== record.snapId || record.part !== stage.part || stage.part >= 32 ||
              !Array.isArray(record.rows) || !record.rows.length || stage.rows.size + record.rows.length > 512) return false;
          for (const row of record.rows) {
            if (typeof row?.sid !== 'string' || stage.rows.has(row.sid)) return false;
            stage.rows.set(row.sid, row);
          }
          stage.part++;
          pending.set(nodeId, stage);
          return true;
        }
        case 'cat.snapshot.end': {
          const stage = pending.get(nodeId);
          const rows = stage?.rows ?? new Map<string, CatalogueRow>();
          if (record.partCount !== (stage?.part ?? 0) || (stage && stage.id !== record.snapId) ||
              record.totalRows !== rows.size || !Number.isSafeInteger(record.truncatedRows) || record.truncatedRows < 0) return false;
          pending.delete(nodeId);
          publish(nodeId, rows, record.truncatedRows);
          return true;
        }
        case 'cat.delta': {
          const slice = published.get(nodeId);
          if (!slice || pending.has(nodeId) || !Array.isArray(record.removes) || !Array.isArray(record.upserts)) return false;
          const rows = new Map(slice.rows);
          for (const id of record.removes) rows.delete(id);
          for (const row of record.upserts) {
            if (typeof row?.sid !== 'string') return false;
            rows.set(row.sid, row);
          }
          if (rows.size > 512) return false;
          publish(nodeId, rows, slice.omitted);
          return true;
        }
      }
    },
    setActive(next?: { nodeId: string; sid: string }) {
      const prev = activeTarget;
      activeTarget = next;
      for (const id of new Set([prev?.nodeId, next?.nodeId])) {
        if (!id) continue;
        const slice = published.get(id);
        if (slice) publish(id, slice.rows, slice.omitted);
      }
    },
    clear(preserveActive = false) {
      if (!preserveActive) activeTarget = undefined;
      published.clear();
      pending.clear();
      seq = 0;
      parent.replaceChildren();
    },
  };
}
