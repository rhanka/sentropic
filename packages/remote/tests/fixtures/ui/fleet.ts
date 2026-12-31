import type { SessionRow } from '../../../src/ui/catalogue/naming.ts';

/** A whole invented portfolio: 9 portfolios, 60 repositories, 70 sessions. No name here exists. */
type Row = SessionRow;

const PORTFOLIOS = [
  ['Atelier Boréal', 'moteur-aurores carnet-de-givre lanterne-api tuiles-polaires boussole-web traineau-sync'],
  ['Mystères du phare', 'phare-noir enquete-marine journal-du-gardien brume-shaders carte-des-recifs corne-audio lentille-ui'],
  ['Observatoire Lumen', 'coupole-pilotage spectres-lab almanach miroir-calibration ciel-profond nuit-planning photons-store'],
  ['Coopérative des jardins suspendus et des serres urbaines', 'semis arrosage-prevision herbier-partage serre-capteurs compost-metrics marche-du-samedi abeilles-suivi'],
  ['Radio Méridienne', 'antenne grille-des-programmes podcast-forge jingle-studio micro-ouvert archives-sonores'],
  ['Bibliothèque vagabonde', 'bibliobus reliure catalogue-voyageur pret-entre-lecteurs marque-page signets-partages contes-du-soir'],
  ['Ferroviaire Tramontane', 'aiguillage horaires-tramontane quai-affichage traction-sim billetterie-libre signalisation'],
  ['Laboratoire Quartz', 'horloge-atomique derive-mesures cristal-sim labo-carnet bancs-de-test oscillo-web resonance-doc'],
  ['Archipel des marionnettes', 'castelet fils-et-rotules theatre-d-ombres costumes-atelier regie-lumiere tournee-des-iles'],
] as const;
const SHARED = 'glossaire-commun';

const TITLES = ['Reprise du tri des arrivages', 'Relecture des textes de la page d’accueil et des messages d’erreur en trois langues',
  'Correction du calcul de dérive', 'Mise à jour des captures', 'Étude des dépendances', 'Refonte du menu au clavier',
  'Préparation de la version de janvier', 'Nettoyage des essais instables', 'Migration de la base des prêts',
  'Contrôle des contrastes en mode sombre'];
const TOOLS = ['claude', 'codex', 'muse', 'vibe', 'agy', 'claude', 'codex', 'gemini', 'claude', 'opencode'];
const MODELS: Record<string, string> = { claude: 'claude-opus-5-6', codex: 'gpt-6-codex', gemini: 'gemini-4-pro' };
/** Each state of rows.ts, as a workstation tells it. The first ones are rare, so that they are read. */
const LIVE: readonly Partial<Row>[] = [
  { summary: { activity: 'waiting_human' } }, { workStatus: 'waiting' }, { workStatus: 'blocked' }, { summary: { activity: 'stuck' } },
  { summary: { activity: 'stalled' } }, { summary: { activity: 'waiting_background' } }, { workStatus: 'paused' },
  { workStatus: 'paused', summary: { loop: 'armed' } }, { summary: { activity: 'idle', loop: 'suspended' } },
  { summary: { activity: 'idle', loop: 'armed' } }, {}, { workStatus: 'shell' },
];
const COMMON: readonly Partial<Row>[] = [{ summary: { activity: 'working' } }, { summary: { activity: 'idle' } }, { summary: { activity: 'working' } }];
const DONE: readonly Partial<Row>[] = [{ summary: { activity: 'finished' } }, { workStatus: 'done', operable: false }, { operable: false }];

/** An opaque reference in the form of the workstation: 26 signs that say nothing. */
const reference = (kind: string, at: number) => '01' + kind + String(at).padStart(23, '0');
/** Spread like real identifiers: the order of the site is not the one of the portfolios. */
const sidOf = (at: number) => 'n-' + String((at * 37 + 11) % 97).padStart(2, '0').repeat(16);

function build(): { readonly desk: readonly Row[]; readonly away: readonly Row[] } {
  const homes = PORTFOLIOS.flatMap(([portfolio, names], order) => names.split(' ').map((repo, repoOrder) => ({ portfolio, order, repo, repoOrder })));
  // One repository belongs to two portfolios. It is one row in each.
  homes.push({ portfolio: PORTFOLIOS[1][0], order: 1, repo: SHARED, repoOrder: 7 }, { portfolio: PORTFOLIOS[4][0], order: 4, repo: SHARED, repoOrder: 6 });
  let live = 0, done = 0;
  const row = (at: number, place: Partial<Row>, finished: boolean): Row => {
    const state = finished ? DONE[done++ % DONE.length] : live % 2 && live < 24 ? LIVE[live++ >> 1] : COMMON[live++ % COMMON.length];
    const cliHost = TOOLS[at % TOOLS.length];
    const model = MODELS[cliHost];
    return { sid: sidOf(at), operable: true, workStatus: 'working', cliHost, name: TITLES[at % TITLES.length], startedAt: '2026-12-29T08:00:00Z',
      ...place, ...state, summary: { ...model && { model }, ...state.summary } };
  };
  const rows = homes.map(({ portfolio, order, repo, repoOrder }, at) => row(at, {
    portfolioId: reference('P', order), portfolioName: portfolio, portfolioOrder: order, workspaceLabel: repo, workspaceId: 'ws-personal',
    repoId: reference('R', repo === SHARED ? 99 : at), repoOrder,
    ...(at % 6 === 0 && { role: 'conductor' }),
  }, at % 5 === 2 || at % 5 === 4 && at > 30));
  // Sub-sessions of the first conductors, then one below a sub-session.
  for (const [at, parent] of [0, 0, 6, 6, 12, 18, 24, 62, 65].entries()) {
    const above = rows[parent];
    rows.push(row(61 + at, { portfolioId: above.portfolioId, portfolioName: above.portfolioName, portfolioOrder: above.portfolioOrder,
      workspaceId: above.workspaceId, workspaceLabel: above.workspaceLabel, repoId: above.repoId, repoOrder: above.repoOrder, parentSid: above.sid,
      role: ['control', 'reviewer', 'builder'][at % 3] }, at === 5));
  }
  // Nothing was sent for this one but its repository.
  const { portfolioId: _id, portfolioName: _name, portfolioOrder: _order, repoId: _repo, repoOrder: _place, ...alone } = rows[3];
  rows[3] = alone;
  // One that the person did not share: its place and its name, and nothing of its work.
  const { summary: _summary, startedAt: _start, name: _title, ...place } = rows[8];
  rows[8] = { ...place, operable: false, excluded: true, workStatus: '' };
  // The conversation of these cannot be read from the page.
  rows.filter(({ cliHost, operable }) => operable && cliHost !== 'claude').slice(0, 9)
    .forEach((one) => { rows[rows.indexOf(one)] = { ...one, canRead: false }; });
  const sorted = (list: Row[]) => list.sort((left, right) => left.sid < right.sid ? -1 : 1);
  return { desk: sorted(rows.filter((_, at) => at < 47 || at > 53)), away: sorted(rows.slice(47, 54)) };
}

export const fleet = build();
export const fleetRepositories = new Set([...fleet.desk, ...fleet.away].map(({ workspaceLabel }) => workspaceLabel)).size;
