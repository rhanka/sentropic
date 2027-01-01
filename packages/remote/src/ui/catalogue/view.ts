import type { CatalogueRecord, CatalogueRow } from '../../catalogue/read-model.ts';
import type { ChatSessionGroup } from '../ds/contract.ts';
import { paintSession } from '../ds/chat-session-list.ts';
import type { ShellMount } from '#remote-shell';
import { sessionPane } from './pane.ts';
import { localeOf, t } from '../i18n/text.ts';
import { measured } from './status.ts';
import { agentOf, captionOf, lineOf, placeOf, stationOf } from './naming.ts';
import type { SessionRow } from './naming.ts';
import { closed, legendOf, nameOf, needsYou, openable, sessionGroups, stateOf, statusLabels, statusSigns, statusTones } from './rows.ts';
import type { Entry } from './rows.ts';

/** These tools take one plain line. */
const ONE_LINE = /^(codex|vibe|muse)$/i;

interface Slice {
  readonly rows: ReadonlyMap<string, SessionRow>;
  readonly omitted: number;
  /** Its workstation is not connected: these are the last rows it gave. */
  readonly offline: boolean;
  /** Read before a cut of this page: the site did not speak of this workstation since. */
  readonly stale?: boolean;
  /** The name that a person chose for it. Empty until it comes, and again as soon as its link is lost. */
  readonly station: string;
}
/** The end of a list. The site does not send the name of the workstation yet: see `BRANCH.md`. */
type Ended = Extract<CatalogueRecord, { t: 'cat.snapshot.end' }> & { readonly workstationName?: unknown };

