//! Rehearse the exact editor selection, with one statement replaced. The
//! native parser must consume the replacement as exactly one statement.
//! Earlier DDL, later failures and deferred checks all matter to the result.
use super::*;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Patch {
    from: usize,
    to: usize,
    sql: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairPreview {
    pub statements: usize,
    pub number: usize,
    pub direct: u64,
    pub total: u64,
    pub changed: u64,
    pub returned: usize,
    pub truncated: bool,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub rolled_back: bool,
    pub schema_changed: bool,
    pub elapsed_ms: f64,
}

pub(super) struct Guard {
    start: usize,
    end: usize,
    operation: String,
    sample: Option<Sample>,
}

struct Sample {
    number: usize,
    changed: u64,
    returned: usize,
    truncated: bool,
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
}

fn keyword(sql: &str) -> String {
    sql[..sql.bytes().take_while(u8::is_ascii_alphabetic).count()].to_ascii_uppercase()
}

// A misspelled SELECT should be fixable without treating every unsupported
// operation (e.g. a failed ALTER or PRAGMA) as an ordinary read query.
fn query_keyword(original: &str) -> bool {
    if matches!(original, "SELECT" | "VALUES" | "WITH") {
        return true;
    }
    let a = original.as_bytes();
    let b = b"SELECT";
    let i = a.iter().zip(b).take_while(|(l, r)| l == r).count();
    match a.len() {
        5 => a[i..] == b[i + 1..],
        6 => {
            a[i + 1..] == b[i + 1..]
                || (i + 1 < a.len()
                    && a[i] == b[i + 1]
                    && a[i + 1] == b[i]
                    && a[i + 2..] == b[i + 2..])
        }
        7 => a[i + 1..] == b[i..],
        _ => false,
    }
}

fn utf8_offset(sql: &str, offset: usize) -> Result<usize> {
    let mut units = 0;
    for (pos, ch) in sql.char_indices() {
        if units == offset {
            return Ok(pos);
        }
        units += ch.len_utf16();
        if units > offset {
            break;
        }
    }
    if units == offset {
        return Ok(sql.len());
    }
    Err("SQL 修复范围无效，请重新执行原语句".into())
}

impl Guard {
    fn apply(script: &mut String, patch: Patch) -> Result<Self> {
        if patch.from >= patch.to
            || patch.sql.trim().is_empty()
            || patch.sql.contains('\0')
            || patch.sql.len() > 256 * 1024
            || script.len() > RESULT_BYTES
        {
            return Err("修复范围无效，或单条 SQL 超过 256 KiB、脚本超过 8 MiB".into());
        }
        let start = utf8_offset(script, patch.from)?;
        let end = utf8_offset(script, patch.to)?;
        let original = &script[start..end];
        let operation = keyword(original);
        if original == patch.sql || original.ends_with(';') != patch.sql.ends_with(';') {
            return Err("修复未改变语句或修改了语句边界".into());
        }
        script.replace_range(start..end, &patch.sql);
        Ok(Self {
            start,
            end: start + patch.sql.len(),
            operation,
            sample: None,
        })
    }

    pub(super) fn check(&self, start: usize, sql: &str, read_only: bool) -> Result<bool> {
        let end = start + sql.len();
        if end <= self.start || start >= self.end {
            return Ok(false);
        }
        if start != self.start || end != self.end {
            return Err("修复只能替换一条完整 SQL，不能添加语句或改变其他语句".into());
        }
        let kind = keyword(sql);
        let valid = match self.operation.as_str() {
            "INSERT" | "UPDATE" | "DELETE" => self.operation == kind && !read_only,
            word => {
                query_keyword(word)
                    && matches!(kind.as_str(), "SELECT" | "WITH" | "VALUES")
                    && read_only
            }
        };
        if !valid {
            return Err("修复不能改变操作类型，当前支持查询及 INSERT、UPDATE、DELETE".into());
        }
        Ok(true)
    }

    pub(super) fn capture(&mut self, number: usize, result: &QueryResponse, changed: u64) {
        let clip = |s: &str| {
            if s.len() > 160 {
                format!("{}…", &s[..s.floor_char_boundary(160)])
            } else {
                s.to_owned()
            }
        };
        let columns = result.columns.iter().take(8).map(|s| clip(s)).collect();
        let rows = result
            .rows
            .iter()
            .take(5)
            .map(|row| {
                row.iter()
                    .take(8)
                    .map(|cell| match cell {
                        Value::String(s) => Value::String(clip(s)),
                        Value::Object(_) => Value::String(format!(
                            "BLOB · {} B",
                            cell["hex"].as_str().map_or(0, |s| s.len() / 2)
                        )),
                        _ => cell.clone(),
                    })
                    .collect()
            })
            .collect();
        self.sample = Some(Sample {
            number,
            changed,
            returned: result.rows.len(),
            truncated: result.truncated,
            columns,
            rows,
        });
    }
}

impl Sessions {
    pub async fn preview_repair(
        &self,
        profile: &ConnectionProfile,
        mut request: QueryRequest,
        patch: Patch,
    ) -> std::result::Result<RepairPreview, MutationError> {
        main_only(request.database.as_deref())?;
        main_only(request.schema.as_deref())?;
        if profile.driver != "sqlite"
            || request.connection_id != profile.id
            || !request.sqlite_batch
            || request.single_statement
            || request.sqlite_export
            || request.expected_transaction != Some(false)
            || request.expected_sqlite_changes.is_some()
            || request.expected_sqlite_table.is_some()
            || request.expected_sqlite_ddl.is_some()
            || request.expected_columns.is_some()
            || request.expected_affected_rows.is_some()
            || request.sql.contains('\0')
        {
            return Err("SQL 修复需要 SQLite 非手动事务的原始脚本".into());
        }
        let guard = Guard::apply(&mut request.sql, patch)?;
        let session = self.session(profile)?;
        let job = Job::register(&self.jobs, crate::query_id(request.query_id.take()))?;
        let cancel = job.cancelled.clone();
        session
            .with_lock(Some(&cancel.queued), move |session, tx| {
                job.check(&session)?;
                if tx.is_some() {
                    return Err("请先提交或回滚手动事务，再预演 SQL".into());
                }
                let db = preview::snapshot(&session, &job, &request)?;
                Ok(rehearse(db, &session, job, &request, guard))
            })
            .await?
            .map_err(MutationError::Script)
    }
}

fn rehearse(
    mut db: Connection,
    session: &Arc<Session>,
    mut job: Job,
    request: &QueryRequest,
    mut guard: Guard,
) -> std::result::Result<RepairPreview, ScriptError> {
    let mut position = batch::Position::default();
    let result = (|| -> Result<RepairPreview> {
        job.check(session)?;
        job.install_progress_handler(&mut db, session)?;
        if request.read_only {
            db.execute_batch("PRAGMA query_only=ON").map_err(error)?;
        }
        db.execute_batch("BEGIN").map_err(error)?;
        let version = schema_version(&db)?;
        let before = db.total_changes();
        db.authorizer(Some(authorize)).map_err(error)?;
        let (response, direct) = batch::run(
            &db,
            request,
            &job,
            session,
            batch::Mode::Repair {
                read_only: request.read_only,
                guard: &mut guard,
            },
            &mut position,
        )?;
        let sample = guard.sample.ok_or("未找到完整的修复语句，请检查语句边界")?;
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .map_err(error)?;
        job.check(session)?;
        let rolled_back = response.transaction_script == Some(End::Rollback);
        db.execute_batch(if rolled_back { "ROLLBACK" } else { "COMMIT" })
            .map_err(error)?;
        Ok(RepairPreview {
            statements: response.statement_summaries.len(),
            number: sample.number,
            direct,
            total: db.total_changes() - before,
            changed: sample.changed,
            returned: sample.returned,
            truncated: sample.truncated,
            columns: sample.columns,
            rows: sample.rows,
            rolled_back,
            schema_changed: version != schema_version(&db)?,
            elapsed_ms: job.start.elapsed().as_secs_f64() * 1000.,
        })
    })();
    job.unregister();
    drop(db);
    job.check(session).and(result).map_err(|message| {
        let mut failure = position.error(&request.sql, message).with_rollback(Ok(()));
        failure.rollback_detail = Some("SQL 预演副本已丢弃，原数据库未写入".into());
        failure
    })
}
