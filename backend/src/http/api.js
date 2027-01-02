// A API em /v1/*. Tudo aqui pede credencial, menos POST /v1/session (que é
// onde o browser vai buscar a credencial). Vê docs/04-api-auth.md para o
// formato de cada pedido e resposta.
//
// Cada pedido passa por, nesta ordem:
//   1. método certo? (senão 405)
//   2. /v1/session? (emite token e acaba aqui)
//   3. credencial válida? (senão 401)
//   4. dentro do rate limit? (senão 429)
//   5. o handler da rota, em ROUTES.
import { query, get } from '../db.js';
import { indexedPrice, LOSS_PLACEHOLDER } from '../engine/indexed.js';
import { lossAt } from '../engine/losses.js';
import { hourQuarters, sessionHours, sessionOmie } from '../engine/session.js';
import { REGIONS, periodForRegion } from '../engine/regions.js';
import { compareWithFixed, tallyWinners } from '../engine/compare.js';
import { getDaily, getFutures, getQuarters, getStats, SOURCE_LABEL } from '../omie/pipeline.js';
import { civilDay } from '../omie/convert.js';
import { shiftDays, zonedParts } from '../time.js';
import { tarStatus, inForce, allTariffs, comps, compRows, loadPricing, tarFor, quoteOne, today, vmeta } from '../tariffs.js';
import { priceDate } from '../db/seed-data.js';
import { finalTotal, promoOut } from '../promos.js';
import { json, fail, clientIp } from './respond.js';
import { rateBucket, rlHeaders, rateLimited, RATE_DEFAULT } from './ratelimit.js';
import { auth, issueSession } from './auth.js';
import { ExpectedError, failFromError } from './expected.js';

const MAX_BODY = 64 * 1024; // tamanho máximo do corpo de um POST (64 KB)

// Valida um nome de fuso IANA vindo do browser (ex.: 'Europe/Lisbon'). Se
// for inválido, usa UTC.
function validTz(name) {
  if (!name || typeof name !== 'string' || name.length > 64) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return name;
  } catch { return 'UTC'; }
}

