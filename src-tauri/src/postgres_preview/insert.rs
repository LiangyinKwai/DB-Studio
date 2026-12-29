//! The only SQL accepted for live import is the exact literal INSERT emitted
//! by data-transfer.js. Parse the PostgreSQL E strings without splitting on
//! embedded commas, quotes, semicolons or line breaks.
mod temporal;
use super::catalog::{begin, Column, Plan};
use super::{error, qualified, quote, Job, Result, Source};
use crate::preview::{Confirmation, TimeCheck};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::timeout;
use tokio_postgres::Client;

const INVALID: &str = "导入 SQL 与目标、映射或行数不符，请重新选择文件";
const UNKNOWN: &str = "[TX_OUTCOME_UNKNOWN] 正式导入的提交结果未知，请刷新原表核对，不要直接重试";

pub(super) struct Insert<'a> {
    prefix: &'a str,
    rows: Vec<&'a str>,
    fields: Vec<String>,
}

fn after_value(text: &str) -> Option<&str> {
    for literal in ["NULL", "DEFAULT", "true", "false"] {
        if let Some(end) = text.strip_prefix(literal) {
            return Some(end);
        }
    }
    let data = text.strip_prefix("E'")?;
    let mut index = 0;
    let bytes = data.as_bytes();
    while index < bytes.len() {
        match bytes[index] {
            b'\'' if bytes.get(index + 1) == Some(&b'\'') => index += 2,
            b'\'' => return Some(&data[index + 1..]),
            b'\\' if bytes.get(index + 1) == Some(&b'\\') => index += 2,
            b'\\' | 0 => return None,
            _ => index += 1,
        }
    }
    None
}

fn literal_text(literal: &str) -> Option<String> {
    let raw = literal.strip_prefix("E'")?.strip_suffix('\'')?;
    Some(raw.replace("''", "'").replace("\\\\", "\\"))
}

fn read_record<'a>(
    text: &'a str,
    width: usize,
    mut visit: impl FnMut(usize, &'a str),
) -> Result<&'a str> {
    let mut rest = text.strip_prefix('(').ok_or(INVALID)?;
    for col in 0..width {
        if col > 0 {
            rest = rest.strip_prefix(", ").ok_or(INVALID)?;
        }
        let start = rest;
        rest = after_value(rest).ok_or(INVALID)?;
        visit(col, &start[..start.len() - rest.len()]);
    }
    Ok(rest.strip_prefix(')').ok_or(INVALID)?)
}

fn parse<'a>(sql: &'a str, target: &str, columns: &[Column], count: usize) -> Result<Insert<'a>> {
    if !(1..=10_000).contains(&count) || sql.len() > 8 * 1024 * 1024 {
        return Err(INVALID.into());
    }
    let mut rest = sql
        .strip_prefix(&format!("INSERT INTO {target} ("))
        .ok_or(INVALID)?;
    let mut selected = std::collections::HashSet::new();
    let mut fields = Vec::new();
    let allowed: Vec<_> = columns.iter().map(|c| (quote(&c.name), c)).collect();
    let mut identity = false;
    loop {
        let (name, field) = allowed
            .iter()
            .find(|(name, _)| {
                rest.strip_prefix(name)
                    .is_some_and(|tail| tail.starts_with(')') || tail.starts_with(", "))
            })
            .ok_or(INVALID)?;
        if !selected.insert(name) {
            return Err(INVALID.into());
        }
        if !field.insertable {
            return Err(format!(
                "当前账号没有字段 {name} 的 INSERT 权限，请核对映射"
            ));
        }
        fields.push(field.name.clone());
        identity |= field.identity_always;
        rest = &rest[name.len()..];
        if let Some(next) = rest.strip_prefix(')') {
            rest = next;
            break;
        }
        rest = rest.strip_prefix(", ").ok_or(INVALID)?;
    }
    if identity {
        rest = rest
            .strip_prefix(" OVERRIDING SYSTEM VALUE")
            .ok_or(INVALID)?;
    }
    rest = rest.strip_prefix("\nVALUES\n").ok_or(INVALID)?;
    let prefix = &sql[..sql.len() - rest.len()];
    let mut rows = Vec::with_capacity(count);
    for i in 0..count {
        if i > 0 {
            rest = rest.strip_prefix(",\n").ok_or(INVALID)?;
        }
        let start = rest;
        rest = read_record(rest, fields.len(), |_, _| {})?;
        rows.push(&start[..start.len() - rest.len()]);
    }
    if rest != ";" {
        return Err(INVALID.into());
    }
    Ok(Insert {
        prefix,
        rows,
        fields,
    })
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
        .catalog
        .tables
        .iter()
        .find(|t| t.name == name)
        .ok_or(INVALID)?;
    parse(sql, &qualified(&plan.schema, name), &table.columns, count)
}

