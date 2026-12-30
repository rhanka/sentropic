import { browser } from '../browser.js';
import { copilotPattern } from '../sites/addresses.js';
import { inspectRecipe } from '../sites/recipe.js';
import { activeTabId, button, call, element, label, reasonText } from './client.js';
import { text } from './text.js';

export function showSites(root: HTMLElement) {
  const words = text.p1;
  const section = element('section');
  const status = element('p');
  status.setAttribute('role', 'status');
  const file = element('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  const fingerprint = element('p');
  let pattern: string | undefined;
  let pending: { source: string; pattern: string } | undefined;
  const report = (error: unknown) => { status.textContent = reasonText(error); };
  const teach = button(words.teach, () => {
    void activeTabId().then(tabId => call({ action: 'teach', tabId })).then(refresh).catch(report);
  });
  const apply = button(words.apply, () => {
    if (!pending) return;
    void call({ action: 'recipe', ...pending }).then(() => { clearRecipe(); return refresh(); }).catch(report);
  });

  function clearRecipe() {
    pending = undefined;
    fingerprint.textContent = '';
    apply.hidden = true;
  }
  async function refresh() {
    const { p0 } = await browser.storage.local.get('p0');
    const next = copilotPattern(p0?.origin);
    const { teaching } = await browser.storage.session.get('teaching');
    pattern = p0 && next && p0.expiresAt > Date.now() && await browser.permissions.contains({ origins: [next] })
      ? next : undefined;
    if (pending?.pattern !== pattern) clearRecipe();
    section.hidden = !pattern;
    const active = !!pattern && pattern === copilotPattern(teaching?.address) && !!teaching && teaching.expiresAt > Date.now();
    const { recipes } = await browser.storage.local.get('recipes');
    status.textContent = active ? words.teaching : pattern && recipes?.[pattern] ? words.controlsReady : '';
  }
  async function preview(selected?: File) {
    clearRecipe();
    if (!selected || !pattern) return;
    const requested = pattern;
    if (selected.size > 8192) throw Error('invalid_recipe');
    const source = await selected.text();
    const inspected = await inspectRecipe(source, document);
    if (inspected.recipe.provider !== 'copilot-web') throw Error('invalid_recipe');
    if (pattern !== requested) throw Error('site_off');
    pending = { source, pattern };
    fingerprint.textContent = `${words.fingerprint} ${inspected.fingerprint}`;
    apply.hidden = false;
  }
  file.onchange = () => { void preview(file.files?.[0]).catch(report); file.value = ''; };
  section.ondragover = event => event.preventDefault();
  section.ondrop = event => { event.preventDefault(); void preview(event.dataTransfer?.files[0]).catch(report); };
  section.hidden = apply.hidden = true;
  section.append(teach, label(words.recipe, file), fingerprint, apply, status);
  root.append(section);
  browser.storage.onChanged.addListener(() => { void refresh().catch(report); });
  browser.permissions.onRemoved.addListener(() => { void refresh().catch(report); });
  void refresh().catch(report);
}
