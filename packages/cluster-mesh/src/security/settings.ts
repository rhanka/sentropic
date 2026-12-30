import type { SecuritySettings } from './contract.js';

/** A whole number that the operator may set, from `min` to `max`. */
export interface NumberRule {
  readonly default: number;
  readonly min: number;
  readonly max: number;
}

/** The actions that the application limits, each with its own numbers. */
export type ActionRules = Readonly<Record<string, {
  readonly perMinute?: NumberRule; readonly perHour?: NumberRule; readonly perDay: NumberRule;
}>>;

/** `field` is the path of the wrong setting, such as `limits.publish.perMinute`; empty for the settings as a whole. */
export class SecuritySettingsError extends Error {
  readonly field: string;
  constructor(field: string, problem: string) {
    super(`security: ${field || 'settings'} ${problem}`);
    this.name = 'SecuritySettingsError';
    this.field = field;
  }
}

const DEFAULT_STEPS = [5, 15, 60, 240, 1440];
const MAX_STEPS = 10;
const STEP: NumberRule = { default: 5, min: 1, max: 10_080 };
const REMEMBER: NumberRule = { default: 24, min: 24, max: 720 };

const inside = (field: string, name: string): string => (field ? `${field}.${name}` : name);

/** The object at this path, empty when absent. A name that nobody reads is refused. */
const block = (value: unknown, field: string, names: readonly string[]): Readonly<Record<string, unknown>> => {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null) throw new SecuritySettingsError(field, 'must be a plain object');
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new SecuritySettingsError(field, 'must be a plain object');
  for (const name of Object.keys(value)) {
    if (!names.includes(name)) throw new SecuritySettingsError(inside(field, name), 'is not a known setting');
  }
  return value as Record<string, unknown>;
};

const whole = (value: unknown, field: string, rule: NumberRule): number => {
  const number = value === undefined ? rule.default : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < rule.min || number > rule.max) {
    throw new SecuritySettingsError(field, `must be a whole number from ${rule.min} to ${rule.max}`);
  }
  return number;
};

const steps = (value: unknown, field: string): readonly number[] => {
  const list = value === undefined ? DEFAULT_STEPS : value;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_STEPS) {
    throw new SecuritySettingsError(field, `must be a list of 1 to ${MAX_STEPS} numbers`);
  }
  const minutes = Array.from(list, (step: unknown, index) => whole(step ?? null, `${field}[${index}]`, STEP));
  const falls = minutes.findIndex((step, index) => index > 0 && step <= minutes[index - 1]!);
  if (falls > 0) throw new SecuritySettingsError(`${field}[${falls}]`, 'must be greater than the step before');
  return Object.freeze(minutes);
};

/** Reads the settings of the operator over the defaults. A wrong one throws an error that names it. */
export const resolveSecuritySettings = (input: unknown, actions: ActionRules): SecuritySettings => {
  const root = block(input, '', ['limits', 'suspension']);
  const limits = block(root.limits, 'limits', Object.keys(actions));
  const suspension = block(root.suspension, 'suspension', ['stepsMinutes', 'rememberHours']);
  return Object.freeze({
    limits: Object.freeze(Object.fromEntries(Object.entries(actions).map(([action, rules]) => {
      const field = `limits.${action}`;
      const names = ['perDay', ...(rules.perMinute ? ['perMinute'] : []), ...(rules.perHour ? ['perHour'] : [])];
      const given = block(Object.hasOwn(limits, action) ? limits[action] : undefined, field, names);
      const perMinute = rules.perMinute && whole(given.perMinute, `${field}.perMinute`, rules.perMinute);
      const perHour = rules.perHour && whole(given.perHour, `${field}.perHour`, rules.perHour);
      const perDay = whole(given.perDay, `${field}.perDay`, rules.perDay);
      if (perMinute !== undefined && perMinute > perDay) throw new SecuritySettingsError(`${field}.perMinute`, 'must not exceed perDay');
      if (perHour !== undefined && perHour > perDay) throw new SecuritySettingsError(`${field}.perHour`, 'must not exceed perDay');
      if (perMinute !== undefined && perHour !== undefined && perMinute > perHour) {
        throw new SecuritySettingsError(`${field}.perMinute`, 'must not exceed perHour');
      }
      return [action, Object.freeze({
        ...(perMinute === undefined ? {} : { perMinute }), ...(perHour === undefined ? {} : { perHour }), perDay,
      })];
    }))),
    suspension: Object.freeze({
      stepsMinutes: steps(suspension.stepsMinutes, 'suspension.stepsMinutes'),
      rememberHours: whole(suspension.rememberHours, 'suspension.rememberHours', REMEMBER),
    }),
  });
};
