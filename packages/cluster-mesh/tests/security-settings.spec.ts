import { describe, expect, it } from 'vitest';
import type { SecuritySettings } from '../src/security/contract.js';
import { createMemorySecurityStore } from '../src/security/memory.js';
import { createSecurity } from '../src/security/security.js';
import { resolveSecuritySettings, SecuritySettingsError, type ActionRules } from '../src/security/settings.js';

const actions: ActionRules = {
  publish: { perMinute: { default: 10, min: 1, max: 60 }, perDay: { default: 200, min: 1, max: 5000 } },
  open: { perMinute: { default: 5, min: 1, max: 60 }, perDay: { default: 20, min: 1, max: 5000 } },
};
const fieldOf = (input: unknown, rules = actions): string => {
  try {
    resolveSecuritySettings(input, rules);
  } catch (error) {
    if (error instanceof SecuritySettingsError) return error.field;
    throw error;
  }
  return 'accepted';
};

describe('security settings', () => {
  it('gives the defaults when nothing is set', () => {
    const defaults = {
      limits: { publish: { perMinute: 10, perDay: 200 }, open: { perMinute: 5, perDay: 20 } },
      suspension: { stepsMinutes: [5, 15, 60, 240, 1440], rememberHours: 24 },
    };
    expect(resolveSecuritySettings(undefined, actions)).toEqual(defaults);
    expect(resolveSecuritySettings({ limits: { open: {} }, suspension: {} }, actions)).toEqual(defaults);
  });

  it('changes only what is set', () => {
    const settings = resolveSecuritySettings({ limits: { publish: { perDay: 5000 } }, suspension: { stepsMinutes: [1, 10080] } }, actions);
    expect(settings.limits).toEqual({ publish: { perMinute: 10, perDay: 5000 }, open: { perMinute: 5, perDay: 20 } });
    expect(settings.suspension).toEqual({ stepsMinutes: [1, 10080], rememberHours: 24 });
  });

  it('resolves an hourly quota with no minute quota and enforces its ceiling', () => {
    const lookup = { lookup: { perHour: { default: 30, min: 1, max: 60 }, perDay: { default: 100, min: 1, max: 600 } } };
    expect(resolveSecuritySettings(undefined, lookup).limits.lookup).toEqual({ perHour: 30, perDay: 100 });
    expect(fieldOf({ limits: { lookup: { perHour: 61 } } }, lookup)).toBe('limits.lookup.perHour');
    expect(fieldOf({ limits: { lookup: { perHour: 31, perDay: 30 } } }, lookup)).toBe('limits.lookup.perHour');
    expect(fieldOf({ limits: { lookup: { perMinute: 1 } } }, lookup)).toBe('limits.lookup.perMinute');
  });

  it.each([
    [null, ''],
    [[], ''],
    [new Date(0), ''],
    [{ limits: new Map() }, 'limits'],
    [{ suspension: /invalid/ }, 'suspension'],
    [{ limit: {} }, 'limit'],
    [{ limits: { publsh: {} } }, 'limits.publsh'],
    [{ limits: { toString: {} } }, 'limits.toString'],
    [{ limits: { publish: 10 } }, 'limits.publish'],
    [{ limits: { publish: { perHour: 1 } } }, 'limits.publish.perHour'],
    [{ limits: { publish: { perMinute: 0 } } }, 'limits.publish.perMinute'],
    [{ limits: { publish: { perMinute: '10' } } }, 'limits.publish.perMinute'],
    [{ limits: { open: { perDay: 5001 } } }, 'limits.open.perDay'],
    [{ limits: { open: { perDay: 1.5 } } }, 'limits.open.perDay'],
    [{ limits: { open: { perMinute: 11, perDay: 10 } } }, 'limits.open.perMinute'],
    [{ suspension: { administrator: false } }, 'suspension.administrator'],
    [{ suspension: { rememberHours: 23 } }, 'suspension.rememberHours'],
    [{ suspension: { rememberHours: null } }, 'suspension.rememberHours'],
    [{ suspension: { stepsMinutes: [] } }, 'suspension.stepsMinutes'],
    [{ suspension: { stepsMinutes: Array.from({ length: 11 }, (_, index) => index + 1) } }, 'suspension.stepsMinutes'],
    [{ suspension: { stepsMinutes: [5, 10081] } }, 'suspension.stepsMinutes[1]'],
    [{ suspension: { stepsMinutes: [5, null] } }, 'suspension.stepsMinutes[1]'],
    [{ suspension: { stepsMinutes: [5, 15, 15] } }, 'suspension.stepsMinutes[2]'],
  ])('names the wrong setting in %j', (input, field) => {
    expect(fieldOf(input)).toBe(field);
  });

  it('also refuses a default outside the bounds of the application', () => {
    expect(fieldOf({}, { open: { ...actions.open!, perDay: { default: 0, min: 1, max: 9 } } })).toBe('limits.open.perDay');
  });

  it('requires resolved settings even when called with raw JavaScript values', () => {
    const store = createMemorySecurityStore();
    const settings = {
      limits: { open: { perHour: 0, perDay: 20 } },
      suspension: { stepsMinutes: [5, 5], rememberHours: 0 },
    } as unknown as SecuritySettings;
    expect(() => createSecurity({ app: 'pages', settings, store })).toThrow(SecuritySettingsError);
    expect(() => createSecurity({ app: 'pages', settings: resolveSecuritySettings(undefined, actions), store })).not.toThrow();
  });

  it('keeps a positive floor even if a host declares zero as a limit', () => {
    const rules = { open: { perDay: { default: 0, min: 0, max: 100 } } };
    expect(fieldOf(undefined, rules)).toBe('limits.open.perDay');
  });

  it('rejects an invalid action key in the host rules', () => {
    expect(() => resolveSecuritySettings(undefined, { 'bad action': actions.open! })).toThrow('limits action names');
  });

  it('accepts a plain object with no prototype and equal limits', () => {
    const open: unknown = Object.assign(Object.create(null), { perMinute: 5, perDay: 5 });
    expect(resolveSecuritySettings({ limits: { open } }, actions).limits.open).toEqual({ perMinute: 5, perDay: 5 });
  });

  it('tells the accepted numbers', () => {
    expect(() => resolveSecuritySettings({ limits: { open: { perMinute: 61 } } }, actions))
      .toThrow('security: limits.open.perMinute must be a whole number from 1 to 60');
  });
});