// 'HH:MM' de um instante UTC, no fuso pedido.
function fmtTime(utcIso, tz) {
  const { hour, minute } = zonedParts(new Date(utcIso), tz);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// O dia pedido ('AAAA-MM-DD', dia de Lisboa) ou, se não vier, hoje em Lisboa.
function quarterDay(date) {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  return civilDay();
}

const badRegion = (res, headers) => fail(res, 400, 'bad_region', 'region ∈ CONT|MAD|AZO', headers);

// ---- Handlers ----
// Cada um recebe { req, res, url, who, headers } (who = payload da auth;
// headers = os do rate limit, que vão em todas as respostas).

async function health({ res, who, headers }) {
  json(res, 200, { ok: true, as: who.kind, time: new Date().toISOString() }, headers);
}

// Lista fechada do que é público num CEME. Nunca `SELECT *`: uma coluna nova
// na tabela não pode aparecer na API sem passar por aqui. A API não lê
// `ceme_contact`.
export const CEME_PUBLIC_COLS = ['id', 'name', 'brand_color', 'website', 'email', 'phone', 'whatsapp'];

async function cemes({ res, headers }) {
  json(res, 200, { data: await query(`SELECT ${CEME_PUBLIC_COLS.join(', ')} FROM ceme ORDER BY name`) }, headers);
}

// `?legacy_id=92` filtra pelo número da folha original (vê LEGACY_IDS em
// db/seed-data.js). Pode dar dois tarifários, um por tensão.
async function tariffs({ res, url, headers }) {
  const legacy = url.searchParams.get('legacy_id');
  if (legacy != null && !/^\d+$/.test(legacy)) return fail(res, 400, 'bad_legacy_id', 'legacy_id tem de ser um número inteiro', headers);
  const rows = (await allTariffs()).filter(t => legacy == null || t.legacy_id === Number(legacy));
  const versions = new Map((await query('SELECT * FROM tariff_version')).map(v => [v.id, v]));
  json(res, 200, { data: rows.map(t => ({ ...t, version: versions.get(t.vid) ?? null })) }, headers);
}

// As promoções que ainda não acabaram (as que já começaram e as que vão
// começar), com `active` = em vigor hoje. Vê promos.js.
async function promos({ res, headers }) {
  const day = today();
  const rows = await query('SELECT * FROM promo WHERE ends_on >= $1 ORDER BY ceme_id, id', [day]);
  json(res, 200, { data: rows.map(p => ({ ...promoOut(p), active: p.starts_on <= day })) }, headers);
}

async function tar({ res, headers }) {
  json(res, 200, { data: await query('SELECT * FROM tar WHERE valid_from <= $1 AND (valid_to IS NULL OR valid_to > $1)', [today()]) }, headers);
}

// Dados da página /tabela: os tarifários em vigor e os que ainda vão
// começar (`upcoming`), com os preços, sem cálculo nenhum. Os que acabaram
// não aparecem.
async function tabela({ res, headers }) {
  const pricing = await loadPricing('CONT');
  // Preços próprios das ilhas, à parte, por versão: vid → linhas.
  const islandRows = new Map();
  for (const r of await query(
    `SELECT tariff_version_id, region, period, energy_eur_kwh, activation_eur, support_eur, iec_eur_kwh,
            energy_only_eur_kwh, tar_eur_kwh
     FROM price_component_region`)) {
    if (!islandRows.has(r.tariff_version_id)) islandRows.set(r.tariff_version_id, []);
    islandRows.get(r.tariff_version_id).push(r);
  }
  // A primeira versão futura de cada tarifário, para os que ainda não começaram.
  const next = new Map();
  for (const v of await query('SELECT id, tariff_id FROM tariff_version WHERE valid_from > $1 AND (valid_to IS NULL OR valid_to > valid_from) ORDER BY valid_from DESC', [today()])) {
    next.set(v.tariff_id, v.id);
  }
  const tarStarts = (await query('SELECT DISTINCT valid_from FROM tar ORDER BY valid_from')).map(r => r.valid_from);
  const out = [];
  for (const row of await allTariffs()) {
    const upcoming = row.vid == null && next.has(row.id);
    if (row.vid == null && !upcoming) continue; // campanha acabada
    const t = upcoming ? { ...row, vid: next.get(row.id) } : row;
    const ver = pricing.version(t.vid);
    const cp = pricing.comps(t.vid);
    // { MAD: { prices, split }, … }. Só aparece para quem cobra diferente lá.
    const regRows = islandRows.get(t.vid) ?? [];
    const regionPrices = {};
    for (const region of [...new Set(regRows.map(r => r.region))].sort()) {
      const rp = compRows(regRows.filter(r => r.region === region), t.vid);
      regionPrices[region] = { prices: rp.price, split: rp.split };
    }
    out.push({
      id: t.id, legacy_id: t.legacy_id ?? null,
      ceme: t.ceme_name, name: t.name, kind: t.kind, voltage: t.voltage,
      schedule: t.schedule, cycle: t.cycle, green: t.green, bundle: t.bundle,
      popular: t.popular, access: t.access, newCustomers: !!t.new_customers,
      audience: t.audience ?? null,
      // Datas só nas campanhas e nos que ainda não começaram; `validUntil` é
      // o último dia, inclusive.
      upcoming, validFrom: ver.campaign || upcoming ? ver.valid_from : null,
      validUntil: ver.valid_to ? shiftDays(ver.valid_to, -1) : null,
      prices: cp.price, activation: cp.act, iec: cp.iec, split: cp.split,
      ...tarStatus(t, priceDate(t.id, ver.valid_from), tarStarts, today()),
      ...(Object.keys(regionPrices).length ? { regionPrices } : {}),
    });
  }
  const ver = await get(
    // As campanhas têm datas próprias (na coluna Validade) e não contam aqui.
    'SELECT MAX(valid_from) AS d FROM tariff_version WHERE campaign = 0 AND valid_from <= $1 AND (valid_to IS NULL OR valid_to > $1)', [today()]);
  json(res, 200, { at: ver?.d ?? null, data: out }, headers);
}

// As três rotas do OMIE só leem do pipeline. Se o pipeline falhar (fonte em
// baixo e nada na BD), respondem 502.
const omieRoute = (load, what) => async ({ res, url, headers }) => {
  try { json(res, 200, await load(url), headers); }
  catch (e) { failFromError(res, e, headers, { where: `omie ${what}`, status: 502, code: 'omie_unavailable', message: `${what} indisponíveis` }); }
};
const omieDaily = omieRoute((url) => {
  const nDays = Number(url.searchParams.get('days') || 60);
  return getDaily(Number.isFinite(nDays) ? Math.min(120, Math.max(7, Math.trunc(nDays))) : 60);
}, 'séries');
const omieFutures = omieRoute(() => getFutures(), 'futuros');
const omieStats = omieRoute(() => getStats(), 'estatísticas');

// A versão de um tarifário em vigor num dia (hoje por omissão; ou, se ainda
// nenhuma começou e `orNext`, a próxima).
async function currentVersion(tariffId, orNext = false, day = today()) {
  return await get(
    `SELECT * FROM tariff_version v WHERE v.tariff_id = $1 AND ${inForce('v', '$2')}
      ORDER BY v.valid_from DESC LIMIT 1`, [tariffId, day]
  ) || (orNext ? await get(
    `SELECT * FROM tariff_version WHERE tariff_id = $1 AND valid_from > $2 AND (valid_to IS NULL OR valid_to > valid_from)
      ORDER BY valid_from ASC LIMIT 1`, [tariffId, day]
  ) : null);
}

// O fixo escolhido no comparador, cotado na região com a versão em vigor no
// dia `day`. null se não existir, se não tiver versão nesse dia ou se não
// tiver preços (a página esconde então as colunas de comparação).
async function fixedForCompare(fixId, region, day) {
  if (!fixId) return null;
  const ft = await get('SELECT t.*, c.name AS ceme_name FROM tariff t JOIN ceme c ON c.id = t.ceme_id WHERE t.id = $1', [fixId]);
  if (!ft) return null;
  const fv = await currentVersion(ft.id, false, day);
  const price = fv ? (await comps(fv.id, region)).price : null;
  if (!price || !Object.keys(price).length) return null;
  return {
    price,
    info: { id: ft.id, name: ft.name, ceme: ft.ceme_name || ft.ceme_id, voltage: ft.voltage, schedule: ft.schedule, cycle: ft.cycle },
  };
}

// Os 96 quartos de hora de um dia com o preço de um indexado e, se vier
// `fixed`, quem ganha em cada quarto contra esse fixo.
// Parâmetros: tariff, region, date (dia de Lisboa), fixed, tz (fuso em que
// se mostram as horas).
async function indexedQuarters({ res, url, headers }) {
  const tid = url.searchParams.get('tariff'), region = url.searchParams.get('region') || 'CONT';
  const tz = validTz(url.searchParams.get('tz'));
  if (!Object.hasOwn(REGIONS, region)) return badRegion(res, headers);
  const t = (await query('SELECT * FROM tariff WHERE id = $1', [tid || ''])).find(x => x.kind === 'INDEXED')
    || (await query("SELECT * FROM tariff WHERE kind = 'INDEXED' ORDER BY id LIMIT 1"))[0];
  if (!t) return fail(res, 404, 'no_indexed', 'sem tarifário indexado', headers);
  // Os dois tarifários cotam-se com a versão em vigor no dia pedido, como a
  // TAR e o OMIE: um dia passado com o preço de hoje compara coisas que nunca
  // existiram juntas (a miio mudou de preço a 01/12).
  const day = quarterDay(url.searchParams.get('date'));
  const ver = await currentVersion(t.id, true, day);
  if (!ver) return fail(res, 404, 'no_indexed_version', 'sem versão em vigor do tarifário indexado', headers);
  const fix = await fixedForCompare(url.searchParams.get('fixed'), region, day);

  let q;
  try { q = await getQuarters(day); }
  catch (e) { return failFromError(res, e, headers, { where: 'indexed quarters', status: 502, code: 'omie_unavailable', message: 'OMIE indisponível' }); }

  try {
    const vm = vmeta(t.id);
    // A TAR só depende do período, por isso lê-se uma vez por período.
    const tarByPeriod = {};
    for (const per of ['VAZIO', 'FORA_VAZIO', 'UNICO']) {
      tarByPeriod[per] = await tarFor(region, t.voltage, per, q.date);
    }
    const withP = q.rows.map(r => {
      const at = new Date(r.utc);
      // O período de cada quarto, calculado à parte para o indexado e para
      // o fixo (os ciclos deles podem ser diferentes).
      const period = periodForRegion({ region, schedule: t.schedule, cycle: t.cycle, at });
      const fixPeriod = fix ? periodForRegion({ region, schedule: fix.info.schedule, cycle: fix.info.cycle, at }) : null;
      // Preço do indexado neste quarto, com a TAR da região e as perdas do
      // próprio quarto.
      const tarEurKwh = tarByPeriod[period];
      if (tarEurKwh == null) throw new ExpectedError(`sem TAR ${region}/${t.voltage}/${period} em ${q.date}`);
      const loss = lossAt(t.voltage, r.utc) ?? vm.loss;
      const { price } = indexedPrice({ omieEurKwh: r.pt / 1000, kIndex: ver.k_index_eur_mwh ?? 0, cgs: ver.cgs_eur_mwh ?? 0, voltage: t.voltage, tarEurKwh, loss, formula: vm.formula });
      return {
        start: fmtTime(r.utc, tz), end: fmtTime(new Date(at.getTime() + 15 * 60000).toISOString(), tz),
        period, fixPeriod, omieMwh: r.pt, utc: r.utc, src: r.src, est: !!r.est,
        loss, price: Math.round(price * 10000) / 10000,
      };
    });
    // Quem ganha em cada quarto (engine/compare.js).
    const comp = compareWithFixed(withP, fix?.price ?? null);
    // Os 8 quartos mais baratos, identificados pelo instante (em outubro há
    // duas "01:00").
    const cheap = new Set([...comp].sort((x, y) => x.price - y.price).slice(0, 8).map(x => x.utc));
    json(res, 200, {
      date: q.date, tariff: t.id, name: t.name, region, k: ver.k_index_eur_mwh, cgs: ver.cgs_eur_mwh,
      // Média das perdas dos quartos (cada quarto usa a sua).
      loss: withP.length && withP.every(x => x.loss != null)
        ? withP.reduce((a, x) => a + x.loss, 0) / withP.length
        : (vm.loss ?? LOSS_PLACEHOLDER[t.voltage]),
      source: SOURCE_LABEL,
      // estimated: o dia todo é estimativa; estimatedFrom: a hora a partir da
      // qual passa a ser (tipicamente 23:00, vê docs/03).
      estimated: q.rows.length > 0 && q.rows.every(r => r.est),
      estimatedFrom: q.rows.some(r => r.est) && !q.rows.every(r => r.est) ? withP.find(x => x.est).start : null,
      days: q.days, fixed: fix?.info ?? null,
      warning: REGIONS[region].omieIndexed ? null : 'OMIE_CONT_REF',
      wins: tallyWinners(comp),
      quarters: comp.map(x => ({ ...x, cheap: cheap.has(x.utc) })),
    }, headers);
  } catch (e) { failFromError(res, e, headers, { where: 'indexed' }); }
}

// Lê o corpo de um POST até MAX_BODY bytes. Devolve o texto, ou null se
// passou do limite (para de consumir pedaços de imediato e pausa o stream).
// Conta bytes e descodifica tudo de uma vez no fim, para um carácter de vários
// bytes partido entre dois pedaços não se estragar.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    const finish = (fn, v) => { if (done) return; done = true; fn(v); };
    const onData = c => {
      if (done) return;
      const buf = typeof c === 'string' ? Buffer.from(c) : c;
      size += buf.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        req.off('data', onData);
        req.pause();
        finish(resolve, null);
        return;
      }
      chunks.push(buf);
    };
    req.on('data', onData);
    req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => finish(reject, err));
  });
}

