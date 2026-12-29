//! Enums travel as labels. For user-defined element types PostgreSQL's
//! array_recv uses the receiving column's element type, even when its OID
//! differs across clusters. Recreate the same labels and ordering first.
use super::{error, qualified, valid_name, Result};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use tokio_postgres::Client;

const MAX_TYPES: usize = 64;
const MAX_LABELS: usize = 8192;

#[derive(PartialEq, Eq)]
pub(super) struct EnumType {
    oid: u32,
    name: String,
    labels: Vec<String>,
}

impl EnumType {
    pub(super) async fn read(
        client: &Client,
        schema: &str,
        ids: BTreeSet<u32>,
    ) -> Result<Vec<Self>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        if ids.len() > MAX_TYPES {
            return Err(format!("一次最多复制 {MAX_TYPES} 个枚举类型"));
        }
        let ids = ids.into_iter().collect::<Vec<_>>();
        // A LEFT JOIN also preserves a valid enum with no labels. Include a
        // spare row so we can detect overflow without ever truncating a type.
        let limit = (MAX_LABELS + MAX_TYPES + 1) as i64;
        let rows = client
            .query(
                "SELECT t.oid,t.typname::text,e.enumlabel::text
             FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
             LEFT JOIN pg_enum e ON e.enumtypid=t.oid
             WHERE t.oid=ANY($1::oid[]) AND n.nspname=$2 AND t.typtype='e'
               AND has_type_privilege(t.oid,'USAGE')
               AND NOT EXISTS (
                 SELECT FROM pg_depend d WHERE d.classid='pg_type'::regclass
                   AND d.objid=t.oid AND d.deptype='e'
               )
             ORDER BY t.oid,e.enumsortorder LIMIT $3",
                &[&ids, &schema, &limit],
            )
            .await
            .map_err(error)?;
        let mut types = BTreeMap::new();
        let mut count = 0;
        for row in rows {
            let oid: u32 = row.get(0);
            let definition = types.entry(oid).or_insert_with(|| Self {
                oid,
                name: row.get(1),
                labels: Vec::new(),
            });
            if let Some(label) = row.get::<_, Option<String>>(2) {
                count += 1;
                if count > MAX_LABELS {
                    return Err(format!("一次最多复制 {MAX_LABELS} 个枚举值"));
                }
                definition.labels.push(label);
            }
        }
        if types.len() != ids.len() {
            return Err("仅支持同一 Schema 下具有 USAGE 权限的普通枚举类型，不能来自扩展".into());
        }
        if types.values().any(|item| !valid_name(&item.name)) {
            return Err("枚举类型名称不适用于隔离副本".into());
        }
        Ok(types.into_values().collect())
    }

    // Expose only the name and count to the copy review. Label values are
    // local metadata and never form part of a model request.
    pub(super) fn description(&self) -> Value {
        json!({"name":self.name,"labelCount":self.labels.len()})
    }

    // Only return choices for a column with an actual invalid enum value
    // after the user approved inspection. Never send a partial option list.
    pub(super) fn choices(
        &self,
        columns: &[super::catalog::Column],
        invalid: &BTreeSet<&str>,
    ) -> Option<Value> {
        if self.labels.is_empty() || self.labels.len() > 256 {
            return None;
        }
        let fields: Vec<_> = columns
            .iter()
            .filter(|column| {
                column.enum_oid == Some(self.oid) && invalid.contains(column.name.as_str())
            })
            .map(|column| &column.name)
            .collect();
        if fields.is_empty() {
            return None;
        }
        Some(json!({"name":self.name,"columns":fields,"labels":self.labels}))
    }

    pub(super) async fn restore(&self, builder: &Client, schema: &str) -> Result<()> {
        let name = qualified(schema, &self.name);
        // This connection is pinned to standard_conforming_strings=on.
        let values = self
            .labels
            .iter()
            .map(|label| format!("'{}'", label.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(",");
        builder
            .execute(&format!("CREATE TYPE {name} AS ENUM ({values})"), &[])
            .await
            .map_err(|e| format!("还原枚举类型 {name} 失败 · {}", error(e)))?;
        Ok(())
    }
}
