// Grava os dados de arranque (seed-data.js) na BD: CEME, tarifários, versões
// e preços.
//
// Corre em cada arranque do servidor e é CONVERGENTE: insere o que falta e
// atualiza o que mudou (upsert com ON CONFLICT … DO UPDATE). Correr duas
// vezes dá o mesmo resultado que correr uma.
//
// O mesmo código serve SQLite e PostgreSQL: recebe `db` com as funções
// `query` e `run` de db.js (ou de sqliteApi(), nos testes) e escreve SQL que
// os dois percebem.
import {
  CEMES, TARIFFS, regionFinal, NOTES, VERSIONS,
  CAMPAIGN_END, PRICES_VERIFIED_ON, IEC, PROMOS, LEGACY_IDS, versionsOf,
} from './seed-data.js';
import { shiftDays } from '../time.js';

// As colunas de preço, iguais em price_component e price_component_region.
const PRICE_COLS = ['energy_eur_kwh', 'activation_eur', 'support_eur', 'iec_eur_kwh', 'energy_only_eur_kwh', 'tar_eur_kwh'];
const updateAll = (cols) => cols.map(c => `${c} = EXCLUDED.${c}`).join(', ');

export async function seed(db) {
  for (const c of CEMES) {
    await db.run(`INSERT INTO ceme (id, name, brand_color, website) VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET ${updateAll(['name', 'brand_color', 'website'])}`,
      [c.id, c.name, c.brand, c.website]);
  }

  // Sem `url` próprio, o tarifário aponta para o website do CEME.
  const websites = Object.fromEntries(CEMES.map(c => [c.id, c.website]));
  for (const t of TARIFFS) {
    const name = t.name + (t.est && t.kind === 'FIXED' ? ' ~' : '');
    await db.run(`INSERT INTO tariff
      (id, ceme_id, name, kind, voltage, schedule, cycle, green, access, popular, bundle, regions, source_url, legacy_id, new_customers, audience)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (id) DO UPDATE SET ${updateAll(['ceme_id', 'name', 'kind', 'voltage', 'schedule', 'cycle', 'green', 'access', 'popular', 'bundle', 'regions', 'source_url', 'legacy_id', 'new_customers', 'audience'])}`,
      [t.id, t.ceme, name, t.kind, t.voltage, t.schedule, t.cycle, t.green ? 1 : 0, t.access, t.popular ? 1 : 0, t.bundle ? 1 : 0, t.regions ?? 'CONT', t.url ?? websites[t.ceme], LEGACY_IDS[t.id] ?? null, t.newCustomers ? 1 : 0, t.audience ?? null]);

    // Uma versão por tarifário, a começar em PRICES_VERIFIED_ON, mais uma por
    // cada mudança anunciada (PRICE_CHANGES), por cada TAR nova em quem a
    // cobra por cima e por cada EGME nova em quem cobra a legal (vê
    // versionsOf). Numa
    // versão que alguém fechou à mão (campaign = 0) o seed não mexe no
    // `valid_to`: não a reabre. Numa campanha (campaign = 1) as datas são do
    // seed, por isso seguem-no: um `to` adiado estende-a, e um `to` que sai
    // reabre-a e ela deixa de ser campanha. Uma campanha (`from`/`to`, inclusive) começa no seu `from` e
    // fecha no dia a seguir ao `to`, porque `valid_to` é exclusivo. `omie_aggregation` é SPLIT_VAZIO_FORA em todos, porque os
    // indexados do seed são todos bi-horários (vê docs/02).
    for (const v of versionsOf(t)) {
      const end = v.auto && !v.to ? await endByHand(db, t.id, v.from) : null;
      if (!end || end > v.from) await upsertVersion(db, t, v);
      // O fim posto à mão passa para a versão da TAR ou da EGME, mesmo que ela já
      // estivesse na BD. Fica com campaign = 1 (as datas são do seed): segue
      // o fim da anterior se ele mudar, e uma mudança em PRICE_CHANGES nesse
      // dia reabre-a. Um fim posto à mão nessa própria versão fica.
      if (end) await db.run('UPDATE tariff_version SET valid_to = $1, campaign = 1 WHERE tariff_id = $2 AND valid_from = $3 AND (valid_to IS NULL OR campaign = 1)', [end, t.id, v.from]);
    }
  }

  // As promoções (vê PROMOS). Só upserts: uma promoção que acabou fica na
  // BD, e o `ends_on` tira-a do simulador.
  const PROMO_COLS = ['ceme_id', 'name', 'tariff_ids', 'network', 'target', 'eur_kwh', 'pct', 'free_kwh', 'starts_on', 'ends_on', 'new_customers', 'max_hours', 'regions', 'source_url', 'checked_on'];
  for (const p of PROMOS) {
    await db.run(`INSERT INTO promo (id, ${PROMO_COLS.join(', ')})
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (id) DO UPDATE SET ${updateAll(PROMO_COLS)}`,
      [p.id, p.ceme, p.name, p.tariffs?.join(',') ?? null, p.network ?? null, p.target, p.eurKwh ?? null, p.pct ?? null, p.freeKwh ?? null,
        p.from, p.to, p.newCustomers ? 1 : 0, p.maxHours ?? null, p.regions ?? 'CONT', p.url, p.checked]);
  }

  // Campanhas que acabaram. Corre depois do upsert, por isso voltar a correr
  // o seed nunca reabre uma campanha fechada.
  for (const [id, end] of Object.entries(CAMPAIGN_END)) {
    await db.run(`UPDATE tariff_version SET valid_to = $1, campaign = 1, status = 'EXPIRED' WHERE tariff_id = $2`, [end, id]);
  }
}

