import type { ActiveTab, PaneScope } from './types.js';
export type PanePlacement = 'drawer' | 'rail';
export type PaneControllerState = { scope: PaneScope | null; activeTab: ActiveTab; expanded: string[]; filter: string; drawerOpen: boolean; placement: PanePlacement; conversationId: string | null; focusedKey: string | null; focusReturnKey: string | null; answerDrafts: Record<string, string>; conversationDraft: string };
export function createPaneState(init?: Partial<PaneControllerState>): PaneControllerState {
  return { scope: null, activeTab: 'decisions', expanded: [], filter: '', drawerOpen: false, placement: 'drawer', conversationId: null, focusedKey: null, focusReturnKey: null, answerDrafts: {}, conversationDraft: '', ...init };
}
export function selectScope(state: PaneControllerState, scope: PaneScope): PaneControllerState {
  return { ...state, scope };
}
export function setTab(state: PaneControllerState, activeTab: ActiveTab): PaneControllerState {
  return { ...state, activeTab };
}
export function toggleFold(state: PaneControllerState, key: string): PaneControllerState {
  const expanded = state.expanded.includes(key) ? state.expanded.filter((k) => k !== key) : [...state.expanded, key];
  return { ...state, expanded };
}
export function setConversation(state: PaneControllerState, conversationId: string | null): PaneControllerState {
  return { ...state, conversationId };
}
export function setPlacement(state: PaneControllerState, placement: PanePlacement): PaneControllerState {
  return { ...state, placement };
}
export function openDrawer(state: PaneControllerState, triggerKey: string): PaneControllerState {
  return { ...state, drawerOpen: true, focusReturnKey: triggerKey };
}
export function closeDrawer(state: PaneControllerState): { state: PaneControllerState; restoreKey: string | null } {
  const restoreKey = state.focusReturnKey ?? state.focusedKey;
  return { state: { ...state, drawerOpen: false, focusedKey: restoreKey }, restoreKey };
}
export function collapseBranch(state: PaneControllerState, key: string, parentKey: string): { state: PaneControllerState; restoreKey: string | null } {
  const expanded = state.expanded.filter((k) => k !== key);
  const trapped = state.focusedKey !== null && (state.focusedKey === key || state.focusedKey.startsWith(`${key}/`));
  const restoreKey = trapped ? parentKey : state.focusedKey;
  return { state: { ...state, expanded, focusedKey: restoreKey }, restoreKey };
}
