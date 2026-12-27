// Smoke do assistente passo-a-passo (frontend/assistente.html).
//
// A página não tinha testes: o código só corria num browser, e a lista de
// resultados é a parte que mais depressa parte (filtros, formatação, chaves de
// tradução). Aqui corre-se o ficheiro num contexto isolado e chamam-se as
// vistas diretamente — incluindo o filtro de populares, que faltava face ao
// simulador completo.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const HTML = readFileSync(new URL('../../frontend/assistente.html', import.meta.url), 'utf8');
// O último <script> é o da página (`window.__LANG__` e `strings.js` são tags
// separadas e não apanham este regex).
const JS = [...HTML.matchAll(/<script>(.*?)<\/script>/gs)].pop()[1];
const STRINGS = readFileSync(new URL('../../frontend/strings.js', import.meta.url), 'utf8');

const noop = () => 0;
const makeEl = (tag = 'div') => {
  const e = {
    tag, dataset: {}, style: { setProperty: noop }, className: '', id: '', _html: '',
    textContent: '', innerHTML: '', value: '', placeholder: '', children: [],
    classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
    addEventListener: noop, removeEventListener: noop, focus: noop, blur: noop,
    setAttribute: noop, getAttribute: () => null, closest: () => null,
    querySelectorAll: () => [], querySelector: () => null,
  };
  e.style.setProperty = noop;
  return e;
};
const store = { v: {} };
const ctx = {};
vm.createContext(ctx);
ctx.window = ctx;
ctx.addEventListener = noop;
ctx.console = { log: noop, warn: noop, error: noop };
ctx.document = {
  documentElement: { dataset: {} }, title: '',
  body: makeEl('body'),
  getElementById: (id) => (ctx.__els[id] ||= makeEl()),
  querySelector: () => null, querySelectorAll: () => [],
  addEventListener: (tipo, fn) => { if (tipo === 'click') ctx.__click = fn; }, createElement: () => makeEl(),
};
ctx.__els = {};
ctx.localStorage = { getItem: (k) => (k in store.v ? store.v[k] : null), setItem: (k, v) => { store.v[k] = v; }, removeItem: (k) => { delete store.v[k]; } };
ctx.sessionStorage = { getItem: () => null, setItem: noop, removeItem: noop };
ctx.navigator = { language: 'pt-PT' };
ctx.location = { href: 'http://x/', origin: 'http://x', hash: '' };
ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({ token: 't', data: [], rows: [] }) });
ctx.Intl = Intl;
ctx.URLSearchParams = URLSearchParams;
ctx.performance = { now: () => 0 };
ctx.requestAnimationFrame = noop;
ctx.__LANG__ = 'pt';

vm.runInContext(STRINGS, ctx, { filename: 'strings.js' });
vm.runInContext(readFileSync(new URL('../../frontend/tz.js', import.meta.url), 'utf8'), ctx, { filename: 'tz.js' });
// O cliente da API (sessão + pedidos) também é partilhado: /api.js.
vm.runInContext(readFileSync(new URL('../../frontend/api.js', import.meta.url), 'utf8'), ctx, { filename: 'api.js' });
vm.runInContext(JS, ctx, { filename: 'assistente.js' });

// Formato do `POST /v1/simulate` (o que a página usa: totalEur, ceme, name…).
const T = (over) => ({
  ceme: 'Atlante', name: 'myAtlante (AC)', kind: 'FIXED', voltage: 'BT', schedule: 'BI_HORARIA',
  cycle: 'SEMANAL', green: 0, bundle: 0, popular: 0, estimated: false, brand: '#45a267',
  eurKwhNoIva: 0.19, totalEur: 9.11, ...over,
});
const FIXTURE = [
  T({ ceme: 'Atlante', totalEur: 9.11, popular: 1 }),
  T({ ceme: 'EDP', totalEur: 10.5, popular: 0, bundle: 1 }),
  T({ ceme: 'miio', totalEur: 12.0, popular: 0, green: 1 }),
];

const run = (body, extra = '') => vm.runInContext(`(() => {
  LAST = ${JSON.stringify(FIXTURE)};
  AVG = 9.5; LOADING = false; FAILED = false;
  ${extra}
  return (${body});
})()`, ctx);

