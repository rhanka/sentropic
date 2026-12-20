import { action } from '../session-controls/view.ts';

const commands = 'h2a remote enroll\nh2a remote up';
const labels = {
  en: {
    title: 'Connect a workstation',
    message: 'Run these commands in a terminal on the workstation. Complete enrollment before starting the connection.',
    copy: 'Copy commands', copied: 'Commands copied', failed: 'Select the commands and copy them manually.',
    select: 'Select a session', open: 'Choose a session from the list to view its live terminal.',
    waiting: 'No sessions available', start: 'Start an h2a session on your connected workstation.',
  },
  fr: {
    title: 'Connecter un poste de travail',
    message: 'Exécute ces commandes dans un terminal sur le poste. Termine l’inscription avant de lancer la connexion.',
    copy: 'Copier les commandes', copied: 'Commandes copiées', failed: 'Sélectionne les commandes et copie-les manuellement.',
    select: 'Sélectionner une session', open: 'Choisis une session dans la liste pour afficher son terminal en direct.',
    waiting: 'Aucune session disponible', start: 'Démarre une session h2a sur ton poste connecté.',
  },
};

export function sessionEmptyState(doc: Document) {
  const panel = Object.assign(doc.createElement('section'), { className: 'st-empty-state', hidden: true });
  const content = Object.assign(doc.createElement('div'), { className: 'st-empty-state__content' });
  const title = Object.assign(doc.createElement('h2'), { className: 'st-empty-state__title' });
  const message = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
  content.append(title, message);
  panel.append(content);
  const snippet = Object.assign(doc.createElement('pre'), { className: 'st-codeSnippet st-typography--align-start', dir: 'ltr' });
  snippet.append(Object.assign(doc.createElement('code'), { className: 'st-codeSnippet__code', textContent: commands }));
  const feedback = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
  feedback.setAttribute('role', 'status');
  const copy = action(panel, '', async () => {
    const text = labels[doc.documentElement.lang === 'fr' ? 'fr' : 'en'];
    try {
      await doc.defaultView!.navigator.clipboard.writeText(commands);
      feedback.textContent = text.copied;
    } catch {
      feedback.textContent = text.failed;
    }
  }, 'primary');

  return {
    panel,
    update(visible: boolean, linked: boolean, available: boolean) {
      panel.hidden = !visible;
      const text = labels[doc.documentElement.lang === 'fr' ? 'fr' : 'en'];
      title.textContent = !linked ? text.title : available ? text.select : text.waiting;
      message.textContent = !linked ? text.message : available ? text.open : text.start;
      copy.textContent = text.copy;
      if (linked || !visible) {
        snippet.remove();
        copy.remove();
        feedback.remove();
        feedback.textContent = '';
      } else {
        panel.append(snippet, copy, feedback);
      }
    },
  };
}
