import { describe, expect, it } from 'vitest';
import { detectHostModal, detectNamedHostModal } from '../../src/workstation/terminal/modal-detectors.js';

const CODEX_HOOKS_REVIEW_SCREEN = [
  'Hooks need review',
  'Review plugin hooks',
  '❯ 1. Review hooks',
  '  2. Trust',
  '  3. Continue without trusting (hooks won\'t run)',
].join('\n');

const VIBE_UPDATE_MODAL_SCREEN = [
  'A new Vibe release is available',
  '❯ Update now',
  '  Continue with current version',
].join('\n');

describe('workstation/terminal modal detector help texts (h2a REVIEW-1229-r4 restoration)', () => {
  it('cli-hooks-review-required hint keeps the Codex non-trusting escape hatch and its caveat', () => {
    const modal = detectNamedHostModal(CODEX_HOOKS_REVIEW_SCREEN, 'codex');
    expect(modal?.code).toBe('cli-hooks-review-required');
    expect(modal?.hint).toContain('Continue without trusting');
    expect(modal?.hint).toContain("3. Continue without trusting (hooks won't run)");
    expect(modal?.hint).toContain('persistence not verified');
    expect(modal?.hint).toContain('review and approve hooks once interactively in this workspace');
  });

  it('cli-update-modal-blocking (Vibe) hint keeps the runnable command, the env var and the config key', () => {
    const modal = detectNamedHostModal(VIBE_UPDATE_MODAL_SCREEN, 'vibe');
    expect(modal?.code).toBe('cli-update-modal-blocking');
    expect(modal?.hint).toContain('vibe update');
    expect(modal?.hint).toContain('VIBE_ENABLE_UPDATE_CHECKS=false');
    expect(modal?.hint).toContain('enable_update_checks = false');
  });

  it('detectHostModal surfaces the same restored hints through the public entry point', () => {
    const hooks = detectHostModal(CODEX_HOOKS_REVIEW_SCREEN, 'codex');
    expect(hooks?.code).toBe('cli-hooks-review-required');
    expect(hooks?.hint).toContain('Continue without trusting');
    expect(hooks?.hint).toContain('persistence not verified');
    const vibe = detectHostModal(VIBE_UPDATE_MODAL_SCREEN, 'vibe');
    expect(vibe?.code).toBe('cli-update-modal-blocking');
    expect(vibe?.hint).toContain('vibe update');
    expect(vibe?.hint).toContain('VIBE_ENABLE_UPDATE_CHECKS=false');
    expect(vibe?.hint).toContain('enable_update_checks = false');
  });
});