// Valida o corpo do /v1/simulate. Devolve { ok: true, value } com os campos
// normalizados, ou { ok: false, code, message }.
function parseSimulate(body) {
  let parsed;
  try { parsed = JSON.parse(body || '{}'); } catch { return { ok: false, code: 'bad_request', message: 'corpo JSON inválido' }; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, code: 'bad_request', message: 'corpo deve ser um objeto JSON' };
  }
  const { region = 'CONT', omie = 0.20, omieVazio, omieFora, omieCycles, useSpot, detail } = parsed;
  let { kwh = 40, at } = parsed;
  if (!Object.hasOwn(REGIONS, region)) return { ok: false, code: 'bad_region', message: 'region ∈ CONT|MAD|AZO' };
  // `profile` (opcional): o carregamento partido em fatias, [{ at, kwh }] por
  // ordem de tempo. Quando vem, manda: kwh é a soma e at a primeira fatia.
  const prof = parseProfile(parsed.profile);
  if (prof && !prof.ok) return prof;
  const profile = prof ? prof.value : null;
  if (profile) { kwh = profile.reduce((a, p) => a + p.kwh, 0); at = profile[0].at; }
  if (typeof kwh !== 'number' || !Number.isFinite(kwh) || kwh <= 0 || kwh > 1000) {
    return { ok: false, code: 'bad_kwh', message: 'kwh deve ser um número maior que 0 e até 1000' };
  }
  const now = at != null ? new Date(at) : new Date();
  if (Number.isNaN(now.getTime())) return { ok: false, code: 'bad_at', message: 'at deve ser uma data ISO válida' };
  // O mesmo intervalo das fatias do profile: fora dele não há versões nem
  // TAR, e a resposta cairia em silêncio na mais próxima.
  if (now.getUTCFullYear() < MIN_YEAR || now.getUTCFullYear() > MAX_YEAR) {
    return { ok: false, code: 'bad_at', message: `at fora do intervalo ${MIN_YEAR}..${MAX_YEAR}` };
  }
  const omieVals = [['omie', omie], ['omieVazio', omieVazio], ['omieFora', omieFora]];
  if (omieCycles != null) {
    if (typeof omieCycles !== 'object' || Array.isArray(omieCycles)
      || Object.keys(omieCycles).some(c => c !== 'DIARIO' && c !== 'SEMANAL')) {
      return { ok: false, code: 'bad_omie', message: 'omieCycles: { DIARIO?, SEMANAL? } com { vazio, fora } em €/kWh' };
    }
    for (const [c, v] of Object.entries(omieCycles)) {
      if (typeof v !== 'object' || v === null) return { ok: false, code: 'bad_omie', message: `omieCycles.${c} deve ser { vazio, fora }` };
      omieVals.push([`omieCycles.${c}.vazio`, v.vazio], [`omieCycles.${c}.fora`, v.fora]);
    }
  }
  // Só falta quem não vem (undefined): um `null` explícito é um valor mau, e
  // não 0, que daria um preço indexado barato e plausível.
  for (const [nome, v] of omieVals) {
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
      return { ok: false, code: 'bad_omie', message: `${nome} deve ser um número (€/kWh) positivo` };
    }
  }
  // `monthKwh` (opcional): { id do tarifário: kWh já carregados este mês com
  // ele }, para as promoções KWH_GRATIS. Quem chama é que sabe (o simulador
  // não guarda nada sobre ninguém).
  const { monthKwh } = parsed;
  if (monthKwh != null) {
    const entries = typeof monthKwh === 'object' && !Array.isArray(monthKwh) ? Object.entries(monthKwh) : null;
    if (!entries || entries.length > 100 || entries.some(([k, v]) => k.length > 64 || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100000)) {
      return { ok: false, code: 'bad_month_kwh', message: 'monthKwh: { id do tarifário: kWh ≥ 0 }, até 100 entradas' };
    }
  }
  return { ok: true, value: { kwh, now, region, omie, omieVazio, omieFora, omieCycles, useSpot: useSpot === true, profile, detail: detail === true, monthKwh: monthKwh ?? null } };
}

