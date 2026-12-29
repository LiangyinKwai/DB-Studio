//! Keep the tabular EXPLAIN output common to MySQL and MariaDB. Return
//! identifiers, access types and estimates only, never conditions or SQL.
use super::source::valid_name;
use mysql_async::{prelude::Queryable, Conn, Row};
use serde_json::{json, Value};
use std::time::Duration;

const MAX_STEPS: usize = 80;

fn column(row: &Row, name: &str) -> Option<String> {
    row.get_opt::<String, _>(name)?.ok()
}

fn access_type(value: &str) -> Option<&str> {
    // MariaDB may append "|filter" to the access type.
    match value.strip_suffix("|filter").unwrap_or(value) {
        kind @ ("system" | "const" | "eq_ref" | "ref" | "fulltext" | "ref_or_null"
        | "index_merge" | "unique_subquery" | "index_subquery" | "range" | "index"
        | "ALL" | "filter") => Some(kind),
        _ => None,
    }
}

fn examined(value: &str) -> Option<u64> {
    // The MariaDB rowid filter reports an additional percentage, e.g. 4 (2%).
    let count = value.split_ascii_whitespace().next()?.parse().ok()?;
    // Avoid rounding the estimate in the renderer.
    (count <= 9_007_199_254_740_991).then_some(count)
}

fn step(row: &Row) -> Option<Value> {
    let access = column(row, "type")?;
    let kind = access_type(&access)?;
    let name = |key| column(row, key).filter(|s| valid_name(s));
    let extra = column(row, "Extra").unwrap_or_default();
    Some(json!({
        "kind": kind,
        "relation": name("table"),
        "index": name("key"),
        "rows": column(row, "rows").as_deref().and_then(examined),
        "sort": extra.contains("Using filesort"),
        "temporary": extra.contains("Using temporary"),
        "filtered": extra.contains("Using where")
    }))
}

async fn read(conn: &mut Conn, sql: &str) -> Option<Value> {
    let mut result = conn.query_iter(format!("EXPLAIN {sql}")).await.ok()?;
    let mut nodes = Vec::new();
    let mut truncated = false;
    while let Some(row) = result.next().await.ok()? {
        if nodes.len() == MAX_STEPS {
            truncated = true;
            break;
        }
        if let Some(node) = step(&row) {
            nodes.push(node);
        } else {
            truncated = true;
        }
    }
    result.drop_result().await.ok()?;
    if nodes.is_empty() {
        return None;
    }
    Some(json!({"format":"mysql","nodes":nodes,"truncated":truncated}))
}

// Only after a successful, single-statement-validated rehearsal, including
// the entire transaction suffix. Never change ROW_COUNT() between statements.
// This is the last operation on the throwaway replica. An unsupported EXPLAIN
// format or a slow optimizer must not turn a successful repair into a failure.
pub(super) async fn estimate(conn: &mut Conn, sql: &str) -> Option<Value> {
    tokio::time::timeout(Duration::from_secs(3), read(conn, sql))
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimates_are_bounded_and_access_types_are_not_arbitrary_messages() {
        assert_eq!(access_type("range|filter"), Some("range"));
        assert_eq!(access_type("ALL"), Some("ALL"));
        assert_eq!(access_type("Using where: private"), None);
        assert_eq!(examined("4 (2%)"), Some(4));
        assert_eq!(examined("0"), Some(0));
        assert_eq!(examined("unknown"), None);
        assert_eq!(examined("-1"), None);
        assert_eq!(examined("9007199254740992"), None);
    }
}
