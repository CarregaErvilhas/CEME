// O site: ficheiros estáticos e páginas HTML. Nada disto pede credencial
// (a API sim, vê api.js).
//
// servePage(req, res, url) devolve true se o pedido era para uma página ou
// ficheiro daqui (e já respondeu), ou false para o router seguir para a API.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fail } from './respond.js';
import { prerender } from './prerender.js';
import { INDEXNOW_KEY } from './indexnow.js';

const FRONTEND = new URL('../../../frontend/', import.meta.url);
const NOSNIFF = { 'x-content-type-options': 'nosniff' };
// JS/CSS estáticos: o browser guarda-os mas pergunta sempre (`no-cache`,
// isto é, max-age=0 com revalidação), por isso nunca fica com uma versão
// antiga depois de um deploy; com o ETag, o que não mudou volta como 304 sem
// corpo. `no-cache` nas páginas HTML permite bfcache.
const NO_STORE = { 'cache-control': 'no-cache' };
const HTML_CACHE = { 'cache-control': 'no-cache' };
const ICON = { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400, immutable' };
// As mascotes do /grupo podem mudar com um deploy (o endereço não leva hash),
// por isso guardam-se um dia mas sem `immutable`.
const MASCOT = { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' };
// A fonte do grupo (Nunito, do kit da marca). Como as mascotes, o
// endereço não leva hash: guarda-se um dia, sem `immutable`.
const FONT = { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=86400' };
const JS = { 'content-type': 'text/javascript; charset=utf-8', ...NO_STORE };

// As mascotes que o scripts/brand.mjs copiou do kit da marca. Sem a pasta (um
// clone onde ele ainda não correu) o site arranca e as mascotes dão 404.
const MASCOTS = (() => {
  try { return readdirSync(new URL('grupo/', FRONTEND)).filter(f => /^[a-z0-9]+\.svg$/.test(f)); } catch { return []; }
})();

// Ficheiros estáticos: caminho pedido → ficheiro em frontend/ e cabeçalhos.
// Alguns têm dois caminhos (ex.: /sw.js e /service-worker.js).
const STATIC = {
  '/strings.js': { file: 'strings.js', headers: JS },
  '/tz.js': { file: 'tz.js', headers: JS },
  '/pwa.js': { file: 'pwa.js', headers: JS },
  // Os sites do grupo, para a página /grupo (gerado por scripts/brand.mjs).
  '/grupo.js': { file: 'grupo.js', headers: JS },
  '/install.js': { file: 'install.js', headers: JS },
  '/vizinho.js': { file: 'vizinho.js', headers: JS },
  '/vizinho.css': { file: 'vizinho.css', headers: { 'content-type': 'text/css; charset=utf-8', ...NO_STORE } },
  '/license-bar.js': { file: 'license-bar.js', headers: JS },
  '/license-bar.css': { file: 'license-bar.css', headers: { 'content-type': 'text/css; charset=utf-8', ...NO_STORE } },
  '/group.json': { file: 'group.json', headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE } },
  '/api.js': { file: 'api.js', headers: JS },
  '/theme.js': { file: 'theme.js', headers: JS },
  '/a11y.js': { file: 'a11y.js', headers: JS },
  '/a11y.css': { file: 'a11y.css', headers: { 'content-type': 'text/css; charset=utf-8', ...NO_STORE } },
  '/install.css': { file: 'install.css', headers: { 'content-type': 'text/css; charset=utf-8', ...NO_STORE } },
  '/pages.css': { file: 'pages.css', headers: { 'content-type': 'text/css; charset=utf-8', ...NO_STORE } },
  // PWA (app instalável): manifest, service worker e ícones.
  '/manifest.webmanifest': { file: 'manifest.webmanifest', headers: { 'content-type': 'application/manifest+json; charset=utf-8', ...NO_STORE } },
  '/manifest.json': { file: 'manifest.webmanifest', headers: { 'content-type': 'application/manifest+json; charset=utf-8', ...NO_STORE } },
  '/sw.js': { file: 'sw.js', headers: { ...JS, 'service-worker-allowed': '/' } },
  '/service-worker.js': { file: 'sw.js', headers: { ...JS, 'service-worker-allowed': '/' } },
  '/icon-192.png': { file: 'icon-192.png', headers: ICON, missing: 404 },
  '/icon-512.png': { file: 'icon-512.png', headers: ICON, missing: 404 },
  '/icon-180.png': { file: 'icon-180.png', headers: ICON, missing: 404 },
  '/icon-32.png': { file: 'icon-32.png', headers: ICON, missing: 404 },
  // 64 e 96 px: o logo das páginas (28 px) usa-os em ecrãs 2x e 3x (srcset).
  '/icon-64.png': { file: 'icon-64.png', headers: ICON, missing: 404 },
  '/icon-96.png': { file: 'icon-96.png', headers: ICON, missing: 404 },
  '/icon-maskable-512.png': { file: 'icon-maskable-512.png', headers: ICON, missing: 404 },
  // O ícone das abas em SVG, com regras próprias para o tema escuro do browser
  // (prefers-color-scheme dentro do ficheiro). O Safari ignora-as e mostra o
  // claro. As páginas só declaram mais o PNG de 32 px, para quem não lê SVG: um
  // rel="icon" de 96 px ou mais seria o ícone grande do Firefox (atalhos da nova
  // aba), que não segue o tema. O de 192 fica só no manifest.
  '/icon.svg': { file: 'icon.svg', headers: { ...ICON, 'content-type': 'image/svg+xml' }, missing: 404 },
  // Imagem das pré-visualizações de links (WhatsApp, Facebook, X).
  '/og.png': { file: 'og.png', headers: ICON, missing: 404 },
  // Browsers, leitores de feeds e crawlers pedem /favicon.ico sem olhar para o
  // <link rel="icon"> das páginas. Sem esta rota caía na API e levava um 401.
  // Um PNG servido neste caminho é aceite por todos os browsers atuais.
  '/favicon.ico': { file: 'icon-32.png', headers: ICON, missing: 404 },
  // A fonte Nunito, carregada pelo @font-face das páginas, com a licença OFL ao
  // lado (quem serve a fonte serve a licença).
  '/fonts/nunito-latin.woff2': { file: 'fonts/nunito-latin.woff2', headers: FONT, missing: 404 },
  '/fonts/OFL-Nunito.txt': { file: 'fonts/OFL-Nunito.txt', headers: { ...FONT, 'content-type': 'text/plain; charset=utf-8' }, missing: 404 },
  // As mascotes dos sites do grupo, na página /grupo. São marca de cada site.
  ...Object.fromEntries(MASCOTS.map(f =>
    [`/grupo/${f}`, { file: `grupo/${f}`, headers: MASCOT, missing: 404 }])),
};

// Cabeçalhos de segurança de todas as páginas HTML (vê sendHtml).
//   CSP: tudo vem do próprio site (scripts, CSS, o fetch à API, o service
//   worker). Os scripts inline correm só se o hash deles estiver no
//   cabeçalho (inlineScriptHashes, calculado em cada resposta: o
//   window.__LANG__ muda com a língua). Um <script> que alguém consiga
//   injectar não tem hash e não corre, e um onclick= escrito no HTML também
//   não: os cliques ligam-se em JavaScript (data-action no index.html). Fecha
//   ainda scripts e CSS de outros domínios, <base>, <object>, formulários para
//   fora e o site dentro de iframes de outros (clickjacking). Os estilos inline
//   (style=) continuam permitidos. Uma página que passe a carregar algo de
//   outro domínio tem de o acrescentar aqui (o teste em server.test.js avisa).
//   frame-ancestors 'self' (e X-Frame-Options, para browsers antigos): nenhum
//   site embebe o comparador. Se um dia o ocarroeletrico.com o fizer, o
//   domínio dele entra aqui.
//   Permissions-Policy: nenhuma página usa câmara, microfone, localização,
//   pagamentos nem USB.
//   O HSTS não está aqui: põe-no a Cloudflare (infra.md, secção 3).
const csp = scriptHashes => `default-src 'self'; script-src 'self' ${scriptHashes.join(' ')}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`;
const PAGE_SECURITY = {
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
};

// Os hashes ('sha256-…') dos scripts inline que o browser vai executar, tal
// como a página sai: sem src e sem type, ou com um type de JavaScript. O
// JSON-LD (application/ld+json) não é executado, por isso não conta. O texto
// é o que fica entre <script…> e o primeiro </script>, como o browser o lê.
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;
const isJs = attrs => {
  const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
  return !type || /^(text|application)\/(java|ecma)script$|^module$/i.test(type);
};
export const inlineScriptHashes = html => [...new Set([...html.matchAll(INLINE_SCRIPT)]
  .filter(m => isJs(m[1]))
  .map(m => `'sha256-${createHash('sha256').update(m[2]).digest('base64')}'`))];

// /.well-known/security.txt (RFC 9116): a quem escrever se encontrares um
// problema de segurança. O Expires é obrigatório e uma data fixa apodrecia,
// por isso cada resposta conta 180 dias a partir de hoje. O Canonical usa o
// domínio público (não o Host do pedido, que o cliente pode inventar).
const securityTxt = origin => [
  'Contact: mailto:info@ocarroeletrico.com',
  `Expires: ${new Date(Date.now() + 180 * 86_400_000).toISOString()}`,
  `Canonical: ${origin}/.well-known/security.txt`,
  'Preferred-Languages: pt, en',
  '',
].join('\n');

// robots.txt: tudo aberto. A /tabela e a API ficam fora dos motores de busca
// pelo cabeçalho x-robots-tag, não por um Disallow: na /tabela anunciava-a, e
// no /v1/ impedia-os de carregar os preços que o /simulador pede à API (viam a
// página com um erro no lugar do ranking). O Sitemap tem de ser um URL
// absoluto; o domínio OMIE não tem um, porque a página de lá não se indexa.
const robots = host => 'User-agent: *\nAllow: /\n' + (host === OMIE_HOST ? '' : `Sitemap: ${PUBLIC_ORIGIN}/sitemap.xml\n`);

// /llms.txt (https://llmstxt.org): o que o site é e onde está cada coisa, em
// Markdown curto, para quem lê o site por um assistente ou ferramenta de
// código. É em inglês, como o guia da API. Os links levam o domínio do pedido.
// Os valores (preços, contagens) não se copiam para aqui: vêm da API.
const llmsTxt = (origin, omieHost) => (omieHost ? `# OMIE statistics (Portugal)

> Monthly averages of the OMIE wholesale electricity price for Portugal, today's and tomorrow's prices and a month forecast. Community project, not for profit; part of CEME v2.

## Pages

- [OMIE statistics](${origin}/): the page itself (pt-PT and English)

## Related

- [CEME v2 simulator](${PUBLIC_ORIGIN}/): cost of the energy part of an EV charge on the MOBI.E network
- [API guide](${PUBLIC_ORIGIN}/api): the same OMIE series as JSON (\`/v1/omie/*\`)
` : `# CEME v2

> Simulator for the energy part of an EV charge on Portugal's MOBI.E network: the CEME (energy supplier) tariff including TAR, plus IEC, VAT and the activation fee (EGME). It does not include the charge point operator's (OPC) fee. Community project, not for profit. The site is in pt-PT and English.

## Pages

- [Assistant](${origin}/): three questions (where, how much, when) and the cheapest tariff
- [Full simulator](${origin}/simulador): ranking of every tariff, line-by-line bill, indexed vs fixed comparison
- [OMIE statistics](${origin}/omie): monthly OMIE price averages, today's and tomorrow's prices
- [About](${origin}/sobre)
- [Privacy](${origin}/privacidade)
- [Terms of service](${origin}/condicoes)
- [The group](${origin}/grupo): the other sites of the O Carro Elétrico group, what each one does and where its code is

## API

- [API guide](${origin}/api): JSON endpoints (tariffs, CEMEs, TAR, OMIE series, \`POST /v1/simulate\`) and how to get a key. All \`/v1/\` routes need authentication; read-only.

## Optional

- [Source code and docs](https://github.com/CarregaErvilhas/CEME): glossary of EV and energy terms in \`docs/00-glossario.md\` (pt-PT)
- [ohmigo](https://github.com/CarregaErvilhas/ohmigo-mcp): MCP server that prices charging at every public charger in Portugal, using this site's energy prices
- [O Carro Elétrico](https://ocarroeletrico.com): guides for EV drivers in Portugal
`);

// Os endereços em inglês. Nos outros a língua é negociada, e um motor de busca
// só vê o português; aqui é sempre inglês. `pt` é o endereço da mesma página em
// português e `desc` a descrição (o título vem de strings.js, pelo prerender).
const EN_PAGES = {
  // O /en mostra o assistente ou o simulador (cookie): a descrição serve aos dois.
  '/en': { pt: '/', desc: 'Find the cheapest CEME tariff to charge your electric car on the MOBI.E network in Portugal, for your region, your battery and the time you charge.' },
  '/simulator': { pt: '/simulador', desc: 'Compare CEME tariffs on the MOBI.E network in Portugal: simulate the energy part of a charge (CEME, grid access, taxes and VAT; operator fee not included).' },
  '/about': { pt: '/sobre', desc: 'Why the EV Tariff Comparison exists, what it does, and how it also helps those who own a charging point in Portugal.' },
  '/contact': { pt: '/contactos', desc: 'How to reach the EV Tariff Comparison: email, Messenger and GitHub issues for problems and suggestions.' },
  '/privacy': { pt: '/privacidade', desc: 'What the EV Tariff Comparison keeps in your browser and what goes through its servers: no accounts, no analytics, no tracking cookies.' },
  '/terms': { pt: '/condicoes', desc: 'Rules for using the EV Tariff Comparison and its API: free for personal, non-commercial academic and non-profit use; commercial or heavy use needs a prior licence.' },
  '/group': { pt: '/grupo', desc: 'The sites of the O Carro Elétrico group: what each one does and where its code is.' },
};
const PT_TO_EN = Object.fromEntries(Object.entries(EN_PAGES).map(([en, { pt }]) => [pt, en]));
// Para os links e para o botão PT: os de cima e o /assistant, que é a mesma
// página que /en mas grava a escolha no cookie, como /assistente.
const EN_LINKS = { ...PT_TO_EN, '/assistente': '/assistant' };
const PT_OF = Object.fromEntries(Object.entries(EN_LINKS).map(([pt, en]) => [en, pt]));

// Páginas no sitemap.xml. Só um caminho por página e língua (sem /index.html) e
// só as que são para indexar: sem a /tabela e sem a página OMIE.
const SITEMAP_PATHS = [...Object.keys(PT_TO_EN), ...Object.keys(EN_PAGES), '/api'];
const sitemap = (origin, paths) => '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
  + paths.map(p => `  <url><loc>${origin}${p}</loc></url>\n`).join('')
  + '</urlset>\n';

// https://<host> do pedido (http só se o proxy disser que veio por http).
function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() === 'http' ? 'http' : 'https';
  const host = String(req.headers.host || '').replace(/[^a-zA-Z0-9.:-]/g, '');
  return `${proto}://${host}`;
}

// Língua das páginas. Cada HTML traz `window.__LANG__=null`; o servidor
// troca o null por "pt" ou "en" antes de enviar. (O regex aceita espaços à
// volta do `=`.)
const LANG_MARK = /window\.__LANG__\s*=\s*null/;

// Escolhe a língua pelo cabeçalho Accept-Language: inglês só se a língua
// preferida (maior `q`) for inglês; tudo o resto dá português.
export function negotiateLang(header) {
  if (!header) return 'pt';
  const tags = String(header).split(',')
    .map(s => { const [tag, ...params] = s.trim().split(';'); const q = params.find(p => /^\s*q=/.test(p)); return { tag: tag.trim().toLowerCase(), q: q ? parseFloat(q.split('=')[1]) || 0 : 1 }; })
    .filter(t => t.tag && t.q > 0).sort((a, b) => b.q - a.q);
  return tags[0] && tags[0].tag.startsWith('en') ? 'en' : 'pt';
}

// Duas interfaces para a mesma API: o assistente (três perguntas) e o
// simulador completo. `/` mostra a que estiver no cookie `ceme_ui` (por
// omissão, o assistente). `/assistente` e `/simulador` mostram essa e gravam
// a escolha no cookie.
const UI = {
  assistente: { file: 'assistente.html' },
  completo: { file: 'index.html' },
};
// `null` = respeitar o cookie (a rota `/`); um valor = gravar essa escolha.
const UI_ROUTES = { '/': null, '/en': null, '/index.html': null, '/assistente': 'assistente', '/assistant': 'assistente', '/simulador': 'completo', '/simulator': 'completo' };
const UI_COOKIE = 'ceme_ui';
const UI_COOKIE_MAX_AGE = 31536000; // 1 ano

// Outras páginas HTML, sem cookie. `/sobre` e `/about` são a mesma página, a
// segunda sempre em inglês (vê EN_PAGES).
const INFO_ROUTES = {
  '/sobre': 'about.html', '/about': 'about.html',
  '/contactos': 'contact.html', '/contact': 'contact.html',
  '/privacidade': 'privacy.html', '/privacy': 'privacy.html',
  '/condicoes': 'terms.html', '/terms': 'terms.html',
  // Os outros sites do grupo d'O Carro Elétrico.
  '/grupo': 'grupo.html', '/group': 'grupo.html',
  '/api': 'api.html',
  // Tabela em bruto dos tarifários em vigor. Não tem links a apontar para
  // ela e não é indexada pelos motores de busca.
  '/tabela': 'tabela.html',
};

// Página das estatísticas OMIE: /omie em qualquer domínio, e também a raiz
// `/` quando o pedido chega pelo domínio omie.cocofree.dev.
const OMIE_ROUTES = { '/omie': 'omie.html', '/omie.html': 'omie.html' };
const OMIE_HOST = 'omie.cocofree.dev';

// O valor do cookie `name`, ou null.
function readCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of String(raw).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return null; }
  }
  return null;
}
// Interface escolhida no cookie; qualquer valor estranho dá o assistente.
const uiFromCookie = req => (readCookie(req, UI_COOKIE) === 'completo' ? 'completo' : 'assistente');
// O cabeçalho Set-Cookie da escolha de interface (válido 1 ano). Leva
// `Secure` só se o pedido veio por https; em dev, com http, o browser
// deitava-o fora.
function uiCookie(req, ui) {
  const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return `${UI_COOKIE}=${ui}; Path=/; Max-Age=${UI_COOKIE_MAX_AGE}; SameSite=Lax${https ? '; Secure' : ''}`;
}

