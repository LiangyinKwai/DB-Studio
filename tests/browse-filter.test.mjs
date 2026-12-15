import test from 'node:test';
import assert from 'node:assert/strict';
import { browseFilterSql, refreshedFilters } from '../src/browse-filter.js';

const browse = { schema: 'app', name: 'orders', columns: [{ name: 'id', dataType: 'bigint' }] };
const filter = (column, operator, value = '') => ({ column, operator, value });

test('refresh follows names and drops missing or ambiguous columns', () => {
  const filters = [filter(0, 'equal', '5'), filter(1, 'empty')];
  assert.deepEqual(refreshedFilters(filters, ['id', 'note'], ['new', { name: 'id' }]), [filter(1, 'equal', '5')]);
  assert.deepEqual(refreshedFilters(filters, ['id', 'note'], ['id', 'id']), []);
});

test('Postgres combines literal substrings, exact bigint and global NULL search', () => {
  const sql = browseFilterSql(browse, 'postgres', ['id', 'a"b'], [
    filter(0, 'gte', '9007199254740993'), filter(1, 'contains', "50%_O'Brien")
  ], ' null ');
  assert.ok(sql.includes('"id" >= 9007199254740993'));
  assert.ok(sql.includes(`STRPOS(LOWER(CAST("a""b" AS TEXT)), LOWER('50%_O''Brien')) > 0`));
  assert.match(sql, /AND \(\s+STRPOS.*COALESCE.*'NULL'.*'null'\)\) > 0\s+OR STRPOS/);
});

test('MySQL escapes identifiers and backslashes, distinguishes empty and NULL', () => {
  const sql = browseFilterSql(browse, 'mysql', ['a`b', 'c', 'd', 'e', 'f'], [
    filter(0, 'notContains', "\\'"), filter(1, 'empty'), filter(2, 'notEmpty'), filter(3, 'isNull'), filter(4, 'notNull')
  ]);
  assert.ok(sql.includes("NOT (LOCATE(LOWER(CONVERT(X'5c27' USING utf8mb4)), LOWER(CAST(`a``b` AS CHAR))) > 0)"));
  assert.ok(sql.includes("CHAR_LENGTH(CAST(`c` AS CHAR)) = 0"));
  assert.ok(sql.includes("CHAR_LENGTH(CAST(`d` AS CHAR)) > 0"));
  assert.ok(sql.includes("`e` IS NULL\n  AND `f` IS NOT NULL"));
});

test('numeric columns never interpolate arbitrary filter text', () => {
  const sql = browseFilterSql(browse, 'mysql', ['id'], [filter(0, 'equal', "1' OR 1=1 --")]);
  assert.ok(sql.includes("LOWER('1'' OR 1=1 --')"));
});
