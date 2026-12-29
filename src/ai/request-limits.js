// Mirror the native label and request byte budgets in the review dialog.
// The backend remains responsible for validating the submitted request.
const utf8 = new TextEncoder();
export const requestBytes = value => utf8.encode(JSON.stringify(value)).length;
const exceeds = (name, bytes) => name.length > bytes / 3 && utf8.encode(name).length > bytes;
const invalid = name => /[\0\ud800-\udfff]/u.test(name);

export function aliasProblem(name) {
  if (!name.trim()) return '发送名称不能为空';
  if (invalid(name)) return '发送名称含无效字符，请修改别名';
  if (exceeds(name.trim(), 512)) return '发送名称超过 512 字节，请缩短别名';
  return '';
}

// Catalog names are transmitted verbatim, including leading/trailing spaces.
const badName = name => !name.trim() || invalid(name) || exceeds(name, 512);

export function requestIssue(payload, bytes) {
  if (payload.task === 'mapping') {
    if (!payload.sources.length || !payload.targets.length) return { message:'请至少选择一列文件字段和一列目标字段' };
    for (const [side, title] of [['sources','文件列'], ['targets','目标列']]) {
      const items = payload[side];
      if (items.length > 512) return { message:`${title}已选 ${items.length} 项，单次最多 512 项。请筛选后缩小范围` };
      for (const { id, name } of items) {
        const issue = id >= 2048 ? '超出模型支持范围，请取消该列并手动映射' : aliasProblem(name);
        if (issue) return { side, id, message:`${title}第 ${id + 1} 列${id >= 2048 ? '' : '的'}${issue}` };
      }
    }
  } else {
    if (exceeds(payload.sql, 32 * 1024)) return { message:'脱敏 SQL 超过 32 KiB，请缩小语句范围或使用本地修复' };
    if (invalid(payload.sql)) return { message:'脱敏 SQL 含无效字符，请先在本地处理' };
    for (const table of payload.tables) {
      if (badName(table.name) || table.columns.some(field => badName(field.name))) {
        return { message:'表名或列名无效或超过 512 字节，请取消勾选相关表或列' };
      }
    }
  }
  if (bytes > 96 * 1024) return { message:'发送内容超过 96 KiB，请减少字段或表结构' };
  return null;
}