// O domínio público do comparador: o endereço canónico das páginas, mesmo
// quando o pedido chega por outro nome (o domínio interno do Zerops). A página
// OMIE no seu próprio domínio usa esse.
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || 'https://ceme.ocarroeletrico.com').replace(/\/$/, '');
// O domínio público de um pedido: o da página OMIE, se veio por lá, ou o do
// comparador.
const publicOrigin = host => (host === OMIE_HOST ? `https://${OMIE_HOST}` : PUBLIC_ORIGIN);

// Os URLs do sitemap, para o aviso ao IndexNow (indexnow.js) depois de um
// deploy.
export const indexNowSites = () => [
  { origin: PUBLIC_ORIGIN, urls: SITEMAP_PATHS.map(p => PUBLIC_ORIGIN + p) },
];

// O endereço da imagem das pré-visualizações leva um hash do ficheiro. O X (e
// o Facebook, o LinkedIn) guardam durante dias o que buscaram de cada endereço
// de imagem, falhas incluídas, e aí mostram uma caixa cinzenta: com o hash, uma
// imagem nova é um endereço novo e eles voltam a buscá-la. A rota /og.png
// ignora o ?v=.
const OG_IMAGE = (() => {
  try {
    return `${PUBLIC_ORIGIN}/og.png?v=${createHash('sha256').update(readFileSync(new URL('og.png', FRONTEND))).digest('hex').slice(0, 10)}`;
  } catch { return `${PUBLIC_ORIGIN}/og.png`; }
})();

