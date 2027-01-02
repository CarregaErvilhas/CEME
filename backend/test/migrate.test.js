// As migrações de schema: o que o `CREATE TABLE IF NOT EXISTS` não cobre.
//
// O `CREATE TABLE IF NOT EXISTS` não acrescenta colunas a uma tabela que já
// existe; sem a migração, o seed falhava ao escrever numa coluna em falta.
// Estes testes garantem que:
//
//   - a migração acrescenta a coluna em falta a uma tabela sem ela;
//   - é idempotente (corre todas as vezes, no arranque);
//   - não mexe em tabelas que ainda não existem (numa BD nova, o schema
//     cria-as já com as colunas);
//   - a lista de colunas continua a bater certo com o schema (as duas
//     variantes), para ninguém se esquecer de atualizar uma das partes.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// db.js lê o DB_PATH no arranque (módulo), por isso tem de estar definido
// ANTES de o importar — daí os imports dinâmicos.
const dir = mkdtempSync(path.join(tmpdir(), 'ceme-migrate-'));
process.env.DB_PATH = path.join(dir, 'migrate.db');

const { query, run } = await import('../src/db.js');
const { migrateAddedColumns, migratePromoChecks, ADDED_COLUMNS, applySchema, removeRetired } = await import('../src/db/migrate.js');

const colsOf = async (table) => (await query(`PRAGMA table_info(${table})`)).map(r => r.name);

// Uma `price_component` sem as colunas da separação energia + TAR.
const PRICE_COMPONENT_SEM_COLUNAS = `CREATE TABLE price_component (
  tariff_version_id INTEGER NOT NULL,
  period TEXT NOT NULL,
  energy_eur_kwh REAL, activation_eur REAL DEFAULT 0,
  support_eur REAL DEFAULT 0, iec_eur_kwh REAL DEFAULT 0,
  PRIMARY KEY (tariff_version_id, period)
)`;

describe('migração: colunas novas em tabelas que já existem', () => {
  it('acrescenta a coluna em falta a uma tabela que não a tem', async () => {
    await run(PRICE_COMPONENT_SEM_COLUNAS);
    assert.deepEqual(
      (await colsOf('price_component')).includes('energy_only_eur_kwh'),
      false,
      'a tabela de teste começa sem a coluna (como em produção)'
    );

    const notes = await migrateAddedColumns();

    const cols = await colsOf('price_component');
    assert.ok(cols.includes('energy_only_eur_kwh'), 'energy_only_eur_kwh tem de existir');
    assert.ok(cols.includes('tar_eur_kwh'), 'tar_eur_kwh tem de existir');
    // As colunas de sempre ficam como estavam.
    assert.ok(cols.includes('energy_eur_kwh'));
    assert.ok(cols.includes('iec_eur_kwh'));
    assert.equal(notes.length, 2, `duas colunas acrescentadas: ${notes.join(', ')}`);
  });

  it('é idempotente: correr outra vez não faz nada e não rebenta', async () => {
    const notes = await migrateAddedColumns();
    assert.deepEqual(notes, [], 'a segunda passagem não tem nada a fazer');
    const cols = await colsOf('price_component');
    assert.equal(cols.filter(c => c === 'energy_only_eur_kwh').length, 1, 'a coluna não pode duplicar');
  });

  it('não toca em tabelas que ainda não existem', async () => {
    await run('DROP TABLE IF EXISTS price_component');
    const notes = await migrateAddedColumns();
    assert.deepEqual(notes, [], 'sem tabela, nada a acrescentar');
  });

  it('a coluna nova nasce nula — não inventa valores para as linhas que já lá estão', async () => {
    await run(PRICE_COMPONENT_SEM_COLUNAS);
    await run(`INSERT INTO price_component (tariff_version_id, period, energy_eur_kwh)
               VALUES (1, 'VAZIO', 0.12)`);
    await migrateAddedColumns();
    const row = await query(`SELECT energy_only_eur_kwh, tar_eur_kwh, energy_eur_kwh
                               FROM price_component WHERE tariff_version_id = 1`);
    assert.equal(row[0].energy_only_eur_kwh, null, 'a energia separada é NULL até haver fonte');
    assert.equal(row[0].tar_eur_kwh, null);
    assert.equal(row[0].energy_eur_kwh, 0.12, 'o preço final não é tocado');
  });
});

