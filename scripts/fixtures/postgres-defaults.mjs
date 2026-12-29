import assert from 'node:assert/strict';
import { createDefaultSql, updateTypeParameters } from '../../src/create-table-fields.js';
import { buildCreateTablePlan } from '../../src/structure-editor.js';

// Shared by the optional local PostgreSQL 17 cluster and the isolated
// Docker workspace. All SQL here targets the disposable fixture database.
export async function checkPostgresDefaults({ run, json, saveSql }) {
  const spaces = "  \t世界😀 O'Reilly\n  ";
  const backslashes = "  C:\\data\\世界\\😀\\O'Reilly\n  ";
  const bigint = '9007199254740993';
  const decimal = '12345678901234567890.123456789012345678';
  const field = (name, dataType, mode, text = '', extra = {}) => ({
    name, dataType, nullable: true, primaryKey: false, identity: false, comment: '',
    defaultValue: createDefaultSql(mode, text, 'postgres'), ...extra,
  });
  const rows = [
    field('id', 'bigint', 'none', '', { nullable: false, primaryKey: true, identity: true }),
    field('independent_sequence', 'integer', 'none', '', { nullable: false, identity: true }),
    field('no_default', 'text', 'none'),
    field('empty_text', 'text', 'text', ''),
    field('null_value', 'text', 'null'),
    field('literal_null', 'text', 'text', 'NULL'),
    field('spaced_unicode', 'text', 'text', spaces),
    field('backslashes', 'text', 'text', backslashes),
    field('precise_bigint', 'bigint', 'expression', bigint),
    field('precise_decimal', updateTypeParameters('numeric(12,2)', { precision: '38', scale: '18' }), 'expression', decimal),
    field('enabled', 'boolean', 'expression', 'false'),
    field('short_text', updateTypeParameters('varchar(255)', { length: '64' }), 'text', 'ready'),
  ];
  const plan = buildCreateTablePlan({ schema: 'public', name: 'field_defaults' }, rows, 'postgres');
  saveSql?.(plan.sql);
  await run(plan.sql);
  await run('INSERT INTO public.field_defaults DEFAULT VALUES');
  const actual = await json(`SELECT json_build_object(
    'id', id::text, 'independent_sequence', independent_sequence::text,
    'no_default', no_default, 'empty_text', empty_text, 'null_value', null_value,
    'literal_null', literal_null, 'spaced_unicode', spaced_unicode, 'backslashes', backslashes,
    'precise_bigint', precise_bigint::text, 'precise_decimal', precise_decimal::text,
    'enabled', enabled, 'short_text', short_text)
    FROM public.field_defaults WHERE id = 1`);
  assert.deepEqual(actual, {
    id: '1', independent_sequence: '1', no_default: null, empty_text: '', null_value: null,
    literal_null: 'NULL', spaced_unicode: spaces, backslashes,
    precise_bigint: bigint, precise_decimal: decimal, enabled: false, short_text: 'ready',
  });

  const metadata = await json(`SELECT json_object_agg(column_name, json_build_object(
    'identity', is_identity, 'generation', identity_generation, 'nullable', is_nullable,
    'length', character_maximum_length, 'precision', numeric_precision, 'scale', numeric_scale))
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'field_defaults'`);
  assert.equal(metadata.short_text.length, 64);
  assert.equal(metadata.precise_decimal.precision, 38);
  assert.equal(metadata.precise_decimal.scale, 18);
  for (const name of ['id', 'independent_sequence']) {
    assert.equal(metadata[name].identity, 'YES');
    assert.equal(metadata[name].generation, 'BY DEFAULT');
    assert.equal(metadata[name].nullable, 'NO');
  }
  assert.deepEqual(await json(`SELECT json_agg(attribute.attname ORDER BY key.ordinality)
    FROM pg_constraint constraint_row
    CROSS JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY AS key(attnum, ordinality)
    JOIN pg_attribute attribute ON attribute.attrelid = constraint_row.conrelid AND attribute.attnum = key.attnum
    WHERE constraint_row.conrelid = 'public.field_defaults'::regclass AND constraint_row.contype = 'p'`), ['id']);
  await run('INSERT INTO public.field_defaults (id, independent_sequence) VALUES (99, 199)');
  assert.deepEqual(await json('SELECT json_build_array(id::text, independent_sequence::text) FROM public.field_defaults WHERE id = 99'), ['99', '199']);
}
