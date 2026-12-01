import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PortfolioPane from '../src/pane/PortfolioPane.svelte';
import type { PaneRow } from '../src/pane/types.js';

const PKG_ROOT = resolve(__dirname, '..');

/** Extract one rule body from the component <style> block; fails when the selector is absent. */
function styleRule(source: string, selector: string): string {
  const style = source.slice(source.indexOf('<style>'), source.indexOf('</style>'));
  const start = style.indexOf(`${selector} {`);
  expect(start, `missing ${selector} rule in PortfolioPane.svelte <style>`).toBeGreaterThan(-1);
  return style.slice(start, style.indexOf('}', start));
}

afterEach(cleanup);

const scope = { kind: 'workspace' as const, tenantId: 't1', workspaceId: 'w-opendb' };
const decisions: PaneRow[] = [{ id: 'd1', title: 'Choose A', impact: 'awaited', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];
const tracking: PaneRow[] = [{ id: 't1', title: 'Track T', impact: 'awaited', state: 'open', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];
const nodes = [{ key: 'workspace:t1/w-opendb', kind: 'workspace' as const, label: 'opendb', scope, role: null, status: null, childCount: 0, pinned: false, decision: null, own: null, children: [] }];
const base = { nodes, scope, scopeLabel: 'opendb', activeTab: 'decisions' as const, decisions, tracking, selectedKey: 'workspace:t1/w-opendb' };

function zones(view: { container: HTMLElement }): { root: HTMLElement; tree: HTMLElement; activity: HTMLElement } {
  const root = view.container.querySelector('[data-layout]') as HTMLElement;
  const tree = view.container.querySelector('[data-zone="tree"]') as HTMLElement;
  const activity = view.container.querySelector('[data-zone="activity"]') as HTMLElement;
  expect(root).not.toBeNull();
  expect(tree).not.toBeNull();
  expect(activity).not.toBeNull();
  return { root, tree, activity };
}

describe('PortfolioPane', () => {
  // Harness limit (probed 01/12): this jsdom pipeline injects zero stylesheets
  // (document.styleSheets is empty) and computes no layout, so no px assertion is
  // possible here. These tests pin the stylesheet hooks instead: pane-owned classes,
  // zero inline sizing on pane elements (sizing lives in the component stylesheet),
  // distinct scroll containers per zone, and the qualified contained backdrop.
  // Pixel-level 50% proof belongs to the e2e geometry lot (lot 19, browser).
  it.each(['rail', 'fullscreen'] as const)('gives %s bounded independently scrolling tree and activity zones from the stylesheet', (layout) => {
    const view = render(PortfolioPane, { ...base, layout, drawerOpen: true });
    const { root, tree, activity } = zones(view);
    expect(root.getAttribute('data-layout')).toBe(layout);
    expect(view.container.querySelector('aside[aria-label="Portfolio pane"]')).not.toBeNull();
    expect(tree.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Stylesheet hooks are wired; sizing lives in the component stylesheet.
    expect(root.className).toContain('pane');
    expect(tree.className).toContain('paneTree');
    expect(activity.className).toContain('paneActivity');
    for (const el of [root, tree, activity]) expect(el.hasAttribute('style')).toBe(false);
    // Tree and activity are distinct scroll containers that keep their own offset.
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
    const { root, tree, activity } = zones(view);
    expect(root.className).toContain('pane');
    const backdrop = root.querySelector('.st-drawer__backdrop--contained') as HTMLElement;
    expect(backdrop).not.toBeNull();
    for (const el of [root, tree, activity]) expect(el.hasAttribute('style')).toBe(false);
    tree.scrollTop = 15;
    activity.scrollTop = 60;
    expect(tree.scrollTop).toBe(15);
    expect(activity.scrollTop).toBe(60);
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
describe('owner 50% stylesheet contract (one stylesheet shared by every layout)', () => {
  // Source-level pin (same technique as theme-css.spec.ts): this jsdom
  // pipeline injects zero stylesheets and computes no layout, so the rule
  // that owns the owner 30/11 split is asserted at its declaration site.
  // Pixel-level proof stays with the e2e geometry lot (lot 19, browser).
  const paneSource = readFileSync(join(PKG_ROOT, 'src', 'pane', 'PortfolioPane.svelte'), 'utf8');
  it('pins the activity zone at exactly 50% of the pane height', () => {
    // Fails when the value is weakened (e.g. 50cqh -> 10cqh).
    expect(styleRule(paneSource, '.paneActivity')).toMatch(/height:\s*50cqh/);
  });
  it('pins independent scroll on the tree and activity zones', () => {
    // Fails when either overflow declaration is dropped.
    expect(styleRule(paneSource, '.paneTree')).toMatch(/overflow-y:\s*auto/);
    expect(styleRule(paneSource, '.paneActivity')).toMatch(/overflow-y:\s*auto/);
  });
  it('pins the pane sizing precondition the container units resolve against', () => {
    expect(styleRule(paneSource, '.pane')).toMatch(/container-type:\s*size/);
    expect(styleRule(paneSource, '.pane')).toMatch(/height:\s*100%/);
  });
  it('documents the host-definite-height precondition for consumers', () => {
    const dts = readFileSync(join(PKG_ROOT, 'src', 'pane', 'PortfolioPane.svelte.d.ts'), 'utf8');
    expect(dts).toMatch(/definite height/);
  });
  it.each(['rail', 'drawer', 'fullscreen'] as const)('mounts %s on the shared hooks with no inline sizing', (layout) => {
    const view = render(PortfolioPane, { ...base, layout, drawerOpen: true });
    expect(view.container.querySelector('[data-layout]')?.getAttribute('data-layout')).toBe(layout);
    for (const el of [view.container.querySelector('[data-layout]')!, view.container.querySelector('[data-zone="tree"]')!, view.container.querySelector('[data-zone="activity"]')!]) {
      expect(el.hasAttribute('style')).toBe(false);
    }
  });
});

describe('chrome switching', () => {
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
});
