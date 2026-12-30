import type { CommentApproval, CommentOrigin } from '../../../core/src/review/origin.ts';
import type { ReaderRow } from './reader-comments.ts';
import type { ReaderFollowState } from './reader-follow.ts';

export const commentOriginContext = Symbol('comment-origin');
export type CommentOriginView = (id: string) => ReaderRow | undefined;
export type ApproveComment = (id: string, revision: string, body: string) => Promise<'approved' | 'changed'>;
export const approveCommentContext = Symbol('approve-comment');
export const hiddenCharactersMessage = {
  fr: 'Ce texte contient des caractères invisibles. Réécrivez-le pour le valider.',
  en: 'This text contains invisible characters. Rewrite it to approve it.',
};

export type FollowLineIcon = 'radio' | 'clock' | 'pause' | 'off';
export type FollowActionKind = 'stop' | 'resume' | 'listen';
export interface FollowAction { kind: FollowActionKind; label: string; title?: string }
export interface FollowLine {
  icon: FollowLineIcon;
  text: string;
  /** The full session name, for the title of the line. */
  title?: string;
  actions: FollowAction[];
}

export const followActionFailed = {
  fr: 'L’envoi n’a pas pu être changé. Réessayez.',
  en: 'Sending could not be changed. Try again.',
};

/** The session name shown: the middle part of its full name. */
export function followSessionName(session: string): string {
  const parts = session.split(':');
  return parts.length > 2 && parts[1] ? parts[1] : session;
}

function followDay(at: number, now: number): boolean {
  const day = new Date(at);
  const today = new Date(now);
  return day.getFullYear() === today.getFullYear() && day.getMonth() === today.getMonth() && day.getDate() === today.getDate();
}

/** The words of the listener line, under the title of the panel. */
export function followLine(follow: ReaderFollowState | null, language: 'fr' | 'en', now = Date.now()): FollowLine | null {
  if (!follow) return null;
  const fr = language === 'fr';
  const name = follow.session ? followSessionName(follow.session) : null;
  const stop: FollowAction = { kind: 'stop', label: fr ? 'Arrêter l’envoi' : 'Stop sending' };
  const listen: FollowAction = { kind: 'listen', label: fr ? 'Dire à une session' : 'Tell a session' };
  let line: FollowLine;
  if (follow.state === 'on') {
    line = { icon: 'radio', actions: [stop], text: name
      ? fr ? `${name} écoute cette page` : `${name} is listening to this page`
      : fr ? 'Une session écoute cette page' : 'A session is listening to this page' };
  } else if (follow.state === 'quiet') {
    let text: string;
    if (name && follow.lastSeen !== null) {
      const { day, time } = commentDate(new Date(follow.lastSeen).toISOString(), language);
      const when = followDay(follow.lastSeen, now) ? (fr ? time : `at ${time}`)
        : fr ? `le ${day} à ${time}` : `on ${day} at ${time}`;
      text = fr ? `${name} n’écoute plus depuis ${when}` : `${name} stopped listening ${when}`;
    } else if (name) {
      text = fr ? `${name} : aucun contact depuis le redémarrage` : `${name}: no contact since the site restarted`;
    } else {
      text = fr ? 'Aucun contact depuis le redémarrage du site' : 'No contact since the site restarted';
    }
    line = { icon: 'clock', actions: [listen, stop], text };
  } else if (follow.state === 'stopped') {
    line = { icon: 'pause', actions: [{ kind: 'resume', label: fr ? 'Reprendre l’envoi' : 'Resume sending',
      title: fr ? 'Les commentaires en attente seront envoyés.' : 'Comments that are waiting will be sent.' }],
      text: fr ? 'Envoi arrêté' : 'Sending stopped' };
  } else {
    line = { icon: 'off', actions: [listen],
      text: fr ? 'Aucune session n’écoute cette page' : 'No session is listening to this page' };
  }
  if (typeof follow.waiting === 'number' && follow.waiting > 0) {
    line.text += fr ? ` · ${follow.waiting} commentaire${follow.waiting > 1 ? 's' : ''} sans réponse`
      : ` · ${follow.waiting} unanswered comment${follow.waiting > 1 ? 's' : ''}`;
  } else if (follow.waiting === 'partial') {
    line.text += fr ? ' · des commentaires sans réponse' : ' · some comments are still unanswered';
  }
  if (follow.receivedAt !== null) {
    const { day, time } = commentDate(new Date(follow.receivedAt).toISOString(), language);
    line.text += fr ? (followDay(follow.receivedAt, now) ? ` · reçu à ${time}` : ` · reçu le ${day} à ${time}`)
      : (followDay(follow.receivedAt, now) ? ` · received at ${time}` : ` · received on ${day} at ${time}`);
  }
  if (follow.session) line.title = follow.session;
  return line;
}

/** What the owner says to a session when none listens. */
export function followListenText(language: 'fr' | 'en', url: string): string {
  return language === 'fr' ? `Dites à votre session : « Écoute cette page » ${url}`
    : `Tell your session: “Listen to this page” ${url}`;
}

export function commentApprovalLabels(language: 'fr' | 'en', createdAt: string) {
  const { day, time } = commentDate(createdAt, language, true);
  return language === 'fr' ? {
    button: 'Valider',
    name: `Valider le commentaire du ${day} à ${time}`,
    help: 'Vous l’avez lu et vous le reprenez à votre compte.',
    approved: 'Texte validé.',
    changed: 'Ce texte a changé entre-temps. Relisez-le, puis validez-le.',
    failed: 'Ce texte n’a pas pu être validé. Réessayez.',
    hiddenCharacters: hiddenCharactersMessage.fr,
  } : {
    button: 'Approve',
    name: `Approve the comment of ${day} at ${time}`,
    help: 'You have read it and you stand by it.',
    approved: 'Text approved.',
    changed: 'This text changed in the meantime. Read it again, then approve it.',
    failed: 'This text could not be approved. Try again.',
    hiddenCharacters: hiddenCharactersMessage.en,
  };
}

export function commentDate(at: string, language: 'fr' | 'en', seconds = false) {
  const date = new Date(at);
  const day = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric' }).format(date);
  const time = new Intl.DateTimeFormat(language, {
    hour: language === 'fr' ? '2-digit' : 'numeric', minute: '2-digit', second: seconds ? '2-digit' : undefined,
  }).format(date);
  return { day, time };
}

export function commentOriginLabel(
  origin: CommentOrigin | undefined, approval: CommentApproval | null | undefined,
  author: string, actorId: string, language: 'fr' | 'en', brief: boolean,
) {
  const fr = language === 'fr';
  if (origin === 'page') return;
  if (origin === 'ai') return { text: fr ? 'Écrit par une IA, pas encore validé' : 'Written by an AI, not approved yet' };
  if (origin !== 'ai_approved' || !approval) return { text: fr ? 'Origine inconnue' : 'Unknown origin' };
  const text = fr
    ? (approval.sameText ? 'Écrit par une IA, validé' : 'Écrit par une IA, modifié et validé')
    : (approval.sameText ? 'Written by an AI, approved' : 'Written by an AI, edited and approved');
  if (brief) return { text };
  const name = approval.by === actorId ? (fr ? 'vous' : 'you') : author;
  const { day, time } = commentDate(approval.at, language);
  return { text: fr ? `${text} par ${name}` : `${text} by ${name}`,
    date: fr ? `le ${day} à ${time}` : `on ${day} at ${time}` };
}