async fn insert(client: &Client, sql: &str, count: usize) -> Result<()> {
    let changed = client.execute(sql, &[]).await.map_err(error)?;
    if changed != count as u64 {
        return Err(format!("预计写入 {count} 行，实际影响 {changed} 行"));
    }
    Ok(())
}

pub(super) async fn install_inspector(builder: &Client, schema: &str) -> Result<()> {
    let ddl = include_str!("inspect.sql").replace("__SCHEMA__", &quote(schema));
    builder.batch_execute(&ddl).await.map_err(error)?;
    Ok(())
}

// Resolve column names from the replica catalog. Never use server DETAIL:
// it may contain complete records, key values or other unselected columns.
async fn constraint_fields(
    client: &Client,
    plan: &Plan,
) -> Result<std::collections::HashMap<String, Vec<String>>> {
    let mut result = std::collections::HashMap::new();
    let table = qualified(&plan.schema, &plan.roots[0]);
    let rows = client
        .query(
            "WITH rules AS (
                SELECT conname::text AS name, conkey AS attrs, cardinality(conkey) AS width
                  FROM pg_constraint WHERE conrelid=$1::text::regclass
                UNION ALL
                SELECT c.relname::text, i.indkey::smallint[], i.indnkeyatts
                  FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
                 WHERE i.indrelid=$1::text::regclass AND i.indisunique AND i.indexprs IS NULL
            )
            SELECT DISTINCT r.name, ARRAY(
                SELECT a.attname::text FROM unnest(r.attrs) WITH ORDINALITY f(num,ord)
                  JOIN pg_attribute a ON a.attrelid=$1::text::regclass AND a.attnum=f.num
                 WHERE f.ord <= r.width ORDER BY f.ord LIMIT 32)
            FROM rules r",
            &[&table],
        )
        .await
        .map_err(error)?;
    for row in rows {
        result.insert(row.get(0), row.get(1));
    }
    Ok(result)
}

// Keep extra diagnostics bounded for wide files full of bad values. Once the
// budget is exhausted the row and its original SQLSTATE are still reported.
const MAX_CONVERSIONS: usize = 32_768;

#[derive(Default)]
struct Conversions<'a> {
    issue: Vec<i32>,
    field: Vec<&'a str>,
    text: Vec<String>,
    state: Vec<&'a str>,
}

impl<'a> Conversions<'a> {
    fn push_record(
        &mut self,
        index: usize,
        fields: &'a [String],
        record: &str,
        code: &'a str,
        remaining: &mut usize,
    ) -> Result<()> {
        read_record(record, fields.len(), |col, literal| {
            if *remaining == 0 {
                return;
            }
            // Only E strings can be untrusted text here. Never evaluate
            // DEFAULT, NULL or a SQL expression to diagnose a failed record.
            if let Some(text) = literal_text(literal) {
                *remaining -= 1;
                self.issue.push(index as i32);
                self.field.push(&fields[col]);
                self.text.push(text);
                self.state.push(code);
            }
        })?;
        Ok(())
    }