// Páginas cujo texto o servidor já põe no HTML (prerender.js). A OMIE vive
// de dados da API e a /tabela não é indexada; a /api já é HTML estático.
const PRERENDER = new Set(['assistente.html', 'index.html', 'about.html', 'contact.html', 'privacy.html', 'terms.html', 'grupo.html']);

// O endereço canónico de cada caminho: os do sitemap são o deles, e os
// sinónimos apontam para um desses. `/` e `/assistente` mostram o assistente a
// quem não escolheu outra interface: são a mesma página.
const CANONICAL = {
  ...Object.fromEntries(SITEMAP_PATHS.map(p => [p, p])),
  '/index.html': '/', '/assistente': '/', '/assistant': '/en', '/omie': '/omie', '/omie.html': '/omie',
};

// Dados estruturados (schema.org) das duas interfaces do simulador.
const appLd = (url, lang) => JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'WebApplication',
  name: lang === 'en' ? 'EV Tariff Comparison (CEME)' : 'Comparador CEME',
  url,
  inLanguage: lang === 'en' ? 'en' : 'pt-PT',
  applicationCategory: 'UtilitiesApplication',
  operatingSystem: 'Any',
  isAccessibleForFree: true,
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
  areaServed: { '@type': 'Country', name: 'Portugal' },
  publisher: { '@type': 'Organization', name: 'O Carro Elétrico', url: 'https://ocarroeletrico.com' },
}).replace(/</g, '\\u003c');

