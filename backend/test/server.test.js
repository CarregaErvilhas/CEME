// Testes de rede do servidor: arranca uma instância a sério, como
// subprocesso, e fala com ela por HTTP. Cobrem o hardening da API: rate limit (com teto no mapa de buckets), validação do /v1/simulate,
// 413, 405, nosniff, quarentena de tarifário mau e a secret de dev sem
// emitir tokens em produção. A BD fica num diretório temporário.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { signJwt } from '../src/auth/tokens.js';

const dir = mkdtempSync(path.join(tmpdir(), 'ceme-server-test-'));
const PORT = 30000 + (process.pid % 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const BACKEND = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
// Espera o arranque do subprocesso (polling em /): dev/CI não têm portas
// certeiras, e o server só responde depois do seed.
const waitUp = async (url) => {
  for (let i = 0; i < 100; i++) {
    try { await fetch(url); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error(`servidor de teste não arrancou em 10s: ${url}`);
};

const spawnServer = (envOverride, port) => {
  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: BACKEND, // backend/ é a cwd normal de `npm start`
    env: { ...envOverride, PORT: String(port), DB_PATH: path.join(dir, `ceme-${port}.db`) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  // O stderr fica guardado para os testes verem os avisos (ex.: quarentena).
  proc.stderrText = '';
  proc.stderr.on('data', b => { proc.stderrText += b; });
  return proc;
};

describe('servidor: hardening HTTP', () => {
  let proc, token;

  before(async () => {
    proc = spawnServer({ ...process.env, JWT_SECRET: 'test-secret-server-tests' }, PORT);
    await waitUp(`${BASE}/`);
  });
  after(() => { if (proc) proc.kill('SIGTERM'); });

  it('sessão web: token minted e simulação 200 com nosniff + headers de rate limit', async () => {
    const s = await fetch(`${BASE}/v1/session`, { method: 'POST' });
    assert.equal(s.status, 200);
    token = (await s.json()).token;
    const r = await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      // Dia fixo: o valor legal da EGME muda todos os anos.
      body: JSON.stringify({ kwh: 40, at: '2026-10-15T22:09:00+01:00' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-ratelimit-limit'), '60');
    assert.ok(r.headers.get('x-ratelimit-reset'));
    const j = await r.json();
    assert.ok(j.data.length > 100, `simulação devolve tarifários (${j.data?.length})`);
    // EGME publicada vs legal: o seed fica com o publicado (0,1572 na maior
    // parte), por isso tem de haver flags `activation_stale` — e o legal
    // referenciado em todos
    assert.equal(j.data[0].egme_legal, 0.1088);
    assert.ok(j.data.some(q => q.activation_stale === true), 'CEMEs com o EGME de 2025 ainda acima do legal 2026');
    assert.ok(j.data.every(q => typeof q.activation_stale === 'boolean'));
  });

  it('indexados: cada um usa o OMIE do SEU ciclo (omieCycles) e a TAR da região', async () => {
    const sim = async (body) => (await (await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kwh: 40, at: '2026-10-21T12:00:00Z', ...body }),
    })).json()).data;
    const cycles = { DIARIO: { vazio: 0.05, fora: 0.10 }, SEMANAL: { vazio: 0.07, fora: 0.12 } };
    const d = await sim({ omie: 0.2, omieCycles: cycles });
    const sem = d.find(q => q.id === 'luzigas-ceme-bt');
    const dia = d.find(q => q.id === 'meo-dinamica-bt');
    assert.equal(sem.cycle, 'SEMANAL');
    assert.equal(dia.cycle, 'DIARIO');
    assert.equal(sem.omieRef, 0.07, 'o semanal usa o vazio semanal');
    assert.equal(dia.omieRef, 0.05, 'o diário usa o vazio diário');
    // A TAR das ilhas existe (é a mesma tabela da ERSE): nas ilhas o
    // indexado cota, com a TAR da região, e o aviso é só o do OMIE.
    const az = (await sim({ region: 'AZO', omieCycles: cycles })).find(q => q.id === 'meo-dinamica-bt');
    assert.ok(az, 'indexado cotado nos Açores (não foi para a quarentena)');
    assert.equal(az.warning, 'OMIE_CONT_REF');
    assert.equal(az.split.VAZIO.tar, 0.0266);
    // Um dia anterior à primeira captura não esvazia o ranking: usa a versão
    // de hoje (e a TAR mais antiga que há).
    const antes = await sim({ at: '2025-12-01T12:00:00Z' });
    assert.equal(antes.length, d.length, 'data antiga = os mesmos tarifários');
    // Lixo em omieCycles é 400, não um preço inventado.
    const bad = await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ omieCycles: { MENSAL: { vazio: 1, fora: 1 } } }),
    });
    assert.equal(bad.status, 400);
  });

  it('profile: cada fatia no seu período; detalhe só a pedido', async () => {
    const sim = async (body) => (await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })).json();
    // Quarta 21 Out 2026, hora de verão: 21:00Z = 22:00 de Lisboa, início do
    // vazio diário. Quatro quartos de 10 kWh, dois de cada lado.
    const ats = ['2026-10-21T20:30:00.000Z', '2026-10-21T20:45:00.000Z', '2026-10-21T21:00:00.000Z', '2026-10-21T21:15:00.000Z'];
    const omieCycles = { DIARIO: { vazio: 0.05, fora: 0.10 }, SEMANAL: { vazio: 0.07, fora: 0.12 } };
    const r = await sim({ profile: ats.map(at => ({ at, kwh: 10 })), omieCycles, detail: true });
    assert.equal(r.kwh, 40);
    assert.equal(r.at, ats[0]);
    assert.deepEqual(r.profile, { slices: 4, from: ats[0], to: '2026-10-21T21:15:00.000Z', withSpot: 0 });
    const dia = r.data.find(q => q.id === 'meo-dinamica-bt');
    assert.deepEqual(dia.kwhByPeriod, { FORA_VAZIO: 20, VAZIO: 20 });
    assert.deepEqual(dia.slices.map(x => x.period), ['FORA_VAZIO', 'FORA_VAZIO', 'VAZIO', 'VAZIO']);
    assert.deepEqual(dia.slices.map(x => x.omie), [0.10, 0.10, 0.05, 0.05], 'OMIE médio do período de cada fatia');
    // A LUZiGÁS cobra pela média do OMIE da sessão; sem useSpot não há
    // OMIE das horas, por isso fica pela curva e não há `curve` à parte.
    const lz = r.data.find(q => q.id === 'luzigas-casa-bt');
    assert.equal(lz.billing, 'MEDIA_SESSAO');
    assert.equal(lz.curve, undefined);
    assert.equal(dia.billing, undefined);
    assert.equal(r.sessionOmie, undefined);
    // Um tarifário que fica num período só dá o mesmo que sem profile.
    const plain = await sim({ kwh: 40, at: ats[0], omieCycles });
    for (const q of r.data.filter(q => q.kwhByPeriod && Object.keys(q.kwhByPeriod).length === 1)) {
      assert.equal(q.totalEur, plain.data.find(x => x.id === q.id).totalEur, `${q.id}: um período só, mesmo total`);
    }
    // Sem detail, o resumo fica e as fatias não.
    const lean = await sim({ profile: ats.map(at => ({ at, kwh: 10 })), omieCycles });
    const d2 = lean.data.find(q => q.id === 'meo-dinamica-bt');
    assert.equal(d2.slices, undefined);
    assert.deepEqual(d2.kwhByPeriod, dia.kwhByPeriod);
    assert.equal(d2.totalEur, dia.totalEur);
  });

  it('profile na passagem de ano: cada fatia com a TAR do seu dia, na região', async () => {
    const slices = async (region, ats) => (await (await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ region, profile: ats.map(at => ({ at, kwh: 10 })), detail: true }),
    })).json()).data;
    const finals = (data, id) => data.find(q => q.id === id).slices.map(x => x.final);
    const cont = await slices('CONT', ['2026-12-31T23:30:00Z', '2026-12-31T23:45:00Z', '2027-01-01T00:00:00Z', '2027-01-01T00:15:00Z']);
    assert.deepEqual(finals(cont, 'evio-bt-evio'), [0.1956, 0.1956, 0.2042, 0.2042]);
    const incl = finals(cont, 'iberdrola-bt-cartomobilid');
    assert.ok(incl.every(x => x === incl[0]), 'a TAR vem dentro do preço: não muda');
    // Nos Açores a meia-noite é uma hora depois.
    const azo = await slices('AZO', ['2027-01-01T00:45:00Z', '2027-01-01T01:00:00Z']);
    assert.deepEqual(finals(azo, 'evio-bt-evio'), [0.1956, 0.2042]);
  });

  it('promoções: à parte de cada tarifário, só no dia certo; o total não muda', async () => {
    const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const sim = async (at) => (await (await fetch(`${BASE}/v1/simulate`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kwh: 40, at, omie: 0.08 }),
    })).json()).data;
    const nov = await sim('2026-11-10T12:00:00Z');
    const luz = nov.find(q => q.id === 'luzigas-promo-ceme-bt');
    const lp = luz.promos.find(p => p.id === 'luzigas-powerdot-2026-10');
    assert.equal(lp.network, 'Powerdot');
    assert.equal(lp.target, 'ENERGIA');
    assert.equal(lp.newCustomers, true);
    // O desconto é só para novas adesões; o tarifário é para todos e sem fim.
    assert.deepEqual([luz.newCustomers, luz.valid_until], [false, null]);
    const idx = nov.find(q => q.id === 'luzigas-ceme-bt');
    assert.deepEqual([idx.newCustomers, idx.valid_until], [false, null]);
    // O dos colaboradores EDP diz a que público é; os outros não.
    assert.deepEqual([nov.find(q => q.id === 'edp-bt-cartoedp-5').audience, idx.audience], ['edp-staff', null]);
    // 40 kWh × 0,12 € = 4,80 € a menos antes do IVA; com IVA e arredondamentos,
    // à volta de 5,90 €.
    assert.ok(Math.abs((luz.totalEur - lp.totalEur) - 4.8 * 1.23) < 0.03, `${luz.totalEur} → ${lp.totalEur}`);
    const one = nov.find(q => q.id === 'miio-bt-miioonebi');
    assert.deepEqual(one.promos.map(p => [p.target, p.pct, p.totalEur]), [['OPC', 45, undefined]], 'OPC: só a percentagem');
    assert.equal(nov.find(q => q.id === 'miio-bt-miiobihor').promos, undefined, 'sem miio one, sem promoção');
    assert.equal(nov.find(q => q.id === 'edp-bt-cartoedp').promos, undefined, 'EDP sem UVE, sem promoção');
    // FINAL: o carregamento todo, OPC incluído, a 0,47 €/kWh.
    const uve = nov.find(q => q.id === 'edp-bt-cartoedp-2').promos.find(p => p.id === 'edp-uve-2026-09');
    assert.deepEqual([uve.target, uve.network, uve.totalEur], ['FINAL', 'EDP', 18.8]);
    // OPC_FIXO: o preço do operador por kWh, sem total. O da Powerdot já acabou.
    const jan = (await sim('2027-01-02T12:00:00Z')).find(q => q.id === 'miio-bt-miioonebi');
    assert.deepEqual(jan.promos.map(p => [p.network, p.target, p.eurKwh, p.pct, p.totalEur]), [['Enable', 'OPC_FIXO', 0.2, null, undefined]]);
    // KWH_GRATIS: sem monthKwh conta-se o mês todo por gastar; com ele, o que sobra.
    const gold = nov.find(q => q.id === 'goldenergy-bt-clientesgold');
    const g = gold.promos.find(p => p.id === 'goldenergy-7kwh');
    assert.equal(g.network, null, 'vale em qualquer posto MOBI.E');
    assert.deepEqual([g.freeKwhLeft, g.monthKwhKnown], [7, false]);
    assert.ok(g.totalEur < gold.totalEur);
    const used = async (monthKwh) => (await (await fetch(`${BASE}/v1/simulate`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kwh: 40, at: '2026-11-10T12:00:00Z', omie: 0.08, monthKwh }),
    })).json()).data.find(q => q.id === 'goldenergy-bt-clientesgold').promos[0];
    const part = await used({ 'goldenergy-bt-clientesgold': 5 });
    assert.deepEqual([part.freeKwhLeft, part.monthKwhKnown], [2, true]);
    assert.ok(part.totalEur > g.totalEur && part.totalEur < gold.totalEur);
    const gone = await used({ 'goldenergy-bt-clientesgold': 12 });
    assert.deepEqual([gone.freeKwhLeft, gone.totalEur], [0, gold.totalEur], 'já gastou os 7: preço normal');
    const bad = await fetch(`${BASE}/v1/simulate`, { method: 'POST', headers: auth, body: JSON.stringify({ monthKwh: { x: -1 } }) });
    assert.equal(bad.status, 400);
    // Depois do fim, desaparece; o preço do tarifário é o mesmo nos dois dias.
    const dez = await sim('2026-12-02T12:00:00Z');
    assert.equal(dez.find(q => q.id === 'luzigas-ceme-bt').promos, undefined);
    assert.equal(nov.find(q => q.id === 'luzigas-ceme-bt').promos, undefined, 'o indexado não tem o desconto');
    // A promoção vale até ao `to`, inclusive, e no dia a seguir sai; o
    // tarifário fica, ao preço sem desconto.
    const luzAt = async (at) => (await sim(at)).find(q => q.id === 'luzigas-promo-ceme-bt');
    assert.ok(nov.find(q => q.id === 'luzigas-promo-casa-bt'));
    assert.ok((await luzAt('2026-11-28T12:00:00Z')).promos?.some(p => p.id === 'luzigas-powerdot-2026-10'));
    const depois = await luzAt('2026-11-29T12:00:00Z');
    assert.equal(depois?.promos, undefined);
    assert.equal(depois.totalEur, luz.totalEur);
    // Nas ilhas não valem (regions = CONT).
    const mad = (await (await fetch(`${BASE}/v1/simulate`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kwh: 40, at: '2026-11-10T12:00:00Z', region: 'MAD' }),
    })).json()).data;
    assert.equal(mad.find(q => q.id === 'miio-bt-miioonebi').promos, undefined);
    // /v1/promos lista as que ainda não acabaram.
    const list = await (await fetch(`${BASE}/v1/promos`, { headers: auth })).json();
    assert.ok(Array.isArray(list.data));
    for (const p of list.data) assert.equal(typeof p.active, 'boolean');
  });

  it('profile inválido → 400 bad_profile', async () => {
    const post = async (profile) => fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ profile }),
    });
    const at = (m) => `2026-10-21T20:${m}:00Z`;
    for (const p of [[], 'x', [{ at: at('00') }], [{ at: 'ontem', kwh: 1 }], [{ at: at('00'), kwh: -1 }],
      [{ at: at('15'), kwh: 1 }, { at: at('00'), kwh: 1 }], [{ at: at('00'), kwh: 0 }],
      [{ at: at('00'), kwh: 600 }, { at: at('15'), kwh: 600 }], Array.from({ length: 401 }, (_, i) => ({ at: new Date(Date.UTC(2026, 9, 21) + i * 9e5).toISOString(), kwh: 0.1 }))]) {
      const r = await post(p);
      assert.equal(r.status, 400, JSON.stringify(p).slice(0, 80));
      assert.equal((await r.json()).error.code, 'bad_profile');
    }
  });

  it('alvo `//`: 400 e o processo continua vivo (antes o new URL matava-o)', async () => {
  const status = await new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: PORT, path: '//', method: 'GET' }, r => { r.resume(); resolve(r.statusCode); })
      .on('error', reject).end();
  });
  assert.equal(status, 400);
  assert.equal((await fetch(`${BASE}/healthz`)).status, 200);
});

