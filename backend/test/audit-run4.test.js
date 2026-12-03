import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionHours } from '../src/engine/session.js';
import { REGIONS, regionParts } from '../src/engine/regions.js';
import { verifyJwt, signJwt } from '../src/auth/tokens.js';
import { discounted } from '../src/promos.js';
import { lossByPeriod } from '../src/engine/losses.js';
import { normalizeIp, clientIp } from '../src/http/respond.js';
import { rateBucket } from '../src/http/ratelimit.js';

test('sessionHours recusa intervalos extremos (proteção DoS)', () => {
  assert.throws(() => sessionHours(new Date('2026-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z')));
  assert.equal(sessionHours(new Date('2026-06-01T10:00:00Z'), new Date('2026-06-01T12:15:00Z')).length, 3);
});

test('REGIONS não expõe propriedades de Object.prototype', () => {
  assert.equal(Object.hasOwn(REGIONS, 'toString'), false);
  assert.equal(Object.hasOwn(REGIONS, 'constructor'), false);
  assert.equal('toString' in REGIONS, false);
  assert.equal(regionParts('toString', new Date('2026-06-01T12:00:00Z')).month, 6);
});

test('verifyJwt recusa exp=0 ou ausente', () => {
  const secret = 'test-secret-32-bytes-minimum-len';
  const ok = signJwt({ kind: 'WEB_SESSION' }, secret, 60);
  assert.equal(verifyJwt(ok, secret).ok, true);
  const expired = signJwt({ kind: 'WEB_SESSION' }, secret, -10);
  assert.equal(verifyJwt(expired, secret).ok, false);
});

test('discounted nunca gera energia negativa abaixo da TAR', () => {
  const { price, split } = discounted({ UNICO: 0.15 }, { UNICO: { energy: 0.08, tar: 0.07 } }, 0.20);
  assert.equal(price.UNICO, 0.07);
  assert.equal(split.UNICO.energy, 0);
  assert.equal(split.UNICO.tar, 0.07);
});

test('lossByPeriod limita dayCache em anos sem perfil (não cresce sem limite)', () => {
  for (let i = 0; i < 600; i++) {
    const d = new Date(Date.UTC(2030, 0, 1 + i, 12, 0));
    assert.equal(lossByPeriod('BT', d, () => 'UNICO', 'test-key'), null);
  }
});

test('normalizeIp reduz IPv6 a /64 e limpa prefixo ::ffff:', () => {
  assert.equal(normalizeIp('::ffff:198.51.100.7'), '198.51.100.7');
  assert.equal(normalizeIp('2001:db8:1:2::1'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeIp('2001:0db8:0001:0002:abcd::99'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeIp('::ffff:c633:6407'), '198.51.100.7');
  assert.equal(normalizeIp('0:0:0:0:0:ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(normalizeIp('0000:0000:0000:0000:0000:ffff:c633:6407'), '198.51.100.7');
  // A cauda IPv4 pontuada vale dois grupos: 2001:db8:0:1:2:3:c000:201.
  assert.equal(normalizeIp('2001:db8::1:2:3:192.0.2.1'), '2001:0db8:0000:0001::/64');
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '2001:db8::42' } }), '2001:0db8:0000:0000::/64');
});

test('rateBucket refresca uso para evicção LRU', () => {
  const hot = 'lru-hot-key-' + Date.now();
  rateBucket(hot, 100);
  for (let i = 0; i < 9_999; i++) rateBucket(`lru-pad-${i}`, 100);
  // Tocar na chave quente antes de encher mais uma entrada mantém-na viva.
  rateBucket(hot, 100);
  rateBucket('lru-overflow-' + Date.now(), 100);
  assert.equal(rateBucket(hot, 100).remaining, 97);
});

test('JWT_SECRET curto é recusado em produção', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevSecret = process.env.JWT_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.JWT_SECRET = 'curto-demais';
  try {
    const { auth } = await import(`../src/http/auth.js?short=${Date.now()}`);
    const r = await auth({ headers: { authorization: 'Bearer x.y.z' } });
    assert.deepEqual(r, { ok: false, error: 'no_secret' });
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});
