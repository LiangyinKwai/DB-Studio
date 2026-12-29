//! Optional, local comparison of the copy before and after the entire
//! script. No new query touches the source. No triggers, SQL rewriting or
//! second execution. Both sessions use kb_trial. The observer cannot see
//! the worker's uncommitted changes, even for a script ending in ROLLBACK.
use super::{catalog::Plan, display::Field, error, qualified, quote, Result};
use crate::preview::{
    sample::{SampleInfo, SAMPLE_COLUMNS, SAMPLE_ROWS},
    MAX_ROWS,
};
use crate::preview_docker::Instance;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tokio::time::timeout;
use tokio_postgres::Client;

// Keep keys local. Very wide or missing keys produce one-sided samples,
// never a guess based on result order or truncated text.
const KEY_BYTES: usize = 256;
const LOOKAHEAD: usize = 32;

struct Cell {
    display: Value,
    // Local only. Values with the same prefix or binary length can differ.
    fingerprint: Vec<u8>,
}

struct Version {
    tid: String,
    key: Option<Vec<u8>>,
}

#[derive(Debug, PartialEq, Eq)]
struct Pair {
    before: Option<String>,
    after: Option<String>,
}

// In this isolated heap, a physical location seen in both snapshots is
// the *same version*. Only use a complete, unique primary key to associate
// two different versions. Never expose ctids as durable row identities.
fn pair(old: Vec<Version>, new: Vec<Version>) -> Option<Vec<Pair>> {
    let mut removed: HashSet<_> = old.iter().map(|v| v.tid.as_str()).collect();
    let mut keys = HashMap::new();
    let mut after = Vec::new();
    for v in new {
        if removed.remove(v.tid.as_str()) {
            continue;
        }
        if let Some(key) = v.key {
            // A deferred constraint can temporarily permit duplicate keys.
            if keys.insert(key, after.len()).is_some() {
                return None;
            }
        }
        after.push(Some(v.tid));
    }
    let mut pairs = Vec::new();
    let mut before = Vec::new();
    let mut used = HashSet::new();
    for v in &old {
        if let Some(key) = &v.key {
            if !used.insert(key) {
                return None;
            }
            if !removed.contains(v.tid.as_str()) {
                if keys.contains_key(key) {
                    return None;
                }
                continue;
            }
            if let Some(&index) = keys.get(key) {
                pairs.push(Pair {
                    before: Some(v.tid.clone()),
                    after: after[index].take(),
                });
                continue;
            }
        }
        if removed.contains(v.tid.as_str()) {
            before.push(v.tid.clone());
        }
    }
    // Interleave unpaired sides so a key change or an update without a
    // primary key can display examples from both snapshots.
    let mut left = before.into_iter();
    let mut right = after.into_iter().flatten();
    loop {
        let (a, b) = (left.next(), right.next());
        if a.is_none() && b.is_none() {
            break;
        }
        if a.is_some() {
            pairs.push(Pair {
                before: a,
                after: None,
            });
        }
        if b.is_some() {
            pairs.push(Pair {
                before: None,
                after: b,
            });
        }
    }
    Some(pairs)
}

struct Table<'a> {
    name: &'a str,
    target: String,
    fields: Vec<Field>,
    keys: usize,
    width: usize,
    pairs: Vec<Pair>,
}

async fn versions(client: &Client, sql: &str, remaining: &mut usize) -> Option<Vec<Version>> {
    let rows = client.query(sql, &[&(*remaining as i64 + 1)]).await.ok()?;
    *remaining = remaining.checked_sub(rows.len())?;
    rows.iter()
        .map(|row| {
            Some(Version {
                tid: row.try_get(0).ok()?,
                key: row.try_get(1).ok()?,
            })
        })
        .collect()
}

