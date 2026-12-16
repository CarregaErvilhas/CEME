// Os tarifários vistos pela API: lê-os da BD e cota-os.
//
// O motor (engine/) só faz contas com números que lhe dás. Este módulo é a
// ponte entre a BD e o motor:
//   - allTariffs(): todos os tarifários, com a versão em vigor num dia;
//   - comps(): os preços de uma versão numa região;
//   - tarFor(): a TAR em vigor;
//   - loadPricing(): tudo isto de uma vez, para cotar muitos tarifários;
//   - quoteOne(): junta tudo e devolve o cartão de um tarifário, com o total.
import { query } from './db.js';
import { quoteSlices } from './engine/quote.js';
import { indexedPrice, LOSS_PLACEHOLDER } from './engine/indexed.js';
import { lossAt, lossByPeriod } from './engine/losses.js';
import { sessionLoss } from './engine/session.js';
import { REGIONS, periodForRegion } from './engine/regions.js';
import { civilDay } from './omie/convert.js';
import { shiftDays } from './time.js';
import { pickComponents } from './db/components.js';
import { VERSIONS, TAR_ON_TOP } from './db/seed-data.js';
import { discounted, freeFirst, promosFor } from './promos.js';
import { ExpectedError } from './http/expected.js';

// "Hoje" em Portugal, para escolher a versão em vigor (vê civilDay).
export const today = () => civilDay();

// Fórmula, perdas fixas e modo de facturação de um indexado (VERSIONS no seed).
export function vmeta(tid) {
  const v = VERSIONS[tid] || {};
  const loss = (v.loss != null) ? v.loss : null;
  return { loss, formula: v.formula || 'standard', billing: v.billing || null };
}

// A condição SQL "a versão `v` vale no dia `day`" (`day`: um parâmetro, "$1").
// Fechar à mão a última versão de um tarifário (campaign = 0) fecha-o: as
// anteriores, que ficam sem fim na BD, não voltam com o preço antigo. Depois
// de uma campanha (campaign = 1), volta a valer a versão anterior.
// O `vidOn` do loadPricing faz o mesmo em memória.
export const inForce = (v, day) => `${v}.valid_from <= ${day} AND (${v}.valid_to IS NULL OR ${v}.valid_to > ${day})
  AND NOT EXISTS (SELECT 1 FROM tariff_version n WHERE n.tariff_id = ${v}.tariff_id
    AND n.campaign = 0 AND n.valid_from > ${v}.valid_from AND n.valid_to <= ${day})`;

// Todos os tarifários, cada um com `vid` = a versão em vigor no dia `day`.
// Se o dia for anterior à primeira versão conhecida, usa a de hoje.
export async function allTariffs(day = today()) {
  return await query(`
    SELECT t.*, c.name AS ceme_name,
      COALESCE(
        (SELECT v.id FROM tariff_version v
         WHERE v.tariff_id = t.id
           AND ${inForce('v', '$1')}
         ORDER BY v.valid_from DESC LIMIT 1),
        (SELECT v.id FROM tariff_version v
         WHERE v.tariff_id = t.id
           AND v.valid_from > $1 AND ${inForce('v', '$2')}
         ORDER BY v.valid_from DESC LIMIT 1)) AS vid
    FROM tariff t
    JOIN ceme c ON c.id = t.ceme_id
    ORDER BY t.id
  `, [day, today()]);
}

// Os preços de uma versão numa região: { price, act, iec, sup, split }.
// Para um pedido só (a página do indexado). Para muitos tarifários de uma
// vez usa loadPricing(), que não faz uma query por tarifário.
export async function comps(vid, region = 'CONT') {
  let rows = await query('SELECT * FROM price_component WHERE tariff_version_id = $1', [vid]);
  if (region && region !== 'CONT') {
    rows = [...rows, ...await query('SELECT * FROM price_component_region WHERE tariff_version_id = $1 AND region = $2', [vid, region])];
  }
  return compRows(rows, vid);
}

// Transforma linhas de preço em { price, act, iec, sup, split }. O
// /v1/tabela também a usa, para mostrar os preços das ilhas à parte.
export function compRows(rows, vid) {
  let out;
  try { out = pickComponents(rows); }
  catch (e) { throw new Error(`${e.message} na versão ${vid}`); }
  // split[período] = { energy, tar } quando se conhece a separação; senão null.
  const split = {};
  for (const r of rows) {
    split[r.period] = (r.energy_only_eur_kwh == null || r.tar_eur_kwh == null)
      ? null
      : { energy: r.energy_only_eur_kwh, tar: r.tar_eur_kwh };
  }
  out.split = split;
  return out;
}

