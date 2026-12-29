// The native import endpoint accepts at most 8 MiB of UTF-8 SQL. Charge
// each complete row as it is produced, before allocating the final string.
const limit = 8 * 1024 * 1024;
const encoder = new TextEncoder();

export function importBudget() {
  const scratch = new Uint8Array(16 * 1024);
  let remaining = limit - 1; // Final semicolon.
  function checkSize(bytes) {
    if (bytes > remaining) throw new Error('生成的 SQL 超过 8 MiB，请拆分文件后导入');
  }
  function add(chunk) {
    checkSize(chunk.length);
    // Each UTF-16 code unit contributes at most three UTF-8 bytes.
    const bytes = chunk.length * 3 <= scratch.length
      ? encoder.encodeInto(chunk, scratch).written : encoder.encode(chunk).length;
    checkSize(bytes);
    remaining -= bytes;
  }
  return { checkSize, add };
}

// Use source coordinates, never a localized string or a target name, to
// navigate to the original record. Header names may repeat or contain LF.
export class ImportCellError extends Error {
  constructor(index, column, name, reason) {
    super(`第 ${index + 1} 行 ${name}：${reason}`);
    this.row = index + 1;
    this.column = column;
  }
}

// A non-null input string has an exact conversion for a given SQL dialect
// and target type. Scope reuse to a single open file. Defaults, nulls, BLOB
// objects, and mutable values must go through the converter every time.
export function reuseTextLiterals(convert) {
  const types = new Map();
  let slots = 32768, characters = 4 * 1024 * 1024;
  return (input, field, budget) => {
    if (typeof input !== 'string') return convert(input, field, budget);
    const type = field.dataType;
    let values = types.get(type);
    const cached = values?.get(input);
    if (cached !== undefined) {
      // The caller still charges the entire row against the UTF-8 limit.
      budget.checkSize(cached.length);
      return cached;
    }
    const result = convert(input, field, budget);
    const cost = input.length + result.length;
    if (slots && cost <= characters) {
      if (!values) {
        values = new Map();
        types.set(type, values);
      }
      values.set(input, result);
      slots--;
      characters -= cost;
    }
    return result;
  };
}