    async fn resolve(&self, client: &Client, plan: &Plan, issues: &mut [Value]) -> Result<()> {
        if self.issue.is_empty() {
            return Ok(());
        }
        let test = qualified(&plan.schema, "kb_matches_input");
        let table = qualified(&plan.schema, &plan.roots[0]);
        let sql = format!(
            "SELECT DISTINCT ON (n) n, attr
             FROM unnest($1::int[], $2::text[], $3::text[], $4::text[])
                  WITH ORDINALITY AS v(n, attr, val, code, pos)
             WHERE {test}(NULL::{table}, attr, val, code)
             ORDER BY n, pos"
        );
        let matched = client
            .query(&sql, &[&self.issue, &self.field, &self.text, &self.state])
            .await
            .map_err(error)?;
        for hit in matched {
            let index = hit.get::<_, i32>(0) as usize;
            issues[index]["columns"] = json!([hit.get::<_, &str>(1)]);
        }
        Ok(())
    }
}

pub(super) async fn inspect(
    client: &Client,
    plan: &Plan,
    values: Insert<'_>,
    job: &Job,
) -> Result<Value> {
    let count = values.rows.len();
    client.batch_execute("BEGIN").await.map_err(error)?;
    let fields = constraint_fields(client, plan).await?;
    let query = client
        .prepare(&format!(
            "SELECT * FROM {}($1,$2)",
            qualified(&plan.schema, "kb_inspect_import")
        ))
        .await
        .map_err(error)?;
    let mut issues = vec![];
    let mut remaining = MAX_CONVERSIONS;
    // Bound each call and allow cooperative cancellation/progress between
    // chunks. Never retry rows: nextval() does not roll back with a savepoint.
    for (chunk, records) in values.rows.chunks(128).enumerate() {
        let start = chunk * 128;
        job.check()?;
        job.phase("inspect", "", start);
        let batch = client
            .query(&query, &[&values.prefix, &records])
            .await
            .map_err(error)?;
        let mut conversions = Conversions::default();
        for issue in &batch {
            let number = issue.get::<_, i32>(0) as usize;
            let code: &str = issue.get(1);
            let message = super::diagnostic(code, issue.get(2));
            let field: &str = issue.get(3);
            let rule: &str = issue.get(4);
            let columns = if !field.is_empty() {
                vec![field.to_owned()]
            } else {
                fields.get(rule).cloned().unwrap_or_default()
            };
            if columns.is_empty() && code.starts_with("22") && remaining > 0 {
                conversions.push_record(
                    issues.len(),
                    &values.fields,
                    records[number - 1],
                    code,
                    &mut remaining,
                )?;
            }
            issues.push(json!({
                "row": start + number, "message": message, "code": code,
                "columns": columns, "constraint": rule
            }));
        }
        conversions.resolve(client, plan, &mut issues).await?;
    }
    client.batch_execute("ROLLBACK").await.map_err(error)?;
    let direct = count - issues.len();
    let invalid = issues
        .iter()
        .filter(|issue| issue["code"] == "22P02")
        .filter_map(|issue| issue["columns"][0].as_str())
        .collect();
    let table = plan
        .catalog
        .tables
        .iter()
        .find(|t| t.name == plan.roots[0])
        .ok_or(INVALID)?;
    let options: Vec<_> = plan
        .catalog
        .enums
        .iter()
        .filter_map(|definition| definition.choices(&table.columns, &invalid))
        .collect();
    Ok(json!({"direct":direct,"total":direct,"issues":issues,"enumChoices":options}))
}

pub(super) async fn rehearse(
    client: &Client,
    plan: &Plan,
    sql: &str,
    values: Insert<'_>,
    checks: &[TimeCheck],
) -> Result<Value> {
    let count = values.rows.len();
    client.batch_execute("BEGIN").await.map_err(error)?;
    insert(client, sql, count).await?;
    let xid: String = client
        .query_one("SELECT pg_catalog.pg_current_xact_id()::xid::text", &[])
        .await
        .map_err(error)?
        .get(0);
    client.batch_execute("COMMIT").await.map_err(error)?;
    let sequence_warnings = super::sequence::conflicts(client, plan).await?;
    // Keep optional display work outside the transaction. Even a failing
    // virtual column must not change the outcome of a valid INSERT.
    let sample = timeout(
        Duration::from_secs(2),
        super::inserted::read(client, plan, &xid, &values.fields, count),
    )
    .await
    .ok()
    .flatten();
    let mut report = json!({"direct":count,"total":count,"sequenceWarnings":sequence_warnings,
        "insertSample":sample});
    if !checks.is_empty() {
        report["timeReview"] = timeout(
            Duration::from_secs(2),
            temporal::read(client, plan, &values, checks),
        )
        .await
        .ok()
        .flatten()
        .unwrap_or(Value::Null);
    }
    Ok(report)
}

