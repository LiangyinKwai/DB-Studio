//! Read only the rows created by the one real rehearsal INSERT. COPY runs
//! in a separate builder session, before the trial transaction starts.
//! Never append RETURNING, rerun the statement, or sample the source.
use super::catalog::Plan;
use super::{display::Field, qualified};
use crate::preview::sample::{SampleInfo, SAMPLE_COLUMNS, SAMPLE_ROWS};
use serde_json::{json, Value};
use tokio_postgres::Client;

pub(super) async fn read(
    replica: &Client,
    plan: &Plan,
    xid: &str,
    mapped: &[String],
    inserted: usize,
) -> Option<Value> {
    let target = qualified(&plan.schema, plan.roots.first()?);
    // Read the restored table's actual display order, including generated
    // columns that are deliberately absent from the COPY/INSERT field list.
    let fields = replica
        .query(
            "SELECT attname::text, atttypid='bytea'::regtype AS binary_cell,
                    attgenerated<>'' AS generated_cell, atthasdef OR attidentity<>'' AS automatic,
                    (count(*) OVER ())::int AS width
             FROM pg_catalog.pg_attribute
             WHERE attrelid=$1::text::regclass AND attnum>0 AND NOT attisdropped
             ORDER BY attnum LIMIT $2",
            &[&target, &(SAMPLE_COLUMNS as i64)],
        )
        .await
        .ok()?;
    let mut info = SampleInfo::new(fields.first()?.try_get::<_, i32>("width").ok()? as usize);
    let mut columns = vec![];
    let mut roles = vec![];
    let mut display = vec![];
    let mut projection = vec![];
    for field in &fields {
        let cell = Field::read(field)?;
        let name = &cell.name;
        roles.push(if field.try_get::<_, bool>("generated_cell").ok()? {
            "generated"
        } else if mapped.iter().any(|column| column == name) {
            "mapped"
        } else if field.try_get::<_, bool>("automatic").ok()? {
            "automatic"
        } else {
            "omitted"
        });
        projection.push(cell.expression());
        columns.push(cell.name.clone());
        display.push(cell);
    }
    // Only ordinary, trigger-free heap tables are accepted. In the new
    // container there is no XID wraparound. ctid gives a stable sample
    // for this read, not a mapping back to file row numbers.
    let query = format!(
        "SELECT {} FROM ONLY {target} AS t
         WHERE t.xmin=$1::text::xid ORDER BY t.ctid LIMIT {SAMPLE_ROWS}",
        projection.join(",")
    );
    let result = replica.query(&query, &[&xid]).await.ok()?;
    if result.len() != inserted.min(SAMPLE_ROWS) {
        return None;
    }
    let mut rows = Vec::with_capacity(result.len());
    for row in result {
        let mut values = Vec::with_capacity(columns.len());
        for (index, cell) in display.iter().enumerate() {
            values.push(cell.cell(&row, index, &mut info)?);
        }
        rows.push(values);
    }
    Some(json!({"columns":columns, "roles":roles, "rows":rows,
        "columnCount":info.column_count, "clipped":info.clipped}))
}