// Valida o `profile` do /v1/simulate. Cada fatia é cotada no seu instante
// `at` (período, quarto de hora OMIE, TAR do dia), por isso quem chama deve
// partir o carregamento nas fronteiras dos quartos de hora (:00, :15, :30,
// :45 UTC): uma fatia que atravesse uma fronteira é cotada toda no início.
const MAX_SLICES = 400; // 100 horas em quartos de hora
const MAX_PROFILE_SPAN_MS = 100 * 3600000;
const MIN_YEAR = 2020, MAX_YEAR = 2035;
function parseProfile(profile) {
  if (profile == null) return null;
  const bad = (message) => ({ ok: false, code: 'bad_profile', message });
  if (!Array.isArray(profile) || !profile.length || profile.length > MAX_SLICES) return bad(`profile deve ter 1 a ${MAX_SLICES} fatias { at, kwh }`);
  const out = [];
  for (const [i, p] of profile.entries()) {
    if (typeof p !== 'object' || p === null) return bad(`profile[${i}] deve ser { at, kwh }`);
    const d = new Date(p.at);
    if (p.at == null || Number.isNaN(d.getTime())) return bad(`profile[${i}].at deve ser uma data ISO válida`);
    const y = d.getUTCFullYear();
    if (y < MIN_YEAR || y > MAX_YEAR) return bad(`profile[${i}].at fora do intervalo ${MIN_YEAR}..${MAX_YEAR}`);
    if (typeof p.kwh !== 'number' || !Number.isFinite(p.kwh) || p.kwh < 0) return bad(`profile[${i}].kwh deve ser um número ≥ 0`);
    if (out.length && d <= out.at(-1).at) return bad('as fatias do profile devem vir por ordem de tempo, sem repetir instantes');
    out.push({ at: d, kwh: p.kwh });
  }
  if (out.at(-1).at.getTime() - out[0].at.getTime() > MAX_PROFILE_SPAN_MS) {
    return bad('o profile não pode ultrapassar 100 horas entre a primeira e a última fatia');
  }
  const total = out.reduce((a, p) => a + p.kwh, 0);
  if (!(total > 0) || total > 1000) return bad('a soma dos kwh do profile deve ser maior que 0 e até 1000');
  return { ok: true, value: out };
}

