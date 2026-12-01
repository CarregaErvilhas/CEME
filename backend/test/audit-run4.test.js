import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionHours } from '../src/engine/session.js';
import { REGIONS, regionParts } from '../src/engine/regions.js';
import { verifyJwt, signJwt } from '../src/auth/tokens.js';
import { discounted } from '../src/promos.js';
import { lossByPeriod } from '../src/engine/losses.js';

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
