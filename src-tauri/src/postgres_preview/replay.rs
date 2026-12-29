//! Repair replay uses the limited role of the temporary cluster.
use super::{catalog::Plan, error, Job, Result};
use crate::preview::{
    sample::{SampleInfo, SAMPLE_COLUMNS, SAMPLE_ROWS},
    script::{self, Program},
    Patch,
};
use crate::preview_docker::Instance;
use crate::{query, transaction_script};
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use tokio_postgres::{Client, SimpleQueryMessage};

fn kind(sql: &str, original: bool) -> Result<&'static str> {
    let words = query::preview_words(sql);
    let first = words.first().map(String::as_str).unwrap_or("");
    if words.iter().any(|word| {
        matches!(
            word.as_str(),
            "PG_CATALOG"
                | "INFORMATION_SCHEMA"
                | "SET_CONFIG"
                | "NEXTVAL"
                | "SETVAL"
                | "CURRVAL"
                | "LASTVAL"
                | "LO_IMPORT"
                | "LO_EXPORT"
                | "DBLINK"
        ) || word.starts_with("PG_")
    }) {
        return Err("预演不支持系统目录、管理函数或直接操作序列".into());
    }
    match first {
        "SELECT" | "WITH" | "VALUES"
            if !words.iter().any(|s| {
                matches!(
                    s.as_str(),
                    "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "INTO"
                )
            }) =>
        {
            Ok("query")
        }
        "INSERT" => Ok("INSERT"),
        "UPDATE" => Ok("UPDATE"),
        "DELETE" => Ok("DELETE"),
        _ if original
            && !matches!(first, "WITH" | "SELECT" | "VALUES")
            && transaction_script::query_keyword(first) =>
        {
            Ok("query")
        }
        _ => Err("仅支持查询、INSERT、UPDATE、DELETE 或由这些语句组成的完整事务".into()),
    }
}

pub(super) fn compile(sql: &str, patch: &Patch) -> Result<Program> {
    script::compile(sql, patch, None, kind)
}

// CommandComplete counts only direct writes. Transaction-local counters
// also include referential actions (such as ON DELETE CASCADE). Read them
// on the worker before COMMIT or ROLLBACK, never on the source or builder.
async fn effects(client: &Client, schema: &str, report: &mut Value) -> Result<Vec<String>> {
    let rows = client
        .query(
            "SELECT relname::text, n_tup_ins, n_tup_upd, n_tup_del
         FROM pg_catalog.pg_stat_xact_user_tables
         WHERE schemaname=$1 AND (n_tup_ins>0 OR n_tup_upd>0 OR n_tup_del>0)
         ORDER BY relname",
            &[&schema],
        )
        .await
        .map_err(error)?;
    let mut tables = Vec::with_capacity(rows.len());
    let mut counts = Vec::with_capacity(rows.len());
    let mut total = 0;
    for row in rows {
        let table: &str = row.get(0);
        let inserted: i64 = row.get(1);
        let updated: i64 = row.get(2);
        let deleted: i64 = row.get(3);
        tables.push(table.to_owned());
        total += inserted + updated + deleted;
        counts.push(json!({
            "table":table, "inserted":inserted, "updated":updated, "deleted":deleted
        }));
    }
    report["total"] = json!(total);
    report["effects"] = Value::Array(counts);
    Ok(tables)
}

