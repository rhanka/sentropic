import { describe, expect, it } from 'vitest';
import { closeDrawer, collapseBranch, createPaneState, openDrawer, selectScope, setConversation, setPlacement, setTab, toggleFold, type PaneControllerState } from '../src/pane/state.js';
import type { PaneScope } from '../src/pane/types.js';

const SCOPE_A: PaneScope = { kind: 'workspace', tenantId: 't1', workspaceId: 'w-opendb' };
const SCOPE_B: PaneScope = { kind: 'agent', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'agent-b' };
const seeded = (): PaneControllerState => ({ ...createPaneState({ scope: SCOPE_A }), activeTab: 'tracking', expanded: ['a'], conversationId: 'conv-1', drawerOpen: true, filter: 'op' });

describe('pane state — scope/tab/folds independent of session and placement', () => {
  it('selects scope without touching tab, conversation, drawer or folds', () => {
    const next = selectScope(seeded(), SCOPE_B);
    expect(next.scope).toEqual(SCOPE_B);
    expect(next.activeTab).toBe('tracking');
    expect(next.conversationId).toBe('conv-1');
    expect(next.drawerOpen).toBe(true);
    expect(next.expanded).toEqual(['a']);
  });
  it('switches tab and folds without touching scope, and starts folded', () => {
    expect(createPaneState({ scope: SCOPE_A }).expanded).toEqual([]);
    const tabbed = setTab(seeded(), 'decisions');
    expect(tabbed.scope).toEqual(SCOPE_A);
    expect(tabbed.expanded).toEqual(['a']);
    expect(toggleFold(tabbed, 'b').expanded).toEqual(['a', 'b']);
    expect(toggleFold(toggleFold(tabbed, 'b'), 'b').expanded).toEqual(['a']);
  });
  it('changes session and placement chrome without touching scope, tab or folds', () => {
    const moved = setConversation(seeded(), 'conv-2');
    expect(moved.conversationId).toBe('conv-2');
    expect(moved.scope).toEqual(SCOPE_A);
    const placed = setPlacement(setConversation(seeded(), 'conv-2'), 'rail');
    expect(placed.placement).toBe('rail');
    expect(placed.scope).toEqual(SCOPE_A);
    expect(placed.activeTab).toBe('tracking');
    expect(placed.expanded).toEqual(['a']);
    expect(placed.conversationId).toBe('conv-2');
  });
  it('restores the trigger focus on drawer close', () => {
    const opened = openDrawer(createPaneState({ scope: SCOPE_A }), 'trigger-portfolios');
    expect(opened.drawerOpen).toBe(true);
    const closed = closeDrawer(openDrawer({ ...opened, focusedKey: 'row-b' }, 'trigger-x'));
    expect(closed.state.drawerOpen).toBe(false);
    expect(closed.restoreKey).toBe('trigger-x');
    expect(closed.state.scope).toEqual(SCOPE_A);
  });
  it('keeps a visible focus target when collapsing its branch', () => {
    const s = { ...seeded(), focusedKey: 'a/b' as string | null };
    const collapsed = collapseBranch(s, 'a', 'tree-root');
    expect(collapsed.state.expanded).not.toContain('a');
    expect(collapsed.restoreKey).toBe('tree-root');
    const kept = collapseBranch({ ...s, focusedKey: 'z' }, 'a', 'tree-root');
    expect(kept.restoreKey).toBe('z');
    const itself = collapseBranch({ ...s, focusedKey: 'a' }, 'a', 'tree-root');
    expect(itself.restoreKey).toBe('a');
    expect(itself.state.focusedKey).toBe('a');
  });
});
