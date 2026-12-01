// S01a NER service inventory (neutral, local only, no v1 implementation).
// Lists known NER service refs with local-only rights evidence. Lookup is a
// pure local map read: never network, never model/route resolution.

export interface NerServiceRights {
  readonly scope: 'local-only';
  readonly evidence: string;
}

export interface NerServiceDescriptor {
  readonly ref: string;
  readonly kind: 'ner-service';
  readonly transport: 'local';
  readonly rights: NerServiceRights;
  readonly description: string;
}

const RIGHTS_EVIDENCE =
  'local fixture inventory; no network; no external call; no training use';

export const NER_SERVICE_INVENTORY: readonly NerServiceDescriptor[] = [
  {
    ref: 'ner:offline-inventory',
    kind: 'ner-service',
    transport: 'local',
    rights: { scope: 'local-only', evidence: RIGHTS_EVIDENCE },
    description: 'Offline NER service inventory record (no execution).',
  },
  {
    ref: 'ner:offline-descriptor',
    kind: 'ner-service',
    transport: 'local',
    rights: { scope: 'local-only', evidence: RIGHTS_EVIDENCE },
    description: 'Offline NER descriptor digest record (no execution).',
  },
];

export const isNerRef = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('ner:') && value.length <= 128;

export const listNerServiceRefs = (): readonly string[] =>
  NER_SERVICE_INVENTORY.map((service) => service.ref);

export const resolveNerService = (ref: string): NerServiceDescriptor | undefined =>
  NER_SERVICE_INVENTORY.find((service) => service.ref === ref);
