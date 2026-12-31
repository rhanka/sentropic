import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PaneTree from '../src/pane/PaneTree.svelte';
import type { PaneItem } from '../src/pane/props.js';
import { buildPaneTree } from '../src/pane/tree.js';
import type { PaneFixture } from '../src/pane/types.js';

afterEach(cleanup);

const LONG = 'a'.repeat(80);
const fixture: PaneFixture = {
  rev: 't', portfolios: [{ ulid: 'p-closed', name: 'P0 · Lab', open: false, order: 0, members: [] }, { ulid: 'p-open', name: 'SENT-tech infra', open: true, order: 1, members: [{ tenantId: 't1', workspaceId: 'w-opendb', home: true }] }],
  workspaces: [{ tenantId: 't1', workspaceId: 'w-opendb', label: 'opendb', repo: true, conductor: 'agent-a' }],
  agents: [{ tenantId: 't1', workspaceId: 'w-opendb', ref: 'agent-a', role: null, delegator: null }, { tenantId: 't1', workspaceId: 'w-opendb', ref: 'agent-b', role: 'builder', delegator: 'agent-a' }, { tenantId: 't1', workspaceId: 'w-opendb', ref: LONG, role: null, delegator: null }],
  decisions: [{ id: 'dA', title: 'A', impact: 'awaited', portfolio: 'p-open', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'agent-a' }, { id: 'dB', title: 'B', impact: 'blocking', portfolio: 'p-open', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'agent-b' }],
  tracking: [],
};
const P = 'portfolio:p-open'; const W = 'workspace:t1/w-opendb'; const A = 'agent:t1/w-opendb/agent-a'; const B = 'agent:t1/w-opendb/agent-b';

