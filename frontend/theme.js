/* Tema claro/escuro partilhado por todas as páginas. Carrega-se no <head>,
 * sem defer, para pôr data-theme no <html> antes do primeiro desenho e a
 * página não piscar em claro.
 *
 * Quem decide: a escolha guardada em localStorage (`ceme.theme`: 'light' ou
 * 'dark'), senão o tema do sistema (automático), que se segue se mudar. O botão
 * é o #themeBtn da header e cicla os 3 estados (automático / claro / escuro);
 * a página chama CEME_THEME.paint() quando muda de língua, para traduzir o
 * rótulo. */
(function (g) {
  var KEY = 'ceme.theme';
  var root = document.documentElement;
  var mq = g.matchMedia && g.matchMedia('(prefers-color-scheme: dark)');
  var AUTO = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/></svg>';
  var SUN = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/></svg>';
  var MOON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>';
  var FALLBACK = {
    pt: { themeAuto: 'Tema: automático (sistema)', themeLight: 'Tema: claro', themeDark: 'Tema: escuro' },
    en: { themeAuto: 'Theme: automatic (system)', themeLight: 'Theme: light', themeDark: 'Theme: dark' }
  };
  var memPref = null;
  function readStorage() {
    try {
      var t = localStorage.getItem(KEY);
      memPref = (t === 'dark' || t === 'light') ? t : null;
    } catch (e) {}
    return memPref;
  }
  function chosen() { return memPref; }
  function syncScheme(pref) {
    var m = document.querySelector && document.querySelector('meta[name="color-scheme"]');
    if (m && m.setAttribute) m.setAttribute('content', pref || 'light dark');
  }
  function apply() {
    var pref = chosen();
    root.dataset.theme = pref || (mq && mq.matches ? 'dark' : 'light');
    root.dataset.themePref = pref || 'auto';
    syncScheme(pref);
    paint();
  }
  function paint() {
    var b = document.getElementById('themeBtn');
    if (!b) return;
    var pref = chosen();
    var lang = root.lang === 'en' ? 'en' : 'pt';
    var key = pref === 'dark' ? 'themeDark' : pref === 'light' ? 'themeLight' : 'themeAuto';
    var label = (g.CEME_I18N && g.CEME_I18N.common && g.CEME_I18N.common[lang] && g.CEME_I18N.common[lang][key]) || FALLBACK[lang][key];
    b.innerHTML = pref === 'dark' ? MOON : pref === 'light' ? SUN : AUTO;
    b.title = label; b.setAttribute('aria-label', label);
    b.dataset.themeState = pref || 'auto';
  }
  function toggle() {
    var sysDark = !!(mq && mq.matches);
    var pref = chosen();
    var first = sysDark ? 'light' : 'dark';
    var second = sysDark ? 'dark' : 'light';
    var next = !pref ? first : (pref === first ? second : null);
    memPref = next;
    try {
      if (next) localStorage.setItem(KEY, next);
      else localStorage.removeItem(KEY);
    } catch (e) {}
    apply();
  }
  readStorage();
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  if (g.addEventListener) {
    g.addEventListener('storage', function (e) {
      if (!e || e.key === KEY || e.key === null) { readStorage(); apply(); }
    });
  }
  document.addEventListener('DOMContentLoaded', function () {
    var b = document.getElementById('themeBtn');
    if (b && !(b.dataset && b.dataset.act)) b.onclick = toggle;
    paint();
  });
  g.CEME_THEME = { paint: paint, toggle: toggle, apply: apply, pref: chosen };
})(window);
