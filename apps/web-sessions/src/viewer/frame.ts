export const maxPageBytes = 1024 * 1024;

const readable = new Set(('abbr address article aside b blockquote br caption cite code dd del details div dl dt em ' +
  'figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i ins kbd li main mark nav ol p pre q s samp ' +
  'section small span strong sub summary sup table tbody td th thead tfoot time tr u ul var').split(' '));
const omitted = new Set(('applet audio base button canvas embed form head iframe input link math meta noscript ' +
  'object script select style svg template textarea title video').split(' '));

function copyContent(source: ParentNode, destination: HTMLElement) {
  for (const child of Array.from(source.childNodes)) {
    if (child.nodeType === 3) { destination.append(child.textContent ?? ''); continue; }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const tag = element.localName;
    if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || omitted.has(tag)) continue;
    if (tag === 'img') { destination.append(element.getAttribute('alt') ?? ''); continue; }
    const safe = readable.has(tag) ? destination.ownerDocument.createElement(tag) : destination;
    copyContent(element, safe);
    if (safe !== destination) destination.append(safe);
  }
}

export function pageFrame(document: Document, title: string) {
  const frame = document.createElement('iframe');
  frame.title = title;
  frame.setAttribute('sandbox', '');
  frame.referrerPolicy = 'no-referrer';
  return frame;
}

export function renderPage(frame: HTMLIFrameElement, html: string) {
  if (new TextEncoder().encode(html).length > maxPageBytes) throw Error('page_too_large');
  const document = frame.ownerDocument;
  const source = document.createElement('template');
  source.innerHTML = html;
  const contents = document.createElement('div');
  copyContent(source.content, contents);
  frame.srcdoc = '<!doctype html><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'">' +
    `<body>${contents.innerHTML}</body>`;
  for (const block of contents.querySelectorAll('br,div,li,p,pre,td,tr,section,h1,h2,h3,h4,h5,h6')) block.after('\n');
  return contents.textContent?.trim() ?? '';
}