// A taxa de activação legal (tarifa da EGME aplicável aos CEME), em
// €/carregamento sem IVA. Fixa-a a ERSE, uma vez por ano. Um ano novo é uma
// entrada nova, no fim; não apagues as antigas: servem os carregamentos
// desses anos e o `activation_stale`.
export const EGME_LEGAL = [
  { valid_from: '2025-01-01', price: 0.1572 },
  { valid_from: '2026-01-01', price: 0.1088 }, // Diretiva ERSE n.º 11/2025 (numeração da ERSE)
  { valid_from: '2027-01-01', price: 0.0520 }, // Diretiva ERSE n.º 8/2026 (numeração da ERSE), art. 8.º
];

// Usamos sempre a taxa de activação que o CEME publica. Cada tarifário vai
// com dois campos extra:
//   egme_legal:       o valor legal em vigor no dia do carregamento, para
//                     referência (antes da primeira entrada, o mais antigo);
//   activation_stale: true se o CEME ainda publica o valor legal de um ano
//                     anterior (provavelmente não actualizou a página).
// Um valor próprio acima do legal é legítimo e não é marcado.
export function egmeFlags(act, day) {
  const i = Math.max(0, EGME_LEGAL.findLastIndex(e => e.valid_from <= day));
  return {
    egme_legal: EGME_LEGAL[i].price,
    activation_stale: EGME_LEGAL.slice(0, i).some(e => Math.abs(act - e.price) < 1e-9),
  };
}

// Escolhe, de entre as linhas da tabela `tar` de uma região, a TAR em vigor
// num dia para (tensão, período), ou null se não houver. Para um dia
// anterior à primeira TAR conhecida, usa a mais antiga.
function pickTar(rows, voltage, period, day) {
  let current = null, first = null;
  for (const r of rows) {
    if (r.voltage !== voltage || r.period !== period) continue;
    if (r.valid_from <= day && (r.valid_to == null || r.valid_to > day)) {
      if (!current || r.valid_from > current.valid_from) current = r;
    } else if (r.valid_from > day && (!first || r.valid_from < first.valid_from)) {
      first = r;
    }
  }
  return (current || first)?.price_eur_kwh ?? null;
}

const tarRows = (region) => query('SELECT * FROM tar WHERE region = $1', [region]);

// A TAR em vigor num dia para (região, tensão, período), ou null.
export async function tarFor(region, voltage, period, day = today()) {
  return pickTar(await tarRows(region), voltage, period, day);
}

// Com que TAR está o preço de um tarifário, para a página /tabela:
//   tarYear:   o ano da TAR em vigor (no início do tarifário, se for futuro);
//   tarStatus: AUTO       a TAR acresce ou é parcela da fórmula, e o preço já a
//                         tem (sem o seed, CEME_SKIP_SEED, falta a versão nova);
//              CONFIRMED  a TAR vem dentro do preço, visto depois de ela mudar;
//              PENDING    o preço é de antes de ela mudar.
// `tarStarts`: os dias em que cada TAR começa, por ordem.
export function tarStatus(t, validFrom, tarStarts, day) {
  const ref = validFrom > day ? validFrom : day;
  const start = tarStarts.findLast(s => s <= ref) ?? tarStarts[0];
  const status = t.kind === 'INDEXED' ? 'AUTO'
    : validFrom < start ? 'PENDING'
    : TAR_ON_TOP.has(t.ceme_id) ? 'AUTO' : 'CONFIRMED';
  return { tarYear: Number(start.slice(0, 4)), tarStatus: status };
}

