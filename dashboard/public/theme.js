// Light, dark or follow the computer. Loaded in <head> so the page never flashes the wrong theme.
'use strict';
(() => {
  const KEY = 'verbo.theme';
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  const read = () => { try { return localStorage.getItem(KEY) || 'dark'; } catch { return 'dark'; } };
  const apply = () => {
    const mode = read();
    const light = mode === 'light' || (mode === 'system' && !!media && media.matches);
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
  };
  window.themeMode = read;
  window.setTheme = (mode) => { try { localStorage.setItem(KEY, mode); } catch { /* private window */ } apply(); };
  if (media && media.addEventListener) media.addEventListener('change', apply);
  apply();
})();