// O fim (exclusivo) que alguém pôs à mão na versão que valia antes de `from`,
// ou null. Uma TAR ou EGME nova não reabre um tarifário fechado: só uma mudança em
// PRICE_CHANGES o faz.
async function endByHand(db, tariffId, from) {
  const [prev] = await db.query(`SELECT valid_to FROM tariff_version
    WHERE tariff_id = $1 AND campaign = 0 AND valid_from < $2 ORDER BY valid_from DESC LIMIT 1`, [tariffId, from]);
  return prev?.valid_to ?? null;
}

// Uma versão de um tarifário (a partir de `from`; `to` = último dia de uma
// campanha) e os seus preços. `split` e `regionSplits` têm a forma de SPLITS
// e REGION_SPLITS.
async function upsertVersion(db, t, { from, to, prices, split, regionSplits, act }) {
  const v = VERSIONS[t.id] || {};
  await db.run(`INSERT INTO tariff_version
    (tariff_id, valid_from, valid_to, campaign, status, origin, k_index_eur_mwh, cgs_eur_mwh, omie_aggregation, notes)
    VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7, 'SPLIT_VAZIO_FORA', $8)
    ON CONFLICT (tariff_id, valid_from) DO UPDATE SET ${updateAll(['status', 'origin', 'k_index_eur_mwh', 'cgs_eur_mwh', 'omie_aggregation', 'notes'])},
      valid_to = CASE WHEN tariff_version.campaign = 1 THEN EXCLUDED.valid_to ELSE tariff_version.valid_to END,
      campaign = CASE WHEN tariff_version.campaign = 1 THEN EXCLUDED.campaign ELSE tariff_version.campaign END`,
    [t.id, from, to ? shiftDays(to, 1) : null, to ? 1 : 0, `SEED_${PRICES_VERIFIED_ON}`, v.k ?? null, v.cgs ?? null, NOTES[t.id] ?? null]);
  const [{ id: vid }] = await db.query('SELECT id FROM tariff_version WHERE tariff_id = $1 AND valid_from = $2', [t.id, from]);

  // Os preços do Continente, um por período. A ativação
  // (da versão, ou senão do tarifário), o apoio e o IEC repetem-se em cada
  // linha (vê db/components.js). Nos
  // indexados o €/kWh calcula-se na hora, por isso há só uma linha VAZIO
  // sem preço, para guardar esses três.
  const fees = [act ?? t.act, t.support ?? 0, t.iec ?? IEC];
  const periods = prices ? Object.entries(prices) : [['VAZIO', null]];
  for (const [period, price] of periods) {
    const sp = split?.[period];
    await db.run(`INSERT INTO price_component (tariff_version_id, period, ${PRICE_COLS.join(', ')})
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (tariff_version_id, period) DO UPDATE SET ${updateAll(PRICE_COLS)}`,
      [vid, period, price, ...fees, sp?.energy ?? null, sp?.tar ?? null]);
  }

  // Preços próprios das ilhas (só onde há REGION_SPLITS), com a mesma
  // ativação, apoio e IEC do Continente.
  for (const [region, perSplit] of Object.entries(regionSplits || {})) {
    for (const [period, s] of Object.entries(perSplit)) {
      await db.run(`INSERT INTO price_component_region (tariff_version_id, region, period, ${PRICE_COLS.join(', ')})
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (tariff_version_id, region, period) DO UPDATE SET ${updateAll(PRICE_COLS)}`,
        [vid, region, period, regionFinal(s.energy, s.tar), ...fees, s.energy, s.tar]);
    }
  }
}

// `node src/db/seed.js` corre o schema e o seed à mão contra a BD de db.js
// (SQLite em ./data/ceme.db ou DB_PATH; PostgreSQL se houver DATABASE_URL).
if (process.argv[1] && process.argv[1].endsWith('seed.js')) {
  const { readFile } = await import('node:fs/promises');
  const db = await import('../db.js');
  await db.exec(await readFile(new URL(db.USE_PG ? './schema.postgres.sql' : './schema.sql', import.meta.url), 'utf8'));
  const { migrateAddedColumns } = await import('./migrate.js');
  for (const n of await migrateAddedColumns()) console.warn(`migração: ${n}`);
  await seed(db);
  const count = async (table) => (await db.get(`SELECT COUNT(*) AS c FROM ${table}`)).c;
  console.log('seed ok:', await count('tariff'), 'tarifários,', await count('ceme'), 'CEME');
  await db.close();
}
