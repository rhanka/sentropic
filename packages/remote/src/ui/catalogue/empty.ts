import { action } from '../session-controls/view.ts';

const commands = ['h2a cluster enroll --confirm enroll', 'h2a remote up --confirm up'];
const labels = {
  en: {
    title: 'Connect a workstation',
    message: 'Set H2A_REMOTE_CONTROL=1 in an interactive workstation terminal. Sign in with h2a cluster login. Enroll this workstation, approve it on the site and check h2a remote status before connecting. If cluster enroll is unavailable, update h2a.',
    copy: ['Copy enrollment command', 'Copy connection command'], copied: 'Command copied', failed: 'Select the commands and copy them manually.',
    select: 'Select a session', open: 'Choose a session from the list to view its live terminal.',
    waiting: 'No sessions available', start: 'Start an agent and share its session with h2a remote on <session> --confirm on. Enable live chat separately on the workstation.',
  },
  fr: {
    title: 'Connecter un poste de travail',
    message: 'Définis H2A_REMOTE_CONTROL=1 dans un terminal interactif du poste. Identifie-toi avec h2a cluster login. Inscris le poste, approuve-le sur le site puis vérifie h2a remote status avant la connexion. Si cluster enroll est indisponible, mets h2a à jour.',
    copy: ['Copier la commande d’inscription', 'Copier la commande de connexion'], copied: 'Commande copiée', failed: 'Sélectionne les commandes et copie-les manuellement.',
    select: 'Sélectionner une session', open: 'Choisis une session dans la liste pour afficher son terminal en direct.',
    waiting: 'Aucune session disponible', start: 'Démarre un agent puis partage sa session avec h2a remote on <session> --confirm on. Active le chat séparément sur le poste.',
  },
};

export function sessionEmptyState(doc: Document) {
  const panel = Object.assign(doc.createElement('section'), { className: 'st-empty-state', hidden: true });
  const content = Object.assign(doc.createElement('div'), { className: 'st-empty-state__content' });
  const title = Object.assign(doc.createElement('h2'), { className: 'st-empty-state__title' });
  const message = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
  content.append(title, message);
  panel.append(content);
  const feedback = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
  feedback.setAttribute('role', 'status');
  const steps = commands.map(command => {
    const step = doc.createElement('div');
    const snippet = Object.assign(doc.createElement('pre'), { className: 'st-codeSnippet', dir: 'ltr' });
    snippet.append(Object.assign(doc.createElement('code'), { className: 'st-codeSnippet__code', textContent: command }));
    step.append(snippet);
    const copy = action(step, '', async () => {
      const text = labels[doc.documentElement.lang === 'fr' ? 'fr' : 'en'];
      try {
        await doc.defaultView!.navigator.clipboard.writeText(command);
        feedback.textContent = text.copied;
      } catch {
        feedback.textContent = text.failed;
      }
    });
    return { step, copy };
  });

  return {
    panel,
    update(visible: boolean, linked: boolean, available: boolean) {
      panel.hidden = !visible;
      const text = labels[doc.documentElement.lang === 'fr' ? 'fr' : 'en'];
      title.textContent = !linked ? text.title : available ? text.select : text.waiting;
      message.textContent = !linked ? text.message : available ? text.open : text.start;
      steps.forEach(({ copy }, i) => { copy.textContent = text.copy[i]; });
      if (linked || !visible) {
        steps.forEach(({ step }) => step.remove());
        feedback.remove();
        feedback.textContent = '';
      } else {
        panel.append(...steps.map(({ step }) => step), feedback);
      }
    },
  };
}
