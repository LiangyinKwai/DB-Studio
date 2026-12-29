// PostgreSQL bigint/numeric values arrive as strings. Sorting and import
// review must not convert the significand through a JS floating-point number.
export function numericKey(value) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return null;
  const match = String(value).trim().match(/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i);
  if (!match) return null;
  const fraction = match[3] ?? match[4] ?? '';
  const digits = ((match[2] ?? '') + fraction).replace(/^0+/, '');
  if (!digits) return { sign: 0, digits: '', scale: 0n };
  // Keep large exponents compact. Avoid constructing a BigInt from an
  // arbitrarily long exponent supplied in a file or a text result.
  let exponent = match[5] || '0';
  if (exponent.length > 1024) exponent = exponent.replace(/^([+-]?)0+(?=\d)/, '$1');
  if (exponent.length > 1024) return null;
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return {
    sign: match[1] === '-' ? -1 : 1,
    digits: digits.slice(0, end),
    // Power of ten occupied by the final canonical mantissa digit.
    scale: BigInt(exponent) + BigInt(digits.length - end - fraction.length),
  };
}
