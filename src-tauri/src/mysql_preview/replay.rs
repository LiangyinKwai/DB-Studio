//! Rehearse just one edit. In an explicitly rolled-back transaction script
//! this includes its prefix and suffix. Never replay partially committed batches.
use super::source::db_error;
use super::{Job, Result};
use crate::{
    mysql_sql::{self, words_mode},
    transaction_script::{End, ScriptError},
};
use mysql_async::{prelude::Queryable, Conn};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Patch {
    from: usize,
    to: usize,
    sql: String,
    number: usize,
    transaction_script: bool,
    read_only: bool,
    sql_mode: String,
}
pub(super) struct Program {
    statements: Vec<String>,
    target: usize,
    offset: usize,
    rollback: bool,
    read_only: bool,
    pub writes: bool,
}

fn kind(sql: &str, no_backslash: bool, original: bool) -> Result<&'static str> {
    let words = words_mode(sql, no_backslash);
    let first = words.first().map(String::as_str).unwrap_or("");
    if words.iter().any(|s| {
        matches!(
            s.as_str(),
            "OUTFILE"
                | "DUMPFILE"
                | "LOAD_FILE"
                | "GET_LOCK"
                | "RELEASE_LOCK"
                | "BENCHMARK"
                | "SLEEP"
                | "PROCEDURE"
                | "INFORMATION_SCHEMA"
                | "PERFORMANCE_SCHEMA"
                | "MYSQL"
                | "SYS"
        )
    }) {
        return Err("隔离预演不支持文件、锁、系统库和耗时函数".into());
    }
    match first {
        "SELECT" | "VALUES" | "WITH"
            if !words
                .iter()
                .any(|s| matches!(s.as_str(), "INSERT" | "UPDATE" | "DELETE" | "INTO")) =>
        {
            Ok("query")
        }
        "INSERT" => Ok("INSERT"),
        "UPDATE" => Ok("UPDATE"),
        "DELETE" => Ok("DELETE"),
        _ if original
            && !matches!(first, "WITH" | "SELECT" | "VALUES")
            && crate::transaction_script::query_keyword(first) =>
        {
            Ok("query")
        }
        _ => Err("仅支持单条查询、INSERT、UPDATE、DELETE 或完整事务内的这些语句".into()),
    }
}

pub(super) fn compile(sql: &str, patch: &Patch, sql_mode: &str) -> Result<Program> {
    if patch.sql_mode != sql_mode {
        return Err("SQL 模式已变化，请重新执行原语句获取诊断".into());
    }
    if sql.len() > 1024 * 1024
        || patch.sql.len() > 256 * 1024
        || patch.sql.trim().is_empty()
        || patch.from >= patch.to
        || sql.contains('\0')
        || patch.sql.contains('\0')
        || patch.number == 0
    {
        return Err("修复范围无效，或脚本超过 1 MiB、草稿超过 256 KiB".into());
    }
    let mode = sql_mode.split(',').any(|s| s == "NO_BACKSLASH_ESCAPES");
    let bounds = "修复只能替换一条完整 SQL，请重新执行原语句";
    let (original, begin, end, statements, offset, rollback) = if patch.transaction_script {
        if patch.read_only {
            return Err(bounds.into());
        }
        let (parts, exit) = mysql_sql::transaction_statements(sql, mode).map_err(|e| e.message)?;
        if parts.len() > 102 || patch.number < 2 || patch.number >= parts.len() {
            return Err("请选择完整事务中的一条语句，事务正文最多 100 条".into());
        }
        let pos = ScriptError::from(String::new())
            .at(sql, &parts, patch.number - 1, true)
            .statement
            .ok_or(bounds)?;
        if patch.from != pos.from || patch.to != pos.to {
            return Err(bounds.into());
        }
        let old = parts[patch.number - 1];
        let body = &parts[1..parts.len() - 1];
        (
            old,
            pos.from,
            pos.to,
            body.to_vec(),
            1,
            exit == End::Rollback,
        )
    } else {
        if patch.number != 1 || patch.from != 0 || patch.to != sql.encode_utf16().count() {
            return Err(bounds.into());
        }
        let parts = mysql_sql::preview_statements(sql, mode)?;
        if parts.len() != 1 {
            return Err("非事务批次可能已有语句提交，不能重复预演".into());
        }
        (sql, 0, patch.to, parts, 0, false)
    };
    let position = patch.number - 1 - offset;
    let to_byte = |target| {
        let mut n = 0;
        for (i, ch) in sql.char_indices() {
            if n == target {
                return Ok(i);
            }
            n += ch.len_utf16();
        }
        if n == target {
            Ok(sql.len())
        } else {
            Err(bounds)
        }
    };
    let range = &sql[to_byte(begin)?..to_byte(end)?];
    if range == patch.sql || range.ends_with(';') != patch.sql.ends_with(';') {
        return Err(bounds.into());
    }
    let replacement = mysql_sql::preview_statements(&patch.sql, mode)?;
    if replacement.len() != 1 || kind(original, mode, true)? != kind(replacement[0], mode, false)? {
        return Err(bounds.into());
    }
    let mut body = Vec::new();
    let mut writes = false;
    for (i, old) in statements.into_iter().enumerate() {
        let candidate = if i == position { replacement[0] } else { old };
        let verb = kind(candidate, mode, false)?;
        writes |= verb != "query";
        if patch.read_only && writes {
            return Err("只读模式下不能预演写入".into());
        }
        body.push(candidate.to_owned());
    }
    Ok(Program {
        statements: body,
        target: position,
        offset,
        rollback,
        read_only: patch.read_only,
        writes,
    })
}