// As colunas declaradas no schema, para comparar com a lista da migração.
function schemaColumns(sql, table) {
  const m = new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(([\\s\\S]*?)\\n\\);`).exec(sql);
  if (!m) return null;
  const body = m[1];
  // Separar por vírgulas de topo (fora de parênteses).
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts
    .map(p => p.trim())
    .filter(p => p && !/^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i.test(p))
    .map(p => p.split(/[\s(]+/)[0]);
}

describe('migração: a lista bate certo com o schema', () => {
  const read = (f) => readFileSync(new URL(`../src/db/${f}`, import.meta.url), 'utf8');

  it('toda a coluna da migração está declarada no schema (SQLite e Postgres)', () => {
    for (const f of ['schema.sql', 'schema.postgres.sql']) {
      const sql = read(f);
      for (const [table, column] of ADDED_COLUMNS) {
        const cols = schemaColumns(sql, table);
        assert.ok(cols, `${f}: a tabela ${table} não está no schema`);
        assert.ok(cols.includes(column), `${f}: ${table}.${column} não está no schema`);
      }
    }
  });

  it('toda a coluna nova do schema está na lista da migração', () => {
    // Uma coluna declarada no schema e ausente da migração é uma coluna que
    // a produção não vai ter (a tabela já existe lá).
    const declaradas = new Set(ADDED_COLUMNS.map(([, c]) => c));
    for (const f of ['schema.sql', 'schema.postgres.sql']) {
      const sql = read(f);
      const cols = schemaColumns(sql, 'price_component') || [];
      for (const c of cols) {
        if (c === 'energy_only_eur_kwh' || c === 'tar_eur_kwh') {
          assert.ok(declaradas.has(c), `${c} tem de estar na migração`);
        }
      }
    }
  });
});

describe('migração: os target de promo', () => {
  const insert = (id, target, eur, pct) => run(`INSERT INTO promo (id, ceme_id, name, target, eur_kwh, pct, starts_on, ends_on, source_url, checked_on)
    VALUES ($1, 'x', 'n', $2, $3, $4, '2027-01-01', '2027-01-02', 'u', '2027-01-01')`, [id, target, eur, pct]);

  it('uma tabela com os CHECK antigos passa a aceitar OPC_FIXO, com as linhas que tinha', async () => {
    await applySchema();
    await run("INSERT INTO ceme (id, name) VALUES ('x', 'X')");
    const [{ sql }] = await query("SELECT sql FROM sqlite_master WHERE name = 'promo'");
    await run('DROP TABLE promo');
    await run(sql.replaceAll(",'OPC_FIXO'", ''));
    await insert('velha', 'OPC', null, 45);
    await assert.rejects(insert('nova', 'OPC_FIXO', 0.2, null), /CHECK/);

    assert.equal((await migratePromoChecks()).length, 1);
    assert.deepEqual(await migratePromoChecks(), [], 'idempotente');
    await insert('nova', 'OPC_FIXO', 0.2, null);
    await assert.rejects(insert('ma', 'OPC_FIXO', null, 45), /CHECK/);
    for (const target of ['OPC_FIXO', 'OPC', 'FINAL', 'KWH_GRATIS']) {
      await assert.rejects(insert('vazia', target, null, null), /CHECK/, `${target} sem valor nenhum`);
    }
    assert.deepEqual((await query('SELECT id, pct FROM promo ORDER BY id')).map(r => [r.id, r.pct]), [['nova', null], ['velha', 45]]);
    await run('DELETE FROM promo');
    await run("DELETE FROM ceme WHERE id = 'x'");
  });
});

describe('migração: tarifários e CEME que saíram do seed', () => {
  const ids = async (sql, args) => (await query(sql, args)).map(r => r.id);

  it('apaga o tarifário com versões e preços, e o CEME que fica sem nada', async () => {
    await applySchema();
    await run('DELETE FROM price_component'); // sobra do teste das colunas, na mesma BD
    await run(`INSERT INTO ceme (id, name) VALUES ('bluecharge', 'Bluecharge'), ('evpower', 'EVPower'), ('acp', 'ACP')`);
    await run(`INSERT INTO tariff (id, ceme_id, name, kind, voltage, schedule, cycle) VALUES
      ('bluecharge-bt-cartobluecha', 'bluecharge', 'Cartão Bluecharge', 'FIXED', 'BT', 'BI_HORARIA', 'DIARIO'),
      ('acp-bt-acpelectricb', 'acp', 'ACP Electric', 'FIXED', 'BT', 'BI_HORARIA', 'DIARIO')`);
    await run(`INSERT INTO tariff_version (tariff_id, valid_from) VALUES ('bluecharge-bt-cartobluecha', '2026-10-15'), ('acp-bt-acpelectricb', '2026-10-15')`);
    const [{ id: vid }] = await query(`SELECT id FROM tariff_version WHERE tariff_id = 'bluecharge-bt-cartobluecha'`);
    await run(`INSERT INTO price_component (tariff_version_id, period, energy_eur_kwh) VALUES ($1, 'VAZIO', 0.249)`, [vid]);
    await run(`INSERT INTO price_component_region (tariff_version_id, region, period, energy_eur_kwh) VALUES ($1, 'MAD', 'VAZIO', 0.2)`, [vid]);
    // Contactos internos não vêm do seed: o CEME com contactos fica.
    await run(`INSERT INTO ceme_contact (ceme_id, name) VALUES ('evpower', 'alguém')`);

    const notes = await removeRetired();

    assert.deepEqual(await ids('SELECT id FROM tariff ORDER BY id'), ['acp-bt-acpelectricb'], 'só o tarifário que saiu é apagado');
    assert.deepEqual(await query('SELECT * FROM price_component WHERE tariff_version_id = $1', [vid]), []);
    assert.deepEqual(await query('SELECT * FROM price_component_region WHERE tariff_version_id = $1', [vid]), []);
    assert.deepEqual(await ids('SELECT id FROM ceme ORDER BY id'), ['acp', 'evpower']);
    assert.ok(notes.includes('tarifário bluecharge-bt-cartobluecha apagado'), notes.join('; '));
    assert.ok(notes.includes('CEME evpower fica: ainda tem linhas em ceme_contact'), notes.join('; '));
  });

  it('é idempotente: a segunda passagem só repete o aviso do CEME que ficou', async () => {
    assert.deepEqual(await removeRetired(), ['CEME evpower fica: ainda tem linhas em ceme_contact']);
  });
});