// As etiquetas que os motores de busca e as pré-visualizações leem e que a
// página ainda não tem: endereço canónico, og:url, og:image, JSON-LD.
function seoHead(html, req, lang) {
  const p = new URL(req.url, 'http://x').pathname;
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const origin = publicOrigin(host);
  const path = host === OMIE_HOST && p === '/' ? '/' : CANONICAL[p];
  if (!path) return html;
  const url = origin + path;
  const tags = [];
  // As duas línguas da página. Cada versão aponta para as duas: um hreflang só
  // num sentido é ignorado. No domínio OMIE não: a raiz de lá é a página OMIE.
  const pt = EN_PAGES[path]?.pt || path;
  if (PT_TO_EN[pt] && host !== OMIE_HOST) for (const [code, p2] of [['pt-PT', pt], ['en', PT_TO_EN[pt]], ['x-default', pt]]) tags.push(`<link rel="alternate" hreflang="${code}" href="${origin}${p2}">`);
  if (EN_PAGES[path]) {
    const title = (html.match(/<title\b[^>]*>([^<]*)<\/title>/) || [])[1];
    const put = (attr, text) => { html = html.replace(new RegExp(`(<meta ${attr} content=")[^"]*"`), (m, open) => `${open}${text.replace(/"/g, '&quot;')}"`); };
    put('name="description"', EN_PAGES[path].desc);
    put('property="og:description"', EN_PAGES[path].desc);
    if (title) put('property="og:title"', title);
    // Os links do menu e do rodapé seguem na mesma língua.
    html = html.replace(/(<a\b[^>]*\shref=")(\/[a-z]*)(?=[?#"])/g, (m, open, p2) => open + (EN_LINKS[p2] || p2));
  }
  if (!/rel="canonical"/.test(html)) tags.push(`<link rel="canonical" href="${url}">`);
  if (!/property="og:url"/.test(html)) tags.push(`<meta property="og:url" content="${url}">`);
  if (!/property="og:image"/.test(html)) tags.push(`<meta property="og:image" content="${OG_IMAGE}">`, '<meta property="og:image:type" content="image/png">', '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">');
  if (lang === 'en') html = html.replace(/<meta property="og:locale" content="pt_PT">/, '<meta property="og:locale" content="en_GB">');
  html = html.replace(/<meta name="twitter:card" content="summary">/, '<meta name="twitter:card" content="summary_large_image">');
  // Em teoria o X lê o og:* quando falta o twitter:*; na prática o cartão sai
  // mais certo com as etiquetas dele. Copiam as og: que a página já tem.
  for (const k of ['title', 'description']) {
    const og = html.match(new RegExp(`<meta property="og:${k}" content="([^"]*)">`));
    if (og && !html.includes(`name="twitter:${k}"`)) tags.push(`<meta name="twitter:${k}" content="${og[1]}">`);
  }
  if (!/name="twitter:image"/.test(html)) tags.push(`<meta name="twitter:image" content="${(html.match(/<meta property="og:image" content="([^"]*)">/) || [])[1] || OG_IMAGE}">`);
  if (pt === '/' || pt === '/simulador') tags.push(`<script type="application/ld+json">${appLd(url, lang)}</script>`);
  if (!tags.length) return html;
  // Algumas páginas não escrevem <head> (é opcional em HTML): aí as etiquetas
  // vão logo a seguir ao viewport, que todas têm.
  const at = html.includes('</head>') ? /<\/head>/ : /(<meta name="viewport"[^>]*>)/;
  return html.replace(at, m => (m === '</head>' ? tags.join('\n') + '\n</head>' : m + '\n' + tags.join('\n')));
}

