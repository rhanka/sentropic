import type { PageVisibility } from '../../../core/src/ports/pages.ts';
import type { Reason } from '../../../server/v1/public-rules.ts';

export type AccessChoice = 'private' | 'neutral';
export type AccessRequest = AccessChoice | 'details';
export type VisibilityData = PageVisibility & {
  isOwner: boolean;
  blocked: boolean;
  publicUrl: string;
  openEligibility?: 'allowed' | 'limit_exceeded' | 'suspended';
  maxOpenPages?: number;
  reasons: Reason[];
  pageReasons?: Reason[];
  suspension?: { retryAfterSeconds: number | null };
};

export const accessLabels = {
  general: ['Accès général', 'General access'],
  private: ['Privée', 'Private'],
  everyone: ['Tout le monde', 'Everyone'],
  globe: ['Publique', 'Public'],
  clock: ['Vérification en cours', 'Check in progress'],
  alert: ['Refusée', 'Refused'],
} as const;

type AccessMark = 'globe' | 'clock' | 'alert';

export function accessMarks(page: Partial<PageVisibility>): AccessMark[] {
  const visible = page.publicState === 'open' || page.olderVersionVisible;
  const marks: AccessMark[] = [];
  if (visible) marks.push('globe');
  else if (page.publicState === 'waiting') marks.push('clock');
  if (page.publicState === 'refused') marks.push('alert');
  return marks;
}

export const accessChoice = (page?: Partial<PageVisibility>): AccessChoice =>
  page?.visibility === 'neutral' || page?.visibility === 'public' ? 'neutral' : 'private';

export const ownerAccess = (page?: VisibilityData) => page?.isOwner === true && !page.blocked;

export function accessScreen(request: AccessRequest, page: VisibilityData) {
  if (!ownerAccess(page)) return 'unavailable';
  if (request === 'details') return page.publicState === 'refused' ? 'refused' : 'unchanged';
  if (request === accessChoice(page)) return 'unchanged';
  if (request === 'private') return 'closing';
  if (page.openEligibility === 'limit_exceeded') return 'limit';
  if (page.openEligibility === 'suspended') return 'suspended';
  if ((page.pageReasons ?? page.reasons).some(({ code }) => code === 'administrator')) return 'refused';
  return 'opening';
}