impl Program {
    pub async fn run(&self, conn: &mut Conn, job: &Job) -> Result<Value> {
        conn.query_drop(if self.read_only || !self.writes {
            "START TRANSACTION READ ONLY"
        } else {
            "START TRANSACTION"
        })
        .await
        .map_err(db_error)?;
        let mut direct = 0;
        let mut report = Value::Null;
        for (index, sql) in self.statements.iter().enumerate() {
            let number = index + 1 + self.offset;
            job.phase("repair", "", number);
            let fail = |e| format!("第 {number} 条 · {}", db_error(e));
            // Server-side prepare accepts one statement, regardless of client lexer.
            let statement = conn.prep(sql).await.map_err(fail)?;
            if statement.num_params() != 0 {
                return Err("未绑定的 SQL 参数无法预演".into());
            }
            conn.close(statement).await.map_err(fail)?;
            let mut result = conn.query_iter(sql).await.map_err(fail)?;
            let columns: Vec<_> = result
                .columns_ref()
                .iter()
                .take(8)
                .map(|c| c.name_str().chars().take(160).collect::<String>())
                .collect();
            let changed = if columns.is_empty() {
                result.affected_rows()
            } else {
                0
            };
            let mut rows = Vec::new();
            let mut returned = 0;
            while let Some(row) = result.next().await.map_err(fail)? {
                if index == self.target && rows.len() < 5 {
                    rows.push(crate::mysql::sample_row(&row, columns.len()));
                }
                returned += 1;
            }
            let warnings = result.warnings();
            result.drop_result().await.map_err(fail)?;
            if warnings != 0 {
                return Err(format!(
                    "第 {number} 条产生 {warnings} 条数据库警告，请检查转换和约束"
                ));
            }
            direct += changed;
            if index == self.target {
                report = json!({"number":number,"statements":self.statements.len()+self.offset*2,
                    "rolledBack":self.rollback,"schemaChanged":false,"columns":columns,"rows":rows,
                    "returned":returned,"truncated":false,"changed":changed});
            }
        }
        conn.query_drop(if self.rollback { "ROLLBACK" } else { "COMMIT" })
            .await
            .map_err(db_error)?;
        report["direct"] = json!(direct);
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(sql: &str, fixed: &str) -> Patch {
        Patch {
            from: 0,
            to: sql.encode_utf16().count(),
            sql: fixed.into(),
            number: 1,
            transaction_script: false,
            read_only: true,
            sql_mode: String::new(),
        }
    }

    #[test]
    fn preview_rejects_mode_drift_hidden_statements_and_unrelated_changes() {
        let old = "SELECT naem FROM items;";
        let fix = edit(old, "SELECT name FROM items;");
        let result = compile(old, &fix, "").unwrap();
        assert!(!result.writes);
        assert_eq!(result.statements, ["SELECT name FROM items"]);
        assert!(compile(old, &fix, "NO_BACKSLASH_ESCAPES").is_err());
        for bad in [
            "SELECT name FROM items; DELETE FROM items;",
            "SELECT name FROM items /*!40100 WHERE id=3 */;",
            "SELECT name FROM items /*M!100000 LIMIT 2 */;",
            "CREATE TABLE items(id INT);",
            "UPDATE items SET name='x';",
            "SELECT name FROM mysql.user;",
            "SELECT SLEEP(60);",
            "SELECT name FROM items INTO OUTFILE 'x';",
            "SELECT name FROM items",
        ] {
            assert!(compile(old, &edit(old, bad), "").is_err(), "{bad}");
        }
        let batch = "SELECT 1; SELECT naem FROM items;";
        assert!(compile(batch, &edit(batch, "SELECT name FROM items;"), "").is_err());
        let old = "UPDATE items SET naem='🧪' WHERE id=1;";
        let mut fix = edit(old, &old.replace("naem", "name"));
        assert!(compile(old, &fix, "").is_err());
        fix.read_only = false;
        assert!(compile(old, &fix, "").unwrap().writes);
        fix.to -= 1;
        assert!(compile(old, &fix, "").is_err());
    }

    #[test]
    fn exact_utf16_transaction_range_preserves_prefix_and_suffix() {
        let prefix = "START TRANSACTION;\nSELECT '🧪';\n# 私有备注\n";
        let original = "UPDATE items SET naem='新春' WHERE id=1;";
        let script = format!("{prefix}{original}\nSELECT name FROM items; ROLLBACK;");
        let mut patch = edit(original, &original.replace("naem", "name"));
        patch.number = 3;
        patch.read_only = false;
        patch.transaction_script = true;
        patch.from = prefix.encode_utf16().count();
        patch.to += patch.from;
        let program = compile(&script, &patch, "").unwrap();
        assert!(program.rollback && program.writes);
        assert_eq!(program.statements.len(), 3);
        assert_eq!(program.target, 1);
        assert_eq!(program.statements[2], "SELECT name FROM items");
        patch.from = prefix.len();
        assert!(compile(&script, &patch, "").is_err());
        patch.from = prefix.encode_utf16().count();
        patch.number = 2;
        assert!(compile(&script, &patch, "").is_err());
    }
}