// Envia uma página HTML com a língua do endereço (PT_OF) ou a negociada: troca
// o `lang` do <html> e o marcador window.__LANG__, põe o texto na página
// (prerender.js) e as etiquetas para os motores de busca (seoHead).
async function sendHtml(req, res, file, headers = {}) {
  const pt = PT_OF[new URL(req.url, 'http://x').pathname];
  const lang = pt ? 'en' : negotiateLang(req.headers['accept-language']);
  let html;
  try { html = await readFile(new URL(file, FRONTEND), 'utf8'); }
  catch { return fail(res, 500, 'no_frontend', `frontend/${file} em falta`); }
  if (PRERENDER.has(file)) html = prerender(file, lang, html);
  html = seoHead(html, req, lang)
    .replace('<html lang="pt-PT">', `<html lang="${lang === 'en' ? 'en' : 'pt-PT'}">`)
    .replace(LANG_MARK, `window.__LANG__=${JSON.stringify(lang)}${pt ? `;window.__PT__=${JSON.stringify(pt)}` : ''}`);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8', ...HTML_CACHE, ...NOSNIFF, ...PAGE_SECURITY,
    'content-security-policy': csp(inlineScriptHashes(html)), vary: 'Accept-Language', ...headers,
  });
  res.end(html);
}

