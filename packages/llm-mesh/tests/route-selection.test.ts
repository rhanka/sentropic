import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_EQUIVALENCE_COUNCIL } from '../src/equivalence-council.js';
import { mappingContentSha256, validateLaunchRoutingContract } from '../src/launch-routing-contract.js';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import { quoteRoute } from '../src/route-quote.js';
import { resolveRequestedTargets, selectRouteCandidates } from '../src/route-selection.js';
import { DEFAULT_ROUTE_POLICY } from '../src/routing-policy.js';
import { FakeRouteDirectory, routingSubject } from './fixtures/route-planner.js';

const retiredFableAliases = [
  'claude-fable-5-1',
  'claude-fable-5-1-low',
  'claude-fable-5-1-medium',
  'claude-fable-5-1-high',
  'claude-fable-5-1-xhigh',
  'claude-fable-5-1-max',
];

const accounts = [
  {
    accountRef: 'internal-old',
    diagnosticAccountRef: 'acct_old',
    targetProviderId: 'gemini',
    transportProviderId: 'cloud-code',
    supportedModelIds: ['gemini-3.5-flash'],
    enrollmentCompletedAt: '2026-08-01T00:00:00Z',
    readiness: 'ready' as const,
    revision: 'r1',
  },
  {
    accountRef: 'internal-new',
    diagnosticAccountRef: 'acct_new',
    targetProviderId: 'gemini',
    transportProviderId: 'antigravity',
    supportedModelIds: ['gemini-3.5-flash'],
    enrollmentCompletedAt: '2026-08-02T00:00:00Z',
    readiness: 'ready' as const,
    revision: 'r1',
  },
];

const candidatesOf = (selection: ReturnType<typeof selectRouteCandidates>) => {
  if (selection.kind !== 'candidates') throw new Error(`Expected candidates, got ${selection.kind}`);
  return selection.candidates;
};

const select = (policy = DEFAULT_ROUTE_POLICY, roundRobinOffset = 0) =>
  candidatesOf(selectRouteCandidates({
    request: { requestedModel: 'gemini-3.5-flash' },
    policy,
    council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
    accounts,
    roundRobinOffset,
  }));

