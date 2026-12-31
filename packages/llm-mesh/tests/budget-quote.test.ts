import { describe, expect, it } from 'vitest';
import { modelProfiles } from '../src/catalog.js';
import { DEFAULT_MODEL_EQUIVALENCE_COUNCIL } from '../src/equivalence-council.js';
import * as mesh from '../src/index.js';
import { InMemoryRoutePlanner, type InMemoryRoutePlannerOptions } from '../src/route-planner.js';
import { RoutePlanError } from '../src/route-planner-state.js';
import { MAX_ROUTE_QUOTE_CANDIDATES, quoteRoute, RouteQuoteError } from '../src/route-quote.js';
import type {
  AccountDirectoryPort, EligibleAccountDescriptor, RoutePlan, RouteQuote, RouteQuoteInput,
} from '../src/routing-contracts.js';
import { InMemoryRoutePolicyProfiles, RoutePolicyError, DEFAULT_ROUTE_POLICY } from '../src/routing-policy.js';
import { CANONICAL_TARGET_ROUTE_MAPPINGS, RETIRED_ROUTING_MODEL_IDS } from '../src/routing-targets.js';
import { FakeRouteDirectory, routingSubject } from './fixtures/route-planner.js';

const NOW = new Date('2026-09-25T12:00:00Z');
const ceiling = { inputTokens: 1_000, outputTokens: 100_000 } as const;
const quoteInput = (requestedModel: string, extra: Partial<RouteQuoteInput> = {}): RouteQuoteInput => ({
  requestedModel, ceiling, now: NOW, ...extra,
});
// These legacy table/council scenarios explicitly select equivalence; default exact routing has separate coverage.
const selectedTableProfiles = () => {
  const profiles = new InMemoryRoutePolicyProfiles([{ name: 'selected-table', revision: 'selected-v1',
    policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true, rotateEquivalentAccounts: true } }]);
  profiles.activate('selected-table'); return profiles;
};
const selectedTablePlanner = (options: InMemoryRoutePlannerOptions) => new InMemoryRoutePlanner({ profiles: selectedTableProfiles(), ...options });
const selectedTableQuote = (...[input, options]: Parameters<typeof quoteRoute>) => quoteRoute(input, { profiles: selectedTableProfiles(), ...options });
const fixedClock = { now: () => new Date(NOW.getTime()) };
const SKEWED = new Date('2026-09-27T00:00:00Z');
const skewedClock = { now: () => new Date(SKEWED.getTime()) };
const evidence = [{
  suite: 'fixture', artifact: 'fixture.json', measuredAt: '2026-08-01T00:00:00Z',
  dimensions: { quality: 'equivalent' as const },
}];
/** Two long-lived groups (one with transport preferences) and one expiring between NOW and SKEWED. */
const SUPERSET_COUNCIL = {
  ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
  groups: [
    {
      id: 'gemini-flash', intent: 'fast' as const, expiresAt: '2099-12-31T00:00:00Z', evidence,
      members: [
        { providerId: 'gemini', modelId: 'gemini-3.5-flash', rank: 1, requiredCapabilities: [] },
        {
          providerId: 'gemini', modelId: 'gemini-3.1-flash-lite', rank: 2, requiredCapabilities: [],
          transportPreferences: ['antigravity', 'cloud-code'],
        },
      ],
    },
    {
      id: 'openai-nano', intent: 'fast' as const, expiresAt: '2099-12-31T00:00:00Z', evidence,
      members: [
        { providerId: 'openai', modelId: 'gpt-5.4-nano', rank: 1, requiredCapabilities: [] },
        { providerId: 'openai', modelId: 'gpt-4.1-nano', rank: 2, requiredCapabilities: [] },
      ],
    },
    {
      id: 'mistral-expiring', intent: 'general' as const, expiresAt: '2026-09-26T00:00:00Z', evidence,
      members: [
        { providerId: 'mistral', modelId: 'mistral-small-2603', rank: 1, requiredCapabilities: [] },
        {
          providerId: 'mistral', modelId: 'magistral-medium-2509', rank: 2, requiredCapabilities: [],
          transportPreferences: ['muse'],
        },
      ],
    },
  ],
};


class SpyDirectory implements AccountDirectoryPort {
  readonly calls: string[] = [];
  constructor(private readonly inner: AccountDirectoryPort) {}
  async listEligible(...args: Parameters<AccountDirectoryPort['listEligible']>) {
    this.calls.push('listEligible');
    return this.inner.listEligible(...args);
  }
  async listDiagnostics(...args: Parameters<NonNullable<AccountDirectoryPort['listDiagnostics']>>) {
    this.calls.push('listDiagnostics');
    return this.inner.listDiagnostics?.(...args) ?? [];
  }
  async prepareAttempt(...args: Parameters<AccountDirectoryPort['prepareAttempt']>) {
    this.calls.push('prepareAttempt');
    return this.inner.prepareAttempt(...args);
  }
}