pub(super) async fn run(
    program: &Program,
    client: &Client,
    job: &Job,
    plan: &Plan,
    comparison: Option<&mut Instance>,
) -> Result<Value, query::Failure> {
    let started = std::time::Instant::now();
    client
        .batch_execute(if program.read_only || !program.writes {
            "BEGIN READ ONLY"
        } else {
            "BEGIN"
        })
        .await
        .map_err(error)?;
    let mut direct = 0;
    let mut report = Value::Null;
    for (index, sql) in program.statements.iter().enumerate() {
        let number = index + 1 + program.offset;
        job.phase("repair", "", number);
        let fail = |e| {
            // Only the edited statement is in the draft pane. Never use the
            // cursor from another statement (or a server-generated query).
            let sql_offset = if index == program.target {
                query::Failure::original_offset(&e, sql).map(|offset| program.draft_start + offset)
            } else {
                None
            };
            query::Failure {
                message: format!("第 {number} 条 · {}", error(e)),
                sql_offset,
            }
        };
        // Server-side parse enforces a single statement independently of
        // the editor lexer. Stream text so large numbers stay exact.
        let statement = client.prepare(sql).await.map_err(fail)?;
        if !statement.params().is_empty() {
            return Err("未绑定的 SQL 参数无法预演".into());
        }
        let writes = kind(sql, false)? != "query";
        let plan = if index == program.target {
            job.phase("explain", "", number);
            let result = super::explain::estimate(client, sql).await?;
            job.check()?;
            job.phase("repair", "", number);
            result
        } else {
            None
        };
        let stream = client.simple_query_raw(sql).await.map_err(fail)?;
        tokio::pin!(stream);
        let mut sample = SampleInfo::default();
        let mut columns = vec![];
        let mut rows = vec![];
        let mut returned = 0u64;
        let mut changed = 0u64;
        while let Some(message) = stream.try_next().await.map_err(fail)? {
            match message {
                SimpleQueryMessage::RowDescription(desc) if index == program.target => {
                    sample.column_count = desc.len();
                    columns = desc
                        .iter()
                        .take(SAMPLE_COLUMNS)
                        .map(|c| sample.text(c.name()))
                        .collect();
                }
                SimpleQueryMessage::Row(row) => {
                    if index == program.target && rows.len() < SAMPLE_ROWS {
                        rows.push(
                            (0..columns.len())
                                .map(|i| row.get(i).map(|text| sample.text(text)))
                                .collect::<Vec<_>>(),
                        );
                    }
                    returned += 1;
                }
                SimpleQueryMessage::CommandComplete(n) if writes => changed = n,
                _ => {}
            }
        }
        direct += changed;
        if index == program.target {
            report = json!({"number":number,"statements":program.statements.len()+program.offset*2,
                "rolledBack":program.rollback,"schemaChanged":false,"columns":columns,"rows":rows,
                "returned":returned,"truncated":false,"changed":changed,"sample":sample});
            if let Some(plan) = plan {
                report["plan"] = plan;
            }
        }
    }
    if program.writes {
        let tables = effects(client, &plan.schema, &mut report).await?;
        if let Some(instance) = comparison.filter(|_| !tables.is_empty()) {
            job.check()?;
            job.phase("compare", "", 0);
            // Leave time for the original transaction's deferred checks.
            report["changeSample"] = if started.elapsed().as_secs() < 29 {
                super::impact::compare(client, instance, plan, &tables).await?
            } else {
                Value::Null
            };
            job.check()?;
        }
    }
    client
        .batch_execute(if program.rollback {
            "ROLLBACK"
        } else {
            "COMMIT"
        })
        .await
        .map_err(error)?;
    report["direct"] = json!(direct);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn patch(sql: &str, fixed: &str) -> Patch {
        Patch {
            from: 0,
            to: sql.encode_utf16().count(),
            sql: fixed.into(),
            number: 1,
            transaction_script: false,
            read_only: true,
            sql_mode: "on".into(),
        }
    }
    #[test]
    fn validate_query_and_literals() {
        let sql = "SELETC $$;UPDATE$$, $私密$;DELETE$私密$, E'\\'SETVAL' /* /* ; */ */;";
        let mut fix = patch(sql, &sql.replace("SELETC", "SELECT"));
        assert!(!compile(sql, &fix).unwrap().writes);
        for bad in [
            "SELECT 1; SELECT 2;",
            "WITH t AS (DELETE FROM items RETURNING *) SELECT * FROM t;",
            "SELECT 1 INTO items;",
            "UPDATE items SET a=1;",
            "SELECT pg_sleep(1);",
            "SELECT set_config('search_path','public',false);",
        ] {
            fix.sql = bad.into();
            assert!(compile(sql, &fix).is_err(), "{bad}");
        }
        let sql = "SELECT naem FROM products; SELECT 2;";
        assert!(compile(sql, &patch(sql, "SELECT name FROM products;")).is_err());
        let sql = "UPDATE items SET naem='x';";
        let mut fix = patch(sql, &sql.replace("naem", "name"));
        assert!(compile(sql, &fix).is_err());
        fix.read_only = false;
        assert!(compile(sql, &fix).unwrap().writes);
        fix.sql_mode = "off".into();
        assert!(compile(sql, &fix).is_err());
    }
    #[test]
    fn exact_script_range() {
        let prefix = "BEGIN TRANSACTION;\nSELECT '🧪';\n/* 数据 */ ";
        let original = "UPDATE items SET naem='新春' WHERE id=1 RETURNING id;";
        let sql = format!("{prefix}{original}\nSELECT * FROM items; ROLLBACK;");
        let mut fix = patch(original, &original.replace("naem", "name"));
        fix.number = 3;
        fix.transaction_script = true;
        fix.read_only = false;
        fix.from = prefix.encode_utf16().count();
        fix.to += fix.from;
        let prog = compile(&sql, &fix).unwrap();
        assert!(prog.writes && prog.rollback);
        assert_eq!(prog.target, 1);
        assert_eq!(prog.statements.len(), 3);
        fix.from = prefix.len();
        assert!(compile(&sql, &fix).is_err());
    }
}
