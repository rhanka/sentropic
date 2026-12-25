import type { PaneFixture } from '@sentropic/chat-ui/pane';

const tenantId = 'dev';
const portfolio = 'engineering';
const projects = [
  ['sentropic', 'Terminal non rouvert après reprise'],
  ['h2a', 'Rejouer les tests de reprise'],
  ['sent-tech-design-system', 'Menu au clavier'],
  ['stp-games', 'Vérifier le menu pause'],
] as const;
const workspaceId = 'sent-tech-design-system';
const review = 'Relecture du menu';
const attribution = { portfolio, tenantId, workspaceId, agentRef: review };

export const engineeringPane: PaneFixture = {
  rev: 'engineering',
  portfolios: [{
    ulid: portfolio, name: 'Développement', open: true, order: 0,
    members: projects.map(([workspaceId]) => ({ tenantId, workspaceId, home: true })),
  }],
  workspaces: projects.map(([workspaceId, conductor]) => ({
    tenantId, workspaceId, label: workspaceId, repo: true, conductor,
  })),
  agents: [
    ...projects.map(([workspaceId, ref]) => ({ tenantId, workspaceId, ref, role: 'conductor', delegator: null })),
    ...[
      ['Conception du menu', 'archi'],
      ['Restaurer le focus après Échap', 'builder'],
      [review, 'reviewer'],
    ].map(([ref, role]) => ({ tenantId, workspaceId, ref, role, delegator: 'Menu au clavier' })),
  ],
  decisions: [
    { ...attribution, id: 'focus', title: 'Rendre le focus au bouton', impact: 'blocking' },
  ],
  tracking: [
    { ...attribution, id: 'keyboard', title: 'Rejouer les tests clavier', state: 'en cours', impact: 'undetermined' },
  ],
};