const transports = ['codex', 'cloud-code', 'claude-code', 'antigravity', 'muse'];
const allModelIds = [...new Set([
  ...modelProfiles.map((profile) => profile.modelId as string),
  ...Object.values(CANONICAL_TARGET_ROUTE_MAPPINGS).flat().map((target) => target.model),
  ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL.groups.flatMap((group) =>
    group.members.map((member) => member.modelId)),
])];
const allProviders = [...new Set([
  ...modelProfiles.map((profile) => profile.providerId as string),
  ...Object.values(CANONICAL_TARGET_ROUTE_MAPPINGS).flat().map((target) => target.providerId),
])];
/** Over-broad directory: every provider on every transport supports every known model. */
const broadAccounts = (): EligibleAccountDescriptor[] => allProviders.flatMap((providerId) =>
  transports.map((transportProviderId, index) => ({
    accountRef: `internal-${providerId}-${transportProviderId}`,
    diagnosticAccountRef: `acct_${providerId}_${transportProviderId}`,
    targetProviderId: providerId,
    transportProviderId,
    supportedModelIds: allModelIds,
    enrollmentCompletedAt: `2026-08-0${index + 1}T00:00:00Z`,
    readiness: 'ready' as const,
    revision: 'r1',
  })));
const requestedModels = [...new Set([
  ...Object.keys(CANONICAL_TARGET_ROUTE_MAPPINGS),
  ...modelProfiles.map((profile) => profile.modelId as string),
])].filter((modelId) => !RETIRED_ROUTING_MODEL_IDS.has(modelId)).sort();

const quoted = (quote: RouteQuote, target: {
  actualProviderId: string; actualModelId: string; actualTransportProviderId: string;
}): boolean => quote.candidates.some((candidate) =>
  candidate.providerId === target.actualProviderId
  && candidate.modelId === target.actualModelId
  && (candidate.transportProviderId === undefined
    || candidate.transportProviderId === target.actualTransportProviderId));

const expectQuoteError = (run: () => unknown, code: RouteQuoteError['code']): void => {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(RouteQuoteError);
  expect(caught).toMatchObject({ code });
};

