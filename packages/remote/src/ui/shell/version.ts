/** Compare the fingerprint in the served shell without executing or inserting its markup. */
export function watchVersion(doc: Document, fetcher: typeof fetch, busy: () => boolean) {
  const win = doc.defaultView;
  const current = doc.querySelector('script[src^="/assets/app.js?v="]')?.getAttribute('src');
  if (!win || !current) return () => {};
  const hidden = () => doc.visibilityState === 'hidden';
  let checking = false;
  const attempted = new Set<string>();
  let disposed = false;
  let typed = 0;
  const typing = () => { typed = Date.now(); };
  const check = async () => {
    if (checking || hidden()) return;
    checking = true;
    const started = typed;
    try {
      const page = await fetcher('/', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
      if (!page.ok) return;
      const next = (await page.text()).match(/<script\b[^>]*\bsrc="(\/assets\/app\.js\?v=[a-f0-9]{16})"/u)?.[1];
      if (!next || current === next || disposed || hidden() || busy()) return;
      if (started !== typed || Date.now() - typed < 2_000 || doc.activeElement?.matches('input,textarea,[contenteditable]')) return;
      if ([...doc.querySelectorAll<HTMLInputElement>('textarea,input:not([type=hidden])')].some(field => field.value)) return;
      if ([...doc.querySelectorAll('[contenteditable]')].some(field => field.textContent)) return;
      const key = 'remote-reload:' + next;
      if (attempted.has(next)) return;
      try {
        if (win.sessionStorage.getItem(key)) return;
        win.sessionStorage.setItem(key, '1');
      } catch { /* Still guard repeated restores of this document. */ }
      attempted.add(next);
      win.location.reload();
    } catch { /* A cut or a login redirect tells us nothing about the version. */ }
    finally { checking = false; }
  };
  const restored = (event: PageTransitionEvent) => { if (event.persisted) void check(); };
  win.addEventListener('pageshow', restored);
  doc.addEventListener('visibilitychange', check);
  doc.addEventListener('keydown', typing, true);
  doc.addEventListener('input', typing, true);
  return () => {
    disposed = true;
    win.removeEventListener('pageshow', restored);
    doc.removeEventListener('visibilitychange', check);
    doc.removeEventListener('keydown', typing, true);
    doc.removeEventListener('input', typing, true);
  };
}
