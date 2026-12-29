import { sqlTokens } from '../sql-tokens.js';
import { targetKind } from './import.js';
import { localRepair } from './repair.js';

// Only the masked, reviewable query is used to select related field names.
// The opt-in shortcut is a lexical match, not an inference of query scope.
export function relatedColumns(input, table, spelling) {
  const names = new Set();
  const fold = name => name.replace(/[A-Z]/g, c => c.toLowerCase());
  try {
    for (const token of sqlTokens(input.sql, { dialect:input.dialect })) {
      if (token.type === 'word') names.add(fold(token.text));
    }
  } catch { return new Set(); }
  const ids = new Set();
  table.columns.forEach(({name}, id) => {
    const key = input.dialect === 'postgres' ? name : fold(name);
    if (name === spelling?.after || names.has(key)) ids.add(id);
  });
  return ids;
}

// The IDs remain stable across filtering. Any extra properties on a native
// catalog object (defaults, expressions, comments, etc.) stay on this device.
export function repairSchema(input, chosen, filters) {
  const tables = [];
  for (const table of chosen) {
    const selected = filters.get(table);
    const columns = [];
    table.columns.forEach((field, id) => {
      if (!selected || selected.has(id)) columns.push({ id, name:field.name, kind:targetKind(field) });
    });
    if (columns.length) tables.push({ name:table.name, columns });
  }
  const context = { dialect:input.dialect };
  const suggestion = localRepair(input.sql, input.diagnostic, chosen, context);
  if (!suggestion?.spelling || suggestion.keyword) return { tables };
  // Hiding columns must not disclose a hidden spelling or turn an ambiguous
  // typo into a new, apparently certain suggestion.
  const visible = localRepair(input.sql, input.diagnostic, tables, context)?.spelling;
  if (visible?.before !== suggestion.spelling.before || visible?.after !== suggestion.spelling.after) return { tables };
  return { tables, spelling:visible };
}