describe('pure route quote', () => {
  it('is exported from the package entry', () => {
    expect(mesh.quoteRoute).toBe(quoteRoute);
    expect(mesh.RouteQuoteError).toBe(RouteQuoteError);
    expect(mesh.MAX_ROUTE_QUOTE_CANDIDATES).toBe(16);
  });

  it('makes zero directory calls and reads no clock or id factory', () => {
    const directory = new SpyDirectory(new FakeRouteDirectory());
    let clockReads = 0; let ids = 0;
    const planner = new InMemoryRoutePlanner({
      directory,
      clock: { now: () => { clockReads += 1; return new Date(NOW.getTime()); } },
      idFactory: { next: (prefix) => { ids += 1; return `${prefix}_${ids}`; } },
    });
    const quote = planner.quote(quoteInput('claude-opus-5-high'));
    expect(quote.candidates.length).toBeGreaterThan(0);
    expect(directory.calls).toEqual([]);
    expect(clockReads).toBe(0);
    expect(ids).toBe(0);
  });

  it('is deterministic, frozen and leaves its input untouched', () => {
    const input = quoteInput('claude-sonnet-5', {
      requiredCapabilities: ['tools'], ceiling: { ...ceiling, reasoningTokens: 50, toolCalls: 4 },
    });
    const snapshot = JSON.stringify(input);
    const first = quoteRoute(input);
    const second = quoteRoute(structuredClone(input));
    expect(second).toEqual(first);
    expect(first.quoteRef).toMatch(/^quote_[0-9a-f]{16}$/);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.candidates[0]!.allowance)).toBe(true);
    expect(first.candidates[0]!.allowance).toEqual({
      inputTokens: 1_000, outputTokens: 100_000, reasoningTokens: 50, toolCalls: 4,
    });
    expect(quoteRoute({ ...input, ceiling: { ...input.ceiling, outputTokens: 7 } }).quoteRef)
      .not.toBe(first.quoteRef);
  });

  it('uses the injected clock value for council freshness', () => {
    const group = {
      id: 'gemini-flash', intent: 'fast' as const, expiresAt: '2026-10-01T00:00:00Z',
      evidence: [{
        suite: 'fixture', artifact: 'fixture.json', measuredAt: '2026-08-01T00:00:00Z',
        dimensions: { quality: 'equivalent' as const },
      }],
      members: [
        { providerId: 'gemini', modelId: 'gemini-3.5-flash', rank: 1, requiredCapabilities: [] },
        { providerId: 'gemini', modelId: 'gemini-3.1-flash-lite', rank: 2, requiredCapabilities: [] },
      ],
    };
    const council = { ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL, groups: [group] };
    const fresh = selectedTableQuote(quoteInput('gemini-3.5-flash'), { council });
    const expired = selectedTableQuote(
      quoteInput('gemini-3.5-flash', { now: new Date('2026-10-02T00:00:00Z') }), { council },
    );
    expect(fresh.candidates.map((candidate) => [candidate.modelId, candidate.reason])).toEqual([
      ['gemini-3.5-flash', 'exact'], ['gemini-3.1-flash-lite', 'equivalent'],
    ]);
    expect(expired.candidates.map((candidate) => candidate.modelId)).toEqual(['gemini-3.5-flash']);
  });

  it('caps candidates at 16 and raises too-many-candidates beyond', () => {
    const override = (count: number) => Array.from({ length: count }, (_, index) => ({
      providerId: 'gemini', transportProviderId: 'cloud-code', model: `fixture-model-${index}`,
    }));
    const policyOverride = { allowEquivalentModels: true };
    expect(MAX_ROUTE_QUOTE_CANDIDATES).toBe(16);
    expect(selectedTableQuote(quoteInput('gemini-3.5-flash', {
      targetCandidatesOverride: override(16), policyOverride,
    })).candidates).toHaveLength(16);
    expectQuoteError(() => selectedTableQuote(quoteInput('gemini-3.5-flash', {
      targetCandidatesOverride: override(17), policyOverride,
    })), 'too-many-candidates');
  });

  it('resolves attempts from the validated policy within 1..8', () => {
    const profiles = new InMemoryRoutePolicyProfiles([
      { name: 'wide', revision: 'rev-8', policy: { ...DEFAULT_ROUTE_POLICY, maxAttempts: 8 } },
      { name: 'single', revision: 'rev-1', policy: { ...DEFAULT_ROUTE_POLICY, maxAttempts: 1 } },
    ]);
    expect(quoteRoute(quoteInput('gemini-3.5-flash'))).toMatchObject({
      maxAttempts: 3, policyRevision: 'default',
      councilRevision: DEFAULT_MODEL_EQUIVALENCE_COUNCIL.revision,
    });
    expect(quoteRoute(quoteInput('gemini-3.5-flash', { policyProfile: 'wide' }), { profiles }))
      .toMatchObject({ maxAttempts: 8, policyRevision: 'rev-8' });
    expect(quoteRoute(quoteInput('gemini-3.5-flash', { policyProfile: 'single' }), { profiles }))
      .toMatchObject({ maxAttempts: 1, policyRevision: 'rev-1' });
    expect(() => quoteRoute(quoteInput('gemini-3.5-flash', { policyOverride: { maxAttempts: 9 } })))
      .toThrow(RoutePolicyError);
    expect(() => quoteRoute(quoteInput('gemini-3.5-flash', { policyOverride: { maxAttempts: 0 } })))
      .toThrow(RoutePolicyError);
  });

  it('should cap GPT-6.2 Sol input at 500,000 tokens when quoting Codex', () => {
    const quote = (inputTokens: number) => quoteRoute(quoteInput('gpt-6.2-sol', {
      ceiling: { inputTokens, outputTokens: 1 },
    }));
    expect(quote(500_000).candidates).toMatchObject([{
      providerId: 'openai', modelId: 'gpt-6.2-sol', transportProviderId: 'codex',
      allowance: { inputTokens: 500_000 },
    }]);
    expectQuoteError(() => quote(500_001), 'invalid-ceiling');
  });

  it('raises each quote error code', () => {
    expectQuoteError(() => selectedTableQuote(quoteInput('unknown-contract-model')), 'unknown-model');
    expectQuoteError(() => selectedTableQuote(quoteInput('gemini-3.5-flash', {
      requiredCapabilities: ['input:audio'],
    })), 'capabilities-unmet');
    const invalid: RouteQuoteInput['ceiling'][] = [
      { inputTokens: -1, outputTokens: 10 },
      { inputTokens: 0, outputTokens: 0 },
      { inputTokens: 1.5, outputTokens: 10 },
      { inputTokens: 0, outputTokens: Number.POSITIVE_INFINITY },
      { inputTokens: Number.NaN, outputTokens: 10 },
      { inputTokens: 0, outputTokens: 10, reasoningTokens: -1 },
      { inputTokens: 0, outputTokens: 10, imageUnits: 0.5 },
      { inputTokens: 0, outputTokens: 10, toolCalls: -2 },
    ];
    invalid.forEach((entry) => expectQuoteError(
      () => selectedTableQuote(quoteInput('gemini-3.5-flash', { ceiling: entry })), 'invalid-ceiling',
    ));
    expectQuoteError(() => selectedTableQuote(quoteInput('gemini-3.5-flash', {
      now: new Date(Number.NaN),
    })), 'invalid-ceiling');
    expectQuoteError(() => selectedTableQuote(quoteInput('gemini-3.7-flash', {
      ceiling: { inputTokens: 1_000_001, outputTokens: 10 },
    })), 'invalid-ceiling');
    expect(selectedTableQuote(quoteInput('gemini-3.7-flash', {
      ceiling: { inputTokens: 1_000_000, outputTokens: 10 },
    })).candidates[0]!.allowance.inputTokens).toBe(1_000_000);
    expectQuoteError(() => selectedTableQuote(quoteInput('gemini-3.5-flash', {
      targetCandidatesOverride: Array.from({ length: 17 }, (_, index) => ({
        providerId: 'gemini', transportProviderId: 'cloud-code', model: `m-${index}`,
      })),
      policyOverride: { allowEquivalentModels: true },
    })), 'too-many-candidates');
  });

  it('names the unknown-model quote error structurally', () => {
    let caught: unknown;
    try { quoteRoute(quoteInput('unknown-contract-model')); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(RouteQuoteError);
    expect(caught).toMatchObject({ name: 'RouteQuoteError', code: 'unknown-model' });
  });

  it('quotes the 5.5 alias as standard candidates with codex unenforced', async () => {
    const directory = new SpyDirectory(new FakeRouteDirectory([]));
    const planner = selectedTablePlanner({ directory, clock: fixedClock });
    const quote = planner.quote(quoteInput('claude-opus-5-5'));

    expect(directory.calls).toEqual([]);
    expect(quote.requestedModel).toBe('claude-opus-5-5');
    expect(quote.candidates).toEqual([
      {
        providerId: 'muse', modelId: 'muse-wonder-1.0',
        transportProviderId: 'muse', reason: 'alias',
        allowance: { inputTokens: 1_000, outputTokens: 100_000 },
        outputCeilingEnforced: true,
      },
      {
        providerId: 'openai', modelId: 'gpt-6.2-sol', transportProviderId: 'codex',
        reason: 'alias',
        allowance: { inputTokens: 1_000, outputTokens: 100_000 },
        // The codex transport omits the output ceiling: enforced is false.
        outputCeilingEnforced: false,
      },
      {
        providerId: 'gemini', modelId: 'gemini-4-neon',
        transportProviderId: 'cloud-code', reason: 'alias',
        allowance: { inputTokens: 1_000, outputTokens: 65_536 },
        outputCeilingEnforced: true,
      },
      {
        providerId: 'mistral', modelId: 'zai-glm-5-3',
        transportProviderId: 'mistral-vibe', reason: 'alias',
        allowance: { inputTokens: 1_000, outputTokens: 100_000 },
        outputCeilingEnforced: true,
      },
    ]);

    // An empty-directory plan on that valid quote reports no-route, not unknown-model.
    const failure = await planner.plan(routingSubject(), {
      requestedModel: 'claude-opus-5-5', quote,
    }).then(
      () => { throw new Error('expected rejection'); },
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ name: 'RoutePlanError', code: 'no-route' });
  });

  it('honors overrides and council equivalents for the 5.5 alias quote', () => {
    const council = {
      ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      groups: [{
        id: 'sol-fixture', intent: 'general' as const, expiresAt: '2099-12-31T00:00:00Z',
        evidence,
        members: [
          { providerId: 'openai', modelId: 'gpt-6.2-sol', rank: 1, requiredCapabilities: [] },
          { providerId: 'openai', modelId: 'gpt-6-luna', rank: 2, requiredCapabilities: [] },
        ],
      }],
    };
    const conflicting = [{
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.8-flash',
    }];
    const overridden = selectedTableQuote(quoteInput('claude-opus-5-5', {
      targetCandidatesOverride: conflicting, policyOverride: { allowEquivalentModels: true },
    }), { council });
    expect(overridden.candidates.map((candidate) => `${candidate.providerId}/${candidate.modelId}`))
      .toEqual(['gemini/gemini-3.8-flash']);
    const expanded = selectedTableQuote(quoteInput('claude-opus-5-5'), { council });
    expect(expanded.candidates.map((candidate) => `${candidate.providerId}/${candidate.modelId}`))
      .toEqual([
        'muse/muse-wonder-1.0',
        'openai/gpt-6.2-sol',
        'gemini/gemini-4-neon',
        'mistral/zai-glm-5-3',
        'openai/gpt-6-luna',
      ]);
  });

  it('covers every alias plan diagnostic with its quote', async () => {
    const planner = selectedTablePlanner({
      directory: new FakeRouteDirectory(broadAccounts()), clock: fixedClock,
    });
    for (const variant of [
      {},
      { policyOverride: { maxAttempts: 8 } },
      { requiredCapabilities: ['tools'] as const },
    ]) {
      const quote = planner.quote(quoteInput('claude-opus-5-5', variant));
      const plan = await planner.plan(routingSubject(), {
        requestedModel: 'claude-opus-5-5', ...variant,
      });
      for (const diagnostic of plan.diagnostics) expect(quoted(quote, diagnostic)).toBe(true);
      const pinned = await planner.plan(routingSubject(), {
        requestedModel: 'claude-opus-5-5', ...variant, quote,
      });
      for (const diagnostic of pinned.diagnostics) expect(quoted(quote, diagnostic)).toBe(true);
    }
  });

  it('quotes no candidates for the alias under an incompatible explicit selector', async () => {
    const quote = quoteRoute(quoteInput('claude-opus-5-5', {
      explicit: { providerId: 'anthropic' },
    }));
    expect(quote.candidates).toEqual([]);
    const planner = new InMemoryRoutePlanner({
      directory: new FakeRouteDirectory(broadAccounts()), clock: fixedClock,
    });
    await expect(planner.plan(routingSubject(), {
      requestedModel: 'claude-opus-5-5', explicit: { providerId: 'anthropic' },
    })).rejects.toMatchObject({ code: 'no-route' });
  });

  it('bounds output by the only profiles that declare maxOutputTokens', () => {
    expect(modelProfiles
      .filter((profile) => profile.capabilities.maxOutputTokens !== undefined)
      .map((profile) => `${profile.providerId}/${profile.modelId}=${profile.capabilities.maxOutputTokens}`))
      .toEqual([
        'gemini/gemini-3.7-flash=65536',
        'gemini/gemini-3.8-flash=65536',
        'gemini/gemini-4-argon=65536',
        'gemini/gemini-4-hydrogen=65536',
        'gemini/gemini-4-helium=262144',
        'gemini/gemini-4-neon=65536',
        'gemini/gemini-4-carbon=65536',
        'anthropic/claude-opus-5-5=128000',
        'anthropic/claude-sonnet-5-5=128000',
        'anthropic/claude-haiku-5-5=128000',
        'anthropic/claude-opus-5-6=128000',
        'anthropic/claude-sonnet-5-6=128000',
        'mistral/zai-glm-5-3=131072',
      ]);
    const capped = quoteRoute(quoteInput('gemini-3.8-flash'));
    expect(capped.candidates[0]!.allowance.outputTokens).toBe(65_536);
    const below = quoteRoute(quoteInput('gemini-3.8-flash', {
      ceiling: { inputTokens: 10, outputTokens: 2_000 },
    }));
    expect(below.candidates[0]!.allowance.outputTokens).toBe(2_000);
  });

  it('flags exactly the codex-servable candidates as output-ceiling unenforced', () => {
    const flagged = new Set<string>();
    const refused: string[] = [];
    for (const requestedModel of requestedModels) {
      let quote: RouteQuote;
      try {
        quote = quoteRoute(quoteInput(requestedModel));
      } catch (error) {
        refused.push(`${requestedModel}:${(error as RouteQuoteError).code}`);
        continue;
      }
      for (const candidate of quote.candidates) {
        const key = `${candidate.providerId}/${candidate.modelId}@${candidate.transportProviderId ?? '*'}`;
        if (!candidate.outputCeilingEnforced) flagged.add(key);
        expect(candidate.outputCeilingEnforced).toBe(!(candidate.transportProviderId === 'codex'
          || (candidate.transportProviderId === undefined && candidate.providerId === 'openai')));
      }
    }
    expect([...flagged].sort()).toEqual(EXPECTED_UNENFORCED);
    // Every shipped route id and profile fits the 16-candidate bound. The bare Claude 5.6 ids
    // have no gateway alias: they are served on an explicit claude-code seat only.
    expect(refused).toEqual(['claude-opus-5-6:unknown-model', 'claude-sonnet-5-6:unknown-model']);
  });

  it('quotes a superset of every plan across fallback, policies, capabilities and council', async () => {
    const variants = [
      { policyOverride: { maxAttempts: 8 } },
      { policyOverride: { maxAttempts: 8, fallbackMode: 'one-way' as const } },
      { policyOverride: { maxAttempts: 8, strategy: { kind: 'round-robin' as const, scope: 'new-affinity' as const } } },
      { policyOverride: { maxAttempts: 8, allowEquivalentModels: true } },
      { policyOverride: { maxAttempts: 8 }, requiredCapabilities: ['tools' as const] },
    ];
    const routes = (plan: RoutePlan) => plan.diagnostics.map((entry) => `${entry.actualProviderId}/`
      + `${entry.actualModelId}@${entry.actualTransportProviderId}#${entry.diagnosticAccountRef}`);
    let plansChecked = 0; let equivalentsPlanned = 0;
    for (const requestedModel of requestedModels) {
      for (const variant of variants) {
        const planner = selectedTablePlanner({
          directory: new FakeRouteDirectory(broadAccounts()), clock: fixedClock, council: SUPERSET_COUNCIL,
        });
        // Planner clock after the expiring group: the pinned plan must still follow the quote.
        const skewed = selectedTablePlanner({
          directory: new FakeRouteDirectory(broadAccounts()), clock: skewedClock, council: SUPERSET_COUNCIL,
        });
        let quote: RouteQuote;
        try { quote = planner.quote(quoteInput(requestedModel, variant)); } catch { continue; }
        expect(skewed.quote(quoteInput(requestedModel, variant))).toEqual(quote);
        expect(quote.candidates.length).toBeLessThanOrEqual(MAX_ROUTE_QUOTE_CANDIDATES);
        const ordered = variant.policyOverride.strategy === undefined;
        // Suppress each first route in turn to walk the fallback chain.
        for (let round = 0; round < 4; round += 1) {
          let plan;
          try { plan = await planner.plan(routingSubject(), { requestedModel, ...variant }); } catch { break; }
          plansChecked += 1;
          equivalentsPlanned += plan.diagnostics.filter((entry) => entry.reason === 'equivalent').length;
          expect(plan.candidateRefs.length).toBeLessThanOrEqual(quote.maxAttempts);
          for (const diagnostic of plan.diagnostics) {
            expect(quoted(quote, diagnostic), `${requestedModel} -> ${diagnostic.actualProviderId}/`
              + `${diagnostic.actualModelId}@${diagnostic.actualTransportProviderId}`).toBe(true);
          }
          const pinned = await planner.plan(routingSubject(), { requestedModel, ...variant, quote });
          expect(pinned.diagnostics.every((entry) => quoted(quote, entry))).toBe(true);
          // Round-robin rotates by the reservations of the previous plan, so only ordered strategies compare.
          if (ordered) expect(routes(pinned)).toEqual(routes(plan));
          const skewedPlan = await skewed.plan(routingSubject(), { requestedModel, ...variant, quote });
          expect(skewedPlan.diagnostics.every((entry) => quoted(quote, entry))).toBe(true);
          expect(skewedPlan.candidateRefs.length).toBeLessThanOrEqual(quote.maxAttempts);
          if (ordered) expect(routes(skewedPlan), requestedModel).toEqual(routes(plan));
          const failed = routes(plan)[0];
          const skewedIndex = Math.max(0, routes(skewedPlan).indexOf(failed!));
          for (const [owner, entry, index] of [
            [planner, plan, 0], [skewed, skewedPlan, skewedIndex],
          ] as const) {
            await (await owner.prepareAttempt(
              routingSubject(), entry.planRef, entry.candidateRefs[index]!, `req-${round}`, index,
            )).recordOutcome({ reason: 'provider-5xx', retryable: true, healthScope: 'route' });
          }
        }
      }
    }
    expect(plansChecked).toBeGreaterThan(100);
    expect(equivalentsPlanned).toBeGreaterThan(0);
  });

  it('refuses a quote that does not match the plan before touching accounts', async () => {
    const directory = new SpyDirectory(new FakeRouteDirectory());
    const profiles = new InMemoryRoutePolicyProfiles([
      { name: 'p', revision: 'rev-1', policy: DEFAULT_ROUTE_POLICY },
    ]);
    const planner = new InMemoryRoutePlanner({ directory, profiles, clock: fixedClock });
    const input = quoteInput('gemini-3.5-flash', { policyProfile: 'p' });
    const quote = planner.quote(input);
    const plan = (extra: Record<string, unknown>) => planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', policyProfile: 'p', quote, ...extra,
    });
    const tampered: RouteQuote[] = [
      { ...quote, maxAttempts: 8 },
      { ...quote, candidates: [...quote.candidates, { ...quote.candidates[0]!, modelId: 'gemini-3.7-flash' }] },
      { ...quote, councilRevision: 'other' },
      { ...quote, policyRevision: 'default' },
      { ...quote, requestedModel: 'gemini-3.7-flash' },
    ];
    for (const entry of tampered) {
      await expect(plan({ quote: entry })).rejects.toMatchObject({ code: 'quote-mismatch' });
    }
    await expect(plan({ policyOverride: { maxAttempts: 8 } }))
      .rejects.toMatchObject({ code: 'quote-mismatch' });
    await expect(plan({ requestedModel: 'gemini-3.7-flash' }))
      .rejects.toMatchObject({ code: 'quote-mismatch' });
    profiles.set({ name: 'p', revision: 'rev-2', policy: DEFAULT_ROUTE_POLICY });
    await expect(plan({})).rejects.toBeInstanceOf(RoutePlanError);
    await expect(plan({})).rejects.toMatchObject({ code: 'quote-mismatch' });
    const otherCouncil = new InMemoryRoutePlanner({
      directory, profiles, clock: fixedClock,
      council: { ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL, revision: 'council-next' },
    });
    await expect(otherCouncil.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', policyProfile: 'p', quote: planner.quote(input),
    })).rejects.toMatchObject({ code: 'quote-mismatch' });
    expect(directory.calls).toEqual([]);
  });

  it('ignores an affinity to an unquoted target and plans among quoted candidates', async () => {
    const accounts: EligibleAccountDescriptor[] = [
      {
        accountRef: 'internal-a', diagnosticAccountRef: 'acct_a', targetProviderId: 'gemini',
        transportProviderId: 'cloud-code', supportedModelIds: ['gemini-3.7-flash'],
        enrollmentCompletedAt: '2026-08-01T00:00:00Z', readiness: 'ready', revision: 'r1',
      },
      {
        accountRef: 'internal-b', diagnosticAccountRef: 'acct_b', targetProviderId: 'gemini',
        transportProviderId: 'cloud-code', supportedModelIds: ['gemini-3.5-flash'],
        enrollmentCompletedAt: '2026-08-02T00:00:00Z', readiness: 'ready', revision: 'r1',
      },
    ];
    const directory = new FakeRouteDirectory(accounts);
    const planner = selectedTablePlanner({ directory, clock: fixedClock });
    const policyOverride = { allowEquivalentModels: true };
    const first = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.7-flash', affinityKey: 'session', policyOverride,
    });
    await (await planner.prepareAttempt(
      routingSubject(), first.planRef, first.candidateRefs[0]!, 'req-a', 0,
    )).complete();

    // Without a quote the sticky behavior is unchanged (attention item for the mesh owner).
    const unpinned = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', affinityKey: 'session', policyOverride,
    });
    expect(unpinned.diagnostics.map((entry) => entry.actualModelId)).toEqual(['gemini-3.5-flash']);

    const quote = planner.quote(quoteInput('gemini-3.5-flash', { policyOverride }));
    expect(quote.candidates.map((candidate) => candidate.modelId)).toEqual(['gemini-3.5-flash']);
    const pinned = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', affinityKey: 'session', policyOverride, quote,
    });
    expect(pinned.diagnostics.map((entry) => [entry.diagnosticAccountRef, entry.actualModelId]))
      .toEqual([['acct_b', 'gemini-3.5-flash']]);
    const before = directory.prepared.length;
    await (await planner.prepareAttempt(
      routingSubject(), pinned.planRef, pinned.candidateRefs[0]!, 'req-b', 0,
    )).complete();
    expect(directory.prepared.slice(before).map((entry) => [entry.accountRef, entry.target.modelId]))
      .toEqual([['internal-b', 'gemini-3.5-flash']]);
  });

  it('keeps a quoted sticky affinity when the quote covers it', async () => {
    const planner = new InMemoryRoutePlanner({ directory: new FakeRouteDirectory(), clock: fixedClock });
    const first = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', affinityKey: 'session',
    });
    const boundRef = first.diagnostics[0]!.diagnosticAccountRef;
    await (await planner.prepareAttempt(
      routingSubject(), first.planRef, first.candidateRefs[0]!, 'req-a', 0,
    )).complete();
    const quote = planner.quote(quoteInput('gemini-3.5-flash'));
    const pinned = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', affinityKey: 'session', quote,
    });
    expect(pinned.diagnostics[0]).toMatchObject({ reason: 'sticky', diagnosticAccountRef: boundRef });
  });

  it('evaluates council freshness at the quote instant, not the planner clock', async () => {
    const planner = selectedTablePlanner({
      directory: new FakeRouteDirectory(broadAccounts()), clock: skewedClock, council: SUPERSET_COUNCIL,
    });
    const input = quoteInput('mistral-small-2603', { policyOverride: { maxAttempts: 8 } });
    const quote = planner.quote(input);
    expect(quote.quotedAt).toBe(NOW.toISOString());
    expect(quote.candidates.map((candidate) => candidate.modelId))
      .toEqual(['mistral-small-2603', 'magistral-medium-2509']);
    const unpinned = await planner.plan(routingSubject(), { requestedModel: 'mistral-small-2603',
      policyOverride: { maxAttempts: 8 } });
    expect(new Set(unpinned.diagnostics.map((entry) => entry.actualModelId)))
      .toEqual(new Set(['mistral-small-2603']));
    const pinned = await planner.plan(routingSubject(), { requestedModel: 'mistral-small-2603',
      policyOverride: { maxAttempts: 8 }, quote });
    expect(new Set(pinned.diagnostics.map((entry) => entry.actualModelId)))
      .toEqual(new Set(['mistral-small-2603', 'magistral-medium-2509']));
    await expect(planner.plan(routingSubject(), { requestedModel: 'mistral-small-2603',
      policyOverride: { maxAttempts: 8 }, quote: { ...quote, quotedAt: SKEWED.toISOString() } }))
      .rejects.toMatchObject({ code: 'quote-mismatch' });
  });

  it('caps pinned attempts at the quoted maximum when the policy grows', async () => {
    const profiles = new InMemoryRoutePolicyProfiles([
      { name: 'p', revision: 'rev-1', policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true, rotateEquivalentAccounts: true, maxAttempts: 3 } },
    ]);
    const planner = selectedTablePlanner({
      directory: new FakeRouteDirectory(broadAccounts()), profiles, clock: fixedClock,
    });
    const quote = planner.quote(quoteInput('gemini-3.5-flash', { policyProfile: 'p' }));
    expect(quote.maxAttempts).toBe(3);
    profiles.set({ name: 'p', revision: 'rev-1', policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true, rotateEquivalentAccounts: true, maxAttempts: 8 } });
    const unpinned = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', policyProfile: 'p',
    });
    expect(unpinned.candidateRefs.length).toBeGreaterThan(3);
    const pinned = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', policyProfile: 'p', quote,
    });
    expect(pinned.candidateRefs.length).toBeLessThanOrEqual(3);
    expect(pinned.policy.maxAttempts).toBe(3);
  });

  it('ignores explicit.diagnosticAccountRef in the quote but narrows the plan', async () => {
    const planner = new InMemoryRoutePlanner({
      directory: new FakeRouteDirectory(broadAccounts()), clock: fixedClock,
    });
    const explicit = { diagnosticAccountRef: 'acct_gemini_antigravity' };
    const quote = planner.quote(quoteInput('gemini-3.5-flash', { explicit }));
    expect(quote.candidates).toEqual(planner.quote(quoteInput('gemini-3.5-flash')).candidates);
    const plan = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', explicit, quote,
    });
    expect(plan.diagnostics.map((entry) => entry.diagnosticAccountRef))
      .toEqual(['acct_gemini_antigravity']);
  });

  it('treats requiredCapabilities order as irrelevant for the quote reference', async () => {
    const planner = new InMemoryRoutePlanner({ directory: new FakeRouteDirectory(), clock: fixedClock });
    const quote = planner.quote(quoteInput('gemini-3.5-flash', { requiredCapabilities: ['tools', 'input:image'] }));
    expect(planner.quote(quoteInput('gemini-3.5-flash', { requiredCapabilities: ['input:image', 'tools'] })).quoteRef)
      .toBe(quote.quoteRef);
    const plan = await planner.plan(routingSubject(), {
      requestedModel: 'gemini-3.5-flash', requiredCapabilities: ['input:image', 'tools'], quote,
    });
    expect(plan.candidateRefs.length).toBeGreaterThan(0);
  });

  it('filters candidates for required native Messages requests', () => {
    const quote = quoteRoute(quoteInput('claude-sonnet-5', { nativeMessages: true }), {
      nativeMessagesModelIds: ['claude-sonnet-5'],
    });
    expect(quote.candidates.length).toBe(1);
    expect(quote.candidates[0]).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5',
    });
  });

  it('rejects unqualified, non-Anthropic, and exclusive alias models with native-unavailable', () => {
    const opts = { nativeMessagesModelIds: ['claude-sonnet-5'] };
    expect(() => quoteRoute(quoteInput('gpt-6-astra', { nativeMessages: true }), opts))
      .toThrowError(expect.objectContaining({ code: 'native-unavailable' }));
    expect(() => quoteRoute(quoteInput('claude-opus-5-5', { nativeMessages: true }), opts))
      .toThrowError(expect.objectContaining({ code: 'native-unavailable' }));
    expect(() => quoteRoute(quoteInput('claude-opus-5', { nativeMessages: true }), opts))
      .toThrowError(expect.objectContaining({ code: 'native-unavailable' }));
    expect(() => quoteRoute(quoteInput('unknown-model-xyz', { nativeMessages: true }), opts))
      .toThrowError(expect.objectContaining({ code: 'unknown-model' }));
  });

  it('binds nativeMessages to quoteRef and preserves stable canonical references', () => {
    const canonicalQuote = quoteRoute(quoteInput('claude-sonnet-5'));
    const nativeQuote = quoteRoute(quoteInput('claude-sonnet-5', { nativeMessages: true }), {
      nativeMessagesModelIds: ['claude-sonnet-5'],
    });
    expect(nativeQuote.quoteRef).not.toBe(canonicalQuote.quoteRef);
    expect(canonicalQuote.quoteRef)
      .toBe(quoteRoute(quoteInput('claude-sonnet-5', { nativeMessages: undefined })).quoteRef);
  });

  it('validates quote-plan agreement with nativeMessages flag', async () => {
    const planner = new InMemoryRoutePlanner({ directory: new FakeRouteDirectory(broadAccounts()), clock: fixedClock });
    const quote = quoteRoute(quoteInput('claude-sonnet-5', { nativeMessages: true }), {
      nativeMessagesModelIds: ['claude-sonnet-5'],
    });
    await expect(planner.plan(routingSubject(), { requestedModel: 'claude-sonnet-5', quote }))
      .rejects.toMatchObject({ code: 'quote-mismatch' });
  });
});

