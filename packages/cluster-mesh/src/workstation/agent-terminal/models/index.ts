import type { ModelAccess, ModelRow } from '../types.js';
import { localRows, programOf } from '../engines/index.js';
import { TEXTS } from '../terminal/texts.js';
import { createGateway, type Gateway, type GatewayOptions } from './gateway.js';
import { enrolSeat, listAccounts, ModelProblem, type Account } from './h2a.js';
import { readOutcomes, type Outcome } from './outcomes.js';
import { refusalOf, seatRows, type SeatRow } from './seats.js';

/** What stp reads in the catalog of llm-mesh. */
export interface Catalog {
  readonly modelProfiles: readonly { readonly providerId: string; readonly modelId: string;
    readonly capabilities: { readonly contextWindowTokens?: number; readonly maxOutputTokens?: number } }[];
  resolveRequestedTargets(input: { requestedModel: string }): { readonly kind: string; readonly targets?: readonly { readonly reason: string }[] };
}
export interface Models extends ModelAccess {
  /** Installed programs, without opening the gateway or an account store. */
  local?(): ModelRow[];
  /** The row of a name, also for a model that the gateway does not list now. Null when nobody knows this name. */
  find(id: string): Promise<ModelRow | null>;
  seats(): Promise<readonly SeatRow[]>;
  /** Enrols a seat on the terminal of the owner. `reloaded` is false when the shared gateway must be restarted first. */
  enrol(seat: SeatRow): Promise<{ worked: boolean; reloaded: boolean }>;
  /** Why a call of this model failed after `since`, from the log of the gateway. Null when the log says nothing. */
  explain(id: string, since: number): Promise<Outcome | null>;
  /** The owner asks for one more call to a provider that refused this program. */
  tryAgain(row: ModelRow): ModelRow;
}
export interface ModelsOptions extends GatewayOptions {
  readonly gateway?: Gateway;
  readonly accounts?: () => Promise<readonly Account[]>;
  readonly enrolSeat?: typeof enrolSeat;
  readonly catalog?: () => Promise<Catalog>;
}

/** For a model whose size the catalog does not give. */
const CONTEXT_WINDOW = 128_000;
const LOG_WAIT_MS = 100, LOG_TRIES = 5;

export function createModels(options: ModelsOptions): Models {
  const gateway = options.gateway ?? createGateway(options);
  const accounts = options.accounts ?? (() => listAccounts(options.env));
  // llm-mesh is an optional peer: it is loaded only when stp needs a model.
  const catalog = options.catalog ?? (async () => await import('../../../integrations/llm-mesh/index.js') as unknown as Catalog);
  const outcomes = (): readonly Outcome[] => readOutcomes(gateway.logFile());

  function rowOf(id: string, provider: string, { modelProfiles }: Catalog, seats: readonly SeatRow[], calls: readonly Outcome[]): ModelRow {
    const { capabilities } = modelProfiles.find(({ modelId }) => modelId === id) ?? { capabilities: {} as Catalog['modelProfiles'][number]['capabilities'] };
    const row = { id, provider, contextWindow: capabilities.contextWindowTokens ?? CONTEXT_WINDOW, maxOutput: capabilities.maxOutputTokens ?? null };
    const seat = seats.find((entry) => entry.provider === provider);
    if (seat?.state === 'refused') return { ...row, state: 'down', note: TEXTS.programRefused(seat.code ?? '') };
    if (seat?.state === 'login') return { ...row, state: 'login', note: TEXTS.loginAsked };
    if (seat?.state === 'none') return { ...row, state: 'login', note: TEXTS.noSeat };
    if (calls.filter(({ model }) => model === id).at(-1)?.kind === 'unknown-model') return { ...row, state: 'down', note: TEXTS.notOffered };
    return { ...row, state: 'ready' };
  }

  let opened = false;
  const ensure = () => { opened = true; return gateway.ensure(); };
  const listed = (): Promise<readonly { id: string; provider: string }[]> => list().finally(() => gateway.used());
  async function list(): Promise<readonly { id: string; provider: string }[]> {
    const { endpoint, token } = await ensure();
    const response = await fetch(`${endpoint}/v1/models`, { headers: { 'x-api-key': token }, redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const data = response?.ok ? ((await response.json()) as { data?: unknown }).data : null;
    if (!Array.isArray(data)) throw new ModelProblem(TEXTS.modelsUnreadable);
    return data.flatMap(({ id, owned_by: provider }: Record<string, unknown>) =>
      (typeof id === 'string' && typeof provider === 'string' ? [{ id, provider }] : []));
  }

  const models: Models = {
    local: () => localRows(options.env, options.folder),
    ensure,
    used: () => gateway.used(),
    stop: async () => { if (opened) await gateway.stop(); },
    async models() {
      const [list, mine, names] = await Promise.all([listed(), accounts(), catalog()]);
      const calls = outcomes(), seats = seatRows(mine, calls);
      // Some names, most of the Claude ones, are aliases that the gateway serves with a model of another provider. The
      // text of the owner must not go to a provider that he did not choose, so only the names served as such are offered.
      const own = (id: string): boolean => {
        const { kind, targets = [] } = names.resolveRequestedTargets({ requestedModel: id });
        return kind === 'known' && targets.length > 0 && targets.every(({ reason }) => reason === 'exact');
      };
      return [...list.filter(({ id, provider }) => !programOf(id, provider) && own(id))
        .map(({ id, provider }) => rowOf(id, provider, names, seats, calls)), ...localRows(options.env, options.folder)];
    },
    async find(id) {
      if (programOf(id)) return localRows(options.env, options.folder).find(row => row.id === id) ?? null;
      const known = (await models.models()).find((row) => row.id === id);
      if (known) return known;
      const names = await catalog(), profile = names.modelProfiles.find(({ modelId }) => modelId === id);
      if (!profile || programOf(id, profile.providerId)) return null;
      const calls = outcomes(), row = rowOf(id, profile.providerId, names, seatRows(await accounts(), calls), calls);
      // The seat works and the gateway still does not list the model.
      return row.state === 'ready' || row.state === 'answers' ? { ...row, state: 'down', note: TEXTS.notOffered } : row;
    },
    async seats() { return seatRows(await accounts(), outcomes()); },
    async enrol({ seat }) {
      const worked = await (options.enrolSeat ?? enrolSeat)(seat, options.env);
      return { worked, reloaded: worked ? await gateway.reload() : true };
    },
    async explain(id, since) {
      if (programOf(id)) return null;
      // The gateway writes its line just after its answer.
      for (let attempt = 0; attempt < LOG_TRIES; attempt += 1) {
        const last = outcomes().filter(({ model, at }) => model === id && Date.parse(at) >= since).at(-1);
        if (last && last.kind !== 'answered') return last;
        await new Promise((done) => { setTimeout(done, LOG_WAIT_MS); });
      }
      return null;
    },
    tryAgain: ({ note: _note, ...row }) => ({ ...row, state: 'ready' }),
  };
  return models;
}

export { ModelProblem } from './h2a.js';
export { refusalOf, type SeatRow } from './seats.js';
export type { Outcome } from './outcomes.js';
