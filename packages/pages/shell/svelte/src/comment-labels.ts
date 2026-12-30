import type { CommentApproval, CommentOrigin } from '../../../core/src/review/origin.ts';
import type { ReaderRow } from './reader-comments.ts';
import type { ReaderFollowState } from './reader-follow.ts';

export const commentOriginContext = Symbol('comment-origin');
export type CommentOriginView = (id: string) => ReaderRow | undefined;
export type ApproveComment = (id: string, revision: string, body: string) => Promise<'approved' | 'changed'>;
export const approveCommentContext = Symbol('approve-comment');
export const hiddenCharactersMessage = {
  fr: 'Ce texte contient des caractères invisibles. Réécris-le pour le valider.',
  en: 'This text contains invisible characters. Rewrite it to approve it.',
};

export type FollowIcon = 'agent' | 'clock' | 'pause' | 'off';
export type FollowActionKind = 'stop' | 'resume';
export interface FollowAction { kind: FollowActionKind; label: string }
export interface FollowView {
  icon: FollowIcon;
  /** Short status, 30 characters at most. */
  status: string;
  action?: FollowAction;
  /** The full words, for the tooltip: a receipt time, or how to reach an agent when none is there. */
  title?: string;
}

export const followActionFailed = {
  fr: 'Pas changé. Réessaie.',
  en: 'Not changed. Try again.',
};

const followWaiting = (follow: ReaderFollowState, fr: boolean, afterTime: boolean): string => {
  if (typeof follow.waiting === 'number' && follow.waiting > 0) {
    return afterTime ? ` \u00b7 ${follow.waiting}`
      : fr ? ` \u00b7 ${follow.waiting} en attente` : ` \u00b7 ${follow.waiting} waiting`;
  }
  if (follow.waiting === 'partial') {
    return afterTime ? ' \u00b7 \u2026' : fr ? ' \u00b7 \u2026 en attente' : ' \u00b7 \u2026 waiting';
  }
  return '';
};

/** The words of the agent icon of the panel title line: one short status, one action. */
export function followView(follow: ReaderFollowState | null, language: 'fr' | 'en',
  url = '', now = Date.now()): FollowView | null {
  if (!follow) return null;
  const fr = language === 'fr';
  const stop: FollowAction = { kind: 'stop', label: fr ? 'Suspendre' : 'Pause' };
  const listen = url ? (fr ? `Dis \u00e0 ta session : \u00ab \u00c9coute cette page \u00bb ${url}`
    : `Tell your session: \u201cListen to this page\u201d ${url}`) : undefined;
  let view: FollowView;
  if (follow.state === 'on') {
    view = { icon: 'agent', action: stop,
      status: (fr ? '\u00c0 l\u2019\u00e9coute' : 'Listening') + followWaiting(follow, fr, false) };
  } else if (follow.state === 'quiet') {
    if (follow.lastSeen !== null) {
      const { time } = commentDate(new Date(follow.lastSeen).toISOString(), language);
      view = { icon: 'clock', action: stop,
        status: (fr ? `Absent depuis ${time}` : `Away since ${time}`) + followWaiting(follow, fr, true) };
    } else {
      view = { icon: 'clock', action: stop, title: listen,
        status: (fr ? 'Absent' : 'Away') + followWaiting(follow, fr, false) };
    }
  } else if (follow.state === 'stopped') {
    view = { icon: 'pause', action: { kind: 'resume', label: fr ? 'Reprendre' : 'Resume' },
      status: (fr ? 'Suspendu' : 'Paused') + followWaiting(follow, fr, false) };
  } else {
    view = { icon: 'off', title: listen,
      status: (fr ? 'Aucun agent' : 'No agent') + followWaiting(follow, fr, false) };
  }
  if (follow.receivedAt !== null) {
    const { day, time } = commentDate(new Date(follow.receivedAt).toISOString(), language);
    const sameDay = new Date(follow.receivedAt).toDateString() === new Date(now).toDateString();
    const receipt = fr ? (sameDay ? `Re\u00e7u \u00e0 ${time}` : `Re\u00e7u le ${day} \u00e0 ${time}`)
      : (sameDay ? `Received at ${time}` : `Received on ${day} at ${time}`);
    view.title = view.title ? `${view.title} \u00b7 ${receipt}` : receipt;
  }
  return view;
}

export function commentApprovalLabels(language: 'fr' | 'en', createdAt: string) {
  const { day, time } = commentDate(createdAt, language, true);
  return language === 'fr' ? {
    button: 'Valider',
    name: `Valider le commentaire du ${day} à ${time}`,
    approved: 'Texte validé.',
    changed: 'Ce texte a changé entre-temps. Relis-le, puis valide-le.',
    failed: 'Ce texte n’a pas pu être validé. Réessaie.',
    hiddenCharacters: hiddenCharactersMessage.fr,
  } : {
    button: 'Approve',
    name: `Approve the comment of ${day} at ${time}`,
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
  author: string, actorId: string, language: 'fr' | 'en',
) {
  const fr = language === 'fr';
  if (origin === 'page') return;
  if (origin !== 'ai' && origin !== 'ai_approved') return { text: fr ? 'Origine inconnue' : 'Unknown origin' };
  // The fallback name of the asking person is a pronoun, never a name to prefix.
  const selfAuthor = author === 'Tu' || author === 'Vous' || author === 'You';
  const agent = !author ? 'Agent' : selfAuthor ? (fr ? 'Ton agent' : 'Your agent')
    : (fr ? `Agent de ${author}` : `${author}\u2019s agent`);
  if (origin === 'ai') {
    // Short and visible, for touch screens that never see the title.
    return { text: `${agent} \u00b7 ${fr ? 'non validé' : 'not approved'}`,
      title: fr ? 'Écrit par une IA, pas encore validé' : 'Written by an AI, not approved yet' };
  }
  if (!approval) return { text: agent };
  const fragments = commentDate(approval.at, language);
  const who = approval.by === actorId ? (fr ? 'toi' : 'you') : author;
  const title = fr
    ? (approval.sameText ? `Écrit par une IA, validé par ${who} le ${fragments.day} à ${fragments.time}`
      : `Écrit par une IA, modifié et validé par ${who} le ${fragments.day} à ${fragments.time}`)
    : (approval.sameText ? `Written by an AI, approved by ${who} on ${fragments.day} at ${fragments.time}`
      : `Written by an AI, edited and approved by ${who} on ${fragments.day} at ${fragments.time}`);
  return { text: agent, title };
}
