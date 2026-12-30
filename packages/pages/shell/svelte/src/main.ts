import { mount } from 'svelte';
import App from './App.svelte';

const scheme = window.matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => {
  let mode: string | null = null;
  try { mode = localStorage.getItem('colorMode'); } catch { /* use the system scheme */ }
  document.documentElement.dataset.colorMode = mode === 'light' || mode === 'dark' ? mode : scheme.matches ? 'dark' : 'light';
};
applyTheme();
if (new URLSearchParams(location.search).get('view') === 'page') scheme.addEventListener('change', applyTheme);

window.addEventListener('pointerdown', () => { document.documentElement.dataset.pointer = ''; }, true);
window.addEventListener('keydown', () => { delete document.documentElement.dataset.pointer; }, true);

mount(App, { target: document.body });
