// Golden tests: totais congelados para tarifários fixos, a 40 kWh.
//
// Passam pelo seed E pelo motor reais (não por valores escritos à mão), por
// isso garantem que:
//   - o motor de cálculo não regista uma regressão;
//   - o seed não muda um preço, uma EGME ou um ciclo sem dar de conta.
//
// Os valores indexados NÃO entram aqui: dependem do OMIE do dia. Ficam testados
// com um OMIE fixado no teste da fórmula (ver engine.test.js).
//
// Um tarifário que desapareça do seed é apanhado pelas contagens do teste
// "cobertura" no fim (e não por estas âncoras).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PRICES_VERIFIED_ON, PRICE_CHANGES, TARIFFS, priceDate, versionsOf } from '../src/db/seed-data.js';
import { civilDay } from '../src/omie/convert.js';
import { seededDb, reseed } from './seeded-db.js';
import { quoteFixed } from '../src/engine/quote.js';
import { pickComponents } from '../src/db/components.js';

const AT = new Date('2026-10-15T22:09:00+01:00'); // 22:09 de uma quinta, fora-de-vazio
const KWH = 40;

const seeded = seededDb;
// Uma BD só para os blocos que só leem.
const shared = await seededDb();

// [tariff_id, total €, €/kWh s/ IVA] com os preços publicados pelos CEME.
// Só mudam quando um preço publicado muda, e re-congelam-se correndo o motor
// (procedimento em .opencode/commands/ceme-check.md), nunca à mão.
// O cenário «e se o CEME aplicasse a EGME legal?» está mais abaixo.
const GOLDEN = [
  ['atlante-mt-myatlanteac', 10.09, 0.21],
  ['atlante-bt-myatlanteac', 11.96, 0.25],
  ['atlante-mt-myatlantebus', 8.12, 0.17],
  ['atlante-bt-myatlantebus', 9.99, 0.21],
  ['charge2go-mt-ecogreen', 9.32, 0.19],
  // Enable: final = energia + TAR, bi-horário semanal. Quinta 22:09 =
  // fora de vazio no ciclo semanal do Continente.
  ['enable-bt-tarifasimple', 11.96, 0.25],
  ['enable-mt-tarifasimple', 10.09, 0.21],
  ['viaverde-mt-viaverdeelec', 8.31, 0.17],
  ['miio-mt-miiobihor-2', 12.64, 0.26],
];

function quoteFromDb(db, id, { kwh = KWH, at = AT, region = 'CONT' } = {}) {
  const t = db.prepare('SELECT * FROM tariff WHERE id=?').get(id);
  assert.ok(t, `tarifário ${id} não existe no seed`);
  // A versão em vigor no dia do carregamento, como em allTariffs() (tariffs.js).
  const day = civilDay(at);
  const v = db.prepare(`SELECT * FROM tariff_version WHERE tariff_id=? AND valid_from <= ?
    AND (valid_to IS NULL OR valid_to > ?) ORDER BY valid_from DESC LIMIT 1`).get(id, day, day);
  assert.ok(v, `${id} sem versão em vigor a ${day}`);
  const rows = db.prepare('SELECT * FROM price_component WHERE tariff_version_id=?').all(v.id);
  // Mesmas semântica e ordem do loadPricing() de tariffs.js: as linhas de região
  // (price_component_region) vão POR CIMA das de omissão — a última vence.
  if (region && region !== 'CONT') {
    rows.push(...db.prepare('SELECT * FROM price_component_region WHERE tariff_version_id=? AND region=?').all(v.id, region));
  }
  const { price, act, sup, iec } = pickComponents(rows);
  const q = quoteFixed({ schedule: t.schedule, cycle: t.cycle, at, kwh, price, activation: act, support: sup, iec, region });
  return { t, q, price, act, sup, iec };
}

describe('golden: fixos a 40 kWh, 2026-10-15 22:09 (CONT)', () => {
  const db = shared;
  for (const [id, total, eurKwh] of GOLDEN) {
    it(`${id} = ${total.toFixed(2)} €`, async () => {
      const { q } = quoteFromDb(db, id);
      assert.equal(q.totalEur.toFixed(2), total.toFixed(2), `total de ${id}`);
      assert.equal(q.eurKwhNoIva.toFixed(2), eurKwh.toFixed(2), `€/kWh de ${id}`);
    });
  }
});

describe('golden: cenário regulatório (EGME 2026 legal em vigor)', () => {
  // Não é âncora externa: é o cenário "e se o CEME aplicar o valor legal".
  // A Via Verde ainda publica o EGME de 2025 (0,1572) enquanto o legal 2026 é
  // 0,1088 (Regul. ERSE 7/2026). O seed fica com o PUBLISHED e a API marca
  // `activation_stale`; aqui congela-se o total QUE O CENÁRIO legal daria
  // (8,31 − 8,25 = 0,06 ≈ (0,1572 − 0,1088) × 1,23) — em qualquer dos
  // sentidos da atualização. Um CEME que passe a publicar o valor legal sai
  // desta lista.
  const EGME_2026 = 0.1088;
  for (const [id, scenarioTotal, scenarioKwh] of [
    ['viaverde-mt-viaverdeelec', 8.25, 0.17],
  ]) {
    it(`${id} ficaria em ${scenarioTotal.toFixed(2)} € com a EGME legal 2026`, async () => {
      const db = await seeded();
      const { t, q, price, act, sup, iec } = quoteFromDb(db, id);
      assert.ok(act > EGME_2026, `${id} tem de estar acima do legal no seed (publicado)`);
      const cenário = quoteFixed({
        schedule: t.schedule, cycle: t.cycle, at: AT, kwh: KWH,
        price, activation: EGME_2026, support: sup, iec, region: 'CONT',
      });
      assert.equal(cenário.totalEur.toFixed(2), scenarioTotal.toFixed(2), `total do cenário regulatório de ${id}`);
      assert.equal(cenário.eurKwhNoIva.toFixed(2), scenarioKwh.toFixed(2), `€/kWh do cenário de ${id}`);
      assert.ok(cenário.totalEur < q.totalEur, 'aplicar o legal tem de baixar o total (EGME baixa)');
    });
  }
});

