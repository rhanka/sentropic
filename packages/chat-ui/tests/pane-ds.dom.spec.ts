import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRow, Drawer, ScopePanel, Tabs, mostSevereDecision } from '@sentropic/design-system-svelte';

afterEach(cleanup);

describe('pane design system contract', () => {
  it('renders AgentRow with two-button semantics and bubbled decision', () => {
    expect(mostSevereDecision(['awaiting', null, 'blocking'])).toBe('blocking');
    expect(mostSevereDecision([null, undefined])).toBeNull();
    const { container } = render(AgentRow, {
      name: 'Agent B', role: 'builder', status: 'success', childCount: 2,
      decision: 'blocking', pinned: true, onOpenConversation: () => {},
    });
    const row = container.querySelector('.st-agentRow');
    expect(row?.getAttribute('data-decision')).toBe('blocking');
    expect(screen.getByLabelText('Expand Agent B')).not.toBeNull();
    expect(screen.getByLabelText('Ouvrir la conversation Agent B')).not.toBeNull();
    expect(screen.getByLabelText('2 sub-agents')).not.toBeNull();
    expect(screen.getByLabelText('Pinned Agent B')).not.toBeNull();
    expect(row?.textContent).toContain('Agent B');
    expect(row?.textContent).toContain('builder');
    expect(screen.getByRole('img', { name: 'Partielle' }).getAttribute('data-sign')).toBe('blocking');
  });

  it('renders ScopePanel controlled tab with answer and dossier intents', () => {
    const { container } = render(ScopePanel, {
      scope: { kind: 'workspace', id: 't1/w-opendb', label: 'opendb' },
      activeTab: 'decisions',
      decisions: [{ id: 'd1', title: 'Choose A', severity: 'blocking' }],
    });
    expect(container.querySelector('section[aria-label="Workspace opendb"]')).not.toBeNull();
    expect(screen.getByRole('tab', { name: 'Décisions' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Choose A')).not.toBeNull();
    expect(screen.getByLabelText('Répondre à « Choose A »')).not.toBeNull();
    expect(screen.getByLabelText('Ouvrir le dossier « Choose A »')).not.toBeNull();
  });

  it('keeps ScopePanel empty distinct from unavailable', () => {
    const scope = { kind: 'agent' as const, id: 't1/w-opendb/a', label: 'A' };
    render(ScopePanel, { scope, activeTab: 'tracking', tracking: [] });
    expect(screen.getByText('Aucun suivi')).not.toBeNull();
    cleanup();
    render(ScopePanel, { scope, activeTab: 'tracking', sourceState: 'unavailable' });
    expect(screen.getByText('Indisponible')).not.toBeNull();
  });

  it('contains the drawer backdrop and keeps tabs controlled opt-in', async () => {
    const { container } = render(Drawer, { open: true, title: 'Portfolios', side: 'left', contained: true });
    expect(container.querySelector('.st-drawer__backdrop--contained')).not.toBeNull();
    cleanup();
    const items = [
      { value: 'a', label: 'A', content: 'AA' },
      { value: 'b', label: 'B', content: 'BB' },
    ];
    const tabs = render(Tabs, { items, activeValue: 'b', controlled: true });
    expect(screen.getByRole('tab', { name: 'B' }).getAttribute('aria-selected')).toBe('true');
    await tabs.rerender({ items, activeValue: 'a', controlled: true });
    expect(screen.getByRole('tab', { name: 'A' }).getAttribute('aria-selected')).toBe('true');
  });
});
