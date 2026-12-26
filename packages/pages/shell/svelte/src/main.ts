import { mount } from 'svelte';
import App from './App.svelte';

const scheme = window.matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => { document.documentElement.dataset.colorMode = scheme.matches ? 'dark' : 'light'; };
applyTheme();
scheme.addEventListener('change', applyTheme);

mount(App, { target: document.body });