// Quem abre um endereço que não existe num browser (Accept: text/html) vê uma
// página com saída, não o JSON 404 da API. Só GET/HEAD fora de /v1/: aí a API
// responde 401 a quem não traz credencial, para não revelar que rotas existem.
const wantsHtml = req => /\btext\/html\b/.test(String(req.headers.accept || ''));
async function notFoundPage(req, res) {
  const lang = negotiateLang(req.headers['accept-language']);
  let html;
  try { html = await readFile(new URL('404.html', FRONTEND), 'utf8'); }
  catch { return false; }
  html = html.replace('<html lang="pt-PT">', `<html lang="${lang === 'en' ? 'en' : 'pt-PT'}">`);
  res.writeHead(404, {
    'content-type': 'text/html; charset=utf-8', ...HTML_CACHE, ...NOSNIFF, ...PAGE_SECURITY,
    'content-security-policy': csp(inlineScriptHashes(html)), vary: 'Accept-Language',
    'x-robots-tag': 'noindex',
  });
  res.end(html);
  return true;
}

export async function servePage(req, res, url) {
  // Só GET e HEAD (o HEAD sem corpo, o node trata disso). O resto segue
  // para a API, que responde 405, 401 ou, fora de /v1/, 404.
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const p = url.pathname;

  const st = Object.hasOwn(STATIC, p) && STATIC[p];
  if (st) {
    try {
      const body = await readFile(new URL(st.file, FRONTEND));
      const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
      const inm = String(req.headers['if-none-match'] || '').trim();
      if (inm === '*' || inm.split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
        res.writeHead(304, { etag, 'cache-control': st.headers['cache-control'], ...NOSNIFF });
        res.end();
      } else {
        res.writeHead(200, { ...st.headers, etag, ...NOSNIFF });
        res.end(body);
      }
    } catch { fail(res, st.missing || 500, 'no_frontend', `frontend/${st.file} em falta`); }
    return true;
  }
  // Página OMIE (vê OMIE_ROUTES). O cabeçalho Host diz por que domínio veio.
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (p === '/robots.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', vary: 'Host', ...NOSNIFF });
    res.end(robots(host));
    return true;
  }
  if (p === '/llms.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', vary: 'Host', ...NOSNIFF });
    res.end(llmsTxt(publicOrigin(host), host === OMIE_HOST));
    return true;
  }
  if (p === `/${INDEXNOW_KEY}.txt`) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400', ...NOSNIFF });
    res.end(INDEXNOW_KEY);
    return true;
  }
  if (p === '/sitemap.xml') {
    if (host === OMIE_HOST) { fail(res, 404, 'not_found', 'este domínio não tem sitemap'); return true; }
    res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600', vary: 'Host', ...NOSNIFF });
    res.end(sitemap(PUBLIC_ORIGIN, SITEMAP_PATHS));
    return true;
  }
  if (p === '/.well-known/security.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400', vary: 'Host', ...NOSNIFF });
    res.end(securityTxt(publicOrigin(host)));
    return true;
  }
  if ((host === OMIE_HOST && p === '/') || Object.hasOwn(OMIE_ROUTES, p)) {
    // Não é para os motores de busca, em nenhum dos domínios.
    await sendHtml(req, res, OMIE_ROUTES[p] || 'omie.html', { vary: 'Accept-Language, Host', 'x-robots-tag': 'noindex' });
    return true;
  }
  if (Object.hasOwn(INFO_ROUTES, p)) {
    await sendHtml(req, res, INFO_ROUTES[p], p === '/tabela' ? { 'x-robots-tag': 'noindex, nofollow' } : {});
    return true;
  }
  if (Object.hasOwn(UI_ROUTES, p)) {
    // Assistente ou simulador (vê UI_ROUTES). `/` só lê o cookie; as rotas
    // explícitas gravam-no.
    const forced = UI_ROUTES[p]; // null = respeitar o cookie
    const ui = forced || uiFromCookie(req);
    await sendHtml(req, res, UI[ui].file, {
      vary: 'Accept-Language, Cookie',
      ...(forced ? { 'set-cookie': uiCookie(req, forced) } : {}),
    });
    return true;
  }
  // Nenhuma rota: a página 404 para um browser; o resto fica para a API.
  if (!p.startsWith('/v1/') && wantsHtml(req)) return notFoundPage(req, res);
  return false;
}
