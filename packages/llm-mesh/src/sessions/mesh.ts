import type {
  Delivery, DriveRule, Refusal, SendRequest, SessionMesh, SessionProvider, SessionProviderId, SessionRecord,
} from './contract.js';

export function createSessionMesh(options: {
  providers: readonly SessionProvider[];
  rules: () => readonly DriveRule[];
  onDelivery?: (session: SessionRecord, request: SendRequest, delivery: Delivery) => void;
}): SessionMesh {
  const providers = new Map<SessionProviderId, SessionProvider>();
  for (const provider of options.providers) {
    const { id } = provider.descriptor;
    if (providers.has(id)) throw new Error(`Duplicate session provider: ${id}`);
    providers.set(id, provider);
  }

  async function entries() {
    const lists = await Promise.all([...providers.values()].map(async (provider) =>
      (await provider.list()).filter((session) => session.provider === provider.descriptor.id)
        .map((session) => ({ provider, session })),
    ));
    return lists.flat();
  }

  async function locate(id: string) {
    const matches = (await entries()).filter(({ session }) => session.id === id);
    if (matches.length !== 1) {
      return { reason: (matches.length ? 'ambiguous' : 'not_open') as Refusal } as const;
    }
    return matches[0]!;
  }

  async function requireProvider(id: string) {
    const target = await locate(id);
    if ('reason' in target) throw new Error(target.reason);
    return target.provider;
  }

  return {
    providers: () => [...providers.values()].map((provider) => provider.descriptor),
    list: async () => (await entries()).map(({ session }) => session),
    async open(target, signal) {
      if ('id' in target) return (await requireProvider(target.id)).open(target, signal);
      const provider = providers.get(target.start);
      if (!provider) throw new Error('not_open');
      return provider.open(target, signal);
    },
    read: async (id, before) => (await requireProvider(id)).read(id, before),
    async send(id, request, signal) {
      const refuse = (reason: Refusal): Delivery => ({ inputId: request.inputId, disposition: 'refused', reason });
      const target = await locate(id);
      if ('reason' in target) return refuse(target.reason);
      const { origin } = request;
      const allowed = origin.by !== 'rule' || options.rules().some((rule) =>
        rule.id === origin.ruleId && rule.from === origin.from && rule.to === id
        && rule.mode === 'send' && Date.parse(rule.until) > Date.now(),
      );
      const result = signal.aborted ? refuse('stopped') : !allowed ? refuse('rule')
        : await target.provider.send(id, request, signal);
      options.onDelivery?.(target.session, request, result);
      return result;
    },
    async *follow(id, cursor, signal) {
      const target = await locate(id);
      if ('reason' in target) yield { type: 'refused', data: { reason: target.reason } };
      else yield* target.provider.follow(id, cursor, signal);
    },
    stop: async (id) => (await requireProvider(id)).stop(id),
    resume: async (id, signal) => (await requireProvider(id)).resume(id, signal),
  };
}