it('HTML também leva nosniff', async () => {
    assert.equal((await fetch(`${BASE}/`)).headers.get('x-content-type-options'), 'nosniff');
  });

  // Os cabeçalhos de segurança das páginas (PAGE_SECURITY em http/pages.js).
  const PAGINAS = ['/', '/simulador', '/sobre', '/contactos', '/privacidade', '/condicoes', '/grupo', '/api', '/omie', '/tabela'];
  it('HTML: CSP, anti-iframe, referrer e permissions-policy em todas as páginas', async () => {
    for (const caminho of PAGINAS) {
      const r = await fetch(`${BASE}${caminho}`);
      assert.equal(r.status, 200, caminho);
      const csp = r.headers.get('content-security-policy') || '';
      for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) assert.ok(csp.includes(d), `${caminho}: falta ${d}`);
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', caminho);
      assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', caminho);
      assert.match(r.headers.get('permissions-policy') || '', /geolocation=\(\)/, caminho);
      assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin', caminho);
    }
  });

  // Os scripts inline correm pelo hash, não por 'unsafe-inline': cada página,
  // nas duas línguas (o window.__LANG__ muda o texto do script), traz no CSP
  // o hash de cada script que o browser executa, e nenhum on…= no HTML (um
  // hash desliga-os; os cliques ligam-se em JavaScript).
  it('HTML: só correm os scripts inline com hash no CSP, e não há onclick= nas páginas', async () => {
    for (const caminho of PAGINAS) {
      for (const lingua of ['pt', 'en']) {
        const r = await fetch(`${BASE}${caminho}`, { headers: { 'accept-language': lingua } });
        const html = await r.text();
        const scriptSrc = (r.headers.get('content-security-policy') || '').match(/script-src ([^;]*)/)[1];
        assert.doesNotMatch(scriptSrc, /unsafe-inline/, `${caminho} (${lingua})`);
        const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)]
          .filter(m => !/type=/.test(m[1])).map(m => m[2]);
        // A /api é HTML estático, sem script inline; as outras têm sempre.
        if (caminho !== '/api') assert.ok(inline.length >= 1, `${caminho} (${lingua}) sem scripts inline?`);
        for (const corpo of inline) {
          assert.ok(scriptSrc.includes(`'sha256-${createHash('sha256').update(corpo).digest('base64')}'`), `${caminho} (${lingua}): script sem hash no CSP`);
        }
        const semScripts = html.replace(/<script[\s\S]*?<\/script>/g, '');
        assert.doesNotMatch(semScripts, /<[^>]+\son[a-z]+\s*=/i, `${caminho} (${lingua}): handler inline no HTML`);
      }
    }
  });

  // O CSP só deixa carregar scripts e CSS do próprio site: uma página que
  // passe a usar um CDN parte em produção sem nenhum erro nos testes. Este
  // apanha-a antes.
  it('HTML: scripts e folhas de estilo vêm todos do próprio site (o CSP não deixa outros)', async () => {
    for (const caminho of PAGINAS) {
      const html = await (await fetch(`${BASE}${caminho}`)).text();
      const externos = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"|<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/g)]
        .map(m => m[1] || m[2]).filter(u => !u.startsWith('/') || u.startsWith('//'));
      assert.deepEqual(externos, [], `${caminho} carrega de fora: ${externos.join(', ')}`);
    }
  });

  it('/.well-known/security.txt: RFC 9116, sem auth, com o contacto da página de contactos', async () => {
    const r = await fetch(`${BASE}/.well-known/security.txt`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/plain; charset=utf-8/);
    const txt = await r.text();
    const email = txt.match(/^Contact: mailto:(\S+)$/m)[1];
    assert.ok(readFileSync(new URL('../../frontend/strings.js', import.meta.url), 'utf8').includes(`mailto:${email}`), 'o contacto é o que as páginas mostram');
    const dias = (Date.parse(txt.match(/^Expires: (\S+)$/m)[1]) - Date.now()) / 86_400_000;
    assert.ok(dias > 179 && dias <= 180, `Expires a ${dias} dias`);
    assert.match(txt, /^Canonical: https:\/\/ceme\.ocarroeletrico\.com\/\.well-known\/security\.txt$/m);
    // Pelo domínio da página OMIE, o canónico é o dele; um Host inventado não
    // entra no ficheiro. (O fetch não manda o cabeçalho Host: vai pelo
    // node:http, como os testes do domínio OMIE mais abaixo.)
    const comHost = host => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: PORT, path: '/.well-known/security.txt', headers: { host } }, res => {
        let body = '';
        res.on('data', c => { body += c; });
        res.on('end', () => resolve(body));
      }).on('error', reject);
    });
    assert.match(await comHost('omie.cocofree.dev'), /^Canonical: https:\/\/omie\.cocofree\.dev\//m);
    assert.doesNotMatch(await comHost('evil.example'), /evil/);
  });

  it('/favicon.ico responde com o ícone, sem cair na API (401)', async () => {
    const r = await fetch(`${BASE}/favicon.ico`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    const png = Buffer.from(await r.arrayBuffer());
    assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
  });

  it('/icon.svg responde com o SVG do ícone e as regras do tema escuro', async () => {
    const r = await fetch(`${BASE}/icon.svg`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/svg+xml');
    assert.match(await r.text(), /prefers-color-scheme:\s*dark/);
  });

  // Na aba, o Firefox escolhe sempre o SVG; o Chrome também, desde que o PNG
  // declare um tamanho (sem sizes empata com o SVG e ganha por vir primeiro).
  // Mas o Firefox usa como ícone grande (atalhos da nova aba) o maior
  // rel="icon" com 96 px ou mais, que não segue o tema: esse fica só no manifest.
  it('HTML: o ícone das abas é o SVG; o PNG de recurso tem tamanho e é pequeno', async () => {
    for (const caminho of PAGINAS) {
      const html = await (await fetch(`${BASE}${caminho}`)).text();
      const icones = [...html.matchAll(/<link rel="icon"[^>]*>/g)].map(m => m[0]);
      assert.ok(icones.some(l => l.includes('href="/icon.svg"')), `${caminho}: falta o SVG`);
      for (const l of icones.filter(l => !l.includes('/icon.svg'))) {
        const lado = Number(/sizes="(\d+)x\d+"/.exec(l)?.[1]);
        assert.ok(lado > 0 && lado < 96, `${caminho}: ${l}`);
      }
    }
  });

  // Rotas do Zerops: sem auth (o balancer tem de as alcançar de dentro do
  // container) e sem rate limit (o check corre a cada 10 s).
  it('/healthz: liveness sem auth, 200 com ok=true', async () => {
    const r = await fetch(`${BASE}/healthz`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(typeof j.up, 'number');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  it('/readyz: readiness sem auth, 200 só se a BD responder', async () => {
    const r = await fetch(`${BASE}/readyz`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.db, 'up');
  });

  it('/readyz: de fora não se toca na BD (200 com db=unknown)', async () => {
    // Endereço não-loopback da própria máquina, se houver (CI e dev têm).
    const net = networkInterfaces();
    const ip = Object.values(net).flat()
      .find(i => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!ip) return; // sem rede a verificar — nada a fazer
    let r;
    try {
      r = await fetch(`http://${ip}:${PORT}/readyz`, { signal: AbortSignal.timeout(5000) });
    } catch {
      return; // rede não-loopback inacessível a partir daqui (sandbox)
    }
    // Nunca 403: um check que reprova o deploy por estar mal endereçado é
    // pior que não ter check.
    assert.equal(r.status, 200);
    assert.equal((await r.json()).db, 'unknown');
  });

  describe('duas interfaces: o cookie ceme_ui escolhe a página', () => {
    // Marca visual de cada página: a cena animada só existe no assistente, o
    // hero só no simulador completo.
    const MARCA = { assistente: 'class="scene"', completo: 'class="hero"' };
    const abrir = async (caminho, headers = {}, opts = {}) => {
      const r = await fetch(`${BASE}${caminho}`, { headers, ...opts });
      return { status: r.status, html: await r.text(), cookie: r.headers.get('set-cookie') || '', r };
    };

    it('sem cookie, / serve o assistente e não grava nada (primeira visita)', async () => {
      const { status, html, cookie } = await abrir('/');
      assert.equal(status, 200);
      assert.ok(html.includes(MARCA.assistente), 'a primeira visita devia ver o assistente');
      assert.ok(!html.includes(MARCA.completo), 'a página do simulador não pode vir junto');
      assert.equal(cookie, '', '/ não pode escrever o cookie: a primeira visita é sempre o assistente');
    });

    it('cookie ceme_ui=completo faz / servir o simulador', async () => {
      const { status, html, cookie } = await abrir('/', { cookie: 'ceme_ui=completo' });
      assert.equal(status, 200);
      assert.ok(html.includes(MARCA.completo), 'com o cookie devia vir o simulador completo');
      assert.equal(cookie, '', '/ só lê o cookie, não o reescreve');
    });

    it('cookie estragado cai no assistente em vez de rebentar', async () => {
      for (const c of ['ceme_ui=%%%', 'ceme_ui=;', 'outro=1', 'CEEME_UI=completo']) {
        const { status, html } = await abrir('/', { cookie: c });
        assert.equal(status, 200, c);
        assert.ok(html.includes(MARCA.assistente), `cookie "${c}" devia cair no assistente`);
      }
    });

    it('/assistente serve a página leve e grava a escolha (1 ano, SameSite)', async () => {
      const { status, html, cookie } = await abrir('/assistente');
      assert.equal(status, 200);
      assert.ok(html.includes(MARCA.assistente));
      assert.match(cookie, /^ceme_ui=assistente;/);
      assert.match(cookie, /Path=\//);
      assert.match(cookie, /Max-Age=31536000/);
      assert.match(cookie, /SameSite=Lax/);
    });

    it('/simulador serve o simulador completo e grava a escolha', async () => {
      const { status, html, cookie } = await abrir('/simulador');
      assert.equal(status, 200);
      assert.ok(html.includes(MARCA.completo));
      assert.match(cookie, /^ceme_ui=completo;/);
    });

    it('/index.html continua a funcionar e segue o cookie', async () => {
      assert.ok((await abrir('/index.html')).html.includes(MARCA.assistente));
      assert.ok((await abrir('/index.html', { cookie: 'ceme_ui=completo' })).html.includes(MARCA.completo));
    });

    it('HEAD nas duas rotas: 200 com o mesmo set-cookie, corpo vazio', async () => {
      const r = await fetch(`${BASE}/simulador`, { method: 'HEAD' });
      assert.equal(r.status, 200);
      assert.match(r.headers.get('set-cookie') || '', /ceme_ui=completo/);
      assert.equal(await r.text(), '');
    });

    it('/strings.js é servido como JS e sempre revalidado', async () => {
      const r = await fetch(`${BASE}/strings.js`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /text\/javascript/);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      const js = await r.text();
      assert.match(js, /CEME_I18N/);
      assert.match(js, /CEME_STR/);
    });

    it('a língua negociada é injectada nas duas páginas', async () => {
      for (const caminho of ['/assistente', '/simulador']) {
        const { html, r } = await abrir(caminho, { 'accept-language': 'en-GB,en;q=0.9' });
        assert.ok(html.includes('<html lang="en">'), `${caminho}: <html lang> não negociado`);
        assert.ok(html.includes('window.__LANG__="en"'), `${caminho}: __LANG__ não injectado`);
        assert.match(r.headers.get('vary') || '', /Cookie/, `${caminho}: resposta depende do cookie, tem de ir no Vary`);
      }
      const pt = await abrir('/assistente', { 'accept-language': 'pt-PT' });
      assert.ok(pt.html.includes('<html lang="pt-PT">'));
      assert.ok(pt.html.includes('window.__LANG__="pt"'));
    });
  });

  // Sobre e Contactos: páginas estáticas do site, sem cookie (a escolha do
  // cookie é só da interface) e com a mesma negociação de língua.
  describe('páginas institucionais: Sobre e Contactos', () => {
    const abrir = async (caminho, headers = {}) => {
      const r = await fetch(`${BASE}${caminho}`, { headers });
      return { status: r.status, html: await r.text(), cookie: r.headers.get('set-cookie') || '', r };
    };

    // A página do grupo: as mascotes (e o logótipo do Panoramax) vêm do próprio site, o comparador
    // diz "Estás aqui" em vez do botão do site, e o AmpereArchive (sem página)
    // só tem o GitHub, com cadeado.
    it('/grupo e /group: os sites do grupo, com as mascotes locais', async () => {
      const kit = JSON.parse(readFileSync(new URL('../../brand/group.json', import.meta.url), 'utf8'));
      for (const [caminho, lingua, aqui] of [['/grupo', 'pt', 'Estás aqui'], ['/group', 'en', 'You are here']]) {
        const { status, html: pagina } = await abrir(caminho, { 'accept-language': lingua });
        assert.equal(status, 200, caminho);
        assert.ok(pagina.includes(`<link rel="canonical" href="https://ceme.ocarroeletrico.com${caminho}">`), caminho);
        // O que vem já escrito no HTML (prerender), sem o script da página.
        const html = pagina.replace(/<script[\s\S]*?<\/script>/g, '');
        const imgs = [...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map(m => m[1]).filter(u => u.startsWith('/grupo/'));
        // A ordem dos balões é a do kit (o primeiro <img> é a mascote do topo).
        assert.deepEqual(imgs.slice(1), kit.sites.map(s => `/grupo/${s.id}.svg`));
        for (const s of kit.sites) assert.ok(html.includes(s.mascot.alt[lingua].replace(/"/g, '&quot;')), `${caminho}: falta o texto de ${s.id}`);
        assert.ok(html.includes(aqui), `${caminho} sem "${aqui}"`);
        assert.equal((html.match(/class="here"/g) || []).length, 1, 'só o comparador diz "Estás aqui"');
        assert.doesNotMatch(html, /href="https:\/\/ceme\.ocarroeletrico\.com\/"/, 'o comparador não se liga a si próprio');
        assert.match(html, /href="https:\/\/ocarroeletrico\.com\/"/);
        assert.match(html, /href="https:\/\/github\.com\/CarregaErvilhas\/AmpereArchive"/);
        assert.doesNotMatch(html, /href="https:\/\/ohm-age\./, 'o AmpereArchive não tem página');
        assert.doesNotMatch(html, /<img\b[^>]*\bsrc="(https?:)?\/\//, 'imagens de outro domínio');
      }
      for (const { id } of kit.sites) {
        const r = await fetch(`${BASE}/grupo/${id}.svg`);
        assert.equal(r.status, 200, id);
        assert.match(r.headers.get('content-type'), /^image\/svg\+xml/);
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      }
      assert.match((await abrir('/sobre')).html, /href="\/grupo"/, 'o rodapé liga ao /grupo');
    });

    it('a fonte Nunito é servida pelo próprio site e todas as páginas a pré-carregam', async () => {
      const r = await fetch(`${BASE}/fonts/nunito-latin.woff2`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'font/woff2');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2');
      const licenca = await fetch(`${BASE}/fonts/OFL-Nunito.txt`);
      assert.equal(licenca.status, 200);
      assert.match(await licenca.text(), /SIL OPEN FONT LICENSE/);
      for (const caminho of ['/', '/simulador', '/sobre', '/contactos', '/privacidade', '/condicoes', '/grupo', '/api', '/omie', '/tabela']) {
        const { html } = await abrir(caminho);
        assert.match(html, /<link rel="preload" href="\/fonts\/nunito-latin\.woff2" as="font" type="font\/woff2" crossorigin>/, caminho);
      }
    });

    it('/sobre e /about servem a mesma página, a segunda em inglês', async () => {
      for (const [caminho, titulo] of [['/sobre', 'Sobre o Comparador CEME'], ['/about', 'About the EV Tariff Comparison']]) {
        const { status, html, cookie } = await abrir(caminho);
        assert.equal(status, 200, caminho);
        // O texto vem do dicionário em runtime; no HTML servido verifica-se o
        // <title> e o namespace pedido.
        assert.ok(html.includes(`<title>${titulo}</title>`), `${caminho}: título em falta`);
        assert.ok(html.includes("CEME_STR('about')"), `${caminho}: não pede o namespace certo`);
        assert.equal(cookie, '', `${caminho}: não deve gravar cookie`);
      }
    });

    it('/contactos e /contact servem a mesma página, a segunda em inglês', async () => {
      for (const [caminho, titulo] of [['/contactos', 'Contactos — Comparador CEME'], ['/contact', 'Contact — EV Tariff Comparison']]) {
        const { status, html, cookie } = await abrir(caminho);
        assert.equal(status, 200, caminho);
        assert.ok(html.includes(`<title>${titulo}</title>`), `${caminho}: título em falta`);
        assert.ok(html.includes("CEME_STR('contact')"), `${caminho}: não pede o namespace certo`);
        assert.equal(cookie, '', `${caminho}: não deve gravar cookie`);
      }
    });

    it('/privacidade e /privacy servem a mesma página, a segunda em inglês', async () => {
      for (const [caminho, titulo] of [['/privacidade', 'Privacidade — Comparador CEME'], ['/privacy', 'Privacy — EV Tariff Comparison']]) {
        const { status, html, cookie } = await abrir(caminho);
        assert.equal(status, 200, caminho);
        assert.ok(html.includes(`<title>${titulo}</title>`), `${caminho}: título em falta`);
        assert.ok(html.includes("CEME_STR('privacy')"), `${caminho}: não pede o namespace certo`);
        assert.equal(cookie, '', `${caminho}: não deve gravar cookie`);
      }
    });

    it('/condicoes e /terms servem a mesma página, a segunda em inglês', async () => {
      for (const [caminho, titulo] of [['/condicoes', 'Condições de utilização — Comparador CEME'], ['/terms', 'Terms of service — EV Tariff Comparison']]) {
        const { status, html, cookie } = await abrir(caminho);
        assert.equal(status, 200, caminho);
        assert.ok(html.includes(`<title>${titulo}</title>`), `${caminho}: título em falta`);
        assert.ok(html.includes("CEME_STR('terms')"), `${caminho}: não pede o namespace certo`);
        assert.equal(cookie, '', `${caminho}: não deve gravar cookie`);
      }
    });

    it('/api serve o guia de integração da API sem autenticação', async () => {
      const { status, html, cookie, r } = await abrir('/api');
      assert.equal(status, 200);
      assert.ok(html.includes('<title>API Guide — CEME</title>'));
      assert.ok(html.includes('/v1/simulate'));
      assert.ok(html.includes('AI agents'));
      assert.match(r.headers.get('content-type') || '', /text\/html/);
      assert.equal(cookie, '');
    });

    it('a língua negociada é injectada também nestas páginas', async () => {
      // Todas as páginas que têm PT e EN — o /tabela escapava (marcador com
      // espaços) e ninguém deu por isso porque não estava nesta lista.
      for (const caminho of ['/sobre', '/contactos', '/tabela', '/omie', '/assistente', '/simulador']) {
        const { html, r } = await abrir(caminho, { 'accept-language': 'en-GB,en;q=0.9' });
        assert.ok(html.includes('<html lang="en">'), `${caminho}: <html lang> não negociado`);
        assert.ok(html.includes('window.__LANG__="en"'), `${caminho}: __LANG__ não injectado`);
        assert.match(r.headers.get('vary') || '', /Accept-Language/, `${caminho}: falta o Vary`);
      }
    });

    it('/pages.css é servido como CSS e sempre revalidado', async () => {
      const r = await fetch(`${BASE}/pages.css`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /text\/css/);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    });

    it('JS/CSS estáticos: com o ETag certo, 304 sem corpo', async () => {
      const r = await fetch(`${BASE}/pages.css`);
      const etag = r.headers.get('etag');
      assert.match(etag || '', /^"[A-Za-z0-9_-]+"$/);
      await r.arrayBuffer();
      const again = await fetch(`${BASE}/pages.css`, { headers: { 'if-none-match': `W/${etag}` } });
      assert.equal(again.status, 304);
      assert.equal(again.headers.get('etag'), etag);
      assert.equal(await again.text(), '');
      const other = await fetch(`${BASE}/pages.css`, { headers: { 'if-none-match': '"outro"' } });
      assert.equal(other.status, 200);
      await other.arrayBuffer();
      const any = await fetch(`${BASE}/pages.css`, { headers: { 'if-none-match': '*' } });
      assert.equal(any.status, 304);
    });
  });

  // A página das estatísticas OMIE. Vive em /omie no site principal e é o
  // que aparece na raiz do domínio próprio (omie.cocofree.dev) — o servidor
  // decide pelo Host, não pelo path.
  describe('página OMIE', () => {
    const abrir = async (caminho, headers = {}) => {
      const r = await fetch(`${BASE}${caminho}`, { headers });
      return { status: r.status, html: await r.text(), r };
    };
    // O `fetch` não deixa mandar o cabeçalho Host (é forbidden na spec), e o
    // roteamento por domínio é precisamente sobre o Host — aqui vai-se pelo
    // node:http, que manda o que se lhe disser.
    const abrirComHost = (caminho, host) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, path: caminho, method: 'GET', headers: { host } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, html: body, headers: res.headers }));
      });
      req.on('error', reject);
      req.end();
    });

    it('/omie serve a página das estatísticas', async () => {
      const { status, html } = await abrir('/omie');
      assert.equal(status, 200);
      assert.ok(html.includes('<title>Estatísticas OMIE</title>'), 'título em falta');
      assert.ok(html.includes("CEME_STR('omie')"), 'não pede o namespace certo');
    });

    it('no domínio próprio, a raiz é a página OMIE, fora dos motores de busca', async () => {
      const { status, html, headers } = await abrirComHost('/', 'omie.cocofree.dev');
      assert.equal(status, 200);
      assert.equal(headers['x-robots-tag'], 'noindex');
      assert.equal((await abrirComHost('/sitemap.xml', 'omie.cocofree.dev')).status, 404);
      assert.doesNotMatch((await abrirComHost('/robots.txt', 'omie.cocofree.dev')).html, /Sitemap|Disallow/);
      assert.ok(html.includes("CEME_STR('omie')"), 'a raiz do domínio próprio não é a página OMIE');
      // O par inglês de `/` é o assistente, que não é a tradução desta página.
      assert.doesNotMatch(html, /hreflang/);
    });

    it('no domínio próprio, o resto do site continua a funcionar', async () => {
      const { status, html } = await abrirComHost('/simulador', 'omie.cocofree.dev');
      assert.equal(status, 200);
      assert.ok(html.includes("CEME_STR('simulador')"), '/simulador devia servir o simulador');
    });

    it('a raiz do site principal continua a ser o assistente', async () => {
      const { status, html } = await abrirComHost('/', 'ceme.ocarroeletrico.com');
      assert.equal(status, 200);
      assert.ok(!html.includes("CEME_STR('omie')"), 'o site principal não deve servir a página OMIE');
    });

    it('/v1/omie/stats exige auth', async () => {
      assert.equal((await fetch(`${BASE}/v1/omie/stats`)).status, 401);
    });
  });

  // Tabela: subpágina sem links no site — só quem sabe a rota a abre.
  describe('página tabela (subpágina sem links)', () => {
    const abrir = async (caminho, headers = {}) => {
      const r = await fetch(`${BASE}${caminho}`, { headers });
      return { status: r.status, html: await r.text() };
    };

    it('/tabela serve a página da tabela', async () => {
      const { status, html } = await abrir('/tabela');
      assert.equal(status, 200);
      assert.ok(html.includes('<title>Tabela — Comparador CEME</title>'), 'título em falta');
      assert.ok(html.includes("CEME_STR('tabela')"), 'não pede o namespace certo');
    });

    it('o HTML da página não aponta para /tabela (subpágina sem links)', async () => {
      const html = (await fetch(`${BASE}/tabela`).then(r => r.text()));
      assert.ok(!/href=["'][^"']*\/tabela/.test(html), 'não devia haver nenhum link para /tabela');
    });

    it('/robots.txt é público e não anuncia a /tabela', async () => {
      const { status, html } = await abrir('/robots.txt');
      assert.equal(status, 200);
      assert.match(html, /User-agent: \*/);
      assert.doesNotMatch(html, /tabela/);
    });

    it('/robots.txt deixa os motores de busca chamar a API (o /simulador precisa dela), que diz noindex', async () => {
      assert.doesNotMatch((await abrir('/robots.txt')).html, /Disallow/);
      for (const [p, status] of [['/v1/cemes', 401], ['/v1/session', 405]]) {
        const r = await fetch(`${BASE}${p}`);
        assert.equal(r.status, status, p);
        assert.equal(r.headers.get('x-robots-tag'), 'noindex', p);
      }
    });

    it('/robots.txt aponta para o sitemap e /sitemap.xml lista as páginas', async () => {
      assert.match((await abrir('/robots.txt')).html, /^Sitemap: https?:\/\/[^/]+\/sitemap\.xml$/m);
      const r = await fetch(`${BASE}/sitemap.xml`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /xml/);
      const xml = await r.text();
      assert.match(xml, /<loc>https?:\/\/[^<]+\/sobre<\/loc>/);
      assert.match(xml, /<loc>https?:\/\/[^<]+\/privacidade<\/loc>/);
      assert.match(xml, /<loc>https?:\/\/[^<]+\/condicoes<\/loc>/);
      assert.match(xml, /<loc>https?:\/\/[^<]+\/grupo<\/loc>/);
      assert.doesNotMatch(xml, /tabela|omie|assist/);
    });

    it('as páginas em inglês têm endereço próprio, seja qual for a língua do browser', async () => {
      const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
      const site = 'https://ceme.ocarroeletrico.com';
      const alternates = h => [...h.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g)].map(m => m.slice(1).join(' '));
      for (const [pt, en] of [['/', '/en'], ['/simulador', '/simulator'], ['/sobre', '/about'], ['/contactos', '/contact'], ['/privacidade', '/privacy'], ['/condicoes', '/terms'], ['/grupo', '/group']]) {
        const ptHtml = (await abrir(pt)).html;
        const { html } = await abrir(en, { 'accept-language': 'pt-PT' });
        assert.match(html, /<html lang="en">/, en);
        assert.ok(html.includes(`window.__LANG__="en";window.__PT__="${pt}"`), en);
        assert.ok(html.includes(`<link rel="canonical" href="${site}${en}">`), `${en}: canónico`);
        assert.ok(ptHtml.includes(`<link rel="canonical" href="${site}${pt}">`), `${pt}: canónico`);
        // O par tem de se apontar nos dois sentidos, ou é ignorado.
        const par = [`pt-PT ${site}${pt}`, `en ${site}${en}`, `x-default ${site}${pt}`];
        assert.deepEqual(alternates(html), par, en);
        assert.deepEqual(alternates(ptHtml), par, pt);
        for (const p of [pt, en]) assert.match(xml, new RegExp(`<loc>https?://[^/<]+${p}</loc>`), p);
        const meta = (h, k) => h.match(new RegExp(`<meta name="${k}" content="([^"]*)"`))[1];
        assert.notEqual(meta(html, 'description'), meta(ptHtml, 'description'), `${en}: descrição por traduzir`);
        // Os links internos ficam em inglês, também nos templates do script.
        assert.doesNotMatch(html, /<a\b[^>]*\shref="\/(assistente|simulador|sobre|contactos|privacidade|condicoes|grupo)?["?#]/, `${en}: link para a página portuguesa`);
      }
    });

    it('os textos em inglês de strings.js apontam para os endereços em inglês', () => {
      const w = {};
      new Function('window', readFileSync(new URL('../../frontend/strings.js', import.meta.url), 'utf8'))(w);
      const { regions, common, ...paginas } = w.CEME_I18N;
      const links = o => [...JSON.stringify(o).matchAll(/href=\\"(\/[a-z]*)/g)].map(m => m[1]);
      const pt = new Set([common, ...Object.values(paginas)].flatMap(p => links(p.pt)));
      const en = [common, ...Object.values(paginas)].flatMap(p => links(p.en));
      assert.ok(en.length > 0);
      assert.deepEqual(en.filter(l => pt.has(l) && l !== '/api'), []);
    });

    it('a língua no browser: o endereço, a bandeira guardada e o que o servidor negociou', () => {
      const js = readFileSync(new URL('../../frontend/strings.js', import.meta.url), 'utf8');
      const abre = ({ guardada = null, bloqueado = false, search = '', ...globais }) => {
        const w = { location: { search, hash: '#x', href: '' }, ...globais };
        const falha = () => { throw new Error('bloqueado'); };
        w.localStorage = bloqueado ? { getItem: falha, setItem: falha } : { getItem: () => guardada, setItem: (k, v) => { guardada = v; } };
        new Function('window', js)(w);
        return w;
      };
      assert.equal(abre({ __LANG__: 'en', __PT__: '/sobre', guardada: 'pt' }).CEME_LANG(), 'en');
      assert.equal(abre({ __LANG__: 'en', guardada: 'pt' }).CEME_LANG(), 'pt');
      assert.equal(abre({ __LANG__: 'en' }).CEME_LANG(), 'en');
      const w = abre({ __LANG__: 'en', __PT__: '/sobre', search: '?cap=60' });
      assert.equal(w.CEME_PICK_LANG('pt'), true);
      assert.equal(w.location.href, '/sobre?cap=60#x');
      const b = abre({ __LANG__: 'en', __PT__: '/sobre', bloqueado: true });
      // Sem onde guardar, fica-se na página e redesenha-se: nada se perde.
      assert.equal(b.CEME_PICK_LANG('pt'), false);
      assert.equal(b.location.href, '');
      // Numa página de língua negociada não há para onde ir: redesenha-se.
      assert.equal(abre({ __LANG__: 'pt' }).CEME_PICK_LANG('en'), false);
    });

    it('/assistant grava a escolha como /assistente e tem /en como canónico', async () => {
      const cookie = async p => (await fetch(`${BASE}${p}`)).headers.get('set-cookie') || '';
      const { html } = await abrir('/assistant');
      assert.match(html, /<html lang="en">/);
      assert.ok(html.includes('<link rel="canonical" href="https://ceme.ocarroeletrico.com/en">'));
      assert.ok(html.includes('window.__PT__="/assistente"'));
      assert.match(await cookie('/assistant'), /ceme_ui=assistente/);
      assert.match(await cookie('/simulator'), /ceme_ui=completo/);
      assert.equal(await cookie('/en'), '');
    });

    it('/omie leva X-Robots-Tag noindex e fica fora do IndexNow', async () => {
      const { indexNowSites } = await import('../src/http/pages.js');
      for (const p of ['/omie', '/omie.html']) assert.equal((await fetch(`${BASE}${p}`)).headers.get('x-robots-tag'), 'noindex', p);
      assert.equal((await fetch(`${BASE}/`)).headers.get('x-robots-tag'), null);
      assert.doesNotMatch(JSON.stringify(indexNowSites()), /omie/);
      // Um Disallow impedia os motores de busca de ver o noindex.
      assert.doesNotMatch((await abrir('/robots.txt')).html, /omie/);
    });

    it('/<chave>.txt do IndexNow devolve a chave, e o aviso leva os URLs do sitemap', async () => {
      const { INDEXNOW_KEY, indexNowSubmit } = await import('../src/http/indexnow.js');
      const { indexNowSites } = await import('../src/http/pages.js');
      const { status, html } = await abrir(`/${INDEXNOW_KEY}.txt`);
      assert.equal(status, 200);
      assert.equal(html, INDEXNOW_KEY);
      const pedidos = [];
      const fetchImpl = async (url, opts) => { pedidos.push(JSON.parse(opts.body)); return { status: 202 }; };
      await indexNowSubmit(indexNowSites(), { fetchImpl, log: { log() {}, warn() {} } });
      assert.equal(pedidos.length, 1);
      assert.ok(pedidos[0].urlList.some(u => u.endsWith('/grupo')));
      for (const p of pedidos) {
        assert.equal(p.keyLocation, `https://${p.host}/${INDEXNOW_KEY}.txt`);
        assert.ok(p.urlList.every(u => new URL(u).host === p.host));
      }
    });

    it('/llms.txt é público, em Markdown, e aponta para a API e as páginas', async () => {
      const r = await fetch(`${BASE}/llms.txt`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /text\/plain/);
      const txt = await r.text();
      assert.match(txt, /^# CEME v2$/m);
      assert.match(txt, /\]\(https?:\/\/[^)]+\/api\)/);
      assert.match(txt, /\]\(https?:\/\/[^)]+\/simulador\)/);
      assert.doesNotMatch(txt, /tabela/);
    });

    it('um browser que abre um endereço desconhecido vê uma página 404, os outros um 404 em JSON; em /v1/ continua a ser 401', async () => {
      const r = await fetch(`${BASE}/nao-existe`, { headers: { accept: 'text/html,application/xhtml+xml' } });
      assert.equal(r.status, 404);
      assert.match(r.headers.get('content-type'), /text\/html/);
      assert.match(r.headers.get('x-robots-tag'), /noindex/);
      assert.match(await r.text(), /não existe/);
      for (const method of ['GET', 'POST']) {
        const outro = await fetch(`${BASE}/nao-existe`, { method });
        assert.equal(outro.status, 404, method);
        assert.equal((await outro.json()).error.code, 'not_found', method);
      }
      assert.equal((await fetch(`${BASE}/v1/nada`, { headers: { accept: 'text/html' } })).status, 401);
    });

    it('as páginas carregam a acessibilidade partilhada (a11y.js/.css) e servem os ficheiros', async () => {
      for (const c of ['/', '/simulador', '/sobre', '/contactos', '/privacidade', '/condicoes', '/grupo', '/api', '/omie']) {
        const { html } = await abrir(c);
        assert.match(html, /href="\/a11y\.css"/, c);
        assert.match(html, /src="\/a11y\.js"/, c);
      }
      for (const f of ['/a11y.js', '/a11y.css', '/license-bar.js', '/license-bar.css', '/icon-64.png', '/icon-96.png']) assert.equal((await fetch(`${BASE}${f}`)).status, 200, f);
      for (const c of ['/', '/simulador', '/sobre', '/contactos', '/api', '/omie']) {
        const { html } = await abrir(c);
        assert.match(html, /href="\/license-bar\.css"/, c);
        assert.match(html, /src="\/license-bar\.js"/, c);
      }
    });

    it('as páginas chegam com o texto lá dentro, para quem não corre JavaScript', async () => {
      const semScripts = h => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');
      for (const [caminho, frase] of [['/', 'Qual tarifário'], ['/simulador', 'Quanto custa'], ['/sobre', 'Porque é que isto existe'], ['/contactos', 'Fala connosco'], ['/privacidade', 'Quem é responsável'], ['/condicoes', 'Serviço alojado e uso gratuito'], ['/grupo', 'Eu só faço contas']]) {
        const { html } = await abrir(caminho);
        assert.ok(semScripts(html).includes(frase), `${caminho} sem "${frase}" no HTML`);
      }
      const en = (await abrir('/sobre', { 'accept-language': 'en' })).html;
      assert.match(en, /<title>About the EV Tariff Comparison<\/title>/);
      assert.ok(semScripts(en).includes('Why this exists'));
    });

    it('etiquetas para os motores de busca: canónico, og:image, JSON-LD, links para os outros projetos', async () => {
      const { html } = await abrir('/sobre');
      assert.match(html, /<link rel="canonical" href="https:\/\/ceme\.ocarroeletrico\.com\/sobre">/);
      assert.match(html, /property="og:image" content="https:\/\/ceme\.ocarroeletrico\.com\/og\.png\?v=[0-9a-f]{10}"/);
      assert.match(html, /name="twitter:image" content="https:\/\/ceme\.ocarroeletrico\.com\/og\.png\?v=[0-9a-f]{10}"/);
      assert.match(html, /name="twitter:title" content="[^"]+"/);
      assert.match(html, /name="twitter:description" content="[^"]+"/);
      assert.match(html, /name="twitter:card" content="summary_large_image"/);
      assert.match(html, /href="https:\/\/ohmigo\.ocarroeletrico\.com\/"/);
      assert.match(html, /href="https:\/\/postos\.ocarroeletrico\.com\/"/);
      const raiz = (await abrir('/')).html;
      assert.match(raiz, /<link rel="canonical" href="https:\/\/ceme\.ocarroeletrico\.com\/">/);
      assert.equal(JSON.parse(raiz.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1])['@type'], 'WebApplication');
      assert.equal((await fetch(`${BASE}/og.png`)).headers.get('content-type'), 'image/png');
      assert.equal((await fetch(`${BASE}/og.png?v=1`)).headers.get('content-type'), 'image/png');
    });

    it('/tabela leva X-Robots-Tag noindex', async () => {
      const r = await fetch(`${BASE}/tabela`);
      assert.match(r.headers.get('x-robots-tag') || '', /noindex/);
    });

    it('/v1/tabela exige auth', async () => {
      assert.equal((await fetch(`${BASE}/v1/tabela`)).status, 401);
    });

    it('/v1/tabela com sessão devolve todos os tarifários em vigor', async () => {
      const r = await fetch(`${BASE}/v1/tabela`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.ok(j.data.length >= 100, `devolve tarifários (${j.data?.length})`);
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(j.at || ''), `data de validade (${j.at})`);
      const bi = j.data.find(x => x.kind === 'FIXED' && x.schedule === 'BI_HORARIA');
      assert.ok(bi.prices.FORA_VAZIO > 0 && bi.prices.VAZIO > 0, 'preços por período em falta');
      assert.equal(j.data.find(x => x.id === 'atlante-bt-myatlanteac').legacy_id, 92, 'a /tabela mostra o número da folha');
    });

    it('/v1/tabela: campanha com datas, futuro marcado, acabado fora', async () => {
      // Três tarifários de teste: uma campanha em curso, um que só começa em
      // 2099 e um que acabou em 2020. Saem no fim, para não mexer no ranking.
      const db = new DatabaseSync(path.join(dir, `ceme-${PORT}.db`));
      const add = (id, from, to, campaign) => {
        db.prepare(`INSERT INTO tariff (id, ceme_id, name, kind, voltage, schedule, cycle, new_customers)
          VALUES (?, 'acp', ?, 'FIXED', 'BT', 'SIMPLES', 'SIMPLES', 1)`).run(id, id);
        const { lastInsertRowid: vid } = db.prepare(`INSERT INTO tariff_version (tariff_id, valid_from, valid_to, campaign, status)
          VALUES (?, ?, ?, ?, 'ACTIVE')`).run(id, from, to, campaign);
        db.prepare(`INSERT INTO price_component (tariff_version_id, period, energy_eur_kwh, activation_eur, support_eur, iec_eur_kwh)
          VALUES (?, 'UNICO', 0.2, 0.1, 0, 0.001)`).run(vid);
      };
      add('teste-campanha', '2020-01-01', '2099-01-02', 1);
      add('teste-futuro', '2099-01-01', null, 0);
      add('teste-acabado', '2020-01-01', '2020-02-01', 1);
      try {
        const j = await (await fetch(`${BASE}/v1/tabela`, { headers: { Authorization: `Bearer ${token}` } })).json();
        const by = (id) => j.data.find(x => x.id === id);
        assert.deepEqual([by('teste-campanha').upcoming, by('teste-campanha').validFrom, by('teste-campanha').validUntil, by('teste-campanha').newCustomers],
          [false, '2020-01-01', '2099-01-01', true]);
        assert.deepEqual([by('teste-futuro').upcoming, by('teste-futuro').validFrom, by('teste-futuro').validUntil, by('teste-futuro').prices.UNICO],
          [true, '2099-01-01', null, 0.2]);
        assert.equal(by('teste-acabado'), undefined, 'o que acabou não aparece');
        const normal = by('atlante-bt-myatlanteac');
        assert.deepEqual([normal.upcoming, normal.validFrom, normal.validUntil, normal.newCustomers], [false, null, null, false]);
      } finally {
        for (const id of ['teste-campanha', 'teste-futuro', 'teste-acabado']) {
          db.prepare('DELETE FROM price_component WHERE tariff_version_id IN (SELECT id FROM tariff_version WHERE tariff_id = ?)').run(id);
          db.prepare('DELETE FROM tariff_version WHERE tariff_id = ?').run(id);
          db.prepare('DELETE FROM tariff WHERE id = ?').run(id);
        }
        db.close();
      }
    });
  });

  it('/v1/tariffs devolve o legacy_id e filtra por ele', async () => {
    const auth = { headers: { Authorization: `Bearer ${token}` } };
    const all = await (await fetch(`${BASE}/v1/tariffs`, auth)).json();
    assert.equal(all.data.find(t => t.id === 'atlante-bt-myatlanteac').legacy_id, 92);
    const j = await (await fetch(`${BASE}/v1/tariffs?legacy_id=121`, auth)).json();
    assert.deepEqual(j.data.map(t => t.voltage).sort(), ['BT', 'MT'], 'uma linha BT/MT da folha dá dois');
    assert.ok(j.data.every(t => t.legacy_id === 121));
    const none = await (await fetch(`${BASE}/v1/tariffs?legacy_id=9999`, auth)).json();
    assert.deepEqual(none.data, []);
    assert.equal((await fetch(`${BASE}/v1/tariffs?legacy_id=abc`, auth)).status, 400);
  });

  it('ceme_contact não sai na API e /v1/cemes só tem as colunas públicas', async () => {
    const MARK = 'marcador-contacto-xyz@exemplo.pt';
    const db = new DatabaseSync(path.join(dir, `ceme-${PORT}.db`));
    db.prepare(`INSERT INTO ceme_contact (ceme_id, name, email, phone, whatsapp, notes)
      VALUES ('acp', $s, $s, $s, $s, $s)`).run({ s: MARK });
    db.close();
    const auth = { Authorization: `Bearer ${token}` }; // o do 1.º teste: mais sessões batem no rate limit
    const r = await fetch(`${BASE}/v1/cemes`, { headers: auth });
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.ok(!body.includes(MARK), 'ceme_contact apareceu em /v1/cemes');
    const allowed = new Set(['id', 'name', 'brand_color', 'website', 'email', 'phone', 'whatsapp']);
    for (const c of JSON.parse(body).data) {
      for (const k of Object.keys(c)) assert.ok(allowed.has(k), `coluna não pública em /v1/cemes: ${k}`);
    }
    for (const p of ['/v1/tariffs']) {
      const t = await fetch(`${BASE}${p}`, { headers: auth });
      assert.ok(!(await t.text()).includes(MARK), `ceme_contact apareceu em ${p}`);
    }
  });

  it('401 sem auth', async () => {
    const r = await fetch(`${BASE}/v1/cemes`);
    assert.equal(r.status, 401);
    assert.match((await r.json()).error.message, /^falta Authorization/);
  });

  it('401 com credencial errada diz qual foi o problema, não que falta', async () => {
    const k = await fetch(`${BASE}/v1/cemes`, { headers: { 'X-API-Key': 'nao-existe-0123456789' } });
    assert.equal(k.status, 401);
    const e = (await k.json()).error;
    assert.equal(e.code, 'unauthorized');
    assert.equal(e.message, 'X-API-Key inválida, revogada ou expirada');
    const t = await fetch(`${BASE}/v1/cemes`, { headers: { Authorization: 'Bearer lixo' } });
    assert.equal(t.status, 401);
    assert.equal((await t.json()).error.message, 'token Bearer inválido');
  });

  it('405 com allow e nosniff (só depois da credencial)', async () => {
    // Sem credencial, um método errado numa rota que existe dá 401, como um
    // caminho que não existe: o 405 não revela que rotas há.
    const anon = await fetch(`${BASE}/v1/cemes`, { method: 'DELETE' });
    assert.equal(anon.status, 401);
    assert.equal(anon.headers.get('allow'), null);
    assert.equal((await fetch(`${BASE}/v1/session`, { method: 'GET' })).status, 405);
    const r = await fetch(`${BASE}/v1/cemes`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'GET');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  describe('/v1/simulate: validação de input hostil', () => {
    const post = (body, extra = {}) => fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

    it('JSON inválido → 400', async () => {
      assert.equal((await post('não sou json')).status, 400);
    });
    it('JSON não-objeto (array/null) → 400', async () => {
      assert.equal((await post([1, 2])).status, 400);
    });
    it('kwh negativo/não-numérico → 400', async () => {
      assert.match((await (await post({ kwh: -5 })).json()).error.code, /bad_kwh/);
      assert.equal((await post({ kwh: 'quarenta' })).status, 400);
      assert.equal((await post({ kwh: 1001 })).status, 400);
    });
    it('at inválido → 400', async () => {
      assert.equal((await post({ at: 'amanhã depois do almoço' })).status, 400);
    });
    it('omie negativo/string → 400', async () => {
      assert.equal((await post({ omie: -0.2 })).status, 400);
      assert.equal((await post({ omieVazio: 'caro' })).status, 400);
    });
    it('omie null → 400 (não vira 0 nem um preço barato)', async () => {
      const r = await post({ omie: null });
      assert.equal(r.status, 400);
      assert.equal((await r.json()).error.code, 'bad_omie');
      assert.equal((await post({ omieCycles: { DIARIO: { vazio: null, fora: 0.1 } } })).status, 400);
    });
    it('at fora de 2020..2035 → 400', async () => {
      assert.equal((await (await post({ at: '1999-06-01T12:00:00Z' })).json()).error.code, 'bad_at');
      assert.equal((await post({ at: '2099-06-01T12:00:00Z' })).status, 400);
    });
    it('corpo com caracteres de vários bytes: limite em bytes e texto inteiro', async () => {
      // 30 000 × "€" (3 bytes) = 90 KB, mas só 30 000 caracteres.
      assert.equal((await post(JSON.stringify({ kwh: 40, nota: '€'.repeat(30_000) }))).status, 413);
      assert.equal((await post(JSON.stringify({ kwh: 40, nota: '€'.repeat(10_000) }))).status, 200);
    });
    it('corpo > 64 KB → 413 com resposta (não socket reset)', async () => {
      const r = await post({ kwh: 40, lixo: 'x'.repeat(70 * 1024) });
      assert.equal(r.status, 413);
      assert.equal((await r.json()).error.code, 'payload_too_large');
    });
  });

  it('fim da janela: /v1/session limitado por IP (10/min) → 429 com Retry-After', async () => {
    // o primeiro teste consumiu 1; faltam 9 para o teto
    for (let i = 0; i < 9; i++) {
      const r = await fetch(`${BASE}/v1/session`, { method: 'POST' });
      assert.equal(r.status, 200);
    }
    const r = await fetch(`${BASE}/v1/session`, { method: 'POST' });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('x-ratelimit-limit'), '10');
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal((await r.json()).error.code, 'rate_limited');
  });

  it('a API autenticada continua a responder depois do teto do /v1/session (buckets separados)', async () => {
    const r = await fetch(`${BASE}/v1/health`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
  });

  it('campanha acabada: fica de fora sem ir para a quarentena', async () => {
    // Fecha o EZU BT como o seed fecha uma campanha (vê CAMPAIGN_END): o
    // seed não tem nenhuma acabada, por isso faz-se aqui na BD do servidor.
    const db = new DatabaseSync(path.join(dir, `ceme-${PORT}.db`));
    db.prepare(`UPDATE tariff_version SET valid_to='2026-09-30', campaign=1, status='EXPIRED'
      WHERE tariff_id='ezu-bt-tarifrioceme'`).run();
    db.close();
    const r = await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kwh: 40, at: '2026-10-28T19:30:00.000Z' }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.ok(!j.data.find(x => x.id === 'ezu-bt-tarifrioceme'), 'a campanha acabada não é cotada');
    assert.ok(j.data.find(x => x.id === 'ezu-mt-tarifrioceme'), 'o MT continua');
    assert.ok(!/quarentena: ezu-bt-tarifrioceme/.test(proc.stderrText), 'e não enche o log');
  });

  it('quarentena: um tarifário com componentes divergentes não derruba os outros', async () => {
    // corrompe UM período de UM tarifário na BD do servidor (a cena do bot:
    // activation 0,11 → 0,12 muda um período só do atlante MT)
    const db = new DatabaseSync(path.join(dir, `ceme-${PORT}.db`));
    // (em todas as versões, para apanhar a que está em vigor hoje)
    db.prepare(`UPDATE price_component SET activation_eur=0.99 WHERE tariff_version_id IN (
      SELECT id FROM tariff_version WHERE tariff_id='atlante-mt-myatlanteac') AND period='FORA_VAZIO'`).run();
    db.close();
    const r = await fetch(`${BASE}/v1/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kwh: 40 }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    // todos menos o myAtlanteMT em quarentena (e o EZU BT fechado acima)
    assert.ok(j.data.length >= 90 && j.data.length < 120, `ranking continua (${j.data.length})`);
    assert.ok(!j.data.find(x => x.id === 'atlante-mt-myatlanteac'), 'o corrompido sai do ranking');
  });
});

// Segunda instância: NODE_ENV=production SEM JWT_SECRET — a secret de dev não
// pode emitir bilhetes de sessão (503 no POST /v1/session).
describe('servidor: secret de dev não emite tokens em produção', () => {
  let proc;

  before(async () => {
    // JWT_SECRET deliberadamente ausente (o spread do pai não pode levar uma)
    const { JWT_SECRET, ...semSecret } = process.env;
    proc = spawnServer({ ...semSecret, NODE_ENV: 'production' }, PORT + 1);
    await waitUp(`http://127.0.0.1:${PORT + 1}/`);
  });
  after(() => { if (proc) proc.kill('SIGTERM'); });

  it('POST /v1/session → 503 no_secret', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT + 1}/v1/session`, { method: 'POST' });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'no_secret');
  });

  it('Bearer assinado com a secret de dev pública → 401 (não só o mint está fechado)', async () => {
    const forged = signJwt({ kind: 'WEB_SESSION', sid: 'x' }, 'dev-only-change-me');
    const r = await fetch(`http://127.0.0.1:${PORT + 1}/v1/health`, { headers: { Authorization: `Bearer ${forged}` } });
    assert.equal(r.status, 401);
  });
});

// A chave de API da env: tirar a env revoga-a (a BD persiste entre arranques,
// por isso a revogação tem de ser explícita).
describe('servidor: CEME_API_KEY — tirar a env revoga a chave', () => {
  const P = PORT + 2, URL_ = `http://127.0.0.1:${P}`;
  const KEY = 'test-key-0123456789abcdef';
  const stop = (p) => new Promise(r => { p.once('exit', r); p.kill('SIGTERM'); });
  const health = () => fetch(`${URL_}/v1/health`, { headers: { 'X-API-Key': KEY } }).then(r => r.status);

  it('com a env: 200; sem a env (mesma BD): 401; com a env outra vez: 200', async () => {
    const { CEME_API_KEY, ...base } = process.env;
    void CEME_API_KEY;
    let p = spawnServer({ ...base, CEME_API_KEY: KEY }, P);
    await waitUp(`${URL_}/`);
    assert.equal(await health(), 200, 'a chave da env autentica');
    await stop(p);

    p = spawnServer(base, P);
    await waitUp(`${URL_}/`);
    assert.equal(await health(), 401, 'sem a env, a chave antiga já não entra');
    await stop(p);

    p = spawnServer({ ...base, CEME_API_KEY: KEY }, P);
    await waitUp(`${URL_}/`);
    assert.equal(await health(), 200, 'voltar a pôr a env reativa-a');
    await stop(p);
  });
});

// CEME_API_KEY_RATE_LIMIT manda no limite da chave da env, nos dois sentidos:
// pô-la sobe (ou desce) o limite, tirá-la volta ao RATE_DEFAULT.
describe('servidor: CEME_API_KEY_RATE_LIMIT', () => {
  const P = PORT + 3, URL_ = `http://127.0.0.1:${P}`;
  const KEY = 'test-key-ratelimit-0123456789';
  const stop = (p) => new Promise(r => { p.once('exit', r); p.kill('SIGTERM'); });
  const limitOf = () => fetch(`${URL_}/v1/health`, { headers: { 'X-API-Key': KEY } })
    .then(r => ({ status: r.status, limit: r.headers.get('x-ratelimit-limit') }));

  it('com a env: o limite da chave é o da env; sem ela: volta ao de omissão', async () => {
    const { CEME_API_KEY, CEME_API_KEY_RATE_LIMIT, ...base } = process.env;
    void CEME_API_KEY; void CEME_API_KEY_RATE_LIMIT;
    let p = spawnServer({ ...base, CEME_API_KEY: KEY, CEME_API_KEY_RATE_LIMIT: '2' }, P);
    await waitUp(`${URL_}/`);
    assert.deepEqual(await limitOf(), { status: 200, limit: '2' });
    assert.equal((await limitOf()).status, 200);
    assert.equal((await limitOf()).status, 429, 'o terceiro pedido no mesmo minuto passa o limite');
    await stop(p);

    p = spawnServer({ ...base, CEME_API_KEY: KEY }, P);
    await waitUp(`${URL_}/`);
    assert.deepEqual(await limitOf(), { status: 200, limit: '60' });
    await stop(p);
  });
});

// No comparador, indexado DIÁRIO (ynerluz) vs fixo SEMANAL (miio)
// não partilham fronteiras. Sábado 24/10/2026 (ainda hora de verão): o
// indexado passa a fora-de-vazio às 08:00, o fixo semanal só às 09:00.
// O teste de compare.test.js só cobre o motor; este apanha a rota (período
// de cada tarifário calculado no seu ciclo, e exposto nos dois campos).
describe('servidor: /v1/indexed/quarters com fixo de outro ciclo', () => {
  const PORT2 = PORT + 7;
  const B2 = `http://127.0.0.1:${PORT2}`;
  let proc2, token2;

  before(async () => {
    proc2 = spawnServer({ ...process.env, JWT_SECRET: 'test-secret-server-tests' }, PORT2);
    await waitUp(`${B2}/`);
    const db = new DatabaseSync(path.join(dir, `ceme-${PORT2}.db`));
    const t0 = Date.parse('2026-10-23T23:00:00Z'); // 00:00 de 24/10 em Lisboa (WEST)
    for (let i = 0; i < 96; i++) {
      db.prepare("INSERT OR REPLACE INTO omie_spot (ts_utc,day_lisbon,min_lisbon,price_pt_eur_mwh,source) VALUES (?,?,?,?,'omie')")
        .run(new Date(t0 + i * 900000).toISOString(), '2026-10-24', i * 15, 100 + i);
    }
    db.close();
    token2 = (await (await fetch(`${B2}/v1/session`, { method: 'POST' })).json()).token;
  });
  after(() => { if (proc2) proc2.kill('SIGTERM'); });

  it('cada tarifário no seu período: fixo semanal só passa a fora às 09:00 locais', async () => {
    const r = await fetch(`${B2}/v1/indexed/quarters?tariff=ynerluz-bt&region=CONT&tz=Europe/Lisbon&fixed=miio-bt-miiobihor&date=2026-10-24`,
      { headers: { Authorization: `Bearer ${token2}` } });
    assert.equal(r.status, 200);
    const j = await r.json();
    const at = (hhmm) => j.quarters.find(x => x.start === hhmm);
    assert.equal(at('08:00').period, 'FORA_VAZIO', 'ynerluz (diário) já em fora às 08:00');
    assert.equal(at('08:00').fixPeriod, 'VAZIO', 'miio (semanal, sábado) ainda em vazio às 08:00');
    assert.equal(at('08:00').fixed, 0.2666);
    assert.equal(at('09:00').fixPeriod, 'FORA_VAZIO');
    assert.equal(at('09:00').fixed, 0.3592);
    assert.equal(at('14:00').fixPeriod, 'VAZIO', 'o semanal volta a vazio às 14:00 (sábado, verão)');
    assert.equal(at('14:00').period, 'FORA_VAZIO', 'o diário só volta às 22:00');
  });

  it('caso inverso: indexado semanal (luzigas) vs fixo diário (miio): fronteiras às 14:00 e 20:00 vs 22:00', async () => {
    const r = await fetch(`${B2}/v1/indexed/quarters?tariff=luzigas-casa-bt&region=CONT&tz=Europe/Lisbon&fixed=miio-bt-miioonebi-2&date=2026-10-24`,
      { headers: { Authorization: `Bearer ${token2}` } });
    const j = await r.json();
    const at = (hhmm) => j.quarters.find(x => x.start === hhmm);
    assert.equal(at('15:00').period, 'VAZIO', 'luzigas (semanal, sábado de verão) em vazio 14:00-20:00');
    assert.equal(at('15:00').fixPeriod, 'FORA_VAZIO', 'miio diário em fora até às 22:00');
    assert.equal(at('20:00').period, 'FORA_VAZIO');
    assert.equal(at('20:00').fixPeriod, 'FORA_VAZIO');
    assert.equal(at('22:00').period, 'VAZIO');
    assert.equal(at('22:00').fixPeriod, 'VAZIO');
    assert.ok(at('15:00').price < at('20:00').price, 'o indexado sobe às 20:00 (TAR de fora)');
  });
});

// X-API-Key falhadas contam por IP: passado o limite, 429 sem ir à BD. O
// Bearer, a falta de credencial e uma chave que já passou não são bloqueados.
describe('servidor: limite de X-API-Key falhadas por IP', () => {
  const P = PORT + 11, URL_ = `http://127.0.0.1:${P}`;
  const KEY = 'test-key-authfail-0123456789';
  let p;
  const get = (pathname, ip, headers = {}) =>
    fetch(`${URL_}${pathname}`, { headers: { 'x-forwarded-for': ip, ...headers } });

  before(async () => {
    const { CEME_API_KEY, ...base } = process.env;
    void CEME_API_KEY;
    p = spawnServer({ ...base, JWT_SECRET: 'test-secret-authfail', CEME_API_KEY: KEY, CEME_TRUST_PROXY: '1' }, P);
    await waitUp(`${URL_}/`);
  });
  after(() => { if (p) p.kill('SIGTERM'); });

  it('20 chaves erradas dão 401; a 21.ª dá 429 com retry-after', async () => {
    const ip = '203.0.113.1';
    for (let i = 0; i < 20; i++) {
      const r = await get('/v1/nao-existe', ip, { 'X-API-Key': `errada-${i}` });
      assert.equal(r.status, 401, `pedido ${i + 1}: ainda dentro do limite`);
    }
    const r = await get('/v1/health', ip, { 'X-API-Key': 'errada-x' });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
  });

  it('do IP bloqueado: sem credencial num caminho desconhecido continua 401, não 404', async () => {
    const ip = '203.0.113.2';
    for (let i = 0; i < 21; i++) await get('/v1/health', ip, { 'X-API-Key': `errada-${i}` });
    assert.equal((await get('/v1/nao-existe', ip)).status, 401);
  });

  it('do IP bloqueado: Bearer passa', async () => {
    const ip = '203.0.113.3';
    const token = signJwt({ kind: 'WEB_SESSION', sid: 'x' }, 'test-secret-authfail', 60);
    for (let i = 0; i < 21; i++) await get('/v1/health', ip, { 'X-API-Key': `errada-${i}` });
    assert.equal((await get('/v1/health', ip, { Authorization: `Bearer ${token}` })).status, 200);
  });

  it('do IP bloqueado: uma chave que já passou na BD continua a entrar', async () => {
    const ip = '203.0.113.4';
    assert.equal((await get('/v1/health', '198.51.100.9', { 'X-API-Key': KEY })).status, 200);
    for (let i = 0; i < 21; i++) await get('/v1/health', ip, { 'X-API-Key': `errada-${i}` });
    assert.equal((await get('/v1/health', ip, { 'X-API-Key': 'errada-y' })).status, 429);
    assert.equal((await get('/v1/health', ip, { 'X-API-Key': KEY })).status, 200);
  });

  it('outro IP não é afetado', async () => {
    assert.equal((await get('/v1/health', '203.0.113.99', { 'X-API-Key': 'errada' })).status, 401);
  });
});
