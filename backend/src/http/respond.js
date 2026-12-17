// Pequenas ajudas para responder a pedidos HTTP, usadas por todos os
// módulos de src/http/.

const LICENSE_HEADERS = {
  link: '<https://ocarroeletrico.com/licenciamento/>; rel="license"',
  'x-license-notice': 'Free for personal, academic, and non-profit use. Commercial or heavy use requires a licence: https://ocarroeletrico.com/licenciamento/',
};

const LICENSE_META = {
  commercial: false,
  notice: 'Free for personal, non-commercial academic, and non-profit use. Commercial or heavy use requires a licence.',
  url: 'https://ocarroeletrico.com/licenciamento/',
};

// Responde com JSON. `nosniff` impede o browser de "adivinhar" que o JSON é
// HTML (e de o executar como tal). Respostas 2xx incluem `_license` e todas
// levam cabeçalhos de licenciamento.
export const json = (res, code, obj, extraHeaders = {}) => {
  const body = code >= 200 && code < 300 && obj && typeof obj === 'object' && !Array.isArray(obj) && !('_license' in obj)
    ? { ...obj, _license: LICENSE_META }
    : obj;
  res.writeHead(code, {
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    ...LICENSE_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
};

// Resposta de erro no formato da API: { error: { code, message } }.
export const fail = (res, status, code, message, extraHeaders) =>
  json(res, status, { error: { code, message } }, extraHeaders);

// Endereços da própria máquina (loopback), em IPv4, IPv6 e IPv4-em-IPv6.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const isLoopback = req => LOOPBACK.has(req.socket?.remoteAddress || '');

// O IP do cliente. Atrás de proxies (Cloudflare, balanceador) a ligação TCP
// vem sempre do proxy, e o IP real está no cabeçalho X-Forwarded-For.
// CEME_TRUST_PROXY=N diz quantos proxies de confiança há à frente: o IP é a
// N-ésima entrada a contar da DIREITA (as da esquerda o cliente pode
// inventar). Com 0 (por omissão) usa-se o IP da ligação.
const TRUST_PROXY_RAW = parseInt(process.env.CEME_TRUST_PROXY || '0', 10);
const TRUST_PROXY = Number.isFinite(TRUST_PROXY_RAW) ? Math.min(10, Math.max(0, TRUST_PROXY_RAW)) : 0;

// Normaliza o endereço IP: devolve IPv4-em-IPv6 (`::ffff:a.b.c.d`, ou na forma
// hexadecimal/expandida `::ffff:c633:6407`) como IPv4 e reduz os restantes
// endereços IPv6 ao prefixo `/64` para impedir rotação de bits de host no
// rate limit.
export function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return 'unknown';
  let ip = raw.trim().toLowerCase();
  if (!ip) return 'unknown';
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip.includes(':')) return ip;
  // Uma cauda IPv4 pontuada ocupa dois grupos de 16 bits.
  const dotted = ip.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const o = dotted.slice(2).map(Number);
    if (o.some(n => n > 255)) return ip;
    ip = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  // Expande IPv6 (incluindo `::`) para 8 grupos de 16 bits.
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < (halves.length === 2 ? 1 : 0) || (halves.length === 1 && missing !== 0)) return ip;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  const g = groups.map(x => x.padStart(4, '0'));
  // IPv4-em-IPv6 (::ffff:0:0/96): os 32 bits finais são o IPv4 do cliente.
  if (g.slice(0, 5).every(x => x === '0000') && g[5] === 'ffff') {
    const hi = parseInt(g[6], 16), lo = parseInt(g[7], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${g.slice(0, 4).join(':')}::/64`;
}

export const clientIp = (req) => {
  if (TRUST_PROXY > 0) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    const ip = hops[hops.length - TRUST_PROXY];
    if (ip) return normalizeIp(ip);
  }
  return normalizeIp((req.socket && req.socket.remoteAddress) || '');
};
