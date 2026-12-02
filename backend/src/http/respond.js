// Pequenas ajudas para responder a pedidos HTTP, usadas por todos os
// módulos de src/http/.

// Responde com JSON. `nosniff` impede o browser de "adivinhar" que o JSON é
// HTML (e de o executar como tal).
export const json = (res, code, obj, extraHeaders = {}) => {
  res.writeHead(code, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', ...extraHeaders });
  res.end(JSON.stringify(obj));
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

// Normaliza o endereço IP: remove prefixo IPv4-em-IPv6 (`::ffff:`) e reduz
// endereços IPv6 ao prefixo `/64` para impedir rotação de bits de host no
// rate limit.
export function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return 'unknown';
  let ip = raw.trim().toLowerCase();
  if (!ip) return 'unknown';
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (v4.includes('.')) return v4;
  }
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip.includes(':')) return ip;
  // Expande IPv6 (incluindo `::`) para 8 grupos de 16 bits e fica pelos primeiros 4 (/64).
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return ip;
  const groups = [...left, ...Array(missing).fill('0'), ...right].map(g => g.padStart(4, '0'));
  if (groups.length !== 8) return ip;
  return `${groups.slice(0, 4).join(':')}::/64`;
}

export const clientIp = (req) => {
  if (TRUST_PROXY > 0) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    const ip = hops[hops.length - TRUST_PROXY];
    if (ip) return normalizeIp(ip);
  }
  return normalizeIp((req.socket && req.socket.remoteAddress) || '');
};
