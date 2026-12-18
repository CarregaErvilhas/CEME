// IndexNow (https://www.indexnow.org): avisa o Bing, e os outros motores que
// partilham os avisos entre si, de que URLs voltar a ler. A Google não entra:
// lê o sitemap.xml. Corre no arranque do processo em produção (INDEXNOW=on
// no zerops.yml), ou seja, depois de cada deploy, mas no máximo uma vez a
// cada INDEXNOW_GAP_MS entre todas as instâncias (vê indexNowOnce): um
// restart ou um scale-out não volta a avisar.
//
// A chave não é segredo: é servida em /<chave>.txt para o motor confirmar que
// quem envia controla o domínio. Os outros sites do grupo usam a mesma.
export const INDEXNOW_KEY = '5162276ff8f52857dee877725610e84e';
const ENDPOINT = 'https://api.indexnow.org/indexnow';
export const INDEXNOW_GAP_MS = 6 * 3600_000;
const META_KEY = 'indexnow_at';

// Avisa só se nenhuma instância o fez há menos de INDEXNOW_GAP_MS. A hora
// fica na BD (omie_meta) antes do envio, para as outras instâncias que
// arrancam a seguir não repetirem; duas que arranquem no mesmo instante
// podem ainda avisar as duas, o que o IndexNow aceita.
export async function indexNowOnce(sites, { getMeta, setMeta, now = Date.now, ...opts }) {
  try {
    const last = Number(await getMeta(META_KEY)) || 0;
    if (now() - last < INDEXNOW_GAP_MS) return false;
    await setMeta(META_KEY, String(now()));
  } catch (e) {
    (opts.log ?? console).warn(`[indexnow] sem BD para saber o último aviso: ${e.message}`);
    return false;
  }
  await indexNowSubmit(sites, opts);
  return true;
}

// Um pedido por domínio, porque o IndexNow só aceita URLs do domínio do
// pedido. Uma falha fica no log e não interrompe nada: o sitemap continua lá.
export async function indexNowSubmit(sites, { fetchImpl = fetch, log = console } = {}) {
  for (const { origin, urls } of sites) {
    const host = new URL(origin).host;
    try {
      const res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ host, key: INDEXNOW_KEY, keyLocation: `${origin}/${INDEXNOW_KEY}.txt`, urlList: urls }),
        signal: AbortSignal.timeout(30_000),
      });
      log.log(`[indexnow] ${host}: HTTP ${res.status}, ${urls.length} URLs`);
    } catch (e) {
      log.warn(`[indexnow] ${host}: ${e.message}`);
    }
  }
}
