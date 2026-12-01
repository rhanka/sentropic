import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PaneActivity from '../src/pane/PaneActivity.svelte';
import type { PaneRow } from '../src/pane/types.js';

afterEach(cleanup);

const scope = { kind: 'workspace' as const, tenantId: 't1', workspaceId: 'w-opendb' };
const decisions: PaneRow[] = [
  { id: 'd1', title: 'Choose A', impact: 'awaited', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' },
  { id: 'd2', title: 'Force B', impact: 'blocking', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' },
  { id: 'dU', title: 'Mull U', impact: 'undetermined', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: null },
];
const tracking: PaneRow[] = [{ id: 't1', title: 'Track T', impact: 'awaited', state: 'open', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' }];

describe('PaneActivity', () => {
  it('binds scope rows with answer and dossier intents, excluding unqualified rows', async () => {
    const onTabChange = vi.fn(); const onAnswer = vi.fn(); const onOpenDossier = vi.fn();
    const view = render(PaneActivity, { scope, scopeLabel: 'opendb', activeTab: 'decisions', decisions, tracking, onTabChange, onAnswer, onOpenDossier });
    expect(view.container.querySelector('section[aria-label="Workspace opendb"]')).not.toBeNull();
    expect(screen.getByText('Choose A')).not.toBeNull();
    expect(screen.queryByText('Mull U')).toBeNull();
    await fireEvent.click(screen.getByLabelText('Répondre à « Choose A »'));
    expect(onAnswer).toHaveBeenCalledWith('d1');
    await fireEvent.click(screen.getByLabelText('Ouvrir le dossier « Force B »'));
    expect(onOpenDossier).toHaveBeenCalledWith('d2');
    await fireEvent.click(screen.getByRole('tab', { name: 'Tracking' }));
    expect(onTabChange).toHaveBeenCalledWith('tracking');
    await view.rerender({ scope, scopeLabel: 'opendb', activeTab: 'tracking', decisions, tracking, onTabChange, onAnswer, onOpenDossier });
    expect(screen.getByText('Track T')).not.toBeNull();
  });
  it('keeps empty distinct from unavailable and focuses after answer', async () => {
    const onAnswer = vi.fn();
    const base = { scope, scopeLabel: 'opendb', decisions: [], tracking: [], onTabChange: vi.fn(), onAnswer, onOpenDossier: vi.fn() };
    render(PaneActivity, { ...base, activeTab: 'decisions' });
    expect(screen.getByText('Aucune décision')).not.toBeNull();
    cleanup();
    render(PaneActivity, { ...base, activeTab: 'tracking', sourceState: 'unavailable' });
    expect(screen.getByText('Indisponible')).not.toBeNull();
    cleanup();
    const two = render(PaneActivity, { ...base, activeTab: 'decisions', decisions });
    await fireEvent.click(screen.getByLabelText('Répondre à « Choose A »'));
    expect(onAnswer).toHaveBeenCalledWith('d1');
    await two.rerender({ ...base, activeTab: 'decisions', decisions: decisions.filter((d) => d.id !== 'd1') });
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Répondre à « Force B »'));
  });
});