const semLixo = (h, onde) => {
  const m = h.match(/.{60}(undefined|NaN|\[object).{40}/gs);
  assert.equal(m, null, `${onde} tem lixo:\n  ${(m || []).join('\n  ')}`);
};

describe('smoke do assistente', () => {
  before(() => { ctx.__els = {}; ctx.location.hash = ''; });

  it('as quatro vistas desenham em pt e en, sem undefined nem NaN', () => {
    for (const lang of ['pt', 'en']) {
      for (const vista of ['vLanding', 'vWhere', 'vHow', 'vWhen', 'vResults']) {
        const h = run(`${vista}()`, `LANG = '${lang}';`);
        assert.ok(h.length > 200, `${vista}/${lang} devolveu ${h.length} chars`);
        semLixo(h, `${vista}/${lang}`);
      }
    }
  });

  it('mostra o nome da região e o IVA dela (dados partilhados)', () => {
    const pt = run('vWhere()', "LANG = 'pt';");
    assert.ok(pt.includes('Continente') && pt.includes('IVA 23%'), 'PT sem região/IVA');
    const en = run('vWhere()', "LANG = 'en';");
    assert.ok(en.includes('Mainland') && en.includes('VAT 23%'), 'EN sem região/IVA');
  });

  it('escolher PT num endereço em inglês guarda as respostas antes de mudar de página', () => {
    const antes = { href: ctx.location.href, storage: ctx.sessionStorage };
    let guardado = null;
    ctx.sessionStorage = { getItem: () => null, setItem: (k, v) => { guardado = JSON.parse(v); }, removeItem: noop };
    Object.assign(ctx.location, { search: '' });
    ctx.__PT__ = '/assistente';
    const clica = dataset => ctx.__click({ target: { closest: () => ({ dataset }) } });
    clica({ region: 'AZO' });
    clica({ lang: 'pt' });
    assert.equal(ctx.location.href, '/assistente');
    assert.equal(guardado.region, 'AZO');
    delete ctx.__PT__; delete ctx.location.search; delete store.v['ceme:lang'];
    ctx.sessionStorage = antes.storage; ctx.location.href = antes.href;
    vm.runInContext('Object.assign(P, DEF)', ctx);
  });

  it('as respostas guardadas só entram com a forma certa', () => {
    const boas = { region: 'MAD', cap: 77.5, capOther: true, from: 35, to: 90, when: 'custom', tTonight: '22:30', tTomorrow: '07:00', custom: '2026-12-18T21:15', nobundle: true, green: true, popular: false, all: true };
    assert.deepEqual({ ...run(`validP(${JSON.stringify(boas)})`) }, boas);
    const mau = '"><img src=x onerror=alert(1)>';
    const mas = { region: 'constructor', cap: mau, capOther: 'true', from: -1, to: '80', when: mau, tTonight: mau, tTomorrow: '25:00', custom: mau, nobundle: 1, outra: 1 };
    assert.deepEqual({ ...run(`validP(${JSON.stringify(mas)})`) }, {});
    assert.deepEqual({ ...run('validP({ region: { toString: null }, cap: 64 })') }, { cap: 64 });
    for (const v of ['null', '[]', '7', '"x"']) assert.deepEqual({ ...run(`validP(${v})`) }, {});
  });

  it('um hash com o nome de um método de Object mostra a página inicial', () => {
    const el = ctx.document.getElementById('app');
    for (const h of ['#/constructor', '#/toString', '#/nada']) {
      el.innerHTML = '';
      run('render()', `location.hash = '${h}';`);
      assert.ok(el.innerHTML.includes('class="screen landing"'), h);
    }
    ctx.location.hash = '';
  });

  it('os populares vêm ligados por omissão', () => {
    assert.equal(run('DEF.popular'), true, 'o assistente tem de arrancar com «★ populares» ligado');
  });

  it('o filtro de populares existe e filtra pela flag da API', () => {
    // o chip tem de estar desenhado, senão não há como o ligar
    const semFiltro = run('vResults()', "LANG = 'pt'; P.popular = false;");
    assert.ok(semFiltro.includes('data-filter="popular"'), 'chip de populares em falta');
    assert.ok(semFiltro.includes('★ populares'), 'rótulo do chip em falta');
    assert.equal((semFiltro.match(/class="row"/g) || []).length, 2, 'sem filtro: os 3 tarifários (1 no «mais barato» + 2 na lista)');

    const comFiltro = run('vResults()', "LANG = 'pt'; P.popular = true;");
    assert.ok(comFiltro.includes('Atlante'), 'o popular tem de continuar');
    assert.ok(!comFiltro.includes('EDP') && !comFiltro.includes('miio'), `populares deixou passar não-populares:\n${comFiltro}`);

    // e o mesmo em EN, para a chave comum estar traduzida
    const en = run('vResults()', "LANG = 'en'; P.popular = true;");
    assert.ok(en.includes('★ popular') && !en.includes('EDP'), 'filtro em EN');
  });

  it('as etiquetas vêm do vocabulário comum (popular/condições/verde)', () => {
    const h = run('vResults()', "LANG = 'pt'; P.popular = false;");
    assert.ok(h.includes('<span class="tag">popular</span>'), 'etiqueta popular em falta');
    assert.ok(h.includes('<span class="tag">com condições</span>'), 'etiqueta de condições em falta');
    assert.ok(h.includes('<span class="tag">verde</span>'), 'etiqueta verde em falta');
  });

  it('o link de troca aponta para /simulador (grava a escolha no servidor)', () => {
    // o href tem de ser o caminho do simulador: `/` voltaria ao próprio
    // assistente enquanto o cookie do utilizador apontar para cá
    const landing = run('vLanding()', "LANG = 'pt';");
    assert.ok(landing.includes('href="/simulador"'), `landing sem link para o simulador:\n${landing}`);
    const results = run('vResults()', "LANG = 'pt';");
    assert.ok(results.includes('href="/simulador"'), 'resultados sem link para o simulador');
    assert.ok(!/href="\/"/.test(landing + results), 'sobrou um href="/" que devolve o assistente');
  });

  // Muita gente ficava pelo assistente sem saber do completo: os resultados
  // acabam num cartão que abre o completo com as mesmas respostas.
  it('os resultados convidam para o completo e levam as respostas na query', () => {
    const h = run('vResults()', "LANG = 'pt'; Object.assign(P, { region: 'MAD', cap: 64, from: 15, to: 85, when: 'now', popular: false, green: true, nobundle: false });");
    assert.ok(h.includes('class="go-full"') && h.includes('Ver estes resultados no simulador completo'), 'cartão do completo em falta');
    const href = run('fullHref()');
    const q = new URLSearchParams(href.split('?')[1]);
    assert.ok(href.startsWith('/simulador?'), href);
    assert.deepEqual({ ...Object.fromEntries(q) }, { region: 'MAD', cap: '64', from: '15', to: '85', popular: '0', nobundle: '0', green: '1' });
    const comHora = run('fullHref()', "Object.assign(P, { when: 'tomorrow', tTomorrow: '09:00' });");
    assert.ok(Number.isFinite(new Date(new URLSearchParams(comHora.split('?')[1]).get('at')).getTime()), `hora em falta: ${comHora}`);
    run('0', 'Object.assign(P, DEF);');
  });

  it('a página nunca se apresenta como protótipo', () => {
    assert.ok(!/prot[óo]tipo/i.test(HTML), 'o HTML ainda fala em protótipo');
    assert.ok(!/prot[óo]tipo/i.test(JS), 'o JS ainda fala em protótipo');
  });

  it('cota os indexados ao OMIE do quarto de hora da carga (useSpot)', async () => {
    // Sem useSpot, um indexado é cotado às médias do último dia completo: de
    // manhã, com o OMIE a ~0, o indexado mais barato nem aparecia.
    let body = null;
    const orig = ctx.fetch;
    ctx.fetch = async (url, opts) => {
      if (String(url).includes('/v1/simulate')) body = JSON.parse(opts.body);
      return orig(url, opts);
    };
    try { await vm.runInContext('load()', ctx); } finally { ctx.fetch = orig; }
    assert.ok(body, 'load() não chamou /v1/simulate');
    assert.equal(body.useSpot, true);
  });
});