describe('golden: o motor arredonda como a fatura', () => {
  // Um caso de ponta a ponta: Atlante myAtlante (AC) MT/semanal, 40 kWh,
  // 2026-10-15 22:09. Se o arredondamento por parcela mudar, o número muda.
  it('Atlante myAtlante (AC) MT/semanal fecha em 10,09 €', async () => {
    const { q } = quoteFromDb(await seeded(), 'atlante-mt-myatlanteac');
    assert.equal(q.totalEur, 10.09);
  });
  it('o ROUNDUP é por componente (fatura), não no fim', async () => {
    // 40 × 0,2012 = 8,048 -> 8,05 pelo ROUNDUP; sem ROUNDUP daria 8,198 × 1,23.
    const { q } = quoteFromDb(await seeded(), 'atlante-mt-myatlanteac');
    const semArredondar = (40 * 0.2012 + 0.11 + 40 * 0.001) * 1.23;
    assert.equal(q.totalEur, 10.09);
    assert.ok(Math.abs(semArredondar - 10.08) < 0.005, `sem arredondar daria ${semArredondar.toFixed(4)}`);
  });
});

describe('golden: preços por região (price_component_region)', () => {
  const db = shared;
  // Domingo ao meio-dia (MAD 12:00 local, AZO 11:00 local): VAZIO nas três
  // regiões no ciclo semanal. Terça: dia útil não-sábado — Fora nos três
  // (MAD/AZO: 07:00–24:00; CONT: 07:00–24:00).
  const DOMINGO = new Date('2026-11-01T12:00:00Z');
  const TERCA = new Date('2026-11-03T12:00:00Z');

  it('enable BT vazio: continente 0,1466; ilha 0,1766 (energia 0,15 + TAR 0,0266)', async () => {
    const cont = quoteFromDb(db, 'enable-bt-tarifasimple', { at: DOMINGO, region: 'CONT' });
    assert.equal(cont.q.breakdown.final, 0.1466);
    assert.equal(cont.q.totalEur, 7.41);
    const mad = quoteFromDb(db, 'enable-bt-tarifasimple', { at: DOMINGO, region: 'MAD' });
    assert.equal(mad.q.breakdown.final, 0.1766);
    assert.equal(mad.q.totalEur, 8.81); // IVA 22% da Madeira
    const azo = quoteFromDb(db, 'enable-bt-tarifasimple', { at: DOMINGO, region: 'AZO' });
    assert.equal(azo.q.breakdown.final, 0.1766);
    assert.equal(azo.q.totalEur, 8.38); // IVA 16% dos Açores
  });

  it('enable BT fora-vazio: continente 0,2392; ilha 0,2692 (energia 0,15 + TAR 0,1192)', async () => {
    const cont = quoteFromDb(db, 'enable-bt-tarifasimple', { at: TERCA, region: 'CONT' });
    assert.equal(cont.q.breakdown.final, 0.2392);
    assert.equal(cont.q.period, 'FORA_VAZIO');
    const mad = quoteFromDb(db, 'enable-bt-tarifasimple', { at: TERCA, region: 'MAD' });
    assert.equal(mad.q.breakdown.final, 0.2692);
    assert.equal(mad.q.totalEur, 13.33);
  });

  it('CEME sem linhas de região cota-se com o preço do Continente na ilha', async () => {
    // O default é um só: onde não há divergência publicada, não se inventa
    // preço insular — o EVIO nas ilhas sai com a mesma energia+TAR do continente.
    // (EVIO é ciclo DIARIO: domingo não é vazio — ao meio-dia é fora-vazio.)
    const mad = quoteFromDb(db, 'evio-bt-evio', { at: DOMINGO, region: 'MAD' });
    assert.equal(mad.q.breakdown.final, 0.2882);
    assert.equal(mad.q.period, 'FORA_VAZIO');
  });
});

