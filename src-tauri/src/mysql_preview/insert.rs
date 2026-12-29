//! The only replay that can produce a live import ticket is the fixed grammar
//! emitted by data-transfer.js. No arbitrary expressions, routines, subqueries,
//! IGNORE, ON DUPLICATE KEY UPDATE, or additional statements.
use super::source::{db_error, quote, Plan};
use super::{Job, Result};
use mysql_async::{prelude::Queryable, Conn, Pool};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;
use tokio::time::timeout;

const INVALID: &str = "导入内容与目标表不符，请重新选择文件并核对映射";
const UNKNOWN: &str =
    "[TX_OUTCOME_UNKNOWN] 未能确认正式导入的提交状态，请刷新核对原表，不要直接重试";

pub(super) struct Insert<'a> {
    prefix: &'a str,
    rows: Vec<&'a str>,
}

fn literal(s: &str) -> bool {
    if matches!(s, "NULL" | "DEFAULT" | "true" | "false") {
        return true;
    }
    if !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    let hex = s
        .strip_prefix("CONVERT(X'")
        .and_then(|v| v.strip_suffix("' USING utf8mb4)"))
        .or_else(|| s.strip_prefix("X'").and_then(|v| v.strip_suffix('\'')));
    hex.is_some_and(|v| v.len() % 2 == 0 && v.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(super) fn parse<'a>(
    sql: &'a str,
    db: &str,
    name: &str,
    columns: &[String],
    count: usize,
) -> Result<Insert<'a>> {
    if !(1..=10000).contains(&count) || sql.len() > 8 * 1024 * 1024 {
        return Err(INVALID.into());
    }
    let start = format!("INSERT INTO {}.{} (", quote(db), quote(name));
    let mut rest = sql.strip_prefix(&start).ok_or(INVALID)?;
    let mut selected = HashSet::new();
    let allowed: Vec<String> = columns.iter().map(|col| quote(col)).collect();
    loop {
        let column = allowed
            .iter()
            .find(|col| rest.starts_with(col.as_str()))
            .ok_or(INVALID)?;
        if !selected.insert(column) {
            return Err(INVALID.into());
        }
        rest = &rest[column.len()..];
        if let Some(after) = rest.strip_prefix(")\nVALUES\n") {
            rest = after;
            break;
        }
        rest = rest.strip_prefix(", ").ok_or(INVALID)?;
    }
    let prefix = &sql[..sql.len() - rest.len()];
    let rows: Vec<_> = rest
        .strip_suffix(';')
        .ok_or(INVALID)?
        .split(",\n")
        .collect();
    if rows.len() != count {
        return Err(INVALID.into());
    }
    for row in &rows {
        let inner = row
            .strip_prefix('(')
            .and_then(|s| s.strip_suffix(')'))
            .ok_or(INVALID)?;
        // CONVERT(X'...' USING utf8mb4) contains no comma.
        let mut values = inner.split(", ");
        if !values.by_ref().all(literal) || inner.split(", ").count() != selected.len() {
            return Err(INVALID.into());
        }
    }
    Ok(Insert { prefix, rows })
}

pub(super) fn checked<'a>(
    plan: &Plan,
    sql: &'a str,
    name: &str,
    count: usize,
) -> Result<Insert<'a>> {
    if plan.roots.len() != 1 || plan.roots[0] != name {
        return Err(INVALID.into());
    }
    let table = plan
        .schema
        .tables
        .iter()
        .find(|t| t.name == name)
        .ok_or(INVALID)?;
    parse(sql, &plan.schema.database, name, &table.columns, count)
}

async fn insert(conn: &mut Conn, sql: &str, count: usize) -> Result<()> {
    let result = conn.query_iter(sql).await.map_err(db_error)?;
    let affected = result.affected_rows();
    let warnings = result.warnings();
    result.drop_result().await.map_err(db_error)?;
    if affected != count as u64 {
        return Err(format!("预计写入 {count} 行，实际影响 {affected} 行"));
    }
    if warnings != 0 {
        let warning: Option<(String, u32, String)> = conn
            .query_first("SHOW WARNINGS LIMIT 1")
            .await
            .map_err(db_error)?;
        return Err(warning
            .map(|(_, code, m)| format!("数据转换警告 {code} · {m}"))
            .unwrap_or_else(|| "存在数据转换警告，请核对内容".into()));
    }
    Ok(())
}

