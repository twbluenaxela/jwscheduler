// 外觀 preference, per device: 'system' (default) | 'light' | 'dark'.
const KEY = 'theme';

// Runs inline in <head>, before first paint, so a dark device never flashes light.
// It owns <html data-theme>; Settings calls window.__applyTheme() after a change.
export const THEME_SCRIPT = `(function(){
var m=window.matchMedia('(prefers-color-scheme: dark)');
function apply(){var p=null;try{p=localStorage.getItem('${KEY}')}catch(e){}
document.documentElement.dataset.theme=p==='dark'||(p!=='light'&&m.matches)?'dark':'light'}
window.__applyTheme=apply;apply();
m.addEventListener('change',apply);window.addEventListener('storage',apply)})()`;

export function readTheme() {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === 'dark' || saved === 'light' ? saved : 'system';
  } catch {
    return 'system';
  }
}

export function saveTheme(value) {
  try { localStorage.setItem(KEY, value); } catch { /* storage blocked: follows the device */ }
  window.__applyTheme?.();
}
