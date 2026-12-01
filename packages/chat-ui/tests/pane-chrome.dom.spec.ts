import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PortfolioPane from '../src/pane/PortfolioPane.svelte';
import type { PaneRow } from '../src/pane/types.js';

afterEach(cleanup);

const scope = { kind: 'workspace' as const, tenantId: 't1', workspaceId: 'w-opendb' };
const decisions: PaneRow[] = [{ id: 'd1', title: 'Choose A', impact: 'awaited', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];
const tracking: PaneRow[] = [{ id: 't1', title: 'Track T', impact: 'awaited', state: 'open', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];
const nodes = [{ key: 'workspace:t1/w-opendb', kind: 'workspace' as const, label: 'opendb', scope, role: null, status: null, childCount: 0, pinned: false, decision: null, own: null, children: [] }];
const base = { nodes, scope, scopeLabel: 'opendb', activeTab: 'decisions' as const, decisions, tracking, selectedKey: 'workspace:t1/w-opendb' };

function zones(view: { container: HTMLElement }): { tree: HTMLElement; activity: HTMLElement } {
  const tree = view.container.querySelector('[data-zone="tree"]') as HTMLElement;
  const activity = view.container.querySelector('[data-zone="activity"]') as HTMLElement;
  expect(tree).not.toBeNull();
  expect(activity).not.toBeNull();
  return { tree, activity };
}

describe('PortfolioPane', () => {
  it.each(['rail', 'fullscreen'] as const)('gives %s bounded independently scrolling tree and activity zones from the stylesheet', (layout) => {
    const view = render(PortfolioPane, { ...base, layout, drawerOpen: true });
    expect(view.container.querySelector('[data-layout]')?.getAttribute('data-layout')).toBe(layout);
    expect(view.container.querySelector('aside[aria-label="Portfolio pane"]')).not.toBeNull();
    const { tree, activity } = zones(view);
    expect(tree.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Stylesheet-driven sizing: no inline sizing on any pane element.
    expect(view.container.querySelector('[data-layout]')?.querySelectorAll('[style]').length).toBe(0);
    // Both zones are bounded scroll containers (stylesheet overflow), not the page.
    expect(getComputedStyle(tree).overflowY).toBe('auto');
    expect(getComputedStyle(activity).overflowY).toBe('auto');
    // The activity zone owns half the pane height via the component stylesheet.
    const rules = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
    expect(rules.some((r) => r.cssText.includes('50%') || r.cssText.includes('50cqh'))).toBe(true);
    // Tree and activity scroll independently of each other.
    tree.scrollTop = 40;
    activity.scrollTop = 90;
    expect(tree.scrollTop).toBe(40);
    expect(activity.scrollTop).toBe(90);
    expect(screen.getByText('Choose A')).not.toBeNull();
  });
  it('bounds the drawer inside the pane with the contained DS surface', () => {
    const onDrawerClose = vi.fn();
    const view = render(PortfolioPane, { ...base, layout: 'drawer', drawerOpen: true, onDrawerClose });
    expect(screen.getByRole('dialog', { name: 'Portfolios' })).not.toBeNull();
    const root = view.container.querySelector('[data-layout="drawer"]') as HTMLElement;
    expect(root).not.toBeNull();
    const backdrop = root.querySelector('.st-drawer__backdrop--contained') as HTMLElement;
    expect(backdrop).not.toBeNull();
    expect(getComputedStyle(root).position).toBe('relative');
    const { tree, activity } = zones(view);
    expect(getComputedStyle(tree).overflowY).toBe('auto');
    expect(getComputedStyle(activity).overflowY).toBe('auto');
    expect(view.container.querySelector('[data-layout="drawer"] [style]')).toBeNull();
  });
  it('notifies the host when the drawer requests close and renders nothing closed', async () => {
    const onDrawerClose = vi.fn();
    const view = render(PortfolioPane, { ...base, layout: 'drawer', drawerOpen: true, onDrawerClose });
    const backdrop = view.container.querySelector('.st-drawer__backdrop') as HTMLElement;
    await fireEvent.click(backdrop);
    expect(onDrawerClose).toHaveBeenCalledTimes(1);
    cleanup();
    render(PortfolioPane, { ...base, layout: 'drawer', drawerOpen: false, onDrawerClose });
    expect(screen.queryByRole('dialog')).toBeNull();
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
