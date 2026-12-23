import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseTfFutures, parseTfQuarters } from '../src/omie/tf.js';
import { seededDb } from './seeded-db.js';
import { pickComponents } from '../src/db/components.js';
import { egmeFlags } from '../src/tariffs.js';
import { EGME_LEGAL } from '../src/db/egme.js';

describe('pickComponents: coerência por versão', () => {
  const r = (period, act, iec = 0.001) => ({ period, energy_eur_kwh: 0.1, activation_eur: act, support_eur: 0, iec_eur_kwh: iec });

  it('períodos coerentes: EGME/IEC partilham-se', async () => {
    const { price, act, iec } = pickComponents([r('VAZIO', 0.11), r('FORA_VAZIO', 0.11)]);
    assert.equal(act, 0.11); assert.equal(iec, 0.001);
    assert.deepEqual(Object.keys(price).sort(), ['FORA_VAZIO', 'VAZIO']);
  });

  it('períodos divergentes rebentam (já depois de ver o valor)', async () => {
    assert.throws(() => pickComponents([r('VAZIO', 0.11), r('FORA_VAZIO', 0.12)]), /divergentes/);
  });

  // Uma linha com NULL não pode apagar a taxa de ativação já vista.
  it('NULL depois de um valor também é divergência (não zera a EGME)', async () => {
    const out = pickComponents([r('VAZIO', 0.1088), { period: 'FORA_VAZIO', energy_eur_kwh: 0.1, activation_eur: null, support_eur: 0, iec_eur_kwh: 0.001 }]);
    assert.equal(out.act, 0.1088);   // nunca se apaga com NULL
  });

  it('NULL antes do valor: preenche com a primeira não-nula', async () => {
    const out = pickComponents([{ period: 'VAZIO', energy_eur_kwh: 0.1, activation_eur: null, support_eur: 0, iec_eur_kwh: null }, r('FORA_VAZIO', 0.1088, 0.002)]);
    assert.equal(out.act, 0.1088);
    assert.equal(out.iec, 0.002);
  });

  it('tudo a zero/NULL (miio): act 0 sem erros', async () => {
    const out = pickComponents([r('VAZIO', 0), r('FORA_VAZIO', 0)]);
    assert.equal(out.act, 0);
  });
});

describe('cache OMIE: parsers defensivos', () => {
  it('futuros: extrai contratos PT', async () => {
    const csv = 'TABELA_FUTUROS_PT\nContrato,Descricao,Valor,Data\nFPB D Fr16Oct-26,16/10/2026,199.38,15/10/2026\nTABELA_FIM\n';
    const rows = parseTfFutures(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].valor, 199.38);
  });
});

describe('seed: distingue variantes', () => {
  it('particular vs business e Ks diferentes', async () => {
    const db = await seededDb();
    const names = db.prepare("SELECT id,name FROM tariff WHERE ceme_id='atlante' ORDER BY id").all();
    assert.ok(names.length >= 2 && names.some(t => /Business/.test(t.name)), 'Atlante tem variante Business');
    const ks = db.prepare(`SELECT t.id,v.k_index_eur_mwh k FROM tariff t JOIN tariff_version v ON v.tariff_id=t.id
      WHERE t.ceme_id='luzigas' ORDER BY t.id`).all();
    const kvals = new Set(ks.map(r => r.k));
    assert.ok(kvals.size >= 3, `Ks distintos: ${[...kvals]}`);
    assert.ok(db.prepare('SELECT COUNT(*) c FROM tariff').get().c >= 100, 'seed tem de cobrir todos os tarifários');
  });
});

