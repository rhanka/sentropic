export interface StripLabels { session: string; stop: string }

export function showStopStrip(document: Document, labels: StripLabels, stop: () => void): () => void {
  const host = document.createElement('div');
  Object.assign(host.style, { position: 'fixed', bottom: '16px', right: '16px', zIndex: '2147483647' });
  const shadow = host.attachShadow({ mode: 'closed' });
  const strip = document.createElement('div');
  strip.setAttribute('role', 'region');
  strip.setAttribute('aria-label', labels.session);
  Object.assign(strip.style, { display: 'flex', alignItems: 'center', gap: '12px', padding: '8px 12px',
    borderRadius: '8px', background: '#17243b', color: '#fff', font: '14px system-ui' });
  const title = document.createElement('span');
  title.textContent = labels.session;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = labels.stop;
  button.addEventListener('click', (event) => { if (event.isTrusted) stop(); });
  strip.append(title, button);
  shadow.append(strip);
  document.documentElement.append(host);
  return () => host.remove();
}