// O OMIE do quarto de hora que contém `now`, ou null se não houver.
//   days: Map opcional dia → Promise(getQuarters), para um profile não ler
//   o mesmo dia uma vez por fatia.
async function spotAt(now, days) {
  try {
    const day = civilDay(now);
    let qp = days?.get(day);
    if (!qp) { qp = getQuarters(day); days?.set(day, qp); }
    const qs = await qp;
    const r = qs.rows.find(x => { const t0 = Date.parse(x.utc); return t0 <= now.getTime() && now.getTime() < t0 + 15 * 60000; });
    if (r && Number.isFinite(r.pt)) return { omieKwh: r.pt / 1000, utc: r.utc };
  } catch (e) { console.warn('[ceme-v2] simulate: sem OMIE do quarto, a usar médias:', e.message); }
  return null;
}

// O que uma promoção faz a este carregamento, para juntar à sua linha:
//   ENERGIA     totalEur: o CEME com o desconto (sem OPC, como o do tarifário)
//   FINAL       totalEur: o carregamento todo, OPC incluído
//   KWH_GRATIS  totalEur com os kWh grátis que ainda sobram este mês, e
//               freeKwhLeft; monthKwhKnown diz se quem chama disse quanto já
//               gastou (senão conta-se o mês todo por gastar)
//   OPC         nada: só a percentagem, que vai em promoOut
//   OPC_FIXO    nada: só o preço por kWh do operador, que vai em promoOut
function promoQuote(p, t, input, pricing, q, monthKwh) {
  if (p.target === 'ENERGIA') return { totalEur: quoteOne(t, { ...input, discountKwh: p.eur_kwh }, pricing).totalEur };
  if (p.target === 'FINAL') return { totalEur: finalTotal(input.kwh, p.eur_kwh) };
  if (p.target === 'KWH_GRATIS') {
    const used = monthKwh?.[t.id];
    const left = Math.max(0, p.free_kwh - (used ?? 0));
    const totalEur = left > 0 ? quoteOne(t, { ...input, freeKwh: left }, pricing).totalEur : q.totalEur;
    return { totalEur, freeKwhLeft: Math.round(left * 1000) / 1000, monthKwhKnown: used != null };
  }
  return {};
}

