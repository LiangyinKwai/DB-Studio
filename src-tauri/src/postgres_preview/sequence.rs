//! Predict conflicts on the *restored replica* after the trial commit.
//! No nextval() probe or changes to the original sequence. Use numeric
//! arithmetic in PostgreSQL and decimal strings in JSON even for bigint.
use super::catalog::Plan;
use super::{error, qualified, quote, Result};
use serde_json::{json, Value};
use tokio_postgres::Client;

pub(super) async fn conflicts(client: &Client, plan: &Plan) -> Result<Vec<Value>> {
    let Some(table) = plan.catalog.tables.iter().find(|t| t.name == plan.roots[0]) else {
        return Err("未找到导入目标".into());
    };
    let target = qualified(&plan.schema, &table.name);
    let mut warnings = Vec::new();
    for sequence in &table.sequences {
        let Some(column) = sequence.numbered_key.as_ref() else {
            continue;
        };
        // The progression may go in either direction or skip numbers.
        // Ignore values outside its reachable range, including gaps that
        // are not multiples of the step. CACHE > 1 and CYCLE are excluded
        // by the catalog check since they need a different model.
        let sql = format!(
            "WITH settings AS (
               SELECT q.last_value::numeric + CASE WHEN q.is_called THEN s.seqincrement ELSE 0 END AS upcoming,
                      s.seqincrement AS step, s.seqmin AS low, s.seqmax AS high
               FROM {} AS q
               JOIN pg_catalog.pg_sequence AS s ON s.seqrelid=$1::text::regclass
             )
             SELECT CASE WHEN upcoming BETWEEN low AND high THEN upcoming::text END,
                    hit.id::text, (div(hit.id - upcoming, step) + 1)::text
             FROM settings LEFT JOIN LATERAL (
                SELECT t.{key}::numeric AS id FROM {target} AS t
                WHERE t.{key} BETWEEN low AND high
                  AND (t.{key}::numeric - upcoming) * step >= 0
                  AND mod(t.{key}::numeric - upcoming, step) = 0
                ORDER BY abs(t.{key}::numeric - upcoming) LIMIT 1
             ) hit ON true",
            sequence.name, key=quote(column)
        );
        let row = client
            .query_one(&sql, &[&sequence.name])
            .await
            .map_err(error)?;
        let next: Option<&str> = row.get(0);
        let collision: Option<&str> = row.get(1);
        if next.is_none() || collision.is_some() {
            warnings.push(json!({
                "column":column, "next":next, "collision":collision,
                "position": row.get::<_, Option<&str>>(2),
            }));
        }
    }
    Ok(warnings)
}