describe('route candidate selection', () => {
  it('tries the last enrolled account first by default', () => {
    expect(select().map((candidate) => candidate.account.diagnosticAccountRef))
      .toEqual(['acct_new', 'acct_old']);
  });

  const priorityPolicy = {
    ...DEFAULT_ROUTE_POLICY,
    accountFailover: 'priority' as const,
    rotateEquivalentAccounts: true,
    stickyAccount: false,
    maxAttempts: 8,
  };
  const museFreeAccounts = (overrides: Array<Partial<(typeof accounts)[number]>>) => [
    {
      accountRef: 'internal-primary', diagnosticAccountRef: 'acct_primary',
      targetProviderId: 'gemini', transportProviderId: 'cloud-code',
      supportedModelIds: ['gemini-3.5-flash'],
      enrollmentCompletedAt: '2026-08-01T00:00:00Z', readiness: 'ready' as const, revision: 'r1',
    },
    {
      accountRef: 'internal-secondary', diagnosticAccountRef: 'acct_secondary',
      targetProviderId: 'gemini', transportProviderId: 'cloud-code',
      supportedModelIds: ['gemini-3.5-flash'],
      enrollmentCompletedAt: '2026-08-02T00:00:00Z', readiness: 'ready' as const, revision: 'r1',
    },
  ].map((account, index) => ({ ...account, ...overrides[index] }));

  it('orders by descending priority before enrollment recency (T03)', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' }, policy: priorityPolicy,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: museFreeAccounts([{ priority: 100 }, { priority: 50 }]),
    }));
    expect(candidates.map((c) => c.account.diagnosticAccountRef))
      .toEqual(['acct_primary', 'acct_secondary']);
  });

  it('breaks equal priorities by enrollment recency then stable ref (T04)', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' }, policy: priorityPolicy,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: museFreeAccounts([{ priority: 10 }, { priority: 10 }]),
    }));
    expect(candidates.map((c) => c.account.diagnosticAccountRef))
      .toEqual(['acct_secondary', 'acct_primary']);
  });

  it('treats a missing priority as zero (T05)', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' }, policy: priorityPolicy,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: museFreeAccounts([{}, { priority: 0 }]),
    }));
    expect(candidates.map((c) => c.account.diagnosticAccountRef))
      .toEqual(['acct_secondary', 'acct_primary']);
  });

  it('rejects invalid persisted priorities in priority mode (T06)', () => {
    for (const priority of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => selectRouteCandidates({
        request: { requestedModel: 'gemini-3.5-flash' }, policy: priorityPolicy,
        council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        accounts: museFreeAccounts([{ priority }, { priority: 50 }]),
      })).toThrow(/priority/);
    }
  });

  it('ignores priority without the opt-in policy (T01)', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' }, policy: DEFAULT_ROUTE_POLICY,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: museFreeAccounts([{ priority: 100 }, { priority: 50 }]),
    }));
    expect(candidates.map((c) => c.account.diagnosticAccountRef))
      .toEqual(['acct_secondary', 'acct_primary']);
  });

  it('honors an explicit ordered transport preference', () => {
    const candidates = select({
      ...DEFAULT_ROUTE_POLICY,
      strategy: {
        kind: 'ordered',
        preferences: [
          { transportProviderId: 'cloud-code' },
          { transportProviderId: 'antigravity' },
        ],
      },
    });
    expect(candidates[0]?.target.transportProviderId).toBe('cloud-code');
  });

  it('uses the next canonical fallback only when no Anthropic account is enrolled', () => {
    const launchAccounts = [
      {
        accountRef: 'codex-internal',
        diagnosticAccountRef: 'codex-redacted',
        targetProviderId: 'openai',
        transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.1-sol'],
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready' as const,
        revision: 'r1',
      },
      {
        accountRef: 'cloud-internal',
        diagnosticAccountRef: 'cloud-redacted',
        targetProviderId: 'gemini',
        transportProviderId: 'cloud-code',
        supportedModelIds: ['gemini-3.8-flash'],
        enrollmentCompletedAt: '2026-08-02T00:00:00Z',
        readiness: 'ready' as const,
        revision: 'r1',
      },
    ];
    const candidates = candidatesOf(selectRouteCandidates({
      request: {
        requestedModel: 'claude-opus-5-xhigh',
        requiredCapabilities: ['tools', 'streaming'],
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: launchAccounts,
    }));

    expect(candidates.map((candidate) => candidate.target.transportProviderId)).toEqual(['codex']);
  });

  it('routes Fable 5.2 max to GPT-6.2-Astra max when no Anthropic account is enrolled and refuses Fable 5.1', () => {
    const accounts = [{
      accountRef: 'codex-internal', diagnosticAccountRef: 'codex-redacted',
      targetProviderId: 'openai', transportProviderId: 'codex',
      supportedModelIds: ['gpt-6.2-astra', 'gpt-6-astra'],
      enrollmentCompletedAt: '2026-09-03T00:00:00Z',
      readiness: 'ready' as const, revision: 'r1',
    }];
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'claude-fable-5-2-max' },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts,
    }));

    expect(candidates[0]?.target).toMatchObject({
      providerId: 'openai', transportProviderId: 'codex',
      modelId: 'gpt-6.2-astra', effort: 'max', reason: 'alias',
    });

    for (const removed of ['claude-fable-5-1', 'claude-fable-5-1-max']) {
      const removedSelection = selectRouteCandidates({
        request: { requestedModel: removed },
        policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
        council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        accounts,
      });
      expect(removedSelection.kind, removed).toBe('unknown-model');
    }
  });

  it('rejects all six removed claude-fable-5-1 aliases as unknown-model across target resolution, selection, planning, and quoting even with an Anthropic seat enrolled', async () => {
    const poolWithAnthropic = [
      {
        accountRef: 'claude-internal', diagnosticAccountRef: 'claude-redacted',
        targetProviderId: 'anthropic', transportProviderId: 'claude-code',
        supportedModelIds: ['claude-fable-5-1', 'claude-fable-5-2'],
        enrollmentCompletedAt: '2026-09-03T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'codex-internal', diagnosticAccountRef: 'codex-redacted',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.2-astra', 'gpt-6-astra'],
        enrollmentCompletedAt: '2026-09-03T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
    ];
    const planner = new InMemoryRoutePlanner({
      directory: new FakeRouteDirectory(poolWithAnthropic),
    });

    for (const removed of retiredFableAliases) {
      for (const allowEquivalentModels of [false, true]) {
        expect(resolveRequestedTargets({ requestedModel: removed }, allowEquivalentModels), `${removed} (${allowEquivalentModels})`)
          .toEqual({ kind: 'unknown-model', requestedModel: removed });
        const selection = selectRouteCandidates({
          request: { requestedModel: removed },
          policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels },
          council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
          accounts: poolWithAnthropic,
        });
        expect(selection.kind, `${removed} (${allowEquivalentModels})`).toBe('unknown-model');
      }
      await expect(planner.plan(routingSubject(), { requestedModel: removed }), removed)
        .rejects.toMatchObject({ code: 'unknown-model' });
      expect(() => quoteRoute({
        requestedModel: removed,
        ceiling: { inputTokens: 100, outputTokens: 100 },
        now: new Date('2026-11-21T00:00:00Z'),
      }), removed).toThrowError(expect.objectContaining({ code: 'unknown-model' }));
    }
  });

  it.each(retiredFableAliases)('rejects %s even when an explicit contract maps it to an authorized Codex seat', async (requestedModel) => {
    const subject = routingSubject();
    const codexAccount = {
      accountRef: 'codex-internal', diagnosticAccountRef: 'codex-redacted',
      targetProviderId: 'openai', transportProviderId: 'codex',
      supportedModelIds: ['gpt-6-astra'], enrollmentCompletedAt: '2026-09-03T00:00:00Z',
      readiness: 'ready' as const, revision: 'r1',
    };
    const targets = Object.fromEntries(retiredFableAliases.map((alias) => [
      alias, [{ providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6-astra' }],
    ]));
    const launchRoutingContract = validateLaunchRoutingContract({
      version: 1, revision: 'r1', ownerScopeRef: subject.ownerScopeRef,
      exactModels: retiredFableAliases, authorizedAccountRefs: [codexAccount.accountRef],
      rotateAccounts: false, effortPolicy: { mode: 'preserve' },
      mapping: { id: 'retired-aliases', revision: 'r1', targets, contentSha256: mappingContentSha256(targets) },
    });
    const request = { requestedModel, launchRoutingContract };
    const planner = new InMemoryRoutePlanner({ directory: new FakeRouteDirectory([codexAccount]) });

    expect.soft(resolveRequestedTargets(request)).toEqual({ kind: 'unknown-model', requestedModel });
    expect.soft(() => quoteRoute({
      ...request, ceiling: { inputTokens: 100, outputTokens: 100 },
      now: new Date('2026-11-21T00:00:00Z'),
    })).toThrowError(expect.objectContaining({ code: 'unknown-model' }));
    await expect.soft(planner.plan(subject, request)).rejects.toMatchObject({ code: 'unknown-model' });
  });

  it('should route a catalog effort suffix when a matching Claude Code seat is ready', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'claude-opus-4-8-high' },
      policy: DEFAULT_ROUTE_POLICY,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: [{
        accountRef: 'claude-internal', diagnosticAccountRef: 'claude-redacted',
        targetProviderId: 'anthropic', transportProviderId: 'claude-code',
        supportedModelIds: ['claude-opus-4-8'], enrollmentCompletedAt: '2026-09-03T00:00:00Z',
        readiness: 'ready', revision: 'r1',
      }],
    }));
    expect(candidates[0]?.target).toMatchObject({
      providerId: 'anthropic', transportProviderId: 'claude-code', modelId: 'claude-opus-4-8', reason: 'alias',
    });
  });

  it('uses a non-Anthropic fallback when faithful Anthropic account is unavailable', () => {
    const selection = selectRouteCandidates({
      request: {
        requestedModel: 'claude-sonnet-4-6',
        requiredCapabilities: ['tools', 'streaming'],
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: [{
        accountRef: 'codex-internal',
        diagnosticAccountRef: 'codex-redacted',
        targetProviderId: 'openai',
        transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.1-sol'],
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready',
        revision: 'r1',
      }],
    });

    expect(selection.kind).toBe('candidates');
    expect(selection.candidates[0]).toMatchObject({
      target: { providerId: 'openai', modelId: 'gpt-6.1-sol' },
    });
  });

  it('allows an owner-scoped target profile override for a non-Claude model', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: {
        requestedModel: 'gemini-3.5-flash',
        targetCandidatesOverride: [{
          providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.1-flash-lite',
        }],
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: [{
        accountRef: 'cloud-internal', diagnosticAccountRef: 'cloud-redacted',
        targetProviderId: 'gemini', transportProviderId: 'cloud-code',
        supportedModelIds: ['gemini-3.1-flash-lite'],
        enrollmentCompletedAt: '2026-08-02T00:00:00Z', readiness: 'ready', revision: 'r1',
      }],
    }));

    expect(candidates[0]?.target.modelId).toBe('gemini-3.1-flash-lite');
  });

  it('keeps a bare provider model faithful when another transport is preferred', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gpt-5.6-terra' },
      policy: {
        ...DEFAULT_ROUTE_POLICY,
        strategy: {
          kind: 'ordered',
          preferences: [
            { transportProviderId: 'cloud-code' },
            { transportProviderId: 'codex' },
          ],
        },
      },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: [{
        accountRef: 'codex-internal',
        diagnosticAccountRef: 'codex-redacted',
        targetProviderId: 'openai',
        transportProviderId: 'codex',
        supportedModelIds: ['gpt-5.6-terra'],
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready',
        revision: 'r1',
      }],
    }));

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.target).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-5.6-terra',
      transportProviderId: 'codex',
      reason: 'exact',
    });
  });

  it('rotates only the starting candidate for a new affinity', () => {
    const policy = {
      ...DEFAULT_ROUTE_POLICY,
      strategy: { kind: 'round-robin' as const, scope: 'new-affinity' as const },
    };
    expect(select(policy, 0)[0]?.account.diagnosticAccountRef).toBe('acct_new');
    expect(select(policy, 1)[0]?.account.diagnosticAccountRef).toBe('acct_old');
  });

  it('applies the first matching per-model rule', () => {
    const candidates = select({
      ...DEFAULT_ROUTE_POLICY,
      rules: [{
        match: { requestedModel: 'gemini-3.5-flash' },
        preferences: [{ transportProviderId: 'cloud-code' }],
      }],
    });
    expect(candidates[0]?.target.transportProviderId).toBe('cloud-code');
  });

  it('applies a capability rule reconstructed from JSON by structural value', () => {
    const requiredCapabilities = JSON.parse(
      '[{"required":true,"capability":"input:image"}]',
    );
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash', requiredCapabilities },
      policy: {
        ...DEFAULT_ROUTE_POLICY,
        rules: [{
          match: {
            capabilities: JSON.parse(
              '[{"capability":"input:image","required":true}]',
            ),
          },
          preferences: [{ transportProviderId: 'cloud-code' }],
        }],
      },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts,
    }));

    expect(candidates[0]?.target.transportProviderId).toBe('cloud-code');
  });

  it('rejects an equivalent that cannot preserve a requested capability', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash', requiredCapabilities: ['input:image'] },
      policy: DEFAULT_ROUTE_POLICY,
      council: {
        ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        groups: [{
          id: 'vision-fixture', intent: 'general', expiresAt: '2027-01-01T00:00:00Z',
          evidence: [{
            suite: 'fixture', artifact: 'fixture.json', measuredAt: '2026-08-01T00:00:00Z',
            dimensions: { quality: 'equivalent' },
          }],
          members: [
            { providerId: 'gemini', modelId: 'gemini-3.5-flash', rank: 1, requiredCapabilities: [] },
            { providerId: 'openai', modelId: 'gpt-4.1-nano', rank: 2, requiredCapabilities: [] },
          ],
        }],
      },
      accounts: [...accounts, {
        ...accounts[0]!, accountRef: 'openai-internal', diagnosticAccountRef: 'openai-redacted',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-4.1-nano'],
      }],
    }));

    expect(candidates.map((candidate) => candidate.target.modelId))
      .not.toContain('gpt-4.1-nano');
  });

  it('keeps the exact route but fails closed on stale equivalence evidence', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' },
      policy: DEFAULT_ROUTE_POLICY,
      council: {
        ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        groups: [{
          id: 'stale-fixture', intent: 'general', expiresAt: '2026-01-01T00:00:00Z',
          evidence: [{
            suite: 'fixture', artifact: 'fixture.json', measuredAt: '2025-01-01T00:00:00Z',
            dimensions: { quality: 'equivalent' },
          }],
          members: [
            { providerId: 'gemini', modelId: 'gemini-3.5-flash', rank: 1, requiredCapabilities: [] },
            { providerId: 'openai', modelId: 'gpt-4.1-nano', rank: 2, requiredCapabilities: [] },
          ],
        }],
      },
      accounts: [...accounts, {
        ...accounts[0]!, accountRef: 'openai-internal', diagnosticAccountRef: 'openai-redacted',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-4.1-nano'],
      }],
      now: new Date('2026-08-08T00:00:00Z'),
    }));

    expect(candidates.map((candidate) => candidate.target.modelId))
      .toEqual(['gemini-3.5-flash', 'gemini-3.5-flash']);
  });

  it('orders exact routes before same-transport equivalents', () => {
    const candidates = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: {
        ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        groups: [{
          id: 'transport-fixture', intent: 'general', expiresAt: '2027-01-01T00:00:00Z',
          evidence: [{
            suite: 'fixture', artifact: 'fixture.json', measuredAt: '2026-08-01T00:00:00Z',
            dimensions: { quality: 'equivalent' },
          }],
          members: [
            { providerId: 'gemini', modelId: 'gemini-3.5-flash', rank: 1, requiredCapabilities: [] },
            {
              providerId: 'openai', modelId: 'gpt-5.6-terra', rank: 2,
              requiredCapabilities: [], transportPreferences: ['cloud-code', 'codex'],
            },
          ],
        }],
      },
      accounts: [...accounts, {
        ...accounts[0]!, accountRef: 'openai-codex', diagnosticAccountRef: 'openai-codex',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-5.6-terra'], enrollmentCompletedAt: '2026-08-04T00:00:00Z',
      }, {
        ...accounts[0]!, accountRef: 'openai-cloud', diagnosticAccountRef: 'openai-cloud',
        targetProviderId: 'openai', transportProviderId: 'cloud-code',
        supportedModelIds: ['gpt-5.6-terra'], enrollmentCompletedAt: '2026-08-03T00:00:00Z',
      }],
      now: new Date('2026-08-08T00:00:00Z'),
    }));

    expect(candidates.map((candidate) => candidate.account.diagnosticAccountRef))
      .toEqual(['acct_new', 'acct_old', 'openai-cloud']);
  });

  it('keeps the canonical Anthropic target first when an override tries to route Claude elsewhere', () => {
    const selection = selectRouteCandidates({
      request: {
        requestedModel: 'claude-opus-5',
        targetCandidatesOverride: [{
          providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.7-flash',
        }],
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: [
        {
          accountRef: 'anthropic-internal', diagnosticAccountRef: 'anthropic-redacted',
          targetProviderId: 'anthropic', transportProviderId: 'claude-code',
          supportedModelIds: ['claude-opus-5'], enrollmentCompletedAt: '2026-08-01T00:00:00Z',
          readiness: 'ready', revision: 'r1',
        },
        {
          accountRef: 'cloud-internal', diagnosticAccountRef: 'cloud-redacted',
          targetProviderId: 'gemini', transportProviderId: 'cloud-code',
          supportedModelIds: ['gemini-3.7-flash'], enrollmentCompletedAt: '2026-08-02T00:00:00Z',
          readiness: 'ready', revision: 'r1',
        },
      ],
    });

    expect(selection.kind).toBe('candidates');
    if (selection.kind === 'candidates') {
      expect(selection.candidates[0]?.target.providerId).toBe('anthropic');
      expect(selection.candidates).toHaveLength(1);
    }
  });

  it('serves muse first for claude-opus-5-5 with every provider ready', () => {
    const readyAccounts = [
      {
        accountRef: 'anthropic-internal', diagnosticAccountRef: 'anthropic-redacted',
        targetProviderId: 'anthropic', transportProviderId: 'claude-code',
        supportedModelIds: ['claude-opus-5-5'], enrollmentCompletedAt: '2026-08-03T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'cloud-internal', diagnosticAccountRef: 'cloud-redacted',
        targetProviderId: 'gemini', transportProviderId: 'cloud-code',
        supportedModelIds: ['gemini-4-neon'], enrollmentCompletedAt: '2026-08-04T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'muse-internal', diagnosticAccountRef: 'muse-redacted',
        targetProviderId: 'muse', transportProviderId: 'muse',
        supportedModelIds: ['muse-wonder-1.0'],
        enrollmentCompletedAt: '2026-08-05T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'codex-old', diagnosticAccountRef: 'codex_old',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.2-sol'], enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'codex-new', diagnosticAccountRef: 'codex_new',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.2-sol'], enrollmentCompletedAt: '2026-08-02T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
    ];
    const candidates = candidatesOf(selectRouteCandidates({
      request: {
        requestedModel: 'claude-opus-5-5',
        requiredCapabilities: ['tools', 'streaming'],
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: readyAccounts,
    }));

    expect(candidates).toHaveLength(3);
    expect(candidates[0]?.target).toMatchObject({
      requestedModel: 'claude-opus-5-5',
      providerId: 'muse', modelId: 'muse-wonder-1.0',
      transportProviderId: 'muse', reason: 'alias',
    });
    expect(candidates.map((candidate) => candidate.account.diagnosticAccountRef))
      .toEqual(['muse-redacted', 'cloud-redacted', 'codex_new']);
  });

  it('honors a conflicting override for the standard alias', () => {
    const overrideAccounts = [
      {
        accountRef: 'codex-internal', diagnosticAccountRef: 'codex-redacted',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.1-sol'], enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'cloud-internal', diagnosticAccountRef: 'cloud-redacted',
        targetProviderId: 'gemini', transportProviderId: 'cloud-code',
        supportedModelIds: ['gemini-3.8-flash'], enrollmentCompletedAt: '2026-08-02T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
    ];
    const conflicting = [{
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.8-flash',
    }];
    const overridden = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'claude-opus-5-5', targetCandidatesOverride: conflicting },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: overrideAccounts,
    }));
    expect(overridden.map((candidate) => candidate.target.modelId))
      .toEqual(['gemini-3.8-flash']);

    const control = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash', targetCandidatesOverride: conflicting },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: [...accounts, overrideAccounts[1]!],
    }));
    expect(control.map((candidate) => candidate.target.modelId)).toContain('gemini-3.8-flash');
  });

  it('expands the standard alias through council equivalents', () => {
    const council = {
      ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      groups: [{
        id: 'sol-fixture', intent: 'general' as const, expiresAt: '2027-01-01T00:00:00Z',
        evidence: [{
          suite: 'fixture', artifact: 'fixture.json', measuredAt: '2026-08-01T00:00:00Z',
          dimensions: { quality: 'equivalent' },
        }],
        members: [
          { providerId: 'openai', modelId: 'gpt-6.2-sol', rank: 1, requiredCapabilities: [] },
          { providerId: 'openai', modelId: 'gpt-6-luna', rank: 2, requiredCapabilities: [] },
        ],
      }],
    };
    const councilAccounts = [
      {
        accountRef: 'codex-sol', diagnosticAccountRef: 'sol-redacted',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.2-sol', 'gpt-6-luna'],
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
    ];
    const expanded = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'claude-opus-5-5' },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true }, council, accounts: councilAccounts,
    }));
    expect(expanded.map((candidate) => candidate.target.modelId))
      .toEqual(['gpt-6.2-sol', 'gpt-6-luna']);

    const control = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'gpt-6.2-sol' },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true }, council, accounts: councilAccounts,
    }));
    expect(control.map((candidate) => candidate.target.modelId))
      .toEqual(['gpt-6.2-sol', 'gpt-6-luna']);
  });

  it('selects any available transport for the standard alias', () => {
    const solReady = {
      accountRef: 'codex-internal', diagnosticAccountRef: 'codex-redacted',
      targetProviderId: 'openai', transportProviderId: 'codex',
      supportedModelIds: ['gpt-6.2-sol'], enrollmentCompletedAt: '2026-08-01T00:00:00Z',
      readiness: 'ready' as 'ready' | 'disabled' | 'cooldown' | 'reauth-required',
      revision: 'r1',
    };
    const cloudReady = {
      ...solReady, accountRef: 'cloud-internal', diagnosticAccountRef: 'cloud-redacted',
      targetProviderId: 'gemini', transportProviderId: 'cloud-code',
      supportedModelIds: ['gemini-4-neon'],
    };
    const selectAlias = (
      extra: {
        readonly explicit?: {
          readonly providerId?: string;
          readonly transportProviderId?: string;
          readonly diagnosticAccountRef?: string;
        };
      } = {},
      aliasAccounts = [solReady, cloudReady],
    ) =>
      selectRouteCandidates({
        request: { requestedModel: 'claude-opus-5-5', ...extra },
        policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
        council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        accounts: aliasAccounts,
      });

    expect(selectAlias({}, [])).toMatchObject({ kind: 'no-eligible-account' });
    const cloudOnly = selectAlias({}, [cloudReady]);
    expect(cloudOnly.kind).toBe('candidates');
    if (cloudOnly.kind === 'candidates') {
      expect(cloudOnly.candidates.map((candidate) => candidate.target.transportProviderId))
        .toEqual(['cloud-code']);
    }
    for (const readiness of ['disabled', 'cooldown', 'reauth-required'] as const) {
      expect(selectAlias({}, [{ ...solReady, readiness }]))
        .toMatchObject({ kind: 'no-eligible-account' });
    }
    expect(selectAlias({ explicit: { providerId: 'anthropic' } }))
      .toMatchObject({ kind: 'no-eligible-account' });
    const cloudExplicit = selectAlias({ explicit: { transportProviderId: 'cloud-code' } });
    expect(cloudExplicit.kind).toBe('candidates');
    expect(selectAlias(
      { explicit: { diagnosticAccountRef: 'codex-redacted' } },
      [solReady, { ...solReady, accountRef: 'codex-2', diagnosticAccountRef: 'codex_2' }],
    )).toMatchObject({ kind: 'candidates' });
  });

  it('serves every transport for the alias under policies, capabilities and restrictions', () => {
    const trio = [
      {
        accountRef: 'muse-internal', diagnosticAccountRef: 'muse-redacted',
        targetProviderId: 'muse', transportProviderId: 'muse',
        supportedModelIds: ['muse-wonder-1.0'],
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'codex-internal', diagnosticAccountRef: 'codex-redacted',
        targetProviderId: 'openai', transportProviderId: 'codex',
        supportedModelIds: ['gpt-6.2-sol'], enrollmentCompletedAt: '2026-08-02T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
      {
        accountRef: 'cloud-internal', diagnosticAccountRef: 'cloud-redacted',
        targetProviderId: 'gemini', transportProviderId: 'cloud-code',
        supportedModelIds: ['gemini-4-neon'], enrollmentCompletedAt: '2026-08-03T00:00:00Z',
        readiness: 'ready' as const, revision: 'r1',
      },
    ];

    expect(candidatesOf(selectRouteCandidates({
      request: {
        requestedModel: 'claude-opus-5-5',
        requiredCapabilities: ['tools', 'streaming'],
        explicit: { diagnosticAccountRef: 'muse-redacted' },
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: trio,
    })).map((candidate) => candidate.target.transportProviderId)).toEqual(['muse']);
    expect(selectRouteCandidates({
      request: {
        requestedModel: 'claude-opus-5-5',
        requiredCapabilities: [{ capability: 'contextWindowTokens', minimum: 999_999_999 }],
      },
      policy: { ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts: trio,
    })).toMatchObject({ kind: 'capabilities-unmet' });
    const ordered = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'claude-opus-5-5' },
      policy: {
        ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true,
        strategy: { kind: 'ordered' as const, preferences: [{ transportProviderId: 'codex' }] },
      },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL, accounts: trio,
    }));
    expect(ordered[0]?.target.transportProviderId).toBe('codex');
    const roundRobin = candidatesOf(selectRouteCandidates({
      request: { requestedModel: 'claude-opus-5-5' },
      policy: {
        ...DEFAULT_ROUTE_POLICY, allowEquivalentModels: true,
        strategy: { kind: 'round-robin' as const, scope: 'new-affinity' as const },
      },
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL, accounts: trio,
    }));
    expect(roundRobin).toHaveLength(3);
    expect(roundRobin.map((candidate) => candidate.target.transportProviderId).sort())
      .toEqual(['cloud-code', 'codex', 'muse']);
  });

  it('distinguishes unknown ids, unmet capabilities, and no eligible account', () => {
    const selectSignal = (request: Parameters<typeof selectRouteCandidates>[0]['request'], accountsForSignal = accounts) =>
      selectRouteCandidates({
        request,
        policy: DEFAULT_ROUTE_POLICY,
        council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
        accounts: accountsForSignal,
      });

    expect(selectSignal({
      requestedModel: 'unknown-contract-model',
      targetCandidatesOverride: [{
        providerId: 'openai', transportProviderId: 'codex', model: 'gpt-5.6-terra',
      }],
    })).toMatchObject({ kind: 'unknown-model' });
    expect(selectSignal({
      requestedModel: 'gemini-3.5-flash', requiredCapabilities: ['input:audio'],
    })).toMatchObject({ kind: 'capabilities-unmet' });
    expect(selectSignal({ requestedModel: 'gemini-3.5-flash' }, [])).toMatchObject({
      kind: 'no-eligible-account',
    });
  });
});

