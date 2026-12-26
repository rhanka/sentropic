import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PortfolioPane from '../src/pane/PortfolioPane.svelte';
import type { PaneItem } from '../src/pane/props.js';
import type { PaneRow } from '../src/pane/types.js';

const PKG_ROOT = resolve(__dirname, '..');

/** Extract one rule body from the component <style> block; fails when the selector is absent. */
function styleRule(source: string, selector: string): string {
  const style = source.slice(source.indexOf('<style>'), source.indexOf('</style>'));
  const start = style.indexOf(`${selector} {`);
  expect(start, `missing ${selector} rule in PortfolioPane.svelte <style>`).toBeGreaterThan(-1);
  return style.slice(start, style.indexOf('}', start));
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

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

/** The dynamic split travels as a custom property only; no sizing declaration may sit inline. */
function expectCleanInlineStyles(root: HTMLElement, tree: HTMLElement, activity: HTMLElement): void {
  for (const el of [tree, activity]) expect(el.hasAttribute('style')).toBe(false);
  const separator = root.parentElement?.querySelector('[role="separator"]') ?? root.querySelector('[role="separator"]');
  if (separator !== null) expect(separator.hasAttribute('style')).toBe(false);
  const inline = root.getAttribute('style') ?? '';
  expect(inline, 'pane root carries only the --pane-split custom property').toMatch(/--pane-split/);
  expect(root.style.length, 'no inline sizing declaration on the pane root').toBe(1);
}

describe('PortfolioPane', () => {
  const agent: PaneItem = {
    ...nodes[0], key: 'agent-a', kind: 'agent', label: 'Agent A', role: 'builder',
  };

  it('selects the agent scope on row activation by default', async () => {
    const onSelect = vi.fn();
    const onOpenConversation = vi.fn();
    render(PortfolioPane, { ...base, layout: 'rail', nodes: [agent], onSelect, onOpenConversation });

    await fireEvent.click(screen.getByText(agent.label));
    expect(onSelect.mock.calls).toEqual([[agent.key]]);
    expect(onOpenConversation).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: /conversation/i }));
    expect(onOpenConversation.mock.calls).toEqual([[agent.key]]);
    expect(onSelect.mock.calls).toEqual([[agent.key]]);
  });

  it('selects the session scope before opening when row activation opts in', async () => {
    const actions: string[] = [];
    const session = { ...agent, role: null, renderSession: vi.fn() };
    render(PortfolioPane, {
      ...base, layout: 'rail', nodes: [session], openOnActivate: true,
      words: {
        title: 'Sessions', navigation: 'Sessions', expand: 'Expand', collapse: 'Collapse',
        open: 'Open', resize: 'Resize', decisions: 'Decisions', tracking: 'Tracking',
        decisionsUnavailable: 'Decisions unavailable', trackingUnavailable: 'Tracking unavailable',
      },
      onSelect: key => actions.push(`select ${key}`),
      onOpenConversation: key => actions.push(`open ${key}`),
    });

    await fireEvent.click(screen.getByRole('button', { name: session.label }));
    expect(actions).toEqual([`select ${session.key}`, `open ${session.key}`]);
  });

  // Harness limit (probed 01/12): this jsdom pipeline injects zero stylesheets
  // (document.styleSheets is empty) and computes no layout, so no px assertion is
  // possible here. These tests pin the stylesheet hooks instead: pane-owned classes,
  // a single custom property for the dynamic split (never inline sizing), distinct
  // scroll containers per zone, and the qualified contained backdrop.
  // Pixel-level 30% proof belongs to the e2e geometry lot (lot 19, browser).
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
    expectCleanInlineStyles(root, tree, activity);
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
    expectCleanInlineStyles(root, tree, activity);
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
describe('owner 30% resizable split (one stylesheet shared by every layout)', () => {
  // Source-level pin (same technique as theme-css.spec.ts): this jsdom
  // pipeline injects zero stylesheets and computes no layout, so the rule
  // that owns the owner 01/12 split is asserted at its declaration site.
  // Pixel-level proof stays with the e2e geometry lot (lot 19, browser).
  const paneSource = readFileSync(join(PKG_ROOT, 'src', 'pane', 'PortfolioPane.svelte'), 'utf8');
  it('pins the activity zone at 30% of the pane height by default', () => {
    // Fails when the value is weakened (e.g. 30 -> 50) or the custom property is dropped.
    const rule = styleRule(paneSource, '.paneActivity');
    expect(rule).toMatch(/var\(--pane-split/);
    expect(rule).toMatch(/--pane-split,\s*30/);
  });
  it('pins the 20-50 clamp in the stylesheet', () => {
    // Fails when the band is widened or the clamp is dropped.
    expect(styleRule(paneSource, '.paneActivity')).toMatch(/clamp\(20/);
    expect(styleRule(paneSource, '.paneActivity')).toMatch(/,\s*50\)/);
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
  it('pins a clean separator with no overflow', () => {
    const rule = styleRule(paneSource, '.paneSplit');
    expect(rule).toMatch(/cursor:\s*row-resize/);
    expect(rule).toMatch(/var\(--st-semantic-border-subtle/);
  });
  it('documents the host-definite-height precondition for consumers', () => {
    const dts = readFileSync(join(PKG_ROOT, 'src', 'pane', 'PortfolioPane.svelte.d.ts'), 'utf8');
    expect(dts).toMatch(/definite height/);
  });
  it.each(['rail', 'drawer', 'fullscreen'] as const)('mounts %s on the shared hooks with a clean separator and no inline sizing', (layout) => {
    const view = render(PortfolioPane, { ...base, layout, drawerOpen: true });
    expect(view.container.querySelector('[data-layout]')?.getAttribute('data-layout')).toBe(layout);
    const { root, tree, activity } = zones(view);
    expectCleanInlineStyles(root, tree, activity);
    const separator = view.container.querySelector('[role="separator"]') as HTMLElement;
    expect(separator).not.toBeNull();
    expect(tree.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(separator.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('split separator interactions', () => {
  it('exposes the separator with its 20-50 band and current value', () => {
    render(PortfolioPane, { ...base, layout: 'rail' });
    const separator = screen.getByRole('separator');
    expect(document.getElementById(separator.getAttribute('aria-controls')!)?.dataset.zone).toBe('activity');
    expect(separator.getAttribute('aria-valuetext')).toBe('30%');
    expect(separator.getAttribute('aria-valuemin')).toBe('20');
    expect(separator.getAttribute('aria-valuemax')).toBe('50');
    expect(separator.getAttribute('aria-valuenow')).toBe('30');
    expect(separator.getAttribute('aria-orientation')).toBe('horizontal');
    expect(separator.getAttribute('tabindex')).toBe('0');
  });
  it('resizes with Arrow keys in 5-point steps', async () => {
    render(PortfolioPane, { ...base, layout: 'rail' });
    const separator = screen.getByRole('separator');
    await fireEvent.keyDown(separator, { key: 'ArrowDown' });
    expect(separator.getAttribute('aria-valuenow')).toBe('25');
    await fireEvent.keyDown(separator, { key: 'ArrowUp' });
    await fireEvent.keyDown(separator, { key: 'ArrowUp' });
    expect(separator.getAttribute('aria-valuenow')).toBe('35');
  });
  it('clamps keyboard resize at 20 and 50', async () => {
    render(PortfolioPane, { ...base, layout: 'rail' });
    const separator = screen.getByRole('separator');
    await fireEvent.keyDown(separator, { key: 'Home' });
    expect(separator.getAttribute('aria-valuenow')).toBe('20');
    await fireEvent.keyDown(separator, { key: 'ArrowDown' });
    expect(separator.getAttribute('aria-valuenow')).toBe('20');
    await fireEvent.keyDown(separator, { key: 'End' });
    expect(separator.getAttribute('aria-valuenow')).toBe('50');
    await fireEvent.keyDown(separator, { key: 'ArrowUp' });
    expect(separator.getAttribute('aria-valuenow')).toBe('50');
  });
  it('resizes with pointer drag against the pane height', async () => {
    const view = render(PortfolioPane, { ...base, layout: 'rail' });
    const root = view.container.querySelector('[data-layout]') as HTMLElement;
    root.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 400, right: 300, height: 400, width: 300, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const separator = screen.getByRole('separator');
    await fireEvent.pointerDown(separator, { clientY: 280 });
    expect(separator.getAttribute('aria-valuenow')).toBe('30');
    await fireEvent.pointerMove(separator, { clientY: 240 });
    expect(separator.getAttribute('aria-valuenow')).toBe('40');
    await fireEvent.pointerMove(separator, { clientY: 100 });
    expect(separator.getAttribute('aria-valuenow')).toBe('50');
    await fireEvent.pointerMove(separator, { clientY: 390 });
    expect(separator.getAttribute('aria-valuenow')).toBe('20');
    await fireEvent.pointerUp(separator);
  });
  it('remembers the proportion across mounts', async () => {
    const first = render(PortfolioPane, { ...base, layout: 'rail' });
    expect(localStorage.getItem('sentropic.chat-ui.pane.split')).toBeNull();
    expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('30');
    await fireEvent.keyDown(screen.getByRole('separator'), { key: 'ArrowUp' });
    await fireEvent.keyDown(screen.getByRole('separator'), { key: 'ArrowUp' });
    expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('40');
    first.unmount();
    cleanup();
    render(PortfolioPane, { ...base, layout: 'fullscreen' });
    expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('40');
  });
  it('renders no placeholder text markers', () => {
    const view = render(PortfolioPane, { ...base, layout: 'rail' });
    const text = view.container.textContent ?? '';
    expect(text).not.toContain('(?)');
    expect(text).not.toContain('[ailleurs]');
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

it('starts Remote activity open when its sources are unavailable', async () => {
  const words = {
    title: '', navigation: 'Sessions', resize: 'Resize', expand: 'Expand', collapse: 'Collapse', open: 'Open',
    decisions: 'Decisions', tracking: 'Tracking', activityTabs: 'Decisions and tracking',
    decisionsUnavailable: 'Decisions unavailable', trackingUnavailable: 'Tracking unavailable',
  };
  const props = { ...base, layout: 'rail' as const, decisions: [], tracking: [], sourceState: 'unavailable' as const, words };
  const view = render(PortfolioPane, props);
  expect(zones(view).activity.hidden).toBe(false);
  expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('30');
  expect(screen.getByRole('status').textContent).toBe(words.decisionsUnavailable);
  await view.rerender({ ...props, tracking });
  expect(zones(view).activity.hidden).toBe(false);
});