impl<'a> Table<'a> {
    async fn compare(
        name: &'a str,
        plan: &Plan,
        before: &Client,
        after: &Client,
        remaining: &mut [usize; 2],
    ) -> Option<Self> {
        let target = qualified(&plan.schema, name);
        // INCLUDE columns are not part of the primary key.
        let meta = before
            .query(
                "SELECT a.attname::text, a.atttypid='bytea'::regtype AS binary_cell,
                (count(*) OVER ())::int AS width,
                EXISTS (SELECT FROM pg_catalog.pg_index i,
                     unnest(i.indkey) WITH ORDINALITY AS k(num,pos)
                     WHERE i.indrelid=a.attrelid AND i.indisprimary
                     AND k.pos<=i.indnkeyatts AND k.num=a.attnum) AS is_key
             FROM pg_catalog.pg_attribute a
             WHERE a.attrelid=$1::text::regclass AND a.attnum>0 AND NOT a.attisdropped
             ORDER BY is_key DESC, a.attnum LIMIT $2",
                &[&target, &(LOOKAHEAD as i64)],
            )
            .await
            .ok()?;
        let width = meta.first()?.try_get::<_, i32>("width").ok()? as usize;
        let fields: Vec<_> = meta.iter().map(Field::read).collect::<Option<_>>()?;
        let keys = meta
            .iter()
            .take_while(|row| row.get::<_, bool>("is_key"))
            .count();
        let key = if keys == 0 || (keys == LOOKAHEAD && width > keys) {
            "NULL::bytea".to_owned()
        } else {
            let args = fields
                .iter()
                .take(keys)
                .map(|f| format!("t.{}", quote(&f.name)))
                .collect::<Vec<_>>()
                .join(",");
            let bytes = format!("pg_catalog.record_send(ROW({args}))");
            format!("CASE WHEN octet_length({bytes}) <= {KEY_BYTES} THEN {bytes} END")
        };
        let sql =
            format!("SELECT t.ctid::text, {key} FROM ONLY {target} t ORDER BY t.ctid LIMIT $1");
        let old = versions(before, &sql, &mut remaining[0]).await?;
        let new = versions(after, &sql, &mut remaining[1]).await?;
        let pairs = pair(old, new)?;
        Some(Self {
            name,
            target,
            fields,
            keys,
            width,
            pairs,
        })
    }

    async fn row(
        &self,
        client: &Client,
        tid: &str,
        paired: bool,
        info: &mut SampleInfo,
    ) -> Option<Vec<Cell>> {
        let mut projection: Vec<_> = self.fields.iter().map(Field::expression).collect();
        if paired {
            // Only the few sampled pairs need full-value comparisons. Send a
            // fixed-size digest of each native value to Rust, never to the UI.
            projection.extend(self.fields.iter().map(|field| {
                format!(
                    "pg_catalog.sha256(pg_catalog.record_send(ROW(t.{})))",
                    quote(&field.name)
                )
            }));
        }
        let sql = format!(
            "SELECT {} FROM ONLY {} t WHERE t.ctid=$1::text::tid",
            projection.join(","),
            self.target
        );
        let row = client.query_one(&sql, &[&tid]).await.ok()?;
        self.fields
            .iter()
            .enumerate()
            .map(|(index, field)| {
                Some(Cell {
                    display: field.cell(&row, index, info)?,
                    fingerprint: if paired {
                        row.try_get(self.fields.len() + index).ok()?
                    } else {
                        Vec::new()
                    },
                })
            })
            .collect()
    }