export function catalogueView(list: HTMLElement, open: (nodeId: string, row: CatalogueRow) => void, showRepository: (key: string) => void, shell: ShellMount) {
  const doc = list.ownerDocument;
  const published = new Map<string, Slice>();
  const pending = new Map<string, { id: string; part: number; rows: Map<string, CatalogueRow> }>();
  let seq = 0;
  let nextId = 0;
  // Between two connections the page says why by itself. Then the site has to name the workstations it knows.
  let phase: 'cut' | 'loading' | 'announced' = 'cut';
  // Sessions were on screen before a cut, and none of them came back.
  let lost = false;
  // The page says why by itself.
  let quiet = false;
  // Our numbers, kept through a cut: a row keeps its place, its focus and what was read of it. They
  // change with the share: an old tap never reaches another process behind the same identifier.
  const ids = new Map<string, Map<string, string>>();
  const read = new Map<string, string>();
  // The rows whose conversation was read here.
  const known = new Set<string>();
  const drop = (id: string) => { read.delete(id); known.delete(id); };
  let entries: Entry[] = [];
  let groups: ChatSessionGroup[] = [];
  let selectedRepository: { key: string; name: string; stationId?: string; rolesReported: boolean; away: boolean } | undefined;
  let active: { readonly nodeId: string; readonly sid: string; row: SessionRow; named: SessionRow; requests: number; read: boolean } | undefined;

  let last: { nodeId: string; share: string } | undefined;
  const share = (row: SessionRow) => JSON.stringify([row.sid, row.generation, row.incarnation, row.shareRevision]);
  const isActive = (nodeId: string, sid: string) => active?.nodeId === nodeId && active.sid === sid;
  const idOf = (nodeId: string, sid: string) => entries.find((entry) => entry.nodeId === nodeId && entry.row.sid === sid)?.id;

  // A row under a finger or with the focus does not move.
  let under = false;
  let moved = false;
  const settle = (inside: boolean) => { under = inside; if (!inside && moved) draw(); };
  list.addEventListener('pointerenter', () => settle(true));
  list.addEventListener('pointerleave', () => settle(false));
  list.addEventListener('focusout', ({ relatedTarget }) => { if (moved && !list.contains(relatedTarget as Node | null)) queueMicrotask(draw); });
  function openEntry(id: string) {
    const entry = entries.find(item => item.id === id);
    if (!entry || closed(entry)) return;
    const current = published.get(entry.nodeId)?.rows.get(entry.row.sid);
    if (current && ids.get(entry.nodeId)?.get(share(current)) === id) open(entry.nodeId, current);
  }
  const pane = sessionPane(list, id => {
    if (pane.repository(id)) showRepository(id);
    else openEntry(id);
  }, paintSession, shell);

  const linked = () => [...published.values()].some((slice) => !slice.offline);

  function draw() {
    entries = [...published].flatMap(([nodeId, slice]) => [...slice.rows.values()].map((row): Entry => {
      const id = ids.get(nodeId)!.get(share(row))!;
      const current = isActive(nodeId, row.sid) ? active : undefined;
      const line = lineOf(row.summary?.lastLine);
      if (current || !read.has(id)) read.set(id, line);
      if (current?.read) known.add(id);
      return {
        id, nodeId, row, away: slice.offline, station: slice.station, named: current?.named, pending: current?.requests, read: current?.read, known: known.has(id),
        unread: line !== '' && line !== read.get(id),
      };
    }));
    const omitted = [...published.values()].reduce((sum, slice) => sum + slice.omitted, 0);
    const held = under || list === doc.activeElement || list.contains(doc.activeElement);
    const free = sessionGroups(doc, entries, omitted);
    groups = held ? sessionGroups(doc, entries, omitted, groups) : free;
    const order = (all: readonly ChatSessionGroup[]) => all.flatMap(({ sessions }) => sessions.map(({ id }) => id)).join();
    moved = held && order(groups) !== order(free);
    if (selectedRepository) {
      const away = published.get(selectedRepository.stationId ?? '')?.offline !== false;
      selectedRepository = selectedRepository.away && !away ? undefined : { ...selectedRepository, away };
    }
    pane.assign({
      label: t(doc, 'sessions.title'), groups, activeId: active ? idOf(active.nodeId, active.sid) : selectedRepository?.key, controlled: true,
      statusLabels: statusLabels(doc), statusTones, statusSigns, locale: localeOf(doc),
      emptyLabel: quiet || phase === 'cut' || (phase === 'announced' && !linked()) ? '' : t(doc, phase === 'loading' ? 'sessions.loading' :
        lost ? ['sessions.lost', 'sessions.none'] : 'sessions.none'),
      legend: legendOf(doc, entries),
      labels: {
        unread: t(doc, 'sessions.unread'), progress: t(doc, 'sessions.progress'),
        pending: (count) => t(doc, count === 1 ? 'sessions.requestsOne' : 'sessions.requests', { count }),
        omitted: (count) => t(doc, count === 1 ? 'sessions.omittedOne' : 'sessions.omitted', { count }),
      },
    }, nodeId => nodeId !== undefined && published.get(nodeId)?.offline !== false);
    const selected = selectedRepository && pane.repository(selectedRepository.key);
    if (selected && selectedRepository) selectedRepository = { key: selectedRepository.key, ...selected };
  }

  function forget(nodeId: string) {
    for (const id of ids.get(nodeId)?.values() ?? []) drop(id);
    ids.delete(nodeId);
    published.delete(nodeId);
  }

  function publish(nodeId: string, slice: Slice) {
    phase = 'announced';
    const last = published.get(nodeId);
    // Without its workstation the site has no list to give: the last one stays, marked away.
    if (slice.offline && !slice.rows.size && last) slice = { ...last, offline: true, stale: false, station: '' };
    else if (!slice.offline) {
      for (const [id, known] of published) {
        if (id !== nodeId && !known.stale) continue;
        if (known.offline && known.rows.size) lost = true;
        if (id !== nodeId) forget(id);
      }
      if (slice.rows.size) lost = false;
    }
    const before = ids.get(nodeId);
    const now = new Map([...slice.rows.values()].map((row) => [share(row), before?.get(share(row)) ?? 'row-' + ++nextId]));
    const kept = new Set(now.values());
    for (const id of before?.values() ?? []) if (!kept.has(id)) drop(id);
    ids.set(nodeId, now);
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
          publish(nodeId, {
            rows, omitted: record.truncatedRows, offline: record.offline === true, station: stationOf((record as Ended).workstationName, nodeId),
          });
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
    /** Only restore the exact share seen on this page. Never persist a session identifier. */
    forgetSelection() { last = undefined; },
    preferred() {
      if (quiet || active || pending.size || under || list.contains(doc.activeElement)) return;
      const visible = entries.filter(entry => !entry.away && openable(entry.row));
      const previous = visible.find(({ nodeId, row }) => nodeId === last?.nodeId && share(row) === last.share);
      if (previous) return previous;
      const waiting = visible.filter(entry => stateOf(entry) === 'waiting');
      return waiting.length === 1 ? waiting[0] : undefined;
    },
    setActive(target?: { readonly nodeId: string; readonly row: CatalogueRow }) {
      if (target) {
        selectedRepository = undefined;
        last = { nodeId: target.nodeId, share: share(target.row) };
      }
      active = target && { nodeId: target.nodeId, sid: target.row.sid, row: target.row, named: target.row, requests: 0, read: false };
      draw();
    },
    selectRepository(key: string) {
      const repository = pane.repository(key);
      if (repository) { selectedRepository = { key, ...repository }; draw(); }
    },
    repository() {
      if (!selectedRepository) return;
      const { key, name, rolesReported, away } = selectedRepository;
      const repository = pane.repository(key) ?? { name, rolesReported, away, claims: [] };
      const choices = repository.claims.flatMap(id => {
        const entry = entries.find(item => item.id === id);
        return entry && !closed(entry) ? [{ id, name: nameOf(doc, entry) }] : [];
      });
      return { ...repository, choices };
    },
    openEntry,
    /** Whether the open conversation is read here, and the requests that it shows. */
    setOpen(read: boolean, count: number) {
      if (!active || (active.requests === count && active.read === read)) return;
      Object.assign(active, { requests: count, read });
      draw();
    },
    /** The open session, as the list names it, also while its workstation is away. */
    current() {
      if (!active) return undefined;
      const { nodeId, row, requests } = active;
      const model = published.get(nodeId)?.offline === false ? measured(row).model : undefined;
      const title = nameOf(doc, active);
      return { ...captionOf(row, title, active.named), title, model, agent: agentOf(row), place: placeOf(row),
        can: { read: row.canRead, send: row.canSend, claude: agentOf(row) ? /^claude\b/i.test(agentOf(row)) : undefined,
          // These tools ask on the workstation, until it says that an answer from here reaches them.
          answer: ONE_LINE.test(agentOf(row)) ? row.canAnswer === true : row.canAnswer,
          plain: (row.canRead ?? row.canSend) !== undefined && ONE_LINE.test(agentOf(row)) },
        state: stateOf({ row, away: published.get(nodeId)?.offline !== false, pending: requests }) };
    },
    /** The other sessions that wait for an answer. */
    get waiting() { return entries.filter((entry) => needsYou(entry) && !isActive(entry.nodeId, entry.row.sid)).length; },
    get linked() { return linked(); },
    /** The workstation whose sessions are on screen, while it is connected. */
    phoneTarget(preferred?: string) {
      const connected = [...published].filter(([, slice]) => !slice.offline);
      const chosen = connected.find(([node]) => node === preferred) ?? connected[0];
      if (chosen) return { node: chosen[0], station: published.size > 1 ? chosen[1].station : undefined };
    },
    /** Whether the site has said what it knows: until then, an empty list means nothing. */
    get announced() { return phase === 'announced'; },
    /** An empty list says nothing while the page says why. */
    hush(on: boolean) {
      if (quiet === on) return;
      quiet = on;
      draw();
    },
    /** A connection opens. */
    load() {
      phase = 'loading';
      draw();
    },
    /** The site had time to speak: what it did not name is not there. */
    settle() {
      if (phase !== 'loading') return;
      phase = 'announced';
      draw();
    },
    /** The name of the only workstation. Among several, each row carries its own. */
    get station() {
      const [one, other] = published.values();
      return one && !other ? one.station : '';
    },
    /** The rows on screen, those of an absent workstation included. */
    get size() { return entries.length; },
    away(nodeId: string) { return published.get(nodeId)?.offline !== false; },
    resetSearch: pane.resetSearch,
    get needsAnswer() { return entries.some(needsYou); },
    get available() { return entries.some((entry) => !entry.away && openable(entry.row)); },
    /** The name of a session and of its workstation, for a text that outlives it. */
    source({ nodeId, row, named }: Pick<Entry, 'nodeId' | 'row' | 'named'>) { return [nameOf(doc, { row, named }), published.get(nodeId)?.station].filter(Boolean).join(' · '); },
    /** Whether a session that is not in this list is gone. An empty list also comes when the workstation could not make it, and one that omits some does not say which. */
    whole(nodeId: string) {
      const slice = published.get(nodeId);
      return !!slice && !slice.offline && !slice.omitted && slice.rows.size > 0;
    },
    keptRows() {
      const live = [...published].filter(([, slice]) => !slice.offline);
      return {
        rows: live.flatMap(([nodeId, slice]) => [...slice.rows.values()].map((row) => ({ nodeId, row }))),
        complete: phase === 'announced' && [...published.values()].some((slice) => !slice.stale) && !pending.size && live.every(([, slice]) => !slice.omitted),
      };
    },
    row(nodeId: string, sid: string) { return published.get(nodeId)?.rows.get(sid); },
    /** This session, else the open one, else the first one. */
    focus(nodeId?: string, sid?: string) { return pane.focusSession(nodeId !== undefined && sid !== undefined ? idOf(nodeId, sid) : undefined); },
    localize: draw,
    dispose: pane.dispose,
    /** After a cut the same sessions come back: they stay, marked away. Without `preserve` nothing is kept of them. */
    clear(preserve = false) {
      if (preserve) for (const [nodeId, slice] of published) published.set(nodeId, { ...slice, offline: true, stale: true, station: '' });
      else {
        active = undefined;
        selectedRepository = undefined;
        ids.clear();
        read.clear();
        known.clear();
        published.clear();
        lost = false;
      }
      pending.clear();
      phase = 'cut';
      seq = 0;
      draw();
    },
  };
}