describe('PaneTree', () => {
  it('bubbles a halted delegate ahead of blocking and awaited decisions', () => {
    const decisions = [...fixture.decisions, { ...fixture.decisions[1], id: 'dHalted', impact: 'halted' as const }];
    const portfolio = buildPaneTree(fixture, decisions).find(node => node.key === P)!;
    const conductor = portfolio.children[0].children.find(node => node.key === A)!;
    expect(conductor.own).toBe('awaiting');
    expect(conductor.decision).toBe('halted');
  });

  it('selects a non-leaf without expanding it, then shows compact AgentRow rows', async () => {
    const onSelect = vi.fn(); const onToggle = vi.fn();
    const nodes = buildPaneTree(fixture, undefined, new Set([B]));
    const view = render(PaneTree, { nodes, expanded: [], selectedKey: null, onToggle, onSelect });
    expect(screen.queryByText('P0 · Lab')).toBeNull();
    const names = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(names.findIndex((t) => t.includes('SENT-tech infra'))).toBeLessThan(names.findIndex((t) => t.includes('Lab')));
    await fireEvent.click(screen.getByRole('button', { name: 'SENT-tech infra' }));
    expect(onSelect).toHaveBeenCalledWith(P); expect(onToggle).not.toHaveBeenCalled();
    await view.rerender({ nodes, expanded: [P, W], selectedKey: W, onToggle, onSelect });
    const rowA = view.container.querySelector(`[data-row="${A}"] .st-agentRow`);
    expect(rowA?.textContent).toContain('conductor');
    expect(rowA?.querySelector('[data-sign="blocking"][role="img"]')?.getAttribute('aria-label')).toBe('Partielle');
    expect(screen.getByLabelText('1 sub-agents')).not.toBeNull();
    await view.rerender({ nodes, expanded: [P, W, A], selectedKey: W, onToggle, onSelect });
    expect(rowA?.querySelector('[data-sign="awaiting"][role="img"]')?.getAttribute('aria-label')).toBe('Attendue');
    expect(screen.getByLabelText('Pinned agent-b')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'opendb' }).getAttribute('aria-current')).toBe('true');
    const titleEls = [...view.container.querySelectorAll('[data-row] [title]')];
    expect(titleEls.some((el) => el.getAttribute('title')?.length === 80)).toBe(true);
  });
  it('expands with pointer and keyboard while keeping a visible focus target', async () => {
    const onToggle = vi.fn();
    const nodes = buildPaneTree(fixture);
    const view = render(PaneTree, { nodes, expanded: [P, W], selectedKey: null, onToggle });
    const chevron = screen.getByLabelText('Expand agent-a');
    (chevron as HTMLElement).focus();
    await fireEvent.keyDown(chevron, { key: 'ArrowRight' });
    expect(onToggle).toHaveBeenCalledWith(A, true);
    await view.rerender({ nodes, expanded: [P, W, A], selectedKey: null, onToggle });
    expect(view.container.querySelector(`[data-row="${B}"]`)).not.toBeNull();
    const openChevron = screen.getByLabelText('Collapse agent-a');
    (openChevron as HTMLElement).focus();
    await fireEvent.keyDown(openChevron, { key: 'ArrowLeft' });
    expect(onToggle).toHaveBeenCalledWith(A, false);
    expect(document.activeElement).toBe(openChevron);
  });
  it('raises a shared severity on the secondary agent and its folded workspace', () => {
    const shared: PaneFixture = {
      rev: 's',
      portfolios: [{ ulid: 'p1', name: 'Infra', open: true, order: 0, members: [{ tenantId: 't1', workspaceId: 'w-opendb', home: true }, { tenantId: 't1', workspaceId: 'w-graphlm', home: true }] }],
      workspaces: [
        { tenantId: 't1', workspaceId: 'w-opendb', label: 'opendb', repo: true, conductor: 'agent-a' },
        { tenantId: 't1', workspaceId: 'w-graphlm', label: 'graphlm', repo: true, conductor: null },
      ],
      agents: [
        { tenantId: 't1', workspaceId: 'w-opendb', ref: 'agent-a', role: null, delegator: null },
        { tenantId: 't1', workspaceId: 'w-graphlm', ref: 'agent-g', role: null, delegator: null },
      ],
      decisions: [{ id: 'dS', title: 'Shared S', impact: 'awaited', portfolio: 'p1', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'agent-a', also: [{ tenantId: 't1', workspaceId: 'w-graphlm', agentRef: 'agent-g' }] }],
      tracking: [],
    };
    const nodes = buildPaneTree(shared);
    const byKey = new Map<string, (typeof nodes)[number]>();
    const collect = (list: typeof nodes): void => { for (const n of list) { byKey.set(n.key, n); collect(n.children); } };
    collect(nodes);
    expect(byKey.get('agent:t1/w-graphlm/agent-g')?.decision).toBe('awaiting');
    expect(byKey.get('workspace:t1/w-graphlm')?.decision).toBe('awaiting');
  });
  it('renders each workspace once under its home portfolio', () => {
    const dual: PaneFixture = {
      rev: 'h',
      portfolios: [
        { ulid: 'p-home', name: 'Home', open: true, order: 0, members: [{ tenantId: 't1', workspaceId: 'w1', home: true }] },
        { ulid: 'p-second', name: 'Second', open: true, order: 1, members: [{ tenantId: 't1', workspaceId: 'w1', home: false }] },
      ],
      workspaces: [{ tenantId: 't1', workspaceId: 'w1', label: 'w1', repo: true, conductor: null }],
      agents: [],
      decisions: [],
      tracking: [],
    };
    const nodes = buildPaneTree(dual);
    expect(nodes.find((n) => n.key === 'portfolio:p-home')?.children).toHaveLength(1);
    expect(nodes.find((n) => n.key === 'portfolio:p-second')?.children).toHaveLength(0);
    const view = render(PaneTree, { nodes, expanded: ['portfolio:p-home', 'workspace:t1/w1'], selectedKey: null });
    expect(view.container.querySelectorAll('[data-row="workspace:t1/w1"]')).toHaveLength(1);
  });
  it('shows a real role or nothing, never the agent placeholder', () => {
    const nodes = buildPaneTree(fixture, undefined, new Set(), new Map());
    const view = render(PaneTree, { nodes, expanded: [P, W], selectedKey: null, onToggle: vi.fn() });
    const longRow = view.container.querySelector(`[data-row="agent:t1/w-opendb/${LONG}"]`);
    expect(longRow).not.toBeNull();
    // The pane emits no placeholder role text: the unknown role renders
    // with a discreet status tint instead of the word « agent ».
    expect(longRow?.querySelector(".st-agentRow__role")).toBeNull();
    expect(longRow?.textContent).not.toContain("agent");
    expect(longRow?.querySelector('.st-statusDot')).not.toBeNull();
    // Resolved roles still render through the DS pair.
    const rowA = view.container.querySelector(`[data-row="${A}"] .st-agentRow`);
    expect(rowA?.textContent).toContain('conductor');
  });
  it('carries agent liveness to AgentRow instead of flattening to neutral', () => {
    const all = buildPaneTree(fixture, undefined, new Set(), new Map([[A, 'success'], [B, 'error']])) as unknown as Array<{ key: string; status?: string; children: { key: string; status?: string; children: never[] }[] }>;
    const seen = new Map<string, string | undefined>();
    const gather = (list: typeof all): void => { for (const n of list) { seen.set(n.key, n.status); gather(n.children as typeof all); } };
    gather(all);
    expect(seen.get(A)).toBe('success');
    expect(seen.get(B)).toBe('error');
    const nodes = buildPaneTree(fixture, undefined, new Set(), new Map([[A, 'success']]));
    const view = render(PaneTree, { nodes, expanded: [P, W, A], selectedKey: null });
    expect(view.container.querySelector(`[data-row="${A}"] .st-statusDot__dot--success`)).not.toBeNull();
    expect(view.container.querySelector(`[data-row="${B}"] .st-statusDot__dot--neutral`)).not.toBeNull();
  });
  it('moves focus with ArrowUp/Down/Home/End and keeps it after collapse', async () => {
    const onToggle = vi.fn();
    const nodes = buildPaneTree(fixture);
    const last = 'portfolio:p-closed';
    const view = render(PaneTree, { nodes, expanded: [P, W, A], selectedKey: null, onToggle });
    const first = view.container.querySelector(`[data-row="${P}"] button`) as HTMLElement;
    first.focus();
    await fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(view.container.querySelector(`[data-row="${W}"] button`));
    await fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(view.container.querySelector(`[data-row="${last}"] button`));
    await fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement).toBe(first);
    await fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first);
    const chevA = view.container.querySelector(`[data-row="${A}"] button`) as HTMLElement;
    chevA.focus();
    await fireEvent.keyDown(chevA, { key: 'ArrowLeft' });
    expect(onToggle).toHaveBeenCalledWith(A, false);
    await view.rerender({ nodes, expanded: [P, W], selectedKey: null, onToggle });
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Expand agent-a'));
  });
  it('rescues focus when an expanded ancestor collapses under it', async () => {
    const nodes = buildPaneTree(fixture);
    const view = render(PaneTree, { nodes, expanded: [P, W, A], selectedKey: null });
    const descendant = view.container.querySelector(`[data-row="${B}"] button`) as HTMLElement;
    descendant.focus();
    await view.rerender({ nodes, expanded: [P, W], selectedKey: null });
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(view.container.querySelector(`[data-row="${A}"]`)?.contains(document.activeElement)).toBe(true);
  });
});

