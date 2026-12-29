//! Explain selected temporal inputs in the disposable database. Only the
//! one-based row number and mapped column name come from the review UI.
//! Read E-string literals from the already checked INSERT. No expressions,
//! defaults or type names supplied by the UI are evaluated.
use super::{literal_text, read_record, Insert};
use crate::postgres_preview::{catalog::Plan, qualified};
use crate::preview::TimeCheck;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tokio_postgres::Client;

const MAX_CHECKS: usize = 24;

fn cast(typ: &str, modifier: i32) -> Option<String> {
    let name = match typ {
        "date" => return Some("date".into()),
        "timestamp" | "timestamptz" => "timestamp",
        "time" | "timetz" => "time",
        _ => return None,
    };
    let precision = match modifier {
        -1 => String::new(),
        0..=6 => format!("({modifier})"),
        _ => return None,
    };
    let zone = if typ.ends_with("tz") {
        "with"
    } else {
        "without"
    };
    Some(format!("{name}{precision} {zone} time zone"))
}

pub(super) async fn read(
    client: &Client,
    plan: &Plan,
    values: &Insert<'_>,
    checks: &[TimeCheck],
) -> Option<Value> {
    if checks.is_empty() || checks.len() > MAX_CHECKS {
        return None;
    }
    let target = qualified(&plan.schema, plan.roots.first()?);
    let columns = client
        .query(
            "SELECT a.attname::text, t.typname::text, a.atttypmod
         FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
         WHERE a.attrelid=$1::text::regclass AND a.attnum>0 AND NOT a.attisdropped
           AND t.typnamespace='pg_catalog'::regnamespace
           AND t.typname IN ('date','timestamp','timestamptz','time','timetz')",
            &[&target],
        )
        .await
        .ok()?;
    let mut types = HashMap::new();
    for column in &columns {
        let typ: &str = column.try_get(1).ok()?;
        let sql = cast(typ, column.try_get(2).ok()?)?;
        let utc = if typ == "timestamptz" {
            "pg_catalog.to_json(v AT TIME ZONE 'UTC') #>> '{}'"
        } else {
            "NULL::text"
        };
        types.insert(column.try_get::<_, &str>(0).ok()?, format!(
            "SELECT pg_catalog.to_json(v) #>> '{{}}', {utc} FROM (SELECT $1::text::{sql} AS v) AS parsed"
        ));
    }
    let mut seen = HashSet::new();
    let mut samples = Vec::with_capacity(checks.len());
    for check in checks {
        let index = values
            .fields
            .iter()
            .position(|field| field == &check.field)?;
        if !seen.insert((check.row, index)) {
            return None;
        }
        let sql = types.get(check.field.as_str())?;
        let record = values.rows.get(check.row.checked_sub(1)?)?;
        let mut input = None;
        read_record(record, values.fields.len(), |i, literal| {
            if i == index && literal.len() <= 512 {
                input = literal_text(literal);
            }
        })
        .ok()?;
        let input = input?;
        // Relative expressions (e.g. "now") could resolve differently
        // after the rehearsal transaction. Review only numeric calendar input.
        if !input.trim_start().starts_with(|c: char| c.is_ascii_digit()) {
            return None;
        }
        let row = client.query_one(sql.as_str(), &[&input]).await.ok()?;
        let value: &str = row.try_get(0).ok()?;
        let utc: Option<&str> = row.try_get(1).ok()?;
        samples.push(json!({"row":check.row, "field":check.field, "value":value, "utc":utc}));
    }
    let env = &plan.catalog.env;
    Some(json!({"timezone":env.timezone,"dateStyle":env.datestyle,"samples":samples}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_builtin_temporal_casts_and_valid_precisions() {
        assert_eq!(
            cast("timestamptz", 3).as_deref(),
            Some("timestamp(3) with time zone")
        );
        assert_eq!(
            cast("timestamp", -1).as_deref(),
            Some("timestamp without time zone")
        );
        assert_eq!(cast("timetz", 0).as_deref(), Some("time(0) with time zone"));
        assert_eq!(cast("date", -1).as_deref(), Some("date"));
        assert!(cast("time", 7).is_none());
        assert!(cast("time", -2).is_none());
        assert!(cast("timestamp[]", -1).is_none());
        assert!(cast("text", 0).is_none());
    }
}