// Cota todos os tarifários para um carregamento e devolve-os do mais barato
// para o mais caro.
async function simulate({ req, res, headers }) {
  const body = await readBody(req);
  if (body == null) return fail(res, 413, 'payload_too_large', `corpo > ${MAX_BODY} bytes`, { ...headers, connection: 'close' });
  const p = parseSimulate(body);
  if (!p.ok) return fail(res, 400, p.code, p.message, headers);
  const { kwh, now, region, omie, omieVazio, omieFora, omieCycles, useSpot, detail, monthKwh } = p.value;
  let { profile } = p.value;
  try {
    // O dia do carregamento na região escolhe a versão e a TAR em vigor.
    const day = civilDay(now, REGIONS[region].tz);
    const list = await allTariffs(day);
    // E o dia de cada fatia escolhe os dela: o carregamento pode passar a meia-noite.
    if (profile) profile = profile.map(x => ({ ...x, day: civilDay(x.at, REGIONS[region].tz) }));
    // useSpot: usa o OMIE do quarto de hora do carregamento nos indexados.
    // Se não houver, ficam as médias.
    const days = new Map();
    const spot = useSpot ? await spotAt(now, days) : null;
    // Com profile, cada fatia leva o OMIE do seu quarto (ou null: médias).
    if (profile && useSpot) profile = await Promise.all(profile.map(async x => ({ ...x, spot: await spotAt(x.at, days) })));
    // E o OMIE médio das horas da sessão, para os indexados que cobram pela
    // média (vê engine/session.js). null se faltar algum quarto dessas horas.
    let session = null;
    if (profile && useSpot) {
      const hours = sessionHours(profile[0].at, profile.at(-1).at);
      const qs = hourQuarters(hours);
      const spots = new Map((await Promise.all(qs.map(q => spotAt(new Date(q), days)))).map((s, i) => [qs[i], s?.omieKwh]));
      session = sessionOmie(hours, q => spots.get(q));
    }
    // Cota cada tarifário. Se um falhar (dados errados, falta de TAR), fica
    // de fora com um aviso no log e os outros seguem ("quarentena").
    const pricing = await loadPricing(region);
    // Sem versão em vigor nesse dia (campanha acabada): fica de fora sem
    // aviso. A quarentena é para dados errados, não para o calendário.
    const results = list.filter(t => t.vid != null).map(t => {
      try {
        const input = { at: now, day, kwh, region, omie, omieVazio, omieFora, omieCycles, spot: spot && { ...spot, loss: lossAt(t.voltage, now) }, profile, session };
        const q = quoteOne(t, input, pricing);
        // O detalhe por fatia só vai se for pedido (são N fatias × cada tarifário).
        if (!detail) { delete q.slices; if (q.curve) delete q.curve.slices; }
        // As promoções deste tarifário nesse dia, à parte: quase todas valem
        // só numa rede de postos, e o simulador não sabe em qual carregas.
        const ps = pricing.promos(t, day);
        if (ps.length) q.promos = ps.map(p => ({ ...promoOut(p), ...promoQuote(p, t, input, pricing, q, monthKwh) }));
        return q;
      } catch (e) {
        console.warn(`[ceme-v2] tarifário em quarentena: ${t.id}: ${e.message}`);
        return null;
      }
    });
    const data = results.filter(Boolean).sort((x, y) => x.totalEur - y.totalEur);
    const avg = data.length ? data.reduce((s, q) => s + q.totalEur, 0) / data.length : 0;
    json(res, 200, { at: now.toISOString(), kwh, region, omieRef: spot ? spot.omieKwh : omie, omieSpot: spot ? { utc: spot.utc, eurKwh: spot.omieKwh } : null,
      ...(profile && { profile: { slices: profile.length, from: profile[0].at.toISOString(), to: profile.at(-1).at.toISOString(), withSpot: profile.filter(x => x.spot).length } }),
      ...(profile && useSpot && { sessionOmie: session && { eurKwh: session.omieKwh, hours: session.hours, from: session.from, to: session.to } }),
      avg: Math.round(avg * 100) / 100, data }, headers);
  } catch (e) { failFromError(res, e, headers, { where: 'simulate' }); }
}

