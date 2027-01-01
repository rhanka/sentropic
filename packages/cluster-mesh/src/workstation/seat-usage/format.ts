import { day, hour, minute } from './model.js';
import { countdown } from './reports.js';
import type { projectAccounts } from './read.js';
import type { Progress } from './refresh.js';

const french: Record<string, string> = {
  ready: 'disponible', 'nearly empty': 'presque épuisé', empty: 'épuisé', unknown: 'inconnu',
  'to reconnect': 'à reconnecter', 'to-confirm': 'à confirmer', 'billing-denied': 'facturation refusée',
  unavailable: 'illisible', 'last known': 'ancienne mesure', stale: 'ancienne mesure',
  reset: 'réinitialisé depuis, non mesuré', 'login-required': 'connexion requise', inactive: 'inactif',
  unmeasured: 'non mesuré', partial: 'partiel', '7d': 'semaine', month: 'mois', window: 'fenêtre',
  'not-installed': 'non installé', timeout: 'sans réponse à temps', failed: 'en erreur',
  'not-understood': 'réponse non comprise',
};
const english: Record<string, string> = { '7d': 'week', window: 'Window', 'to-confirm': 'to confirm',
  'not-installed': 'not installed', timeout: 'did not answer in time', failed: 'ended with an error',
  'not-understood': 'answer not understood',
  unavailable: 'not readable', 'last known': 'old reading', stale: 'old reading',
  'billing-denied': 'billing denied', 'login-required': 'login required', reset: 'reset since, not measured' };

const isFrench = (locale: string) => /^fr(?:$|[-_.@])/i.test(locale);
const errors: Record<string, string> = {
  'Account is not registered': 'Le compte n’est pas enregistré.',
  'Account name already exists': 'Ce nom de compte existe déjà.',
  'Invalid account command': 'Commande de suivi des comptes invalide.',
  'Invalid observation': 'Mesure saisie invalide.',
  'Invalid account monitor store': 'Fichier de suivi des comptes invalide.',
  'Account monitor store is full': 'Le fichier de suivi des comptes est plein.',
  'Account monitor command failed': 'Échec de la commande de suivi des comptes.',
};
export const formatError = (message: string, locale: string) => isFrench(locale) ? errors[message] ?? message : message;

/** One line for each step of a refresh. It names the tools only: one account of each is in place. */
export function formatProgress(remaining: Parameters<Progress>[0], done: Parameters<Progress>[1], locale: string): string {
  const fr = isFrench(locale);
  const result = (measured: boolean) => measured ? (fr ? 'à jour' : 'up to date') : (fr ? 'pas de mesure à jour' : 'no current reading');
  const waiting = remaining.length ? `${fr ? 'lecture en cours : ' : 'still reading: '}${remaining.join(', ')}` : '';
  return [done && `${done.tool} · ${result(done.measured)}`, waiting].filter(Boolean).join(' · ');
}

export function formatAccounts(snapshot: ReturnType<typeof projectAccounts>, locale: string): string[] {
  const fr = isFrench(locale);
  const words = fr ? french : english;
  const label = (value: string) => words[value] ?? value;
  const date = new Intl.DateTimeFormat(fr ? 'fr-CA' : 'en-CA', { dateStyle: 'medium', timeStyle: 'short' });
  const number = new Intl.NumberFormat(fr ? 'fr-CA' : 'en-CA', { maximumFractionDigits: 1 });
  const local = (time: string | null) => time ? date.format(new Date(time)) : '—';
  const margin = (ms: number) => ms === day ? (fr ? '1 j' : '1 day') : ms === hour ? (fr ? '1 h' : '1 hour') : '1 min';
  if (!snapshot.accounts.length) return [
    fr ? 'Aucun compte. Exemple : cluster-mesh accounts add claude "account 1"'
      : 'No accounts. Example: cluster-mesh accounts add claude "account 1"',
  ];
  return snapshot.accounts.flatMap((row) => {
    const active = row.active ? (fr ? ' (en place)' : ' (active)') : '';
    const since = row.unreadableSince ? ` ${fr ? 'depuis' : 'since'} ${local(row.unreadableSince)}` : '';
    const reason = row.reason ? ` · ${label(row.reason)}${since}` : '';
    const command = row.unavailable?.command;
    const cause = row.unavailable ? ` · ${label(row.unavailable.reason)}${command ? ` · ${command}` : ''}` : '';
    const heading = `${row.tool} ${row.name}${active} · ${label(row.state)}${reason}${cause}`;
    const confirm = row.reason === 'to-confirm' ? ` · cluster-mesh accounts use ${row.tool} "${row.name}"` : '';
    const lines = row.pools.flatMap((pool) => pool.windows.flatMap((window) => {
      const { last } = window;
      if (!last) return [];
      const measured = Date.parse(last.measuredAt!);
      const age = Math.floor((Date.parse(snapshot.asOf!) - measured) / minute);
      const ageLabel = age < 0 ? '' : ` (${age} min)`;
      const usage = `${number.format(last.usedPct)}${fr ? ' % utilisé' : '% used'} · ${local(last.measuredAt)}${ageLabel}`;
      const left = last.resetHint && countdown(last.resetHint);
      const about = fr ? 'vers' : 'about';
      const reset = left
        ? `${about} ${date.format(measured + left.ms)} (+${margin(left.rounding)})`
        : last.resetHint ? `${about} ${last.resetHint}` : local(last.resetsAt);
      const status = window.status !== 'fresh' && window.status !== row.reason ? ` · ${label(window.status)}` : '';
      return [`${heading} · ${pool.pool === 'all' ? '' : `${pool.pool} `}${label(window.period)} · ${usage} · ${fr ? 'réinitialisation' : 'reset'} ${reset}${status}${confirm}`];
    }));
    return lines.length ? lines : [heading + confirm];
  });
}