describe('cobertura do seed', () => {
  it('todas as 20 CEME e 120 tarifários', async () => {
    const db = await seeded();
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ceme').get().c, 20);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM tariff').get().c, 120);
  });

  it('todos os tarifários da folha original têm o número dela (legacy_id)', async () => {
    const db = await seeded();
    // Os que vieram depois da folha não ganham número.
    assert.deepEqual(db.prepare('SELECT id FROM tariff WHERE legacy_id IS NULL ORDER BY id').all().map(r => r.id),
      ['luzigas-promo-casa-bt', 'luzigas-promo-casa-mt', 'luzigas-promo-ceme-bt', 'luzigas-promo-ceme-mt',
        'meo-bt-colaboradores', 'meo-bt-mobilidadeel-3', 'meo-bt-mobilidadeel-4',
        'meo-mt-colaboradores', 'meo-mt-mobilidadeel-3', 'meo-mt-mobilidadeel-4',
        'repsol-bt-empresas', 'repsol-mt-empresas']);
    // Uma linha "BT/MT" da folha dá dois tarifários, um por tensão.
    assert.deepEqual(db.prepare('SELECT id FROM tariff WHERE legacy_id = 121 ORDER BY id').all().map(r => r.id),
      ['enable-bt-tarifasimple', 'enable-mt-tarifasimple']);
  });

  it('preços finais têm no máximo 4 casas e foram arredondados para cima', async () => {
    const db = await seeded();
    const prices = db.prepare('SELECT energy_eur_kwh FROM price_component WHERE energy_eur_kwh IS NOT NULL').all()
      .concat(db.prepare('SELECT energy_eur_kwh FROM price_component_region WHERE energy_eur_kwh IS NOT NULL').all());
    assert.ok(prices.length > 0);
    for (const { energy_eur_kwh: value } of prices) {
      assert.ok(Math.abs(value * 10_000 - Math.round(value * 10_000)) < 1e-8,
        `${value} tem mais de 4 casas decimais`);
    }
    assert.equal(db.prepare(`SELECT energy_eur_kwh FROM price_component p
      JOIN tariff_version v ON v.id=p.tariff_version_id
      WHERE v.tariff_id='edp-bt-cartoedp-2' AND p.period='UNICO' AND v.valid_from=?`).get(PRICES_VERIFIED_ON).energy_eur_kwh, 0.2411);
    assert.equal(db.prepare(`SELECT energy_eur_kwh FROM price_component p
      JOIN tariff_version v ON v.id=p.tariff_version_id
      WHERE v.tariff_id='edp-bt-cartoedp-11' AND p.period='VAZIO'`).get().energy_eur_kwh, 0.1349);
  });

  it('ACP não-sócio, Hyundai Blue e miio têm decomposição energia + TAR', async () => {
    const db = await seeded();
    const check = (id, period, energy, tar, final, from = PRICES_VERIFIED_ON) => {
      const row = db.prepare(`SELECT p.energy_eur_kwh, p.energy_only_eur_kwh, p.tar_eur_kwh
        FROM price_component p JOIN tariff_version v ON v.id=p.tariff_version_id
        WHERE v.tariff_id=? AND p.period=? AND v.valid_from=?`).get(id, period, from);
      assert.ok(row, `${id}/${period} não existe`);
      assert.equal(row.energy_only_eur_kwh, energy);
      assert.equal(row.tar_eur_kwh, tar);
      assert.ok(Math.abs(row.energy_only_eur_kwh + row.tar_eur_kwh - row.energy_eur_kwh) < 1e-10,
        `${id}/${period}: energia + TAR não fecha no preço final`);
      if (final != null) assert.equal(row.energy_eur_kwh, final);
    };
    check('acp-bt-acpelectricb-2', 'FORA_VAZIO', 0.169, 0.1192, 0.2882);
    check('evio-bt-hyundaiblue', 'VAZIO', 0.169, 0.0266, 0.1956);
    check('miio-bt-miiobihor', 'FORA_VAZIO', 0.24, 0.1192, 0.3592);
    check('miio-bt-miioonebi', 'VAZIO', 0.17, 0.0266, 0.1966);
    check('miio-bt-miiobihor', 'FORA_VAZIO', 0.27, 0.1192, 0.3892, '2026-12-01');
    check('miio-mt-miioonebi', 'VAZIO', 0.20, 0.0157, 0.2157, '2026-12-01');
    // Enable: energia 0,12 + TAR por período, no ciclo bi-horário semanal.
    check('enable-bt-tarifasimple', 'VAZIO', 0.12, 0.0266, 0.1466);
    check('enable-bt-tarifasimple', 'FORA_VAZIO', 0.12, 0.1192, 0.2392);
    check('enable-mt-tarifasimple', 'VAZIO', 0.12, 0.0157, 0.1357);
    check('enable-mt-tarifasimple', 'FORA_VAZIO', 0.12, 0.0812, 0.2012);
  });

  it('miio: 0,24 até 30/11 e 0,27 a partir de 01/12 (miio one 0,17 → 0,20), numa BD nova', async () => {
    const db = await seeded();
    // 22:09 é fora de vazio nos dois dias, no ciclo semanal e no diário.
    const at = (day) => new Date(`${day}T22:09:00Z`);
    const fv = (id, day) => quoteFromDb(db, id, { at: at(day) }).price.FORA_VAZIO;
    for (const id of ['miio-bt-miiobihor', 'miio-bt-miiobihor-2']) {
      assert.equal(fv(id, '2026-11-30'), 0.3592, `${id} a 30/11`);
      assert.equal(fv(id, '2026-12-01'), 0.3892, `${id} a 01/12`);
    }
    assert.equal(fv('miio-mt-miiobihor', '2026-12-01'), 0.3512);
    assert.equal(fv('miio-bt-miioonebi', '2026-11-30'), 0.2892);
    assert.equal(fv('miio-bt-miioonebi-2', '2026-12-01'), 0.3192);
    assert.equal(fv('miio-mt-miioonebi', '2026-12-01'), 0.2812);
    // A ativação e o IEC não mudam.
    const nov = quoteFromDb(db, 'miio-bt-miiobihor', { at: at('2026-11-30') });
    const dez = quoteFromDb(db, 'miio-bt-miiobihor', { at: at('2026-12-01') });
    assert.deepEqual([dez.act, dez.iec], [nov.act, nov.iec]);
    // Correr o seed outra vez não duplica nem mexe nas versões.
    await reseed(db);
    const n = db.prepare("SELECT COUNT(*) c FROM tariff_version WHERE tariff_id = 'miio-bt-miiobihor'").get().c;
    assert.equal(n, versionsOf(TARIFFS.find(t => t.id === 'miio-bt-miiobihor')).length);
  });

  it('TAR nova a 1 de janeiro: muda quem a cobra por cima, com a energia da véspera; os outros não', async () => {
    const db = await seeded();
    const price = (id, day, region) => quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`), region }).price;
    assert.deepEqual(price('ezu-bt-tarifrioceme', '2026-12-31'), { VAZIO: 0.1766, FORA_VAZIO: 0.2692 });
    assert.deepEqual(price('ezu-bt-tarifrioceme', '2027-01-01'), { VAZIO: 0.1752, FORA_VAZIO: 0.2397 });
    // miio: parte da energia de 01/12 (0,27), não da de outubro.
    assert.deepEqual(price('miio-mt-miiobihor', '2027-01-01'), { VAZIO: 0.2849, FORA_VAZIO: 0.3276 });
    // Enable: as ilhas têm energia própria e a mesma TAR.
    assert.deepEqual(price('enable-bt-tarifasimple', '2027-01-01', 'MAD'), { VAZIO: 0.1752, FORA_VAZIO: 0.2397 });
    // HGP: a mesma energia (0,27) com a TAR nova.
    assert.deepEqual(price('hgp-bt-cartoceme', '2027-01-01'), { VAZIO: 0.2952, FORA_VAZIO: 0.3597 });
    assert.deepEqual(price('hgp-mt-cartoceme', '2027-01-01'), { VAZIO: 0.2849, FORA_VAZIO: 0.3276 });
    // Preço final publicado com a TAR dentro.
    const id = 'iberdrola-bt-cartomobilid';
    assert.deepEqual(price(id, '2027-01-01'), price(id, '2026-12-31'), id);
  });

  it('Enable: a energia nova começa a 16/01/2027, no Continente e nas ilhas', async () => {
    const db = await seeded();
    const price = (id, day, region) => quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`), region }).price;
    // Até à véspera: a energia antiga com a TAR de 2027.
    assert.deepEqual(price('enable-bt-tarifasimple', '2027-01-15'), { VAZIO: 0.1452, FORA_VAZIO: 0.2097 });
    assert.deepEqual(price('enable-bt-tarifasimple', '2027-01-16'), { VAZIO: 0.1602, FORA_VAZIO: 0.2247 });
    assert.deepEqual(price('enable-mt-tarifasimple', '2027-01-16'), { VAZIO: 0.1499, FORA_VAZIO: 0.1926 });
    for (const region of ['MAD', 'AZO']) {
      assert.deepEqual(price('enable-bt-tarifasimple', '2027-01-15', region), { VAZIO: 0.1752, FORA_VAZIO: 0.2397 });
      assert.deepEqual(price('enable-bt-tarifasimple', '2027-01-16', region), { VAZIO: 0.2002, FORA_VAZIO: 0.2647 });
      assert.deepEqual(price('enable-mt-tarifasimple', '2027-01-16', region), { VAZIO: 0.1899, FORA_VAZIO: 0.2326 });
    }
  });

  it('Galp: preços e EGME novos a 01/01/2027, com os descontos sobre a referência nova', async () => {
    const db = await seeded();
    const on = (id, day) => { const { price, act } = quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }); return [price, act]; };
    const REF = [0.2856, 0.2929];
    for (const [n, discount, before, after] of [
      ['', 0, [0.2149, 0.2895], REF], ['-3', 18, [0.1763, 0.2374], [0.2342, 0.2402]], ['-5', 20, [0.172, 0.2316], [0.2285, 0.2344]],
    ]) {
      assert.deepEqual(REF.map(p => Math.ceil(+(p * (100 - discount) * 100).toFixed(6)) / 10_000), after, `−${discount} %`);
      const cycles = { '': ['', '-2'], '-3': ['-3', '-4'], '-5': ['-5', '-6'] }[n];
      for (const v of ['bt', 'mt']) for (const c of cycles) {
        const id = `galp-${v}-galpelectric${c}`;
        assert.deepEqual(on(id, '2026-12-31'), [{ VAZIO: before[0], FORA_VAZIO: before[1] }, 0.1088], id);
        assert.deepEqual(on(id, '2027-01-01'), [{ VAZIO: after[0], FORA_VAZIO: after[1] }, 0.052], id);
      }
    }
  });

  it('Moeve: a tabela nova vale desde 21/12/2026, e em janeiro só muda a EGME', async () => {
    const db = await seeded();
    const on = (id, day) => { const { price, act } = quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }); return [price, act]; };
    for (const [id, before, after] of [
      ['moeve-bt-gow', { VAZIO: 0.24, FORA_VAZIO: 0.32 }, { VAZIO: 0.27, FORA_VAZIO: 0.36 }],
      ['moeve-mt-gow', { VAZIO: 0.22, FORA_VAZIO: 0.27 }, { VAZIO: 0.26, FORA_VAZIO: 0.32 }],
    ]) {
      assert.deepEqual(on(id, '2026-12-20'), [before, 0.1088], id);
      assert.deepEqual(on(id, '2026-12-21'), [after, 0.1088], id);
      assert.deepEqual(on(id, '2027-01-01'), [after, 0.052], id);
      // Visto antes da TAR de 2027: a /tabela não o dá como confirmado.
      assert.equal(priceDate(id, '2027-01-01'), '2026-12-21', id);
    }
  });

  it('Atlante: a energia nova começa a 01/01/2027, já com a TAR e a EGME de 2027', async () => {
    const db = await seeded();
    const price = (id, day) => quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }).price;
    assert.deepEqual(price('atlante-bt-myatlanteac', '2026-12-31'), { VAZIO: 0.1466, FORA_VAZIO: 0.2392 });
    assert.deepEqual(price('atlante-bt-myatlanteac', '2027-01-01'), { VAZIO: 0.1752, FORA_VAZIO: 0.2397 });
    assert.deepEqual(price('atlante-mt-myatlanteac', '2027-01-01'), { VAZIO: 0.1649, FORA_VAZIO: 0.2076 });
    assert.deepEqual(price('atlante-bt-myatlantebus', '2027-01-01'), { VAZIO: 0.1552, FORA_VAZIO: 0.2197 });
    assert.deepEqual(price('atlante-mt-myatlantebus', '2027-01-01'), { VAZIO: 0.1449, FORA_VAZIO: 0.1876 });
    const act = (id, day) => quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }).act;
    for (const id of ['atlante-bt-myatlanteac', 'atlante-mt-myatlanteac', 'atlante-bt-myatlantebus', 'atlante-mt-myatlantebus']) {
      assert.equal(act(id, '2026-12-31'), 0.11, id);
      assert.equal(act(id, '2027-01-01'), 0.052, id);
    }
  });

  it('EVIO, Go.Charge, Hyundai Blue e ACP: a energia nova começa a 01/01/2027, e a ativação não muda', async () => {
    const db = await seeded();
    const on = (id, day) => { const { price, act } = quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }); return [price, act]; };
    const EVIO = {
      bt: [{ VAZIO: 0.1956, FORA_VAZIO: 0.2882 }, { VAZIO: 0.2042, FORA_VAZIO: 0.2687 }],
      mt: [{ VAZIO: 0.1847, FORA_VAZIO: 0.2502 }, { VAZIO: 0.1939, FORA_VAZIO: 0.2366 }],
    };
    const SOCIO = {
      bt: [{ VAZIO: 0.1772, FORA_VAZIO: 0.2698 }, { VAZIO: 0.1852, FORA_VAZIO: 0.2497 }],
      mt: [{ VAZIO: 0.1663, FORA_VAZIO: 0.2318 }, { VAZIO: 0.1749, FORA_VAZIO: 0.2176 }],
    };
    for (const [ceme, name, prices, act] of [
      ['evio', 'evio', EVIO, 0.15], ['evio', 'gochargeby', EVIO, 0.1572], ['evio', 'hyundaiblue', EVIO, 0.1572],
      ['acp', 'acpelectricb', SOCIO, 0.15], ['acp', 'acpelectricb-2', EVIO, 0.15],
    ]) {
      for (const v of ['bt', 'mt']) {
        const id = `${ceme}-${v}-${name}`;
        assert.deepEqual(on(id, '2026-12-31'), [prices[v][0], act], id);
        assert.deepEqual(on(id, '2027-01-01'), [prices[v][1], act], id);
      }
    }
    // A EVIO anuncia até −6,74 % em fora de vazio: é a BT, com o IEC.
    const [before, after] = EVIO.bt.map(p => p.FORA_VAZIO + 0.001);
    assert.equal(+((1 - after / before) * 100).toFixed(2), 6.74);
  });

  it('EGME nova a 1 de janeiro: passa para ela quem cobrava a do ano anterior; os outros ficam', async () => {
    const db = await seeded();
    // Lê da BD: assim serve também os indexados, que não têm preço guardado.
    const act = (id, day) => db.prepare(`SELECT p.activation_eur a FROM price_component p JOIN tariff_version v ON v.id = p.tariff_version_id
      WHERE v.tariff_id = ? AND v.valid_from <= ? ORDER BY v.valid_from DESC LIMIT 1`).get(id, day).a;
    for (const t of TARIFFS.filter(t => t.act === 0.1088)) {
      assert.equal(act(t.id, '2026-12-31'), 0.1088, t.id);
      assert.equal(act(t.id, '2027-01-01'), 0.052, t.id);
      // Também depois de uma mudança de preço que não diz a ativação (Enable, a 16/01).
      assert.equal(act(t.id, '2027-02-01'), 0.052, t.id);
    }
    // 2025 (Via Verde, Ynerluz, EVIO), valor próprio (ACP, EVIO) e sem taxa (miio).
    for (const t of TARIFFS.filter(t => t.act !== 0.1088 && t.ceme !== 'atlante')) {
      assert.equal(act(t.id, '2027-01-01'), t.act, t.id);
    }
    // Só a EGME mudou: o preço continua a ser do dia em que foi visto.
    assert.equal(priceDate('iberdrola-bt-cartomobilid', '2027-01-01'), PRICES_VERIFIED_ON);
    assert.equal(priceDate('galp-bt-galpelectric', '2027-01-01'), '2027-01-01');
    assert.equal(priceDate('meo-bt-mobilidadeel-2', '2027-01-01'), '2027-01-01', 'a MEO confirmou o preço de 2027');
    assert.equal(priceDate('evio-bt-evio', '2027-01-01'), '2027-01-01');
  });

  it('EDP Charge: preços e EGME novos a 01/01/2027, com os descontos sobre a referência nova', async () => {
    const db = await seeded();
    const on = (id, day) => { const { price, act } = quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }); return [price, act]; };
    const REF = 0.2927;
    for (const [n, discount, before, after] of [
      ['', 0, 0.2678, REF], ['-2', 10, 0.2411, 0.2635], ['-3', 20, 0.2143, 0.2342],
      ['-4', 30, 0.1875, 0.2049], ['-5', 25, 0.2009, 0.2196],
    ]) {
      assert.equal(Math.ceil(+(REF * (100 - discount) * 100).toFixed(6)) / 10_000, after, `−${discount} %`);
      for (const v of ['bt', 'mt']) {
        const id = `edp-${v}-cartoedp${n}`;
        assert.deepEqual(on(id, '2026-12-31'), [{ UNICO: before }, 0.1088], id);
        assert.deepEqual(on(id, '2027-01-01'), [{ UNICO: after }, 0.052], id);
      }
    }
    for (const [n, before, after] of [
      ['-8', [0.1927, 0.2826], [0.2106, 0.3089]], ['-9', [0.1735, 0.2544], [0.1896, 0.2781]],
      ['-10', [0.1542, 0.2261], [0.1685, 0.2471]], ['-11', [0.1349, 0.1979], [0.1475, 0.2163]],
    ]) {
      for (const v of ['bt', 'mt']) {
        const id = `edp-${v}-cartoedp${n}`;
        const prices = ([VAZIO, FORA_VAZIO]) => ({ VAZIO, FORA_VAZIO });
        assert.deepEqual(on(id, '2026-12-31'), [prices(before), 0.1088], id);
        assert.deepEqual(on(id, '2027-01-01'), [prices(after), 0.052], id);
      }
    }
    // A frota segue a referência dos particulares, antes e depois.
    for (const [fleet, same] of [['-6', ''], ['-7', '-3'], ['-13', '-8'], ['-14', '-10']]) {
      for (const v of ['bt', 'mt']) for (const day of ['2026-12-31', '2027-01-01']) {
        assert.deepEqual(on(`edp-${v}-cartoedp${fleet}`, day), on(`edp-${v}-cartoedp${same}`, day), `frota ${v}${fleet} a ${day}`);
      }
    }
  });

  it('MEO Energia (tarifa fixa): os três preços mantêm-se em 2027, com a EGME nova', async () => {
    const db = await seeded();
    const on = (id, day) => { const { price, act } = quoteFromDb(db, id, { at: new Date(`${day}T12:00:00Z`) }); return [price, act]; };
    for (const v of ['bt', 'mt']) {
      for (const [n, price] of [[2, 0.225], [3, 0.25], [4, 0.5]]) {
        const id = `meo-${v}-mobilidadeel-${n}`;
        assert.deepEqual(on(id, '2026-12-31'), [{ UNICO: price }, 0.1088], id);
        assert.deepEqual(on(id, '2027-01-01'), [{ UNICO: price }, 0.052], id);
      }
      // Fora da tabela da MEO: só muda a EGME.
      assert.deepEqual(on(`meo-${v}-colaboradores`, '2027-01-01'), [on(`meo-${v}-colaboradores`, '2026-12-31')[0], 0.052]);
    }
  });

  it('um tarifário fechado à mão não reabre com a TAR nova', async () => {
    const id = 'ezu-bt-tarifrioceme', JAN = '2027-01-01';
    const jan = (db) => db.prepare('SELECT valid_to FROM tariff_version WHERE tariff_id = ? AND valid_from = ?').get(id, JAN);
    const close = (db, end) => db.prepare('UPDATE tariff_version SET valid_to = ? WHERE tariff_id = ? AND valid_from = ?').run(end, id, PRICES_VERIFIED_ON);
    const dropJan = (db) => db.exec(`DELETE FROM price_component WHERE tariff_version_id IN (SELECT id FROM tariff_version WHERE tariff_id = '${id}' AND valid_from = '${JAN}');
      DELETE FROM tariff_version WHERE tariff_id = '${id}' AND valid_from = '${JAN}'`);
    for (const end of ['2026-12-20', '2027-02-01']) {
      // A versão de janeiro já estava na BD quando o fecharam.
      const db = await seeded();
      close(db, end); await reseed(db);
      assert.equal(jan(db).valid_to, end);
      // E numa BD que ainda não a tinha.
      dropJan(db); await reseed(db);
      assert.equal(jan(db)?.valid_to, end > JAN ? end : undefined);
    }

    // O fim herdado segue o da versão anterior: muda com ele e sai com ele.
    const db = await seeded();
    for (const end of ['2027-03-01', '2027-02-01', '2026-12-20', '2027-04-01', null]) {
      close(db, end); await reseed(db);
      assert.equal(jan(db).valid_to, end);
    }
    // Um fim posto à mão na própria versão de janeiro não segue ninguém.
    db.prepare('UPDATE tariff_version SET valid_to = ? WHERE tariff_id = ? AND valid_from = ?').run('2027-05-01', id, JAN);
    close(db, '2027-02-01'); await reseed(db);
    assert.equal(jan(db).valid_to, '2027-05-01');
  });

  it('uma mudança em PRICE_CHANGES no dia da TAR nova reabre um tarifário fechado à mão', async () => {
    const id = 'ezu-bt-tarifrioceme', JAN = '2027-01-01';
    const db = await seeded();
    db.prepare('UPDATE tariff_version SET valid_to = ? WHERE tariff_id = ? AND valid_from = ?').run('2026-12-20', id, PRICES_VERIFIED_ON);
    await reseed(db);
    const before = PRICE_CHANGES[id];
    PRICE_CHANGES[id] = [...(before ?? []), { from: JAN, prices: { VAZIO: 0.2, FORA_VAZIO: 0.3 } }];
    try { await reseed(db); } finally { if (before) PRICE_CHANGES[id] = before; else delete PRICE_CHANGES[id]; }
    const v = db.prepare('SELECT valid_to, campaign FROM tariff_version WHERE tariff_id = ? AND valid_from = ?').get(id, JAN);
    assert.deepEqual({ ...v }, { valid_to: null, campaign: 0 });
  });

  it('Enable nas ilhas = energia 0,15 + TAR (linhas de região por cima do CONT)', async () => {
    const db = await seeded();
    const checkRegion = (id, region, period, energy, tar, final) => {
      const row = db.prepare(`SELECT pcr.energy_eur_kwh, pcr.energy_only_eur_kwh, pcr.tar_eur_kwh, pcr.activation_eur, pcr.iec_eur_kwh, pc.activation_eur AS act_cont, pc.iec_eur_kwh AS iec_cont
        FROM price_component_region pcr
        JOIN tariff_version v ON v.id=pcr.tariff_version_id
        JOIN price_component pc ON pc.tariff_version_id=v.id AND pc.period=pcr.period
        WHERE v.tariff_id=? AND pcr.region=? AND pcr.period=?`).get(id, region, period);
      assert.ok(row, `${id}/${region}/${period} não existe`);
      assert.equal(row.energy_only_eur_kwh, energy);
      assert.equal(row.tar_eur_kwh, tar);
      assert.ok(Math.abs(row.energy_only_eur_kwh + row.tar_eur_kwh - row.energy_eur_kwh) < 1e-10,
        `${id}/${region}/${period}: energia + TAR não fecha no preço final`);
      // act/IEC/apoio repetem-se à força igual entre regiões: uma divergência
      // rebenta no pickComponents (db/components.js), nunca aqui em silêncio.
      assert.equal(row.activation_eur, row.act_cont);
      assert.equal(row.iec_eur_kwh, row.iec_cont);
    };
    // Só MAD por célula: AZO partilha os mesmos valores (mesma TAR, mesma energia).
    checkRegion('enable-bt-tarifasimple', 'MAD', 'VAZIO', 0.15, 0.0266, 0.1766);
    checkRegion('enable-bt-tarifasimple', 'MAD', 'FORA_VAZIO', 0.15, 0.1192, 0.2692);
    checkRegion('enable-mt-tarifasimple', 'MAD', 'VAZIO', 0.15, 0.0157, 0.1657);
    checkRegion('enable-mt-tarifasimple', 'MAD', 'FORA_VAZIO', 0.15, 0.0812, 0.2312);
    const idempotentes = db.prepare(`SELECT COUNT(*) c FROM price_component_region r
      JOIN tariff_version v ON v.id = r.tariff_version_id WHERE v.valid_from = ?`).get(PRICES_VERIFIED_ON).c;
    assert.equal(idempotentes, 8, '2 tarifários × 2 regiões × 2 períodos');
  });

  // seed() corre em CADA arranque do servidor. Sem chave unica em
  // tariff_version, cada arranque duplicava as 128 versoes.
  it('seed() é idempotente: arrancar duas vezes não duplica versões', async () => {
    const d1 = await seeded(); await reseed(d1); await reseed(d1);
    const versoes = d1.prepare('SELECT COUNT(*) c FROM tariff_version').get().c;
    const porTarifario = d1.prepare('SELECT COUNT(*) c FROM (SELECT tariff_id FROM tariff_version GROUP BY tariff_id, valid_from HAVING COUNT(*)>1)').get().c;
    assert.equal(porTarifario, 0, 'há tarifários com mais de uma versão para a mesma data');
    const mudancas = TARIFFS.reduce((n, t) => n + versionsOf(t).length - 1, 0);
    assert.equal(versoes, d1.prepare('SELECT COUNT(*) c FROM tariff').get().c + mudancas,
      'deve haver uma versão por tarifário, mais uma por cada mudança (versionsOf)');
    // os componentes tem de acompanhar: nenhuma versão órfã (nem por região)
    const orfas = d1.prepare('SELECT COUNT(*) c FROM price_component pc WHERE NOT EXISTS (SELECT 1 FROM tariff_version v WHERE v.id=pc.tariff_version_id)').get().c;
    assert.equal(orfas, 0, `${orfas} price_component órfãos`);
    const orfasReg = d1.prepare('SELECT COUNT(*) c FROM price_component_region pcr WHERE NOT EXISTS (SELECT 1 FROM tariff_version v WHERE v.id=pcr.tariff_version_id)').get().c;
    assert.equal(orfasReg, 0, `${orfasReg} price_component_region órfãos`);
  });

  it('todas as versões partilham a data de captura (nenhuma data inventada)', async () => {
    const db = await seeded();
    // Só sabemos quando os preços foram verificados, não quando cada contrato
    // começou. Por isso todas as versões usam essa data (PRICES_VERIFIED_ON),
    // menos as campanhas e os lançados depois (`from`), cujas datas o CEME
    // publica.
    const dated = new Set(TARIFFS.filter(t => t.from).map(t => t.id));
    const changes = new Set(TARIFFS.flatMap(t => versionsOf(t).slice(1).map(v => `${t.id}@${v.from}`)));
    const d = db.prepare('SELECT tariff_id, valid_from FROM tariff_version WHERE campaign = 0 AND (valid_from != ? OR valid_from IS NULL)').all(PRICES_VERIFIED_ON)
      .filter(r => !dated.has(r.tariff_id) && !changes.has(`${r.tariff_id}@${r.valid_from}`));
    assert.equal(d.length, 0, `${d.length} versoes com data diferente de ${PRICES_VERIFIED_ON}`);
    const aberta = db.prepare("SELECT COUNT(*) c FROM tariff_version WHERE valid_to IS NOT NULL AND status='ACTIVE' AND campaign = 0").get();
    assert.equal(aberta.c, 0, 'uma versao ACTIVE nao pode ter valid_to, a nao ser numa campanha');
    // Lançado depois, sem fim: do `from` em diante, e não é campanha.
    const luz = db.prepare("SELECT valid_from, valid_to, campaign FROM tariff_version WHERE tariff_id = 'luzigas-promo-ceme-bt'").get();
    assert.deepEqual({ ...luz }, { valid_from: '2026-10-29', valid_to: null, campaign: 0 });
  });

  it('uma campanha que perde o `to` reabre; uma versão fechada à mão continua fechada', async () => {
    const db = await seeded();
    // Como estava uma BD antiga: a campanha fechada pelo seed, e outra
    // versão fechada à mão.
    db.prepare("UPDATE tariff_version SET valid_to = '2026-11-29', campaign = 1 WHERE tariff_id = 'luzigas-promo-ceme-bt'").run();
    db.prepare("UPDATE tariff_version SET valid_to = '2026-12-01' WHERE tariff_id = 'edp-bt-cartoedp' AND valid_from = ?").run(PRICES_VERIFIED_ON);
    await reseed(db);
    const v = id => ({ ...db.prepare('SELECT valid_to, campaign FROM tariff_version WHERE tariff_id = ? ORDER BY valid_from').get(id) });
    assert.deepEqual(v('luzigas-promo-ceme-bt'), { valid_to: null, campaign: 0 });
    assert.deepEqual(v('edp-bt-cartoedp'), { valid_to: '2026-12-01', campaign: 0 });
  });

  it('todo o tarifário tem versão com componente de preço (ou é INDEXED)', async () => {
    const db = await seeded();
    const semPreco = db.prepare(`SELECT t.id FROM tariff t
      JOIN tariff_version v ON v.tariff_id=t.id
      WHERE NOT EXISTS (SELECT 1 FROM price_component pc WHERE pc.tariff_version_id=v.id)
        AND t.kind <> 'INDEXED'`).all();
    assert.deepEqual(semPreco, [], `fixos sem componente de preço: ${semPreco.map(r => r.id).join(', ')}`);
  });

  it('todo o indexado tem K e CGM', async () => {
    const db = await seeded();
    const semK = db.prepare(`SELECT t.id FROM tariff t JOIN tariff_version v ON v.tariff_id=t.id
      WHERE t.kind='INDEXED' AND (v.k_index_eur_mwh IS NULL OR v.cgs_eur_mwh IS NULL)`).all();
    assert.deepEqual(semK, [], `indexados sem K/CGS: ${semK.map(r => r.id).join(', ')}`);
  });

  it('a EGME só falta no miio', async () => {
    // Os indexados também têm de levar a taxa de ativação do seed.
    const db = await seeded();
    const sem = db.prepare(`SELECT DISTINCT t.ceme_id FROM tariff t
      JOIN tariff_version v ON v.tariff_id=t.id JOIN price_component pc ON pc.tariff_version_id=v.id
      WHERE pc.activation_eur IS NULL OR pc.activation_eur=0`).all().map(r => r.ceme_id);
    assert.deepEqual(sem.filter(c => c !== 'miio'), [], `CEMEs sem EGME: ${sem}`);
  });
});