// As rotas: caminho → { método aceite, handler }. Um GET aceita também HEAD.
const ROUTES = {
  '/v1/health': { method: 'GET', handler: health },
  '/v1/cemes': { method: 'GET', handler: cemes },
  '/v1/tariffs': { method: 'GET', handler: tariffs },
  '/v1/tar': { method: 'GET', handler: tar },
  '/v1/promos': { method: 'GET', handler: promos },
  '/v1/tabela': { method: 'GET', handler: tabela },
  '/v1/omie/daily': { method: 'GET', handler: omieDaily },
  '/v1/omie/futures': { method: 'GET', handler: omieFutures },
  '/v1/omie/stats': { method: 'GET', handler: omieStats },
  '/v1/indexed/quarters': { method: 'GET', handler: indexedQuarters },
  '/v1/session': { method: 'POST', handler: null }, // tratada antes da auth
  '/v1/simulate': { method: 'POST', handler: simulate },
};

// A mensagem do 401 diz qual foi o problema da credencial (o código é sempre
// `unauthorized`). Chave revogada, expirada ou desconhecida dão a mesma, para
// não revelar quais chaves existiram.
const AUTH_MESSAGES = {
  missing: 'falta Authorization (Bearer ou X-API-Key)',
  invalid_key: 'X-API-Key inválida, revogada ou expirada',
  expired: 'token expirado; pede outro em POST /v1/session',
  invalid_token: 'token Bearer inválido',
};

