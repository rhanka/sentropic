import example from '../../example.html';
import { maxPageBytes, pageFrame, renderPage } from '../viewer/frame.js';
import { button, element, label } from './client.js';
import { showPageComments } from './page-comments.js';
import { text } from './text.js';

export function showPages(root: HTMLElement) {
  const words = text.p1;
  const panel = element('section');
  const status = element('p');
  status.setAttribute('role', 'status');
  const frame = pageFrame(document, words.preview);
  frame.hidden = true;
  const file = element('input');
  file.type = 'file';
  file.accept = '.html,.htm,text/html';
  panel.append(element('h2', words.pages), label(words.htmlFile, file), button(words.example, () => open(example)), status, frame);
  const comments = showPageComments(panel);
  root.append(panel);

  function open(html: string) {
    try {
      const plain = renderPage(frame, html);
      void comments(frame.srcdoc, plain).catch(() => { status.textContent = words.noPage; });
      frame.hidden = false;
      status.textContent = '';
    } catch { status.textContent = words.pageTooLarge; }
  }
  file.onchange = () => {
    const selected = file.files?.[0];
    if (!selected) return;
    file.value = '';
    if (selected.size > maxPageBytes) { status.textContent = words.pageTooLarge; return; }
    void selected.text().then(open, () => { status.textContent = words.noPage; });
  };
  return (html: string) => {
    open(html);
    panel.scrollIntoView({ block: 'nearest' });
  };
}
