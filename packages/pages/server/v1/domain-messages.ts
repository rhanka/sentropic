import type { DomainProblem } from '@sentropic/cluster-mesh/domains';

const messages = {
  records_missing: ['Add the DNS lines at your domain provider, then ask again.', 'Ajoutez les lignes DNS chez votre fournisseur, puis relancez la vérification.'],
  proof_missing: ['Add the verification line, or wait for the DNS change to reach Pages.', 'Ajoutez la ligne de vérification ou attendez la propagation DNS.'],
  points_elsewhere: ['Correct the DNS line and turn off your provider’s proxy for this name.', 'Corrigez la ligne DNS et désactivez le proxy du fournisseur pour ce nom.'],
  ipv6_points_elsewhere: ['Delete the old AAAA record.', 'Supprimez l’ancien enregistrement AAAA.'],
  two_labels: ['Delete the Pages label that is absent from the DNS lines given here.', 'Supprimez le libellé Pages absent des lignes DNS indiquées ici.'],
  dns_silent: ['Keep the lines. If the DNS still does not answer, ask your provider.', 'Gardez les lignes. Si le DNS reste silencieux, contactez votre fournisseur.'],
  certificate_not_allowed: ['Add CAA 0 issue "letsencrypt.org".', 'Ajoutez CAA 0 issue "letsencrypt.org".'],
  certificate_delayed: ['The certificate is delayed. Pages will check again automatically.', 'Le certificat tarde à arriver. Pages vérifiera automatiquement.'],
  certificate_expiring: ['The certificate will expire soon. Pages will check again automatically.', 'Le certificat expire bientôt. Pages vérifiera automatiquement.'],
  waiting_certificate: ['DNS is verified. Wait for the certificate.', 'Le DNS est vérifié. Attendez le certificat.'],
  active: ['The page is available on this domain. Keep its DNS lines.', 'La page est disponible sur ce domaine. Gardez ses lignes DNS.'],
  ended: ['The domain has ended. Request it again to put the page back on it.', 'Le domaine a pris fin. Redemandez-le pour y remettre la page.'],
  removed: ['Delete the DNS lines shown here. The shared Pages address still works.', 'Supprimez les lignes DNS indiquées. L’adresse Pages partagée reste disponible.'],
  not_found: ['Page not found.', 'Page introuvable.'],
  access_denied: ['Sign in to the Pages site first.', 'Connectez-vous d’abord au site Pages.'],
  not_public: ['Open the page to everyone with artifacts_set_visibility first.', 'Ouvrez d’abord la page à tous avec artifacts_set_visibility.'],
  invalid_domain: ['Use a DNS name such as www.example.com.', 'Utilisez un nom DNS tel que www.example.com.'],
  domain_not_allowed: ['This name is reserved. Platform names are refused.', 'Ce nom est réservé. Les noms de la plateforme sont refusés.'],
  page_has_domain: ['Remove the current domain before setting another one.', 'Retirez le domaine actuel avant d’en définir un autre.'],
  domain_on_other_page: ['This domain is already used by another of your pages.', 'Une autre de vos pages utilise déjà ce domaine.'],
  limit_exceeded: ['The limit is 10 domains at once and 20 requests in seven days.', 'La limite est de 10 domaines à la fois et de 20 demandes sur sept jours.'],
  provider_unavailable: ['Pages could not check the domain. Try again later.', 'Pages n’a pas pu vérifier le domaine. Réessayez plus tard.'],
} satisfies Record<DomainProblem | string, readonly [string, string]>;

export function domainLanguage(header: string | null) {
  for (const language of (header ?? '').toLowerCase().split(',')) {
    const primary = language.trim().split(/[-;]/, 1)[0];
    if (primary === 'fr') return 'fr';
    if (primary === 'en') break;
  }
  return 'en';
}
export type DomainLanguage = ReturnType<typeof domainLanguage>;
export const domainMessage = (key: keyof typeof messages, language: DomainLanguage) => messages[key][language === 'fr' ? 1 : 0];

export function domainArgumentMessage(language: DomainLanguage, name?: string) {
  if (name === undefined) return language === 'fr' ? 'Le champ « arguments » doit être un objet.' : 'The "arguments" field must be an object.';
  const argument = JSON.stringify(name.slice(0, 80));
  return language === 'fr' ? `Vérifiez l’argument ${argument}.` : `Check the ${argument} argument.`;
}

export function restoreDomainMessage(language: DomainLanguage, destination: string, line: string) {
  return language === 'fr' ? `Le domaine pointe actuellement vers ${destination}. Rétablissez l’enregistrement ${line}.`
    : `The domain currently points to ${destination}. Restore the ${line} record.`;
}
