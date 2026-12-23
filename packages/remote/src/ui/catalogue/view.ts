import type { CatalogueRecord, CatalogueRow } from '../../catalogue/read-model.ts';
import { messages } from '../i18n/messages.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { localeOf, setText, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';

export function catalogueView(parent: HTMLElement, open: (nodeId: string, row: CatalogueRow) => void) {
  const document = parent.ownerDocument;
  const published = new Map<string, { section: HTMLElement; buttons: Map<string, HTMLButtonElement>; rows: Map<string, CatalogueRow>; omitted: number; offline?: boolean }>();
  const pending = new Map<string, { id: string; part: number; rows: Map<string, CatalogueRow> }>();
  let activeTarget: { nodeId: string; sid: string } | undefined;
  let seq = 0;
  let nextId = 0;
  const targets = new Map<string, { nodeId: string; row: CatalogueRow }>();
  const groups = new Map<string, { id: string; label: string; sessions: object[] }>();
  parent.addEventListener('st-session-select', event => {
    const selection = targets.get((event as CustomEvent).detail?.id);
    if (selection) open(selection.nodeId, selection.row);
  });

  function publish(nodeId: string, rows: Map<string, CatalogueRow>, omitted: number, offline = false) {
    const section = document.createElement('section');
    const group = { id: groups.get(nodeId)?.id ?? 'group-' + ++nextId, label: nodeId, sessions: [] as object[] };
    const previousIds = new Map<string, string>();
    for (const [id, entry] of targets) {
      if (entry.nodeId !== nodeId) continue;
      if (entry.row === rows.get(entry.row.sid)) previousIds.set(entry.row.sid, id);
      targets.delete(id);
    }
    const buttons = new Map<string, HTMLButtonElement>();
    section.className = 'st-navSection';
    const header = Object.assign(document.createElement('div'), { className: 'st-navSection__header' });
    const label = Object.assign(document.createElement('h2'), {
      className: 'st-overline st-navItem__title', textContent: nodeId, title: nodeId,
    });
    const count = Object.assign(document.createElement('span'), {
      className: 'st-navSection__count st-badge st-badge--neutral', textContent: String(rows.size),
    });
    header.append(label, count);
    section.append(header);
    if (rows.size) {
      const hasWorkspaces = [...rows.values()].some((row) => typeof row.workspaceId === 'string' && row.workspaceId.length > 0);
      // The site gives this id, without a name, to sessions that name no workspace.
      const isPersonal = (row: CatalogueRow) => !row.workspaceName && row.workspaceId?.startsWith('personal:') === true;
      const renderRow = (list: HTMLElement, row: CatalogueRow) => {
        const item = Object.assign(document.createElement('li'), { className: 'st-navItem st-navItem--depth0' });
        const name = row.name || t(document, 'sessions.unnamed');
        const enabled = row.operable && !row.excluded && row.instanceStatus !== 'revoked';
        const id = previousIds.get(row.sid) ?? 'session-' + ++nextId;
        if (enabled) targets.set(id, { nodeId, row });
        const target = enabled ? action(item, { text: name }, () => {
          target.dispatchEvent(new document.defaultView!.CustomEvent('st-session-select', {
            detail: { id }, bubbles: true, composed: true,
          }));
        }) : document.createElement('div');
        target.className = 'st-selectableRow st-selectableRow--accentBar';
        if (enabled) {
          buttons.set(row.sid, target as HTMLButtonElement);
          target.setAttribute('aria-label', name);
          target.setAttribute('aria-controls', 'terminal-panel');
          if (activeTarget?.nodeId === nodeId && activeTarget.sid === row.sid) {
            target.setAttribute('aria-current', 'true');
            target.classList.add('st-selectableRow--selected');
          }
        } else {
          target.classList.add('st-selectableRow--disabled');
          item.append(target);
        }
        const content = Object.assign(document.createElement('span'), { className: 'st-selectableRow__content' });
        const wsCaption = row.workspaceName ?? row.workspaceLabel;
        const work = Object.hasOwn(messages, `work.${row.workStatus}`) ? t(document, `work.${row.workStatus}` as MessageKey) : row.workStatus;
        const caption = [row.cliHost, hasWorkspaces && !isPersonal(row) ? undefined : wsCaption, enabled ? undefined : work].filter(Boolean).join(' · ');
        const state = enabled ? work : t(document, row.excluded ? 'sessions.sharingOff' : 'terminal.unavailable');
        group.sessions.push({ id, title: name, agent: row.cliHost, status: state, disabled: !enabled });
        const tone = enabled && /^(working|running|busy|active|au travail)$/i.test(row.workStatus) ? 'info' : 'neutral';
        content.append(
          Object.assign(document.createElement('span'), { className: 'st-navItem__title', textContent: name }),
          Object.assign(document.createElement('span'), { className: 'st-navItem__caption st-selectableRow__caption', textContent: caption }),
        );
        const badge = Object.assign(document.createElement('span'), { className: 'st-badge st-badge--' + tone, textContent: state });
        target.title = [name, wsCaption, caption, state].filter(Boolean).join(' · ');
        target.setAttribute('aria-description', [wsCaption, caption, state].filter(Boolean).join(' · '));
        target.replaceChildren(content, badge);
        list.append(item);
      };
      if (hasWorkspaces) {
        const groups = new Map<string, { label: string; items: CatalogueRow[] }>();
        for (const row of rows.values()) {
          const id = row.workspaceId || '_unscoped';
          const label = isPersonal(row) ? t(document, 'sessions.personal')
            : row.workspaceName ?? row.workspaceLabel ?? t(document, 'sessions.unknownWorkspace');
          const group = groups.get(id) ?? { label, items: [] };
          group.items.push(row);
          groups.set(id, group);
        }
        for (const [workspaceId, group] of groups) {
          const sub = Object.assign(document.createElement('div'), { className: 'st-navGroup' });
          sub.dataset.workspaceId = workspaceId;
          const subHeader = Object.assign(document.createElement('div'), { className: 'st-navSection__header' });
          subHeader.append(
            Object.assign(document.createElement('h3'), { className: 'st-navItem__caption', textContent: group.label, title: group.label }),
            Object.assign(document.createElement('span'), { className: 'st-navSection__count st-badge st-badge--neutral', textContent: String(group.items.length) }),
          );
          const list = document.createElement('ul');
          list.className = 'st-selectableList';
          list.setAttribute('aria-label', group.label);
          for (const row of group.items) renderRow(list, row);
          sub.append(subHeader, list);
          section.append(sub);
        }
      } else {
        const list = document.createElement('ul');
        list.className = 'st-selectableList';
        list.setAttribute('aria-label', nodeId);
        for (const row of rows.values()) renderRow(list, row);
        section.append(list);
      }
    } else {
      section.append(document.createTextNode(t(document, 'sessions.none')));
    }
    if (omitted) {
      const note = document.createElement('p');
      setText(note, omitted === 1 ? 'sessions.omittedOne' : 'sessions.omitted', { count: omitted });
      section.append(note);
    }
    groups.set(nodeId, group);
    const activeId = [...targets].find(([, t]) => t.nodeId === activeTarget?.nodeId && t.row.sid === activeTarget.sid)?.[0];
    Object.assign(parent, { groups: [...groups.values()], activeId, controlled: true, locale: localeOf(document) });
    const previous = published.get(nodeId);
    const focused = previous && [...previous.buttons].find(([, button]) => button === document.activeElement)?.[0];
    if (previous) previous.section.replaceWith(section);
    else parent.append(section);
    published.set(nodeId, { section, rows, omitted, buttons, offline });
    if (focused) buttons.get(focused)?.focus({ preventScroll: true });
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
          publish(nodeId, rows, record.truncatedRows, record.offline === true);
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
          publish(nodeId, rows, slice.omitted, slice.offline);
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
        if (slice) publish(id, slice.rows, slice.omitted, slice.offline);
      }
    },
    get linked() { return [...published.values()].some((slice) => !slice.offline); },
    away(nodeId: string) { return published.get(nodeId)?.offline !== false; },
    get available() { return [...published.values()].some((slice) => slice.buttons.size > 0); },
    row(nodeId: string, sid: string) { return published.get(nodeId)?.rows.get(sid); },
    button(nodeId: string, sid: string) { return published.get(nodeId)?.buttons.get(sid); },
    localize() {
      for (const [id, slice] of published) publish(id, slice.rows, slice.omitted, slice.offline);
    },
    clear(preserveActive = false) {
      if (!preserveActive) activeTarget = undefined;
      targets.clear();
      groups.clear();
      Object.assign(parent, { groups: [], activeId: undefined });
      published.clear();
      pending.clear();
      seq = 0;
      parent.replaceChildren();
    },
  };
}
