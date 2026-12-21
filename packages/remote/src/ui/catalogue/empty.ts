import { action } from '../session-controls/view.ts';

const defaultCommands = 'h2a cluster enroll\n/h2a:rc';
const labels = {
  en: {
    title: 'Connect a workstation',
    message: 'Run the first command in a terminal on the workstation, then type the second in your Claude session.',
    copy: 'Copy commands', copied: 'Commands copied', failed: 'Select the commands and copy them manually.',
    select: 'Select a session', open: 'Choose a session from the list to view its live terminal.',
    waiting: 'No sessions available', start: 'Start an agent and share its session with h2a remote on <session> --confirm on. Enable live chat separately on the workstation.',
  },
  fr: {
    title: 'Connecter un poste de travail',
    message: 'Exécute la première commande dans un terminal sur le poste, puis tape la seconde dans ta session Claude.',
    copy: 'Copier les commandes', copied: 'Commandes copiées', failed: 'Sélectionne les commandes et copie-les manuellement.',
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
  let commands = defaultCommands;
  const snippet = Object.assign(doc.createElement('pre'), { className: 'st-codeSnippet st-typography--align-start', dir: 'ltr' });
  const code = Object.assign(doc.createElement('code'), { className: 'st-codeSnippet__code', textContent: commands });
  snippet.append(code);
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
  });

  return {
    panel,
    setCommand(command: string) {
      commands = command + '\n/h2a:rc';
      code.textContent = commands;
    },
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
