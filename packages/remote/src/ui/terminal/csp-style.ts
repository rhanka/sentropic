/**
 * Stands in for the `<style>` elements xterm fills with its theme. The page
 * policy is `style-src 'self'`, which refuses inline sheets; a constructed sheet
 * comes from a script the policy already admitted. `build.mjs` points xterm here
 * (`xterm-csp.mjs`), so the policy needs no `unsafe-inline`.
 */
export function createCspStyle(doc: Document): HTMLElement {
  const sheet = new doc.defaultView!.CSSStyleSheet();
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  const element = doc.createElement('div');
  element.hidden = true;
  let rules = '';
  Object.defineProperty(element, 'textContent', {
    get: () => rules,
    set(text: string) { rules = text; sheet.replaceSync(text); },
  });
  const detach = element.remove.bind(element);
  element.remove = () => {
    doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((other) => other !== sheet);
    detach();
  };
  return element;
}