// Carrega de uma vez tudo o que é preciso para cotar os tarifários numa
// região: versões, preços (do Continente e, nas ilhas, os próprios da
// região), cores das marcas, TAR e promoções. São 6 queries por pedido, em
// vez de várias por tarifário.
//
// Devolve um objecto com funções que já não vão à BD:
//   version(vid) → a linha de tariff_version
//   vidOn(tariffId, day) → a versão em vigor nesse dia, ou null
//   comps(vid)   → { price, act, iec, sup, split } (vê compRows)
//   brand(cemeId), tar(voltage, period, day)
//   promos(t, day) → as promoções em vigor para o tarifário (vê promos.js)
export async function loadPricing(region = 'CONT') {
  const island = region && region !== 'CONT';
  const [versions, rows, regRows, cemes, tars, promoRows] = await Promise.all([
    query('SELECT * FROM tariff_version'),
    query('SELECT * FROM price_component'),
    island ? query('SELECT * FROM price_component_region WHERE region = $1', [region]) : [],
    query('SELECT id, brand_color FROM ceme'),
    tarRows(region),
    query('SELECT * FROM promo'),
  ]);
  const byVersion = new Map();
  // Nas ilhas, as linhas de price_component_region vêm DEPOIS das do
  // Continente; como "a última vence" (em compRows), substituem-nas onde
  // existirem.
  for (const r of [...rows, ...regRows]) {
    if (!byVersion.has(r.tariff_version_id)) byVersion.set(r.tariff_version_id, []);
    byVersion.get(r.tariff_version_id).push(r);
  }
  const versionById = new Map(versions.map(v => [v.id, v]));
  const byTariff = new Map();
  for (const v of versions) {
    if (!byTariff.has(v.tariff_id)) byTariff.set(v.tariff_id, []);
    byTariff.get(v.tariff_id).push(v);
  }
  const vidOn = (tariffId, day) => {
    const all = byTariff.get(tariffId) ?? [];
    const ended = (v) => v.valid_to != null && v.valid_to <= day;
    let best = null;
    for (const v of all) {
      if (v.valid_from <= day && !ended(v) && (!best || v.valid_from > best.valid_from)) best = v;
    }
    const closed = best && all.some(n => !n.campaign && n.valid_from > best.valid_from && ended(n));
    return best && !closed ? best.id : null;
  };
  const brandById = new Map(cemes.map(c => [c.id, c.brand_color]));
  return {
    version: (vid) => versionById.get(vid) ?? null,
    vidOn,
    comps: (vid) => compRows(byVersion.get(vid) ?? [], vid),
    brand: (cemeId) => brandById.get(cemeId) || '#666',
    tar: (voltage, period, day) => pickTar(tars, voltage, period, day),
    promos: (t, day) => promosFor(promoRows, t, day, region),
  };
}

