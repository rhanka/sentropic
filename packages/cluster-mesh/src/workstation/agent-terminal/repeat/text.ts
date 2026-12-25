import { visibleLine } from '../terminal/visible.js';
import type { Schedule } from '../types.js';
import type { Limit } from './budget.js';

export type Reason = Limit | 'failures' | 'resume' | 'error' | 'ready';
const reasons: Record<Reason, [string, string]> = {
  lost: ['Usage history was lost. /loop on accepts the new count.', 'Historique incomplet. /loop on accepte le nouveau décompte.'],
  error: ['the scheduled check failed', 'la vérification programmée a échoué'],
  ready: ['ready to resume', 'reprise possible'],
  turnsPerHour: ['hourly turn limit reached', 'plafond de tours sur une heure atteint'],
  turnsPerDay: ['daily turn limit reached', 'plafond de tours sur 24 h atteint'],
  tokensPerHour: ['hourly token limit reached or too little left for this call', 'plafond de jetons sur une heure atteint ou solde insuffisant'],
  tokensPerDay: ['daily token limit reached or too little left for this call', 'plafond de jetons sur 24 h atteint ou solde insuffisant'],
  paid: ['gateway may bill an API key, loop.allowPaid is off', 'la passerelle peut facturer une clé API, loop.allowPaid est désactivé'],
  usage: ['usage unknown, reservation kept', 'consommation inconnue, réservation conservée'],
  overrun: ['reported usage exceeded the reservation', 'la consommation dépasse la réservation'],
  storage: ['could not save or verify the loop', 'impossible de vérifier ou d’enregistrer la boucle'],
  failures: ['three failed turns in a row', 'trois échecs de suite'],
  resume: ['conversation reopened', 'conversation rouverte'],
};
const outcomes = {
  done: ['done', 'réussi'], failed: ['failed', 'échec'], stopped: ['stopped', 'interrompu'], pending: ['unfinished', 'inachevé'],
};

export const inFrench = (env: NodeJS.ProcessEnv) => /^fr\b|^fr_/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || '');

export function loopText(env: NodeJS.ProcessEnv) {
  const fr = inFrench(env);
  const usage = fr ? '/loop 20m <instruction> (5 min à 24 h), /loop, /loop on, /loop off'
    : '/loop 20m <instruction> (5 min to 24 h), /loop, /loop on, /loop off';
  const scope = fr ? 'plafonds par dossier' : 'limits per folder';
  return {
    usage: usage + ' · ' + scope, off: fr ? 'Boucle arrêtée.' : 'Loop off.',
    accepted: fr ? 'Nouveau décompte accepté pour ce dossier.' : 'New count accepted for this folder.',
    masked: fr ? 'Un secret a été masqué avant enregistrement.' : 'A secret was masked before saving the instruction.',
    line(plan: Schedule, native: boolean, reason?: Reason, daily?: { turns: number; tokens: number }) {
      const state = reason ? (fr ? 'en pause' : 'paused') : (fr ? 'active' : 'running');
      const next = reason ? '—' : new Date(plan.next).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
      const language = fr ? 1 : 0;
      const parts = [fr ? `Boucle ${state} · ${plan.minutes} min · prochain tour ${next}`
        : `Loop ${state} · ${plan.minutes} min · next ${next}`];
      if (reason) parts.push(reasons[reason][language]);
      if (reason === 'resume' || reason === 'failures' || reason === 'ready') parts.push('/loop on');
      parts.push(scope);
      if (native) parts.push(fr ? 'seuls les tours sont comptés' : 'turns only');
      if (daily) {
        const turns = `${daily.turns} ${fr ? 'tour' : 'turn'}${daily.turns === 1 ? '' : 's'}`;
        const spent = native ? '' : `, ${daily.tokens} ${fr ? 'jetons' : 'tokens'}`;
        parts.push(`24 h · ${turns}${spent}`);
      }
      if (plan.last) parts.push((fr ? 'dernier tour ' : 'last ') + outcomes[plan.last][language]);
      parts.push(visibleLine(plan.instruction));
      return parts.join(' | ');
    },
  };
}
