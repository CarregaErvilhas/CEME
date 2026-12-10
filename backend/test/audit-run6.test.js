// Auditoria run6 (_OCE): CEME_CACHE_DIR sem seguir symlinks, um só aviso
// IndexNow por janela entre instâncias e uma só espera partilhada pela BD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, readFileSync, lstatSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'ceme-cache-'));
process.env.CEME_CACHE_DIR = dir;
const { fetchCachedFile } = await import('../src/omie/tf.js');
const { indexNowOnce, INDEXNOW_GAP_MS } = await import('../src/http/indexnow.js');
const { waitForData } = await import('../src/omie/pipeline.js');

test('cache OMIE: um symlink na pasta não é lido nem escrito através dele', async () => {
  const alvo = path.join(dir, 'alvo-de-outro.txt');
  writeFileSync(alvo, 'não me toques');
  symlinkSync(alvo, path.join(dir, 'tf.csv'));
  const corpo = 'x'.repeat(2000);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(corpo, { status: 200 });
  try {
    const r = await fetchCachedFile('tf.csv', 'https://exemplo.invalid/tf.csv', 3600_000);
    assert.equal(r.cached, false);   // o symlink não conta como cache
    assert.equal(r.text, corpo);
  } finally { globalThis.fetch = original; }
  assert.equal(readFileSync(alvo, 'utf8'), 'não me toques');
  assert.ok(lstatSync(path.join(dir, 'tf.csv')).isFile());   // o nome passou a ser um ficheiro nosso
  assert.ok(!readdirSync(dir).some(f => f.endsWith('.tmp')));
  assert.equal((await fetchCachedFile('tf.csv', 'https://exemplo.invalid/tf.csv', 3600_000)).cached, true);
});

test('IndexNow: um aviso por janela, partilhada pela BD', async () => {
  let sent = 0;
  const meta = new Map();
  const deps = {
    getMeta: async k => meta.get(k) ?? null,
    setMeta: async (k, v) => { meta.set(k, v); },
    fetchImpl: async () => { sent++; return { status: 202 }; },
    log: { log() {}, warn() {} },
  };
  let t = Date.parse("2026-12-10T00:00:00Z");
  const now = () => t;
  const sites = [{ origin: 'https://exemplo.invalid', urls: ['https://exemplo.invalid/'] }];
  assert.equal(await indexNowOnce(sites, { ...deps, now }), true);
  assert.equal(sent, 1);
  t += 60_000;   // um scale-out um minuto depois
  assert.equal(await indexNowOnce(sites, { ...deps, now }), false);
  assert.equal(sent, 1);
  t += INDEXNOW_GAP_MS;
  assert.equal(await indexNowOnce(sites, { ...deps, now }), true);
  assert.equal(sent, 2);
  // Sem BD não avisa (não sabe se outra instância já o fez).
  assert.equal(await indexNowOnce(sites, { ...deps, now, getMeta: async () => { throw new Error('sem BD'); } }), false);
  assert.equal(sent, 2);
});

test('waitForData: pedidos ao mesmo tempo partilham uma espera, com intervalo crescente', async () => {
  let checks = 0;
  const sleeps = [];
  const opts = { check: async () => ++checks >= 4, sleep: async ms => { sleeps.push(ms); } };
  const all = await Promise.all(Array.from({ length: 20 }, () => waitForData(90_000, opts)));
  assert.ok(all.every(Boolean));
  assert.equal(checks, 4);   // não 4 × 20
  assert.deepEqual(sleeps, [500, 1000, 2000, 4000]);
});

test('waitForData: cada pedido desiste no seu prazo e sai da espera partilhada', async () => {
  // Relógio simulado: o tempo só anda com `ate()`, que dispara pela ordem os
  // temporizadores e os `sleep` que vencem pelo caminho.
  let t = 0;
  let consultas = 0;
  const eventos = [];
  const agenda = (ms, fn) => { const x = { at: t + ms, fn, feito: false }; eventos.push(x); return x; };
  const ate = async alvo => {
    for (;;) {
      const prox = eventos.filter(x => !x.feito && x.at <= alvo).sort((p, q) => p.at - q.at)[0];
      if (!prox) break;
      t = prox.at; prox.feito = true; prox.fn();
      await new Promise(r => setImmediate(r));
    }
    t = alvo;
    await new Promise(r => setImmediate(r));
  };
  const opts = {
    sleep: ms => new Promise(r => agenda(ms, r)),
    check: async () => { consultas++; return t >= 95_000; },
    timer: (ms, fn) => { const x = agenda(ms, fn); return () => { x.feito = true; }; },
  };
  let fimA;
  const a = waitForData(90_000, opts);
  a.then(v => { fimA = v; });
  await ate(89_000);
  const b = waitForData(90_000, opts); // prazo do B: 179 s
  await ate(89_999);
  assert.equal(fimA, undefined); // o A ainda espera mesmo antes dos 90 s
  await ate(90_000);
  assert.equal(fimA, false);     // e desiste exactamente aos 90 s
  await ate(100_000);
  assert.equal(await b, true);   // o B continua: os dados chegam aos ~95 s

  // Sozinho, um pedido que desiste deixa de fazer a BD consultar.
  const c = waitForData(10_000, { ...opts, check: async () => { consultas++; return false; } });
  await ate(110_000);
  assert.equal(await c, false);
  const antes = consultas;
  await ate(200_000);
  assert.equal(consultas, antes);
});

test('cache OMIE: um FIFO na pasta não prende a leitura', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const fifo = path.join(dir, 'fifo.csv');
  try { execFileSync('mkfifo', [fifo]); } catch { t.skip('sem mkfifo'); return; }
  const corpo = 'y'.repeat(2000);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(corpo, { status: 200 });
  try {
    const r = await fetchCachedFile('fifo.csv', 'https://exemplo.invalid/fifo.csv', 3600_000);
    assert.equal(r.cached, false);
    assert.equal(r.text, corpo);
  } finally { globalThis.fetch = original; }
  assert.ok(lstatSync(fifo).isFile());
});