    async fn sample(&self, pair: &Pair, before: &Client, after: &Client) -> Option<Value> {
        let mut info = SampleInfo::new(self.width);
        let old = match &pair.before {
            None => None,
            Some(tid) => Some(
                self.row(before, tid, pair.after.is_some(), &mut info)
                    .await?,
            ),
        };
        let new = match &pair.after {
            None => None,
            Some(tid) => Some(
                self.row(after, tid, pair.before.is_some(), &mut info)
                    .await?,
            ),
        };
        // Keep some key context. On wide tables prioritize differences,
        // including changes beyond the 160-character display limit.
        let differs = |i: usize| match (&old, &new) {
            (Some(a), Some(b)) => a[i].fingerprint != b[i].fingerprint,
            _ => false,
        };
        let mut indices = (0..self.fields.len()).collect::<Vec<_>>();
        indices.sort_by_key(|&i| (i >= self.keys.min(3), !differs(i)));
        indices.truncate(SAMPLE_COLUMNS);
        let changed = indices
            .iter()
            .filter(|&&i| differs(i))
            .map(|&i| &self.fields[i].name)
            .collect::<Vec<_>>();
        let select = |row: Vec<Cell>| {
            indices
                .iter()
                .map(|&i| row[i].display.clone())
                .collect::<Vec<_>>()
        };
        let columns = indices
            .iter()
            .map(|&i| &self.fields[i].name)
            .collect::<Vec<_>>();
        let keys = indices
            .iter()
            .filter(|&&i| i < self.keys)
            .map(|&i| &self.fields[i].name)
            .collect::<Vec<_>>();
        Some(
            json!({"table":self.name, "columns":columns, "keys":keys, "changed":changed,
            "before":old.map(select), "after":new.map(select),
            "columnCount":info.column_count, "clipped":info.clipped}),
        )
    }
}

async fn collect(
    after: &Client,
    instance: &mut Instance,
    plan: &Plan,
    names: &[String],
) -> Option<Value> {
    let before = instance.postgres_observer(&plan.database).await.ok()?;
    plan.configure(&before).await.ok()?;
    before
        .batch_execute(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
         SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='1s'",
        )
        .await
        .ok()?;
    let mut remaining = [MAX_ROWS; 2];
    let mut tables = Vec::new();
    for name in names {
        tables.push(Table::compare(name, plan, &before, after, &mut remaining).await?);
    }
    // Round-robin across affected tables, including cascading actions.
    let mut samples = Vec::new();
    let total: usize = tables.iter().map(|table| table.pairs.len()).sum();
    'rows: for index in 0..SAMPLE_ROWS {
        for table in &tables {
            if let Some(pair) = table.pairs.get(index) {
                samples.push(table.sample(pair, &before, after).await?);
                if samples.len() == SAMPLE_ROWS {
                    break 'rows;
                }
            }
        }
    }
    Some(json!({"rows":samples, "total":total}))
}

pub(super) async fn compare(
    after: &Client,
    instance: &mut Instance,
    plan: &Plan,
    names: &[String],
) -> Result<Value> {
    // An optional read (e.g. a failing virtual expression) must never
    // turn a successful write into a failure or mask deferred constraints.
    after.batch_execute(
        "SAVEPOINT kb_compare; SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='1s'"
    ).await.map_err(error)?;
    let result = timeout(
        Duration::from_secs(3),
        collect(after, instance, plan, names),
    )
    .await;
    after
        .batch_execute("ROLLBACK TO SAVEPOINT kb_compare; RELEASE SAVEPOINT kb_compare")
        .await
        .map_err(error)?;
    Ok(result.ok().flatten().unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(tid: &str, key: Option<u8>) -> Version {
        Version {
            tid: tid.into(),
            key: key.map(|n| vec![n]),
        }
    }

    #[test]
    fn only_changed_versions_are_paired_by_complete_key() {
        let old = vec![
            row("0", Some(0)),
            row("1", Some(1)),
            row("2", Some(2)),
            row("3", None),
        ];
        let new = vec![
            row("3", None),
            row("5", Some(2)),
            row("4", Some(4)),
            row("0", Some(0)),
        ];
        assert_eq!(
            pair(old, new).unwrap(),
            vec![
                Pair {
                    before: Some("2".into()),
                    after: Some("5".into())
                },
                Pair {
                    before: Some("1".into()),
                    after: None
                },
                Pair {
                    before: None,
                    after: Some("4".into())
                },
            ]
        );
    }
    #[test]
    fn distinct_keyless_rows_are_never_zipped_and_duplicate_keys_are_rejected() {
        assert_eq!(
            pair(vec![row("a", None)], vec![row("b", None)])
                .unwrap()
                .len(),
            2
        );
        assert!(pair(
            vec![row("a", Some(0))],
            vec![row("a", Some(0)), row("c", Some(0))]
        )
        .is_none());
        assert!(pair(vec![], vec![row("b", Some(0)), row("c", Some(0))]).is_none());
    }
}
