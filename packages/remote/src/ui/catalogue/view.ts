import type { CatalogueRecord, CatalogueRow } from '../../catalogue/read-model.ts';
import type { ChatSessionGroup, Elements } from '../ds/contract.ts';
import { listen } from '../ds/contract.ts';
import { localeOf, t } from '../i18n/text.ts';
import { agentOf, lineOf, readable } from './naming.ts';
import type { SessionRow } from './naming.ts';
import { nameOf, needsYou, openable, sessionGroups, stateOf, statusLabels, statusTones } from './rows.ts';
import type { Entry } from './rows.ts';

type Slice = { readonly rows: ReadonlyMap<string, SessionRow>; readonly omitted: number; readonly offline: boolean };

export function catalogueView(list: Elements['st-chat-session-list'], open: (nodeId: string, row: CatalogueRow) => void) {
  const doc = list.ownerDocument;
  const published = new Map<string, Slice>();
  const pending = new Map<string, { id: string; part: number; rows: Map<string, CatalogueRow> }>();
  let seq = 0;
  let nextId = 0;
  // Our numbers, kept through a cut: a row keeps its place, its focus and what was read of it. They
  // change with the share: an old tap never reaches another process behind the same identifier.
  const ids = new Map<string, Map<string, string>>();
  const read = new Map<string, string>();
  const workstations: string[] = [];
  let entries: Entry[] = [];
  let groups: ChatSessionGroup[] = [];
  let active: { readonly nodeId: string; readonly sid: string; row: SessionRow; named: SessionRow; requests: number } | undefined;

  const share = (row: SessionRow) => JSON.stringify([row.sid, row.generation, row.incarnation, row.shareRevision]);
  const isActive = (nodeId: string, sid: string) => active?.nodeId === nodeId && active.sid === sid;
  const idOf = (nodeId: string, sid: string) => entries.find((entry) => entry.nodeId === nodeId && entry.row.sid === sid)?.id;
  function workstation(nodeId: string) {
    const name = readable(nodeId);
    const alone = workstations.filter((other) => readable(other) === name).length === 1;
    return name && alone ? name : t(doc, 'sessions.workstation', { n: workstations.indexOf(nodeId) + 1 });
  }

  // A row under a finger or with the focus does not move.
  let under = false;
  let moved = false;
  const settle = (inside: boolean) => { under = inside; if (!inside && moved) draw(); };
  list.addEventListener('pointerenter', () => settle(true));
  list.addEventListener('pointerleave', () => settle(false));
  list.addEventListener('focusout', ({ relatedTarget }) => { if (moved && !list.contains(relatedTarget as Node | null)) queueMicrotask(draw); });
  listen(list, 'st-session-select', ({ id }) => {
    const entry = entries.find((item) => item.id === id);
    if (entry && openable(entry.row)) open(entry.nodeId, entry.row);
  });

  function draw() {
    entries = [...published].flatMap(([nodeId, slice]) => [...slice.rows.values()].map((row): Entry => {
      const id = ids.get(nodeId)!.get(share(row))!;
      const current = isActive(nodeId, row.sid) ? active : undefined;
      const line = lineOf(row.summary?.lastLine);
      if (current || !read.has(id)) read.set(id, line);
      return { id, nodeId, row, away: slice.offline, named: current?.named, pending: current?.requests, unread: line !== '' && line !== read.get(id) };
    }));
    const omitted = [...published.values()].reduce((sum, slice) => sum + slice.omitted, 0);
    const held = under || list === doc.activeElement || list.contains(doc.activeElement);
    const free = sessionGroups(doc, entries, omitted, workstation);
    groups = held ? sessionGroups(doc, entries, omitted, workstation, groups) : free;
    const order = (all: readonly ChatSessionGroup[]) => all.flatMap(({ sessions }) => sessions.map(({ id }) => id)).join();
    moved = held && order(groups) !== order(free);
    list.assign({
      label: t(doc, 'sessions.title'), groups, activeId: active && idOf(active.nodeId, active.sid), controlled: true,
      statusLabels: statusLabels(doc), statusTones, locale: localeOf(doc), emptyLabel: published.size ? t(doc, 'sessions.none') : '',
      labels: {
        unread: t(doc, 'sessions.unread'),
        pending: (count) => t(doc, count === 1 ? 'sessions.requestsOne' : 'sessions.requests', { count }),
        omitted: (count) => t(doc, count === 1 ? 'sessions.omittedOne' : 'sessions.omitted', { count }),
      },
    });
  }

  function publish(nodeId: string, slice: Slice) {
    const before = ids.get(nodeId);
    const now = new Map([...slice.rows.values()].map((row) => [share(row), before?.get(share(row)) ?? 'row-' + ++nextId]));
    const kept = new Set(now.values());
    for (const id of before?.values() ?? []) if (!kept.has(id)) read.delete(id);
    ids.set(nodeId, now);
    if (!workstations.includes(nodeId)) workstations.push(nodeId);
    published.set(nodeId, slice);
    if (active?.nodeId === nodeId) active.row = slice.rows.get(active.sid) ?? active.row;
    draw();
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
          publish(nodeId, { rows, omitted: record.truncatedRows, offline: record.offline === true });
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
          publish(nodeId, { ...slice, rows });
          return true;
        }
      }
    },
    setActive(target?: { readonly nodeId: string; readonly row: CatalogueRow }) {
      active = target && { nodeId: target.nodeId, sid: target.row.sid, row: target.row, named: target.row, requests: 0 };
      draw();
    },
    /** The requests that the open conversation shows. */
    setRequests(count: number) {
      if (!active || active.requests === count) return;
      active.requests = count;
      draw();
    },
    /** The open session, as the list names it, also while its workstation is away. */
    current() {
      if (!active) return undefined;
      const { nodeId, row, requests } = active;
      return { title: nameOf(doc, active), agent: agentOf(row), state: stateOf({ row, away: published.get(nodeId)?.offline !== false, pending: requests }) };
    },
    /** The other sessions that wait for an answer. */
    get waiting() { return entries.filter((entry) => needsYou(entry) && !isActive(entry.nodeId, entry.row.sid)).length; },
    get linked() { return [...published.values()].some((slice) => !slice.offline); },
    away(nodeId: string) { return published.get(nodeId)?.offline !== false; },
    get available() { return entries.some(({ row }) => openable(row)); },
    row(nodeId: string, sid: string) { return published.get(nodeId)?.rows.get(sid); },
    /** This session, else the open one, else the first one. */
    focus(nodeId?: string, sid?: string) { return list.focusSession(nodeId !== undefined && sid !== undefined ? idOf(nodeId, sid) : undefined); },
    localize: draw,
    /** After a cut the same sessions come back. Without `preserveActive` nothing is kept of them. */
    clear(preserveActive = false) {
      if (!preserveActive) {
        active = undefined;
        ids.clear();
        read.clear();
        workstations.length = 0;
      }
      published.clear();
      pending.clear();
      seq = 0;
      draw();
    },
  };
}
