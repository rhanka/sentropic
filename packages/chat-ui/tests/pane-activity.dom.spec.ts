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
const trackingMixed: PaneRow[] = [
  ...tracking,
  { id: 't-done', title: 'Old T', impact: 'awaited', state: 'done', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' },
  { id: 't-cancel', title: 'Dropped T', impact: 'awaited', state: 'cancelled', portfolio: 'p', tenantId: 't1', workspaceId: 'w-opendb', agentRef: 'a' },
];

describe('PaneActivity', () => {
  it('binds scope rows with answer and dossier intents, listing unqualified rows', async () => {
    const onTabChange = vi.fn(); const onAnswer = vi.fn(); const onOpenDossier = vi.fn();
    const view = render(PaneActivity, { scope, scopeLabel: 'opendb', activeTab: 'decisions', decisions, tracking, onTabChange, onAnswer, onOpenDossier });
    expect(view.container.querySelector('section[aria-label="Workspace opendb"]')).not.toBeNull();
    expect(screen.getByText('Choose A')).not.toBeNull();
    expect(screen.getByText('Mull U')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Répondre à « Mull U »" })).toBeNull();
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
  it('announces loading and partial coverage with a retry path', async () => {
    const onRetry = vi.fn();
    const base = { scope, scopeLabel: 'opendb', decisions, tracking, onTabChange: vi.fn(), onAnswer: vi.fn(), onOpenDossier: vi.fn() };
    const loading = render(PaneActivity, { ...base, activeTab: 'decisions', sourceState: 'loading' as never });
    expect(loading.getByRole('status').textContent).toMatch(/Chargement/);
    cleanup();
    const partial = render(PaneActivity, { ...base, activeTab: 'decisions', sourceState: 'partial' as never, onRetry });
    expect(screen.getByText(/Couverture partielle/)).not.toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(partial.container.querySelector('section[aria-label="Workspace opendb"]')).not.toBeNull();
  });
  it('lists unqualified decisions without an answer action', async () => {
    const onAnswer = vi.fn(); const onOpenDossier = vi.fn();
    render(PaneActivity, { scope, scopeLabel: 'opendb', activeTab: 'decisions', decisions, tracking, onTabChange: vi.fn(), onAnswer, onOpenDossier });
    expect(screen.getByText('Mull U')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Répondre à « Mull U »" })).toBeNull();
    await fireEvent.click(screen.getByLabelText('Ouvrir le dossier « Mull U »'));
    expect(onOpenDossier).toHaveBeenCalledWith('dU');
    expect(onAnswer).not.toHaveBeenCalled();
  });
  it('moves focus to the list heading when the last decision settles', async () => {
    const onAnswer = vi.fn();
    const base = { scope, scopeLabel: 'opendb', tracking, onTabChange: vi.fn(), onAnswer, onOpenDossier: vi.fn() };
    const single = decisions.filter((d) => d.id === 'd1');
    const view = render(PaneActivity, { ...base, activeTab: 'decisions', decisions: single });
    await fireEvent.click(screen.getByLabelText('Répondre à « Choose A »'));
    expect(onAnswer).toHaveBeenCalledWith('d1');
    await view.rerender({ ...base, activeTab: 'decisions', decisions: [] });
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Décisions'));
    expect(screen.getByText('Aucune décision')).not.toBeNull();
  });
  it('hides done and cancelled tracking under an expandable group', async () => {
    const base = { scope, scopeLabel: 'opendb', decisions, tracking: trackingMixed, onTabChange: vi.fn(), onAnswer: vi.fn(), onOpenDossier: vi.fn() };
    render(PaneActivity, { ...base, activeTab: 'tracking' });
    expect(screen.getByText('Track T')).not.toBeNull();
    expect(screen.queryByText('Old T')).toBeNull();
    expect(screen.queryByText('Dropped T')).toBeNull();
    const toggle = screen.getByRole('button', { name: '2 faits ou annulés' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Old T')).not.toBeNull();
    expect(screen.getByText('Dropped T')).not.toBeNull();
    await fireEvent.click(toggle);
    expect(screen.queryByText('Old T')).toBeNull();
  });
  it('marks the region busy and clears rows while loading', async () => {
    const base = { scope, scopeLabel: 'opendb', decisions, tracking, onTabChange: vi.fn(), onAnswer: vi.fn(), onOpenDossier: vi.fn() };
    const view = render(PaneActivity, { ...base, activeTab: 'decisions', sourceState: 'loading' });
    // Busy-marked region with stale rows cleared: no live answer action on old data.
    expect(view.container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(view.container.querySelector('section[aria-label="Workspace opendb"]')).toBeNull();
    expect(screen.queryByText('Choose A')).toBeNull();
    expect(view.getByRole('status').textContent).toMatch(/Chargement/);
    await view.rerender({ ...base, activeTab: 'decisions', sourceState: 'ready' });
    expect(view.container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getByText('Choose A')).not.toBeNull();
  });
});

it('never infers a complete empty result, an open state, or a missing action', async () => {
  const words = { title: "", navigation: "", resize: "", expand: "", collapse: "", open: "",
    decisions: "Décisions", tracking: "Suivi", decisionsUnavailable: "Indisponible", trackingUnavailable: "Indisponible" };
  const base = { words, scope, scopeLabel: "opendb", decisions: [decisions[2]], tracking: [{ ...tracking[0], state: undefined }] };
  const view = render(PaneActivity, { ...base, activeTab: 'decisions', sourceState: 'partial' });
  expect(screen.queryByRole("heading", { name: "Aucune décision" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Dossier/i })).toBeNull();
  expect(screen.queryByText('Réessayer')).toBeNull();
  await view.rerender({ ...base, activeTab: 'tracking', sourceState: 'ready' });
  expect(screen.queryByText('open')).toBeNull();
  expect(screen.getByText('Track T')).not.toBeNull();
  await view.rerender({ ...base, activeTab: 'tracking', sourceState: 'unavailable' });
  expect(screen.queryByText('Track T')).toBeNull();
  expect(screen.getAllByRole('tab')).toHaveLength(2);
});