it('moves to a literal row key even when it contains CSS syntax', async () => {
  const nodes = buildPaneTree(fixture);
  nodes[1].key = '"] button, [data-row="\\\\';
  const view = render(PaneTree, { nodes });
  const [first, second] = view.container.querySelectorAll('[data-row]');
  const start = first.querySelector('button')!;
  start.focus();
  await fireEvent.keyDown(start, { key: 'End' });
  expect(document.activeElement).toBe(second.querySelector("button"));
});

const session = (key: string): PaneItem => ({
  key, kind: 'agent', label: `Sample session ${key}`, children: [], childCount: 0,
  role: null, status: null, own: null, decision: null, pinned: false,
});
const repository = (children: PaneItem[], lead?: PaneItem): PaneItem => ({
  ...session('repo'), kind: 'workspace', label: 'Sample repository', children, lead,
  decision: 'awaiting',
  renderSession: lead && (button => { button.dataset.paint ??= lead.key; }),
});

it('opens the repository lead from its name and folds it only by disclosure or arrow keys', async () => {
  const lead = session('1');
  const onOpenConversation = vi.fn(); const onToggle = vi.fn();
  const view = render(PaneTree, { nodes: [repository([session('2')], lead)], onOpenConversation, onToggle });
  const name = screen.getByRole('button', { name: 'Sample repository', exact: true });
  const arrow = screen.getByRole('button', { name: 'Expand Sample repository', exact: true });
  expect(name.querySelector('.st-agentRow__name')?.textContent).toBe('Sample repository');
  expect(name.querySelector('.st-paneSign')).toBeNull();
  await fireEvent.click(arrow);
  expect(onToggle).toHaveBeenCalledWith('repo', true);
  expect(onOpenConversation).not.toHaveBeenCalled();
  await fireEvent.click(name);
  expect(onOpenConversation).toHaveBeenCalledWith('1');
  expect(onToggle).toHaveBeenCalledTimes(1);
  await view.rerender({ nodes: [repository([session('2')], lead)], expanded: ['repo'] });
  expect(view.container.querySelector('.groupLine + ul.agents')).not.toBeNull();
  name.focus();
  await fireEvent.keyDown(name, { key: 'ArrowLeft' });
  expect(onToggle).toHaveBeenLastCalledWith('repo', false);
  await view.rerender({ nodes: [repository([], { ...lead, canOpen: false })], expanded: [] });
  expect(screen.queryByRole('button', { name: /Expand Sample repository/ })).toBeNull();
  expect(name.getAttribute('aria-disabled')).toBe('true');
  await fireEvent.click(name);
  expect(onOpenConversation).toHaveBeenCalledTimes(1);
});

it('keeps focus on the repository when a focused session becomes its lead or the lead changes', async () => {
  const a = session('1');
  const b = session('2');
  const view = render(PaneTree, { nodes: [repository([a, b])], expanded: ['repo'] });
  const line = view.container.querySelector('[data-row=repo]')!;
  screen.getByRole('button', { name: /Sample session 1/ }).focus();
  await view.rerender({ nodes: [repository([b], a)], expanded: ['repo'], selectedKey: 'repo' });
  const before = screen.getByRole('button', { name: 'Sample repository', exact: true });
  await waitFor(() => expect(document.activeElement).toBe(before));
  expect(before.dataset.paint).toBe('1');
  expect(before.getAttribute('aria-current')).toBe('true');
  await view.rerender({ nodes: [repository([a], b)], expanded: ['repo'] });
  const after = screen.getByRole('button', { name: 'Sample repository', exact: true });
  await waitFor(() => expect(document.activeElement).toBe(after));
  expect(after).not.toBe(before);
  expect(after.dataset.paint).toBe('2');
  expect(after.closest('li')).toBe(line);
  expect(screen.getByRole('button', { name: 'Collapse Sample repository' }).getAttribute('aria-expanded')).toBe('true');
});
