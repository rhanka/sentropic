// Chrome serializes this function verbatim into the isolated world. Keep its data local.
export function pageStructure(origin: string, publicOrigins: string[]) {
  if (location.origin !== origin) return null;
  const words = 'send stop cancel retry edit copy regenerate reply new chat conversation attach search menu close settings share envoyer arrêter annuler réessayer modifier copier répondre nouveau discussion joindre rechercher fermer paramètres partager message microphone';
  const names = 'html head body main article section aside nav header footer div span p ol ul li h1 h2 h3 form label textarea input button a iframe pre code table thead tbody tr td th details summary svg';
  const roles = 'main banner dialog complementary navigation form log status article list listitem textbox button link menu menuitem combobox progressbar alert region';
  const attributes = 'id class name href src role type value title placeholder contenteditable disabled hidden aria-label aria-labelledby aria-describedby aria-live aria-busy aria-hidden aria-expanded aria-pressed aria-controls data-testid data-test data-cy'.split(' ');
  const classes = 'active button chat composer container content disabled hidden input message messages primary response selected stop streaming toolbar';
  const markerWords = 'assistant composer chat-input message send send-button stop stop-button user';
  const indexes = new Map<Element, number>();
  const nodes = document.getElementsByTagName('*');
  const elements = [];
  for (let i = 0; i < Math.min(nodes.length, 4500); i++) {
    const element = nodes[i];
    const tag = names.split(' ').find(name => name === element.localName) ?? 'other';
    const role = roles.split(' ').find(name => name === element.getAttribute('role'));
    const labelText = tag === 'button' || role === 'button'
      ? (element.getAttribute('aria-label') ?? element.textContent ?? '').trim() : '';
    const label = labelText.length <= 64 && labelText.split(/\s+/).every(word => words.split(' ').includes(word.toLowerCase()))
      ? labelText.replace(/\s+/g, ' ') : undefined;
    const classNames = Array.from(element.classList).slice(0, 20).map(name =>
      classes.split(' ').find(known => known === name) ?? name.length);
    const testId = markerWords.split(' ').find(name => name === element.getAttribute('data-testid'));
    const attrs = element.getAttributeNames();
    let frame: string | undefined;
    if (tag === 'iframe') {
      try {
        const url = new URL(element.getAttribute('src') || '/', origin);
        frame = publicOrigins.includes(url.origin) ? url.origin : 'other';
      } catch { frame = 'other'; }
    }
    const known = attrs.filter(name => attributes.includes(name));
    elements.push({ tag, parent: element.parentElement ? indexes.get(element.parentElement) ?? -1 : -1, role,
      attributes: known, unknownAttributes: attrs.length - known.length,
      classes: classNames, testId, frame, label,
      textLength: Array.from(element.childNodes).reduce((sum, node) => sum + (node.nodeType === 3 ? node.nodeValue?.length ?? 0 : 0), 0),
    });
    indexes.set(element, i);
  }
  const path = /^\/u\/\d+\/app\/[^/]+\/?$/.test(location.pathname) ? '/u/<n>/app/<id>'
    : ['chat', 'c', 'app'].map(route => `/${route}/`).find(prefix => location.pathname.startsWith(prefix));
  return { path: path?.includes('<id>') ? path : path ? `${path}<id>` : location.pathname === '/' ? '/' : '/<path>',
    truncated: nodes.length > elements.length, elements };
}