describe('auditoria EGME (tarifa de ativação)', () => {
  const fresh = seededDb;
  // CEMEs que não cobram EGME. Todos os restantes devem ter uma ativação > 0.
  const SEM_EGME = new Set(['miio']);

  it('o valor legal é o do dia do carregamento; só os de anos anteriores contam como atrasados', () => {
    const legal = (year) => EGME_LEGAL.find(e => e.valid_from === `${year}-01-01`).price;
    const at = (act, day) => { const f = egmeFlags(act, day); return [f.egme_legal, f.activation_stale]; };
    assert.deepEqual(at(legal(2026), '2026-12-31'), [legal(2026), false]);
    assert.deepEqual(at(legal(2025), '2026-12-31'), [legal(2026), true]);
    assert.deepEqual(at(legal(2027), '2027-01-01'), [legal(2027), false]);
    assert.deepEqual(at(legal(2026), '2027-01-01'), [legal(2027), true]);
    // Dois anos de atraso também conta; um valor próprio do CEME não.
    assert.deepEqual(at(legal(2025), '2027-01-01'), [legal(2027), true]);
    assert.deepEqual(at(0.15, '2027-01-01'), [legal(2027), false]);
    // Antes da primeira entrada usa-se a mais antiga, como na TAR.
    assert.deepEqual(at(0.15, '2020-01-01'), [legal(2025), false]);
  });

  it('só o miio fica sem EGME', async () => {
    const db = await fresh();
    const q = `SELECT DISTINCT t.ceme_id, pc.activation_eur a FROM price_component pc
      JOIN tariff_version v ON v.id=pc.tariff_version_id JOIN tariff t ON t.id=v.tariff_id
      WHERE pc.activation_eur IS NULL OR pc.activation_eur = 0 ORDER BY t.ceme_id`;
    const sem = [...new Set(db.prepare(q).all().map(r => r.ceme_id))];
    assert.deepEqual(sem.filter(c => !SEM_EGME.has(c)), [], `CEMEs sem EGME que não deveriam: ${sem}`);
  });

  it('os indexados também carregam EGME', async () => {
    const db = await fresh();
    const rows = db.prepare(`SELECT t.id, pc.activation_eur a FROM tariff t
      JOIN tariff_version v ON v.tariff_id=t.id JOIN price_component pc ON pc.tariff_version_id=v.id
      WHERE t.kind='INDEXED'`).all();
    assert.ok(rows.length >= 10, `há indexados no seed (${rows.length})`);
    const sem = rows.filter(r => !r.a || r.a <= 0).map(r => r.id);
    assert.deepEqual(sem, [], `indexados sem EGME: ${sem}`);
  });

  it('os valores de EGME-known estão versionados por CEME', async () => {
    const db = await fresh();
    const byCeme = db.prepare(`SELECT t.ceme_id, pc.activation_eur a FROM tariff t
      JOIN tariff_version v ON v.tariff_id=t.id JOIN price_component pc ON pc.tariff_version_id=v.id
      WHERE t.ceme_id NOT IN ('miio') GROUP BY t.ceme_id`).all();
    const invalidos = byCeme.filter(r => !r.a || r.a <= 0 || r.a > 1);
    assert.deepEqual(invalidos, [], `EGME fora de gama: ${JSON.stringify(invalidos)}`);
  });
});

describe('quarters CSV defensivo', () => {
  const HEAD = 'dia,hora,intervalo,Simples,BD,BS,TD,TS,preco_pt,preco_es';

  it('pára nos blocos TABELA_ e conta os quartos', async () => {
    const csv = `${HEAD}\n15/10/2026,00:15,[00:00-00:15[,S,V,V,V,V,104.70,104.70\n15/10/2026,00:30,[00:15-00:30[,S,V,V,V,V,103.98,103.98\nTABELA_ATUALIZACOES\nchave,valor\n`;
    const { days } = parseTfQuarters(csv);
    const rows = days.get('2026-10-15');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].min, 0, 'o dia começa à meia-noite de Lisboa');
    assert.equal(rows[1].min, 15);
    assert.equal(rows[0].pt, 104.70);
  });

  // O ficheiro do TF está em HORA DE LISBOA: o dia "15/10/2026" são as 96
  // quartos de 00:00 a 23:45 de Lisboa. (O dia de mercado do OMIE é o de
  // Madrid — uma hora à frente — e é por isso que as duas fontes se
  // alinham pelo instante e não pelo período.)
  it('o dia tem 96 quartos, de 00:00 a 23:45 de Lisboa', async () => {
    const linhas = [];
    for (let p = 1; p <= 96; p++) {
      // A coluna `hora` do TF é o FIM do quarto ("00:15" = [00:00-00:15[);
      // a última linha do dia vem como "23:59" ([23:45-00:00[).
      const end = p < 96 ? p * 15 : 23 * 60 + 59;
      const hh = String(Math.floor(end / 60)).padStart(2, '0');
      const mm = String(end % 60).padStart(2, '0');
      linhas.push(`15/10/2026,${hh}:${mm},[x-x[,S,V,V,V,V,70.00,70.00`);
    }
    const { days } = parseTfQuarters(`${HEAD}\n${linhas.join('\n')}\n`);
    const rows = days.get('2026-10-15');
    assert.equal(rows.length, 96);
    assert.equal(rows[0].day, '2026-10-15');
    assert.equal(rows[0].min, 0);
    assert.equal(rows[95].min, 23 * 60 + 45, 'o último é 23:45');
    // Os instantes estão separados por 15 minutos e em UTC (Lisboa em outubro = +1).
    assert.equal(rows[0].utc, '2026-10-14T23:00:00.000Z');
    assert.equal(rows[95].utc, '2026-10-15T22:45:00.000Z');
  });
});