pub(super) async fn rehearse(
    conn: &mut Conn,
    sql: &str,
    values: Insert<'_>,
    inspect: bool,
    job: &Job,
) -> Result<Value> {
    conn.query_drop("START TRANSACTION")
        .await
        .map_err(db_error)?;
    let count = values.rows.len();
    if !inspect {
        insert(conn, sql, count).await?;
        conn.query_drop("COMMIT").await.map_err(db_error)?;
        return Ok(json!({"direct":count,"total":count}));
    }
    let mut issues = Vec::new();
    for (index, row) in values.rows.iter().enumerate() {
        if index % 20 == 0 {
            job.phase("inspect", "", index);
        }
        conn.query_drop("SAVEPOINT kb_record")
            .await
            .map_err(db_error)?;
        if let Err(message) = insert(conn, &format!("{}{row}", values.prefix), 1).await {
            conn.query_drop("ROLLBACK TO SAVEPOINT kb_record")
                .await
                .map_err(db_error)?;
            issues.push(
                json!({"row":index+1,"message":message.chars().take(320).collect::<String>()}),
            );
        }
        conn.query_drop("RELEASE SAVEPOINT kb_record")
            .await
            .map_err(db_error)?;
    }
    conn.query_drop("ROLLBACK").await.map_err(db_error)?;
    let direct = count - issues.len();
    Ok(json!({"direct":direct,"total":direct,"issues":issues}))
}

// Executed only by apply_mysql_import, never by a preview command. Acquiring a
// fresh transaction excludes editor sessions and closes schema-change races.
pub(super) async fn apply(
    pool: &Pool,
    plan: Plan,
    sql: &str,
    name: &str,
    count: usize,
) -> Result<Value> {
    checked(&plan, sql, name, count)?;
    let mut conn = timeout(Duration::from_secs(10), pool.get_conn())
        .await
        .map_err(|_| "获取导入连接超时")?
        .map_err(db_error)?;
    let body = timeout(Duration::from_secs(30), async {
        conn.query_drop("START TRANSACTION")
            .await
            .map_err(db_error)?;
        plan.check(&mut conn).await?;
        insert(&mut conn, sql, count).await
    })
    .await
    .unwrap_or_else(|_| Err("导入超时，请刷新并重新预演".into()));
    if let Err(error) = body {
        if !matches!(
            timeout(Duration::from_secs(3), conn.query_drop("ROLLBACK")).await,
            Ok(Ok(()))
        ) {
            return Err(format!(
                "[TX_OUTCOME_UNKNOWN] {error} · 未能确认回滚状态，请先刷新核对"
            ));
        }
        return Err(format!("{error} · 已回滚，请重新预演"));
    }
    match timeout(
        Duration::from_secs(10),
        conn.query_drop("COMMIT AND NO CHAIN NO RELEASE"),
    )
    .await
    {
        Ok(Ok(())) => Ok(json!({"row_count":count})),
        _ => Err(UNKNOWN.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn import_grammar_matches_only_generated_values() {
        let header = "INSERT INTO `库存`.`it``ems` (`编号`, `n``m`)\nVALUES\n";
        let columns = vec!["编号".to_string(), "n`m".to_string()];
        let sql = format!("{header}(1, CONVERT(X'e5908d' USING utf8mb4)),\n(DEFAULT, X'00ff');");
        let check = |text: &str, count| parse(text, "库存", "it`ems", &columns, count).is_ok();
        assert!(check(&sql, 2));
        assert!(!check(&sql, 1));
        for invalid in [
            "(SLEEP(1), NULL);",
            "(1, NULL); DELETE FROM t;",
            "(1, X'1');",
            "(1, NULL) ON DUPLICATE KEY UPDATE x=NULL;",
            "(1, DEFAULT, NULL);",
            "(1, (SELECT 1));",
            "(1, CONVERT(X'00' USING utf8mb4) /* test */);",
        ] {
            assert!(!check(&format!("{header}{invalid}"), 1));
        }
        assert!(!check(&sql.replace("库存", "other"), 2));
        assert!(!check(&sql.replace("n``m", "编号"), 2));
    }
}
