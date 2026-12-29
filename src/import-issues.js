import { isLosslessNumber } from 'lossless-json';

const format = 'keybay-import-issues';

// Records keep the file's data ordinal across repeated checks. They contain
// the user's cells, never a connection, SQL, credentials or an approval.
export function encodeIssueFile(data, issues) {
  const records = issues.map(({ row, message, code, columns, constraint }) => {
    const values = data.rows[row - 1];
    if (!Number.isInteger(row) || !values) throw Error('问题记录的位置已改变，请重新逐行检查');
    return {
      row: data.sourceRows?.[row - 1] ?? row, message, code, columns, constraint, values,
      omitted: values.flatMap((value, index) => value === undefined ? [index] : []),
    };
  });
  return JSON.stringify({
    format, version: 1, columns: data.columns, records,
    sqliteTypes: data.sqliteTypes && issues.map(item => data.sqliteTypes[item.row - 1]),
  });
}

function ordinal(value) {
  if (isLosslessNumber(value) && /^(0|[1-9]\d*)$/.test(value.toString())) value = Number(value);
  return Number.isSafeInteger(value) ? value : -1;
}

// Run before the normal JSON table decoder. It remains responsible for
// lossless numeric values, nested JSON, column limits and SQLite BLOBs.
export function unpackIssueFile(source, maxRows) {
  // Earlier builds exported unversioned { columns, records } objects.
  const legacy = source?.format === undefined && source?.version === undefined &&
    Array.isArray(source?.columns) && Array.isArray(source?.records) && !Object.hasOwn(source, 'rows');
  if (!legacy && source?.format !== format) return null;
  const { columns, records, sqliteTypes } = source;
  if (!legacy && ordinal(source.version) !== 1) throw Error('不支持此问题行文件版本');
  if (Object.hasOwn(source, 'rows') || !Array.isArray(columns) ||
      !Array.isArray(records) || !records.length || records.length > maxRows) {
    throw Error(`问题行 JSON 需要列名和 1 至 ${maxRows} 条记录`);
  }
  const seen = new Set();
  const history = [];
  const rows = records.map((item, index) => {
    const sourceRow = ordinal(item?.row);
    const fail = reason => { throw Error(`问题行文件第 ${index + 1} 条记录${reason}`); };
    if (sourceRow < 1 || sourceRow > maxRows || seen.has(sourceRow)) fail('的原序号无效或重复');
    seen.add(sourceRow);
    if (!Array.isArray(item.values) || item.values.length !== columns.length) fail('与表头列数不一致');
    if (!Array.isArray(item.omitted)) fail('缺少默认值位置');
    const row = item.values.slice();
    for (const raw of item.omitted) {
      const column = ordinal(raw);
      // JSON uses null for undefined array entries. Never silently replace
      // an actual value with DEFAULT, even if the file was hand-edited.
      if (column < 0 || row[column] !== null) fail('的默认值位置无效或重复');
      row[column] = undefined;
    }
    if (typeof item.message !== 'string') fail('缺少检查原因');
    const fields = item.columns;
    if (fields != null && (!Array.isArray(fields) || fields.some(name => typeof name !== 'string'))) {
      fail('的目标字段无效');
    }
    // This is a reference for the user only. Never adopt imported hints,
    // enum choices, mappings or an approval from an untrusted document.
    history.push({
      row: index + 1, columns: fields ?? [],
      code: typeof item.code === 'string' ? item.code : undefined, message: item.message,
    });
    return row;
  });
  return { columns, rows, sqliteTypes, sourceRows: [...seen], issueHistory: history };
}