describe('execution-feature eligibility (spec §16.3)', () => {
  const codexAccount = {
    accountRef: 'codex-internal',
    diagnosticAccountRef: 'codex-redacted',
    targetProviderId: 'openai',
    transportProviderId: 'codex',
    supportedModelIds: ['gpt-6.1-sol'],
    enrollmentCompletedAt: '2026-08-01T00:00:00Z',
    readiness: 'ready' as const,
    revision: 'r1',
  };
  const selectWith = (
    request: Parameters<typeof selectRouteCandidates>[0]['request'],
    accountsForSignal: Parameters<typeof selectRouteCandidates>[0]['accounts'],
  ) => selectRouteCandidates({
    request,
    policy: DEFAULT_ROUTE_POLICY,
    council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
    accounts: accountsForSignal,
  });

  it('excludes a pinned transport without the required execution features before acquisition', () => {
    // Codex omits max_output_tokens (spec §16.4): an explicit output ceiling
    // can never be served there — refused before any lease, like capabilities.
    expect(selectWith({
      requestedModel: 'gpt-6.1-sol',
      requiredExecutionFeatures: ['explicit-output-ceiling'],
    }, [codexAccount])).toMatchObject({ kind: 'capabilities-unmet', requestedModel: 'gpt-6.1-sol' });
  });

  it('carries the unmet execution features on the refusal (R6-MAJ-1, spec §16.7)', () => {
    const selection = selectWith({
      requestedModel: 'gpt-6.1-sol',
      requiredExecutionFeatures: ['explicit-output-ceiling'],
    }, [codexAccount]);
    if (selection.kind !== 'capabilities-unmet') throw new Error(`Expected capabilities-unmet, got ${selection.kind}`);
    expect(selection.unmetExecutionFeatures).toEqual(['explicit-output-ceiling']);
    // A capability-filter refusal carries no execution cause.
    const capabilityRefusal = selectWith({
      requestedModel: 'gemini-3.5-flash', requiredCapabilities: ['input:audio'],
    }, []);
    if (capabilityRefusal.kind !== 'capabilities-unmet') {
      throw new Error(`Expected capabilities-unmet, got ${capabilityRefusal.kind}`);
    }
    expect(capabilityRefusal.unmetExecutionFeatures).toEqual([]);
  });

  it('fails closed when the account declares no execution support', () => {
    // `native-reasoning-replay` is declared by no transport (D16-C table):
    // the pinned Codex account stays ineligible before acquisition.
    expect(selectWith({
      requestedModel: 'gpt-6.1-sol',
      targetCandidatesOverride: [{ providerId: 'openai', model: 'gpt-6.1-sol' }],
      requiredExecutionFeatures: ['native-reasoning-replay'],
    }, [codexAccount])).toMatchObject({ kind: 'no-eligible-account' });
  });

  it('keeps an account whose trusted declaration covers the required features', () => {
    const selection = selectWith({
      requestedModel: 'gpt-6.1-sol',
      targetCandidatesOverride: [{ providerId: 'openai', model: 'gpt-6.1-sol' }],
      requiredExecutionFeatures: ['named-tool-choice'],
    }, [{ ...codexAccount, supportedExecutionFeatures: ['named-tool-choice'] }]);
    if (selection.kind !== 'candidates') throw new Error(`Expected candidates, got ${selection.kind}`);
    expect(selection.candidates.map((candidate) => candidate.account.transportProviderId))
      .toEqual(['codex']);
  });

  it('leaves featureless requests eligible everywhere (no behavior change)', () => {
    const selection = selectWith({ requestedModel: 'gpt-6.1-sol' }, [codexAccount]);
    if (selection.kind !== 'candidates') throw new Error(`Expected candidates, got ${selection.kind}`);
    expect(selection.candidates).toHaveLength(1);
  });

  it('preserves canonical candidate selection baseline with nativeMessages input', () => {
    const canonical = selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash' },
      policy: DEFAULT_ROUTE_POLICY,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts,
    });
    const withNative = selectRouteCandidates({
      request: { requestedModel: 'gemini-3.5-flash', nativeMessages: true },
      policy: DEFAULT_ROUTE_POLICY,
      council: DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      accounts,
    });
    expect(withNative).toEqual(canonical);
  });
});
