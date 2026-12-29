//! Cell formatting shared by the two kinds of local data preview. Keep
//! native output for exact numeric, char and temporal values. Never pass
//! binary contents or an unbounded string to the renderer.
use super::quote;
use crate::preview::sample::{binary, SampleInfo, TEXT_LIMIT};
use serde_json::Value;
use tokio_postgres::Row;

pub(super) struct Field {
    pub name: String,
    binary: bool,
}

impl Field {
    pub(super) fn read(field: &Row) -> Option<Self> {
        Some(Self {
            name: field.try_get("attname").ok()?,
            binary: field.try_get("binary_cell").ok()?,
        })
    }

    pub(super) fn expression(&self) -> String {
        let key = format!("t.{}", quote(&self.name));
        if self.binary {
            format!("pg_catalog.octet_length({key})")
        } else {
            format!("CASE WHEN {key} IS NOT NULL THEN pg_catalog.left(pg_catalog.format('%s',{key}),{}) END", TEXT_LIMIT + 1)
        }
    }

    pub(super) fn cell(&self, row: &Row, index: usize, info: &mut SampleInfo) -> Option<Value> {
        let value = if self.binary {
            row.try_get::<_, Option<i32>>(index)
                .ok()?
                .map(|n| binary(n as usize))
        } else {
            row.try_get::<_, Option<&str>>(index)
                .ok()?
                .map(|text| Value::String(info.text(text)))
        };
        Some(value.unwrap_or(Value::Null))
    }
}
