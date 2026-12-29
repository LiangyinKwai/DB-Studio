import { numericKey } from '../decimal.js';

// Only declared, fixed-precision scalar columns have a trustworthy scale.
// A SQLite DECIMAL declaration has affinity but no enforced scale.
export function decimalRule(driver, field) {
  const postgres = driver === 'postgres';
  if (!postgres && driver !== 'mysql' && driver !== 'mariadb') return null;
  if (field.postgresTypeCategory && field.postgresTypeCategory !== 'N') return null;
  const type = String(field.dataType || '').trim();
  const decimal = type.match(/^(?:pg_catalog\.)?(?:decimal|numeric)\s*\(\s*(\d{1,4})(?:\s*,\s*(-?\d{1,4}))?\s*\)((?:\s+(?:unsigned|signed|zerofill))*)$/i);
  if (!decimal || (postgres && decimal[3])) return null;
  const precision = Number(decimal[1]), scale = Number(decimal[2] || 0);
  if (precision < 1 || precision > 1000 || Math.abs(scale) > 1000) return null;
  if (!postgres && (scale < 0 || scale > precision)) return null;
  return { precision, scale, unsigned: /unsigned|zerofill/i.test(decimal[3]) };
}

const outside = '超出字段范围';

// Ignore padding or notation-only changes, and report overflow separately
// from rounding. Never expand a file-supplied exponent into a string of zeros.
export function decimalChange(value, { precision, scale, unsigned }) {
  const key = numericKey(value);
  if (!key?.sign) return null;
  const { sign, digits } = key;
  const keep = key.scale + BigInt(digits.length + scale);
  if (keep > BigInt(precision) || (unsigned && sign < 0)) return outside;
  if (keep >= BigInt(digits.length)) return null;
  // Once inside the representable range, keep is bounded by precision.
  const n = keep < 0n ? -1 : Number(keep);
  const leading = n > 0 ? digits.slice(0, n) : '0';
  const rounded = n >= 0 && digits[n] >= '5' ? String(BigInt(leading) + 1n) : leading;
  if (rounded.length > precision) return outside;
  const prefix = sign < 0 && rounded !== '0' ? '-' : '';
  if (scale <= 0) return prefix + rounded + (rounded === '0' ? '' : '0'.repeat(-scale));
  const padded = rounded.padStart(scale + 1, '0');
  return prefix + padded.slice(0, -scale) + '.' + padded.slice(-scale);
}

// A mapping editor replaces its profile when the column or batch changes.
// Cache only the latest target per profile, and store row numbers, not a
// second table of file data. Materialize examples one visible page at a time.
export function decimalCheck(rows, column, driver) {
  if (!['postgres', 'mysql', 'mariadb'].includes(driver)) return undefined;
  let previous, result;
  return field => {
    const rule = decimalRule(driver, field);
    // undefined means no fixed scale is known. null means exact values fit.
    if (!rule) return undefined;
    if (previous === field.dataType) return result;
    const positions = [];
    const overflows = [];
    const predict = row => decimalChange(rows[row - 1][column], rule);
    for (let row = 1; row <= rows.length; row++) {
      const next = predict(row);
      if (next == null) continue;
      if (next === outside) overflows.push(row);
      positions.push(row);
    }
    previous = field.dataType;
    const overflow = overflows.length;
    const affected = positions.length - overflow;
    const message = [
      affected && `${affected.toLocaleString()} 条可能舍入`,
      overflow && `${overflow.toLocaleString()} 条可能超出范围`,
    ].filter(Boolean).join('，');
    result = positions.length ? { positions, overflows, predict, message } : null;
    return result;
  };
}
