import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import PortfolioPane from '../src/pane/PortfolioPane.svelte';
import type { PaneRow } from '../src/pane/types.js';

afterEach(cleanup);

const scope = { kind: 'workspace' as const, tenantId: 't1', workspaceId: 'w-opendb' };
const decisions: PaneRow[] = [{ id: 'd1', title: 'Choose A', impact: 'awaited', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];
const tracking: PaneRow[] = [{ id: 't1', title: 'Track T', impact: 'awaited', state: 'open', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];
const nodes = [{ key: 'workspace:t1/w-opendb', kind: 'workspace' as const, label: 'opendb', scope, role: null, childCount: 0, pinned: false, decision: null, own: null, children: [] }];
const base = { nodes, scope, scopeLabel: 'opendb', activeTab: 'decisions' as const, decisions, tracking, selectedKey: 'workspace:t1/w-opendb' };

describe('PortfolioPane', () => {
  it.each(['rail', 'drawer', 'fullscreen'] as const)('keeps tree above a 50pc activity zone in %s', (layout) => {
    const view = render(PortfolioPane, { ...base, layout, drawerOpen: true });
    if (layout === 'drawer') expect(screen.getByRole('dialog', { name: 'Portfolios' })).not.toBeNull();
    else expect(view.container.querySelector('aside[aria-label="Portfolio pane"]')).not.toBeNull();
    const tree = view.container.querySelector('nav[aria-label="Portfolios"]') as HTMLElement;
    const activity = view.container.querySelector('[data-activity]') as HTMLElement;
    expect(tree.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(activity.getAttribute('style')).toContain('50cqh');
    expect(activity.getAttribute('style')).toContain('overflow-y: auto');
    expect(screen.getByText('Choose A')).not.toBeNull();
  });
  it('preserves scope and tab when the chrome switches', async () => {
    const view = render(PortfolioPane, { ...base, layout: 'rail' as const });
    expect(screen.getByRole('tab', { name: 'Décisions' }).getAttribute('aria-selected')).toBe('true');
    await view.rerender({ ...base, layout: 'drawer' as const, drawerOpen: true });
    expect(screen.getByRole('dialog', { name: 'Portfolios' })).not.toBeNull();
    expect(screen.getByRole('tab', { name: 'Décisions' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Choose A')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'opendb' }).getAttribute('aria-current')).toBe('true');
  });
});