export async function serveApi(req, res, url) {
  // A API é para programas, não para resultados de pesquisa. Um cabeçalho e não
  // um Disallow no robots.txt (vê robots() em pages.js).
  res.setHeader('x-robots-tag', 'noindex');
  // Fora de /v1/ não há API nenhuma a esconder: um endereço que não existe é um 404.
  if (!url.pathname.startsWith('/v1/')) return fail(res, 404, 'not_found', url.pathname);
  const route = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : null;
  // Método errado: 405, com o cabeçalho `allow` a dizer o certo. Só o
  // /v1/session (público) responde antes da credencial; nas outras rotas, um
  // 405 sem credencial diria que caminhos existem, e um desconhecido dá 401.
  const wrongMethod = route && req.method !== route.method && !(route.method === 'GET' && req.method === 'HEAD');
  const methodNotAllowed = () => fail(res, 405, 'method_not_allowed', `${req.method} em ${url.pathname}; usar ${route.method}`, { allow: route.method });
  if (url.pathname === '/v1/session') return wrongMethod ? methodNotAllowed() : issueSession(req, res);

  // Qualquer outro caminho de /v1/ (mesmo um que não existe) pede credencial:
  // um desconhecido sem credencial dá 401, não 404.
  const a = await auth(req);
  if (!a.ok && a.error === 'rate_limited') return rateLimited(res, a.rl, a.limit);
  if (!a.ok) return fail(res, 401, 'unauthorized', AUTH_MESSAGES[a.error] || AUTH_MESSAGES.invalid_token);

  // Rate limit, depois da auth: por chave (API key) ou por IP (sessão web).
  const thirdParty = a.payload.kind === 'THIRD_PARTY';
  const limit = thirdParty && a.payload.rate_limit != null ? Number(a.payload.rate_limit) : RATE_DEFAULT;
  const rl = rateBucket(thirdParty ? `client:${a.payload.clientId ?? a.payload.key}` : `ip:${clientIp(req)}`, limit);
  if (!rl.allowed) return rateLimited(res, rl, limit);
  if (wrongMethod) return methodNotAllowed();
  const headers = rlHeaders(rl, limit);

  if (!route) return fail(res, 404, 'not_found', url.pathname, headers);
  return route.handler({ req, res, url, who: a.payload, headers });
}
