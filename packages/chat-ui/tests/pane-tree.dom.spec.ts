import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PaneTree from '../src/pane/PaneTree.svelte';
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
    expect(rowA?.textContent).toContain('conductor'); expect(rowA?.textContent).toContain('Bloquante');
    expect(screen.getByLabelText('1 sub-agents')).not.toBeNull();
    await view.rerender({ nodes, expanded: [P, W, A], selectedKey: W, onToggle, onSelect });
    expect(rowA?.textContent).toContain('Attendue');
    expect(screen.getByLabelText('Pinned agent-b')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'opendb' }).getAttribute('aria-current')).toBe('true');
    const titleEls = [...view.container.querySelectorAll('.st-agentRow__name[title]')];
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
});
