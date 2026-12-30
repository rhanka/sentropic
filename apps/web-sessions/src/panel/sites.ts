import { browser } from '../browser.js';
import { providerFor, sessionPattern, sessionSites, siteNames } from '../sites/addresses.js';
import { enabledSites, setSiteGrant } from '../sites/grants.js';
import { inspectRecipe } from '../sites/recipe.js';
import { activeTabId, button, call, element, label, reasonText } from './client.js';
import { text } from './text.js';

export function showSites(root: HTMLElement) {
  const words = text.p1;
  const section = element('section');
  const list = element('ul');
  const controls = element('div');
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
  const apply = button(words.confirm, () => {
    if (!pending) return;
    void call({ action: 'recipe', ...pending }).then(() => { clearRecipe(); return refresh(); }).catch(report);
  });
  const cancel = button(words.cancel, () => { clearRecipe(); file.focus(); });

  function clearRecipe() {
    pending = undefined;
    fingerprint.textContent = '';
    apply.hidden = cancel.hidden = true;
  }
  async function refresh() {
    const activeTab = (await browser.tabs.query({ currentWindow: true })).find(tab => tab.active);
    const next = sessionPattern(activeTab?.url);
    const { teaching } = await browser.storage.session.get('teaching');
    const enabled = await enabledSites();
    pattern = next && enabled.includes(next) ? next : undefined;
    if (pending?.pattern !== pattern) clearRecipe();
    controls.hidden = !pattern;
    const active = !!pattern && pattern === sessionPattern(teaching?.address) && !!teaching && teaching.expiresAt > Date.now();
    const { recipes } = await browser.storage.local.get('recipes');
    list.replaceChildren(...sessionSites.map(site => {
      const needsTeaching = ['copilot-web', 'claude-web', 'vibe-web'].includes(site)
        && !Object.keys(recipes ?? {}).some(origin => providerFor(origin) === site);
      const item = element('li', needsTeaching ? `${siteNames[site]} · ${words.showHint}` : siteNames[site]);
      for (const origin of enabled.filter(origin => origin !== pattern && providerFor(origin) === site)) {
        const control = button(text.disable, () => { void setSiteGrant(origin, false).then(refresh).catch(report); });
        control.setAttribute('aria-label', `${text.disable} ${new URL(origin).hostname}`);
        item.append(control);
      }
      return item;
    }));
    status.textContent = active ? words.teaching : '';
  }
  async function preview(selected?: File) {
    clearRecipe();
    if (!selected || !pattern) return;
    const requested = pattern;
    if (selected.size > 8192) throw Error('invalid_recipe');
    const source = await selected.text();
    const inspected = await inspectRecipe(source, document);
    if (inspected.recipe.provider !== providerFor(requested)) throw Error('invalid_recipe');
    if (pattern !== requested) throw Error('site_off');
    pending = { source, pattern };
    fingerprint.textContent = `${words.fingerprint} ${inspected.fingerprint}`;
    apply.hidden = cancel.hidden = false;
    cancel.focus();
  }
  file.onchange = () => { void preview(file.files?.[0]).catch(report); file.value = ''; };
  section.ondragover = event => event.preventDefault();
  section.ondrop = event => { event.preventDefault(); void preview(event.dataTransfer?.files[0]).catch(report); };
  controls.hidden = apply.hidden = cancel.hidden = true;
  controls.append(teach, label(words.recipe, file), fingerprint, apply, cancel, status);
  section.append(list, controls);
  root.append(section);
  browser.storage.onChanged.addListener(() => { void refresh().catch(report); });
  browser.permissions.onRemoved.addListener(() => { void refresh().catch(report); });
  browser.tabs.onActivated.addListener(() => { void refresh().catch(report); });
  void refresh().catch(report);
}
