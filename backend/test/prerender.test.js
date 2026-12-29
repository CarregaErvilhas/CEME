// Testes unitários para funções de escape no prerender (backend/src/http/prerender.js).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { esc } from '../src/http/prerender.js';

describe('prerender esc()', () => {
  it('escapa &, <, >, " e \'', () => {
    assert.equal(esc(`a & b < c > d "e" 'f'`), 'a &amp; b &lt; c &gt; d &quot;e&quot; &#39;f&#39;');
  });

  it('converte valores não-string antes de escapar', () => {
    assert.equal(esc(42), '42');
    assert.equal(esc(null), 'null');
  });

  it('deixa texto simples inalterado', () => {
    assert.equal(esc('Comparador CEME — 2026'), 'Comparador CEME — 2026');
  });
});