// Cota UM tarifário: devolve os dados para o cartão dele, com o total em €
// e a conta parcela a parcela. Atira erro se faltar algum dado; quem chama
// apanha-o e deixa o tarifário de fora ("quarentena").
//   t:     linha de allTariffs()
//   at:    instante do carregamento; day: o dia dele na região
//   kwh, region
//   omie, omieVazio, omieFora, omieCycles: o OMIE de referência (€/kWh)
//   spot:  { omieKwh, loss } do quarto de hora do carregamento, se houver
//   profile: opcional, o carregamento partido em fatias no tempo,
//          [{ at, kwh, day, spot }] (`day`: o dia da fatia na região; spot
//          como acima, ou null). Cada fatia é cotada no seu período: nos
//          fixos, com o preço do seu dia; nos indexados, com o OMIE, as
//          perdas e a TAR do seu instante (vê quoteSlices). Os campos `prices`, `loss` e
//          `omieRef` continuam a ser os do início (`at`).
//   session: { omieKwh, hours, from, to } (engine/session.js), o OMIE médio
//          das horas da sessão, para os indexados que cobram assim
//          (`billing: 'MEDIA_SESSAO'` no seed). Com ele e um profile, o total
//          é o da média e a conta pela curva vai em `curve`.
//   pricing: o resultado de loadPricing(region)
//   discountKwh: €/kWh a menos no preço final de cada período (uma promoção
//          de ENERGIA, vê promos.js). Os campos `prices` e `split` do cartão
//          ficam os do tarifário; só a conta usa o preço com desconto.
//   freeKwh: os primeiros kWh do carregamento sem energia nem TAR (uma
//          promoção KWH_GRATIS, vê freeFirst).
export function quoteOne(t, { at, day, kwh, region, omie, omieVazio, omieFora, omieCycles, spot, profile, session, discountKwh = 0, freeKwh = 0 }, pricing) {
  const ver = pricing.version(t.vid);
  const { price, act, iec, sup, split } = pricing.comps(t.vid);
  const meta = {
    id: t.id, legacy_id: t.legacy_id ?? null, ceme: t.ceme_name, name: t.name, kind: t.kind, voltage: t.voltage,
    schedule: t.schedule, cycle: t.cycle, green: !!t.green, access: t.access,
    bundle: !!t.bundle, popular: !!t.popular, estimated: /~$/.test(t.name),
    source_url: t.source_url, valid_from: ver?.valid_from || null,
    // O último dia de uma campanha, inclusive (valid_to é exclusivo).
    valid_until: ver?.valid_to ? shiftDays(ver.valid_to, -1) : null,
    newCustomers: !!t.new_customers, audience: t.audience ?? null,
    notes: ver?.notes || null,
    brand: pricing.brand(t.ceme_id),
  };
  if (t.kind === 'FIXED') {
    // O preço final de um fixo não muda com a hora, só com o período, e o
    // quoteSlices já escolhe o período de cada fatia. Mas pode mudar com o
    // dia (a TAR nova a 1 de Janeiro): uma fatia depois da meia-noite leva a
    // versão do seu dia. Se o tarifário acabou entretanto, fica a do início.
    // A activação, o apoio e o IEC são os do início.
    const d = discounted(price, split, discountKwh);
    const byDay = new Map([[day, d]]);
    const priceOn = (sliceDay) => {
      if (!byDay.has(sliceDay)) {
        const vid = pricing.vidOn(t.id, sliceDay) ?? t.vid;
        const c = vid === t.vid ? null : pricing.comps(vid);
        byDay.set(sliceDay, c ? discounted(c.price, c.split, discountKwh) : d);
      }
      return byDay.get(sliceDay);
    };
    const slices = freeFirst(profile ? profile.map(p => ({ at: p.at, kwh: p.kwh, ...priceOn(p.day ?? civilDay(p.at, REGIONS[region].tz)) })) : [{ at, kwh, ...d }], freeKwh);
    const q = quoteSlices({ schedule: t.schedule, cycle: t.cycle, slices, activation: act, support: sup, iec, region });
    return { ...meta, activation: act, iec, prices: price, split, avail: t.regions, ...egmeFlags(act, day), ...q };
  }
  // INDEXADO: calcula o €/kWh de cada período e depois usa a mesma conta dos
  // fixos. Nas ilhas o mercado ibérico não chega; usa-se o OMIE do
  // Continente e o cartão leva o aviso OMIE_CONT_REF.
  const here = REGIONS[region].omieIndexed ? null : 'OMIE_CONT_REF';
  // Um indexado SIMPLES (preço único) precisava de uma regra para a TAR,
  // que é bi-horária. Não há nenhum no seed; se aparecer, fica de quarentena
  // em vez de sair com um preço inventado.
  if (t.schedule === 'SIMPLES') throw new Error('indexado SIMPLES não suportado');
  const vm = vmeta(t.id);
  // Perdas médias de cada período nesse dia (vê engine/losses.js).
  const lossPer = lossByPeriod(t.voltage, at, d => periodForRegion({ region, schedule: t.schedule, cycle: t.cycle, at: d }), `${region}|${t.schedule}|${t.cycle}`);
  // Que OMIE usar em cada período:
  //   SPLIT_VAZIO_FORA: a média desse período no ciclo DO TARIFÁRIO (o vazio
  //     do ciclo semanal não tem as mesmas horas que o do diário). Vem de
  //     `omieCycles[ciclo]`; se não vier, de omieVazio/omieFora; se não, `omie`.
  //   UNICA: `omie` para tudo.
  const agg = ver.omie_aggregation || 'SPLIT_VAZIO_FORA';
  const cyc = (omieCycles && omieCycles[t.cycle]) || {};
  const pair = { vazio: cyc.vazio ?? omieVazio, fora: cyc.fora ?? omieFora };
  const omieForPeriod = (per) => {
    if (agg === 'SPLIT_VAZIO_FORA') return (per === 'VAZIO' ? (pair.vazio ?? omie) : (pair.fora ?? omie));
    return omie;
  };
  // Se há `spot` (o OMIE do quarto de hora do carregamento), é esse que se
  // usa: é o que o CEME cobra de facto. As médias ficam como plano B.
  const spotKwh = spot?.omieKwh ?? null;
  const out = {};
  // Aqui a separação energia + TAR é exacta: a TAR é uma parcela da fórmula.
  const splitIdx = {};
  for (const per of ['VAZIO', 'FORA_VAZIO']) {
    // A TAR é a da região do carregamento. Sem TAR, erro (quarentena).
    const tar = pricing.tar(t.voltage, per, day);
    if (tar == null) throw new ExpectedError(`sem TAR ${region}/${t.voltage}/${per} em ${day}`);
    const price = indexedPrice({ omieEurKwh: spotKwh ?? omieForPeriod(per), kIndex: ver.k_index_eur_mwh ?? 0, cgs: ver.cgs_eur_mwh ?? 0, voltage: t.voltage, tarEurKwh: tar, loss: spot?.loss ?? lossPer?.[per] ?? vm.loss, formula: vm.formula }).price;
    out[per] = price;
    splitIdx[per] = { energy: price - tar, tar };
  }
  const omieRef = spotKwh ?? ((agg === 'SPLIT_VAZIO_FORA') ? (pair.vazio ?? omie) : omie);
  // Com perfil, cada fatia leva o preço do SEU período, calculado com o OMIE
  // do seu quarto de hora (se houver; senão as médias), as perdas desse
  // quarto e a TAR do seu dia (o carregamento pode passar a meia-noite).
  // `avg` ({ omieKwh, loss }): o OMIE e as perdas médios da sessão, iguais
  // para todas as fatias (quem cobra pela média); a TAR fica a de cada fatia.
  const sliceOf = (p, avg = null) => {
    const per = periodForRegion({ region, schedule: t.schedule, cycle: t.cycle, at: p.at });
    const sliceDay = p.day ?? civilDay(p.at, REGIONS[region].tz);
    const tar = pricing.tar(t.voltage, per, sliceDay);
    if (tar == null) throw new ExpectedError(`sem TAR ${region}/${t.voltage}/${per} em ${sliceDay}`);
    const loss = avg ? avg.loss : p.spot ? (lossAt(t.voltage, p.at) ?? vm.loss) : (lossPer?.[per] ?? vm.loss);
    const omieKwh = avg ? avg.omieKwh : p.spot?.omieKwh ?? omieForPeriod(per);
    const price = indexedPrice({ omieEurKwh: omieKwh, kIndex: ver.k_index_eur_mwh ?? 0, cgs: ver.cgs_eur_mwh ?? 0, voltage: t.voltage, tarEurKwh: tar, loss, formula: vm.formula }).price;
    return { at: p.at, kwh: p.kwh, ...discounted({ [per]: price }, { [per]: { energy: price - tar, tar } }, discountKwh), omieKwh, omieSpot: avg ? false : !!p.spot };
  };
  const bySlices = (avg) => {
    const slices = freeFirst(profile.map(p => sliceOf(p, avg)), freeKwh);
    const r = quoteSlices({ schedule: t.schedule, cycle: t.cycle, slices, activation: act, support: sup, iec, region });
    if (r.slices) r.slices.forEach((d, i) => Object.assign(d, { omie: slices[i].omieKwh, omieSpot: slices[i].omieSpot }));
    return r;
  };
  let q, billed = null;
  if (profile) {
    q = bySlices(null);
    // Quem cobra pela média da sessão: o total passa a ser esse, e a conta
    // pela curva de carga fica ao lado, em `curve`, para comparar. As perdas
    // são a média das mesmas horas (o CEME usa um só valor na conta).
    if (vm.billing === 'MEDIA_SESSAO' && session) {
      const loss = sessionLoss(t.voltage, session) ?? vm.loss ?? LOSS_PLACEHOLDER[t.voltage];
      const curve = q;
      q = bySlices({ omieKwh: session.omieKwh, loss });
      billed = {
        sessionOmie: { eurKwh: session.omieKwh, hours: session.hours, from: session.from, to: session.to, loss },
        curve: { totalEur: curve.totalEur, eurKwhNoIva: curve.eurKwhNoIva, parts: curve.parts, ...(curve.slices && { slices: curve.slices }) },
      };
    }
  } else {
    q = quoteSlices({ schedule: t.schedule, cycle: t.cycle, slices: freeFirst([{ at, kwh, ...discounted(out, splitIdx, discountKwh) }], freeKwh), activation: act, support: sup, iec, region });
  }
  return { ...meta, activation: act, iec, prices: out, split: splitIdx, estimated: false, omieRef, k: ver.k_index_eur_mwh, cgs: ver.cgs_eur_mwh, loss: spot?.loss ?? lossPer?.[q.period] ?? vm.loss ?? LOSS_PLACEHOLDER[t.voltage], omieSpot: spotKwh != null, lossByPeriod: lossPer, formula: vm.formula, ...(vm.billing && { billing: vm.billing }), warning: here, avail: t.regions, ...egmeFlags(act, day), ...q, ...billed };
}