pub(super) async fn apply(
    client: &crate::postgres_connection::Client,
    source: &Source,
    plan: Plan,
    confirmation: Confirmation,
) -> Result<Value> {
    let count = confirmation.row_count;
    let sql = &confirmation.sql;
    checked(&plan, sql, &confirmation.table, count)?;
    let result = timeout(Duration::from_secs(32), async {
        begin(client, true).await?;
        plan.check(client, source, true).await?;
        insert(client, sql, count).await?;
        // Detect deferred violations before requesting COMMIT.
        client
            .batch_execute("SET CONSTRAINTS ALL IMMEDIATE")
            .await
            .map_err(error)?;
        Ok::<(), String>(())
    })
    .await;
    let failure = match result {
        Ok(Ok(())) => None,
        Ok(Err(problem)) => Some((problem, crate::query::rollback(client).await)),
        Err(_) => Some((
            "导入超时".to_string(),
            crate::query::cancel_and_rollback(client).await,
        )),
    };
    if let Some((problem, cleanup)) = failure {
        if cleanup.is_err() {
            return Err(format!(
                "[TX_OUTCOME_UNKNOWN] {problem} · 未能确认回滚，请刷新核对"
            ));
        }
        let warning = if plan.catalog.tables.iter().any(|t| !t.sequences.is_empty()) {
            "，已分配的序列值不会回退"
        } else {
            ""
        };
        return Err(format!("{problem} · 数据已回滚{warning}"));
    }
    match timeout(Duration::from_secs(10), client.batch_execute("COMMIT")).await {
        Ok(Ok(())) => Ok(json!({"row_count":count})),
        Ok(Err(e))
            if e.code().is_some_and(|code| {
                code.code().starts_with("23") || code.code().starts_with("40")
            }) && !e.is_closed() =>
        {
            Err(error(e))
        }
        _ => Err(UNKNOWN.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_exact_generated_insert_and_whole_multiline_records() {
        let target = qualified("店铺", "t\"x");
        let fields = [
            Column {
                enum_oid: None,
                name: "id".into(),
                identity_always: true,
                insertable: true,
            },
            Column {
                enum_oid: None,
                name: "note".into(),
                identity_always: false,
                insertable: true,
            },
        ];
        let header =
            format!("INSERT INTO {target} (\"id\", \"note\") OVERRIDING SYSTEM VALUE\nVALUES\n");
        let row = "(E'1', E'O''Reilly, \\\\;),\n(第二行')";
        let sql = format!("{header}{row},\n(DEFAULT, NULL);");
        assert_eq!(
            parse(&sql, &target, &fields, 2).unwrap().rows,
            [row, "(DEFAULT, NULL)"]
        );
        let check = |s: &str| parse(s, &target, &fields, 1).is_ok();
        for bad in [
            "(E'1', E'bad\\'tail');",
            "(E'1', NULL); DELETE FROM t;",
            "(1, DEFAULT);",
            "(E'1', CURRENT_USER);",
            "(E'1', NULL) ON CONFLICT DO NOTHING;",
            "(E'1', true, false);",
        ] {
            assert!(!check(&format!("{header}{bad}")), "{bad}");
        }
        assert!(!check(&sql));
        assert!(!check(
            &format!("{header}{row};").replace(" OVERRIDING SYSTEM VALUE", "")
        ));
        assert!(!check(&format!("{header}{row};").replace("note", "id")));
    }
}
