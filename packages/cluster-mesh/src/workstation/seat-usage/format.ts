import { minute } from './model.js';
import type { projectAccounts } from './read.js';

const french: Record<string, string> = {
  ready: 'disponible', 'nearly empty': 'presque épuisé', empty: 'épuisé', unknown: 'inconnu',
  'to reconnect': 'à reconnecter', 'to-confirm': 'à confirmer', 'billing-denied': 'facturation refusée',
  unavailable: 'lecture indisponible', 'last known': 'dernière mesure', stale: 'ancienne mesure',
  reset: 'réinitialisé depuis, non mesuré', 'login-required': 'connexion requise', inactive: 'inactif',
  unmeasured: 'non mesuré', partial: 'partiel', '7d': 'semaine', month: 'mois', window: 'fenêtre',
};
const english: Record<string, string> = { '7d': 'week', window: 'Window', 'to-confirm': 'to confirm',
  'billing-denied': 'billing denied', 'login-required': 'login required', reset: 'reset since, not measured' };

export function formatAccounts(snapshot: ReturnType<typeof projectAccounts>, locale: string): string[] {
  const fr = /^fr(?:$|[-_.@])/i.test(locale);
  const words = fr ? french : english;
  const label = (value: string) => words[value] ?? value;
  const date = new Intl.DateTimeFormat(fr ? 'fr-CA' : 'en-CA', { dateStyle: 'medium', timeStyle: 'short' });
  const number = new Intl.NumberFormat(fr ? 'fr-CA' : 'en-CA', { maximumSignificantDigits: 15 });
  const local = (time: string | null) => time ? date.format(new Date(time)) : '—';
  const relative = (hint: string) => fr ? hint.replace(/(\d)d/g, '$1 j').replace(/(\d)h/g, '$1 h').replace(/(\d)m/g, '$1 min') : hint;
  if (!snapshot.accounts.length) return [
    fr ? 'Aucun compte. Exemple : cluster-mesh accounts add claude "account 1"'
      : 'No accounts. Example: cluster-mesh accounts add claude "account 1"',
  ];
  return snapshot.accounts.flatMap((row) => row.pools.flatMap((pool) => pool.windows.map((window) => {
    const last = window.last;
    const age = last?.measuredAt && snapshot.asOf ? Math.max(0, Math.floor((Date.parse(snapshot.asOf) - Date.parse(last.measuredAt)) / minute)) : 0;
    const usage = last ? `${number.format(last.usedPct)}${fr ? ' % utilisé' : '% used'} · ${local(last.measuredAt)} (${age} min)`
      : label('unmeasured');
    const reset = last?.resetHint ? relative(last.resetHint) : local(last?.resetsAt ?? null);
    const status = window.status !== 'fresh' && window.status !== 'unmeasured' ? ` · ${label(window.status)}` : '';
    const reason = row.reason && row.reason !== window.status ? ` · ${label(row.reason)}` : '';
    const confirm = row.reason === 'to-confirm' ? ` · cluster-mesh accounts use ${row.tool} "${row.name}"` : '';
    return `${row.tool} ${row.name} · ${label(row.state)}${reason} · ${pool.pool === 'all' ? '' : `${pool.pool} `}${label(window.period)} · ${usage} · ${fr ? 'réinitialisation' : 'reset'} ${reset}${status}${confirm}`;
  })));
}
