import { describe, expect, it } from 'vitest';
import { createConsentScopedRunnerController } from '../../src/workstation/runner/index.js';

describe('workstation/runner V8a record-driven and V8b consent-scoped controller', () => {
  it('starts only when enabled, enrolment active, and >=1 share active; tears down on zero shares or revoke', async () => {
    const events: string[] = [];
    const runner = createConsentScopedRunnerController({
      initialEnrolmentStatus: 'pending',
      startLink: () => {
        events.push('start');
      },
      stopLink: (reason) => {
        events.push(`stop:${reason}`);
      },
    });

    // Share consent alone while enrolment is pending must NOT start.
    expect((await runner.setShareActive('n-1', true)).running).toBe(false);
    expect(events).toEqual([]);

    // Active enrolment + active share starts once.
    expect((await runner.setEnrolmentStatus('active')).running).toBe(true);
    expect(events).toEqual(['start']);

    // Adding a second share stays running without restarting.
    await runner.setShareActive('n-2', true);
    expect(events).toEqual(['start']);

    // Dropping one share keeps running; dropping last share tears down.
    expect((await runner.setShareActive('n-1', false)).running).toBe(true);
    expect((await runner.setShareActive('n-2', false)).running).toBe(false);
    expect(events).toEqual(['start', 'stop:no-active-shares']);

    // Restart and verify revocation immediately stops the runner.
    await runner.setShareActive('n-3', true);
    expect((await runner.setEnrolmentStatus('revoked')).running).toBe(false);
    expect(events).toEqual(['start', 'stop:no-active-shares', 'start', 'stop:enrolment-not-active']);

    // Restart and verify kill flag immediately stops the runner.
    await runner.setEnrolmentStatus('active');
    expect((await runner.setRemoteControlEnabled(false)).running).toBe(false);
    expect(events).toEqual([
      'start',
      'stop:no-active-shares',
      'start',
      'stop:enrolment-not-active',
      'start',
      'stop:remote-control-disabled',
    ]);
  });
});
