// Garante que o arranque grava a TAR de db/tar.js para todas as regiões e
// que corrigir um valor no código corrige a BD (é um upsert, não um "insere
// se não existir").
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// A BD tem de ser escolhida ANTES de o db.js ser importado.
process.env.DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), 'ceme-tar-test-')), 'tar.db');
const { exec, run, get, query } = await import('../src/db.js');
const { TAR, syncTar } = await import('../src/db/tar.js');
const { REGIONS } = await import('../src/engine/regions.js');
const { tarFor, loadPricing, tarStatus, allTariffs } = await import('../src/tariffs.js');
await exec(readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));

describe('TAR no arranque', () => {
  it('grava uma linha por região, tensão e período', async () => {
    await syncTar({ run });
    const perEntry = Object.values(TAR[0].prices).reduce((n, byPeriod) => n + Object.keys(byPeriod).length, 0);
    const rows = await query('SELECT * FROM tar');
    assert.equal(rows.length, TAR.length * Object.keys(REGIONS).length * perEntry);
  });

  it('um valor errado na BD é corrigido no arranque seguinte', async () => {
    const { valid_from, prices } = TAR[0];
    await run(`UPDATE tar SET price_eur_kwh = 9 WHERE valid_from = $1 AND region = 'MAD' AND voltage = 'BT' AND period = 'VAZIO'`, [valid_from]);
    await syncTar({ run });
    const row = await get(`SELECT price_eur_kwh FROM tar WHERE valid_from = $1 AND region = 'MAD' AND voltage = 'BT' AND period = 'VAZIO'`, [valid_from]);
    assert.equal(row.price_eur_kwh, prices.BT.VAZIO);
  });

  it('a TAR de 2027 só entra a 1 de Janeiro, em todas as regiões e tensões', async () => {
    const [y26, y27] = ['2026-01-01', '2027-01-01'].map(d => TAR.find(e => e.valid_from === d).prices);
    for (const region of Object.keys(REGIONS)) {
      for (const voltage of ['BT', 'MT']) {
        for (const period of ['VAZIO', 'FORA_VAZIO']) {
          assert.equal(await tarFor(region, voltage, period, '2026-12-31'), y26[voltage][period]);
          assert.equal(await tarFor(region, voltage, period, '2027-01-01'), y27[voltage][period]);
        }
      }
    }
  });

  it('escolhe a TAR em vigor no dia; antes da primeira, usa a mais antiga', async () => {
    const { valid_from, prices } = TAR[0];
    await run(`INSERT INTO tar (valid_from, region, voltage, period, price_eur_kwh) VALUES ('2099-01-01', 'CONT', 'BT', 'VAZIO', 1)`);
    assert.equal(await tarFor('CONT', 'BT', 'VAZIO', '2098-12-31'), TAR.at(-1).prices.BT.VAZIO);
    assert.equal(await tarFor('CONT', 'BT', 'VAZIO', '2099-01-01'), 1);
    assert.equal(await tarFor('CONT', 'BT', 'VAZIO', '1999-01-01'), prices.BT.VAZIO, `antes de ${valid_from}`);
    const pricing = await loadPricing('CONT');
    assert.equal(pricing.tar('BT', 'VAZIO', '2099-06-01'), 1);
    assert.equal(pricing.tar('BT', 'UNICO', '2099-06-01'), null);
  });

  it('tarStatus: diz quais os preços vistos antes da TAR em vigor', () => {
    const starts = ['2026-01-01', '2027-01-01'];
    const st = (t, from, day) => Object.values(tarStatus(t, from, starts, day));
    const edp = { kind: 'FIXED', ceme_id: 'edp' };
    assert.deepEqual(st(edp, '2026-10-15', '2026-12-31'), [2026, 'CONFIRMED']);
    assert.deepEqual(st(edp, '2026-10-15', '2027-01-01'), [2027, 'PENDING']);
    assert.deepEqual(st(edp, '2027-01-08', '2027-01-09'), [2027, 'CONFIRMED']);
    assert.deepEqual(st(edp, '2027-01-08', '2026-12-31'), [2027, 'CONFIRMED']); // ainda vai começar
    assert.deepEqual(st({ kind: 'FIXED', ceme_id: 'evio' }, '2027-01-01', '2027-01-01'), [2027, 'AUTO']);
    assert.deepEqual(st({ kind: 'FIXED', ceme_id: 'evio' }, '2026-10-15', '2027-01-01'), [2027, 'PENDING'], 'sem a versão da TAR nova');
    assert.deepEqual(st({ kind: 'INDEXED', ceme_id: 'luzigas' }, '2026-10-15', '2027-01-01'), [2027, 'AUTO']);
  });
  it('fechar à mão a última versão fecha o tarifário; depois de uma campanha volta a anterior', async () => {
    await run(`INSERT INTO ceme (id, name) VALUES ('x', 'X')`);
    await run(`INSERT INTO tariff (id, ceme_id, name, kind, voltage, schedule, cycle) VALUES ('x-bt', 'x', 'X', 'FIXED', 'BT', 'BI_HORARIA', 'DIARIO')`);
    await run(`INSERT INTO tariff_version (tariff_id, valid_from, valid_to, campaign) VALUES ('x-bt', '2026-10-15', NULL, 0), ('x-bt', '2027-01-01', '2027-03-01', 0)`);
    const from = async (day) => {
      const pricing = await loadPricing('CONT');
      const vid = (await allTariffs(day)).find(t => t.id === 'x-bt').vid;
      assert.equal(pricing.vidOn('x-bt', day), vid, day);
      return pricing.version(vid)?.valid_from ?? null;
    };
    assert.equal(await from('2026-12-31'), '2026-10-15');
    assert.equal(await from('2027-02-28'), '2027-01-01');
    assert.equal(await from('2027-03-01'), null);
    await run(`UPDATE tariff_version SET campaign = 1 WHERE tariff_id = 'x-bt' AND valid_from = '2027-01-01'`);
    assert.equal(await from('2027-03-01'), '2026-10-15');
  });
});