describe('execution-feature-bound quotes (spec §16.3)', () => {
  const codexOverride = (extra: Partial<RouteQuoteInput> = {}) => quoteInput('gpt-6.1-sol', {
    targetCandidatesOverride: [{ providerId: 'openai', model: 'gpt-6.1-sol', transportProviderId: 'codex' }],
    ...extra,
  });
  const openOverride = (extra: Partial<RouteQuoteInput> = {}) => quoteInput('gpt-6.1-sol', {
    targetCandidatesOverride: [{ providerId: 'openai', model: 'gpt-6.1-sol' }],
    ...extra,
  });

  it('refuses pinned transports without the required execution features, like planning', () => {
    expectQuoteError(() => quoteRoute(codexOverride({
      requiredExecutionFeatures: ['explicit-output-ceiling'],
    })), 'capabilities-unmet');
  });

  it('carries the unmet execution features on the quote refusal (R6-MAJ-1, spec §16.7)', () => {
    let caught: unknown;
    try {
      quoteRoute(codexOverride({ requiredExecutionFeatures: ['explicit-output-ceiling'] }));
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(RouteQuoteError);
    expect(caught).toMatchObject({
      code: 'capabilities-unmet', unmetExecutionFeatures: ['explicit-output-ceiling'],
    });
  });

  it('binds the requirements into the deterministic quote identity', () => {
    const plain = quoteRoute(openOverride());
    const featured = quoteRoute(openOverride({ requiredExecutionFeatures: ['named-tool-choice'] }));
    expect(featured.candidates.length).toBeGreaterThan(0);
    expect(featured.quoteRef).not.toBe(plain.quoteRef);
    expect(quoteRoute(openOverride({
      requiredExecutionFeatures: ['named-tool-choice'],
    }))).toEqual(featured);
  });

  it('rejects a plan whose execution requirements differ from its quote', async () => {
    const planner = new InMemoryRoutePlanner({ directory: new FakeRouteDirectory() });
    const quote = quoteRoute(openOverride());
    await expect(planner.plan(routingSubject(), {
      requestedModel: 'gpt-6.1-sol',
      targetCandidatesOverride: [{ providerId: 'openai', model: 'gpt-6.1-sol' }],
      requiredExecutionFeatures: ['named-tool-choice'],
      quote,
    })).rejects.toMatchObject({ code: 'quote-mismatch' });
  });
});

// Codex-pinned alias targets plus unpinned OpenAI profiles (codex is OpenAI's only account transport).
const EXPECTED_UNENFORCED = [
  'openai/gpt-4.1-nano@*',
  'openai/gpt-5.4-nano@*',
  'openai/gpt-5.5@*',
  'openai/gpt-5.6-luna@codex',
  'openai/gpt-5.6-sol@codex',
  'openai/gpt-5.6-terra@codex',
  'openai/gpt-6-astra@codex',
  'openai/gpt-6-luna@codex',
  'openai/gpt-6-sol@codex',
  'openai/gpt-6.1-sol@codex',
  'openai/gpt-6.1-terra@codex',
  'openai/gpt-6.2-astra@codex',
  'openai/gpt-6.2-sol@codex',
  'openai/gpt-6.3-astra@codex',
];
