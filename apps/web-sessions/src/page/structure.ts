// Chrome serializes this function verbatim into the isolated world. Keep its data local.
export function pageStructure(origin: string, publicOrigins: string[]) {
  if (location.origin !== origin) return null;
  const words = new Set(('send stop cancel retry edit copy regenerate reply new chat conversation attach search menu close settings share ' +
    'submit generating generation response responding streaming writing answer a the this your prompt message microphone create pause producing ' +
    'envoyer envoi arrêter interrompre annuler réessayer modifier copier répondre nouveau discussion joindre rechercher ' +
    'fermer paramètres partager soumettre réponse génération générer diffusion rédaction cours en de du des la le les un une votre ma ' +
    'assistant user composer input editor markdown button active container content disabled hidden messages primary selected toolbar data aria ok ai id ui on off').split(' '));
  const fold = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '');
  const plainWords = new Set(Array.from(words, fold));
  const names = 'html head body main article section aside nav header footer div span p ol ul li h1 h2 h3 form label textarea input button a iframe pre code table thead tbody tr td th details summary svg';
  const roles = 'main banner dialog complementary navigation form log status article list listitem textbox button link menu menuitem combobox progressbar alert region';
  const attributes = 'id class name href src role type value title placeholder contenteditable disabled hidden aria-label aria-labelledby aria-describedby aria-live aria-busy aria-hidden aria-expanded aria-pressed aria-controls data-testid data-test data-cy'.split(' ');
  const indexes = new Map<Element, number>();
  const nodes = document.getElementsByTagName('*');
  const privateWords = new Set<string>();
  const identifierWords = (value: string) => value
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2');
  const remember = (value: string) => {
    for (const source of [fold(value), identifierWords(fold(value))]) {
      for (const match of source.toLowerCase().matchAll(/\p{L}{4,}/gu)) privateWords.add(match[0]);
      // Two or three letters: only capitalised words can be names; the others are ordinary words.
      for (const match of source.matchAll(/(?<!\p{L})\p{Lu}\p{L}{1,2}(?!\p{L})/gu)) privateWords.add(match[0].toLowerCase());
    }
  };
  remember(document.title);
  remember(document.body?.innerText ?? '');
  for (const element of Array.from(nodes)) {
    // Style sheets and scripts repeat the names of the interface. They are not text of the page.
    if (!['script', 'style', 'template', 'noscript'].includes(element.localName)) for (const node of Array.from(element.childNodes)) {
      if (node.nodeType === 3 && node.nodeValue) remember(node.nodeValue);
    }
    for (const attr of ['href', 'src', 'title', 'aria-label', 'aria-description', 'alt', 'placeholder']) {
      const value = element.getAttribute(attr);
      if (!value) continue;
      remember(value);
      if (attr === 'href' || attr === 'src') {
        try { remember(decodeURIComponent(value)); } catch { /* The literal was already checked. */ }
      }
    }
  }
  const identifier = (name: string) => /^[a-z\d_-]{1,60}$/i.test(name)
    && !Array.from(identifierWords(name).toLowerCase().matchAll(/[a-z]{2,}/g))
      .some(([word]) => privateWords.has(word) && !plainWords.has(word))
    ? name.replace(/\d/g, '#') : name.length;
  // HTML writes attribute names in lower case, so joined words can no longer be told apart.
  const attributeName = (name: string) => Array.from(privateWords)
    .some(word => word.length > 3 && !plainWords.has(word) && name.includes(word)) ? name.length : identifier(name);
  const closedValues: Record<string, readonly string[]> = {
    contenteditable: ['', 'true', 'false', 'plaintext-only'],
    'aria-live': ['off', 'polite', 'assertive'],
    'aria-busy': ['true', 'false'],
    'data-message-author-role': ['user', 'assistant', 'system', 'developer', 'tool'],
  };
  const inputTypes = 'button checkbox color date datetime-local email file hidden image month number password radio range reset search submit tel text time url week'.split(' ');
  // Only the order of size is useful: 0, 1, 2, 4, 8, 16…
  const size = (length: number) => length ? 2 ** Math.ceil(Math.log2(length)) : 0;
  const elements = [];
  for (let i = 0; i < Math.min(nodes.length, 4500); i++) {
    const element = nodes[i];
    const tag = names.split(' ').find(name => name === element.localName) ?? 'other';
    const role = roles.split(' ').find(name => name === element.getAttribute('role'));
    const labelText = tag === 'button' || role === 'button'
      ? (element.getAttribute('aria-label') ?? element.textContent ?? '').trim() : '';
    const label = labelText.length <= 64 && labelText.split(/\s+/).every(word => words.has(word.toLowerCase()))
      ? labelText.replace(/\s+/g, ' ') : undefined;
    const classNames = Array.from(element.classList).slice(0, 20).map(identifier);
    const testId = element.getAttribute('data-testid');
    const attrs = element.getAttributeNames();
    let frame: string | undefined;
    if (tag === 'iframe') {
      try {
        const url = new URL(element.getAttribute('src') || '/', origin);
        frame = publicOrigins.includes(url.origin) ? url.origin : 'other';
      } catch { frame = 'other'; }
    }
    const known = attrs.flatMap<string | number>(name => {
      if (attributes.includes(name)) return [name];
      return /^(data|aria)-/.test(name) ? [attributeName(name)] : [];
    });
    const values = Object.fromEntries(Object.entries({
      ...closedValues, type: tag === 'input' ? inputTypes : tag === 'button' ? ['button', 'submit', 'reset'] : [],
    }).flatMap(([name, allowed]) => {
      const value = element.getAttribute(name);
      return value !== null && allowed.includes(value) ? [[name, value]] : [];
    }));
    elements.push({ tag, parent: element.parentElement ? indexes.get(element.parentElement) ?? -1 : -1, role,
      attributes: known, unknownAttributes: attrs.length - known.length,
      classes: classNames, testId: testId === null ? undefined : identifier(testId), frame, label,
      values: Object.keys(values).length ? values : undefined,
      textLength: size(Array.from(element.childNodes).reduce((sum, node) => sum + (node.nodeType === 3 ? node.nodeValue?.length ?? 0 : 0), 0)),
    });
    indexes.set(element, i);
  }
  const path = /^\/u\/\d+\/app\/[^/]+\/?$/.test(location.pathname) ? '/u/<n>/app/<id>'
    : ['chat', 'c', 'app'].map(route => `/${route}/`).find(prefix => location.pathname.startsWith(prefix));
  return { path: path?.includes('<id>') ? path : path ? `${path}<id>` : location.pathname === '/' ? '/' : '/<path>',
    truncated: nodes.length > elements.length, elements };
}
