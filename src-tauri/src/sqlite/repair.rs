//! Rehearse the exact editor selection, with one statement replaced. The
//! native parser must consume the replacement as exactly one statement.
//! Earlier DDL, later failures and deferred checks all matter to the result.
use super::*;
use crate::preview::sample::{self, SampleInfo, SAMPLE_COLUMNS, SAMPLE_ROWS};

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
    pub sqlite_stats: StatementStats,
    pub(crate) sample: SampleInfo,
}

// Capture counters on the existing prepared statement before dropping it.
// This never executes the repair twice, including UPDATE ... RETURNING.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementStats {
    pub fullscan_steps: Option<u32>,
    pub sorts: Option<u32>,
    pub auto_index_rows: Option<u32>,
    pub vm_steps: Option<u32>,
}

impl StatementStats {
    fn read(stmt: &rusqlite::Statement<'_>) -> Self {
        use rusqlite::StatementStatus::*;
        let count = |kind| u32::try_from(stmt.get_status(kind)).ok();
        Self {
            fullscan_steps: count(FullscanStep),
            sorts: count(Sort),
            auto_index_rows: count(AutoIndex),
            vm_steps: count(VmStep),
        }
    }
}

pub(super) struct Guard {
    start: usize,
    end: usize,
    operation: String,
    sample: Option<Sample>,
}

struct Sample {
    info: SampleInfo,
    sqlite_stats: StatementStats,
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
                crate::transaction_script::query_keyword(word)
                    && matches!(kind.as_str(), "SELECT" | "WITH" | "VALUES")
                    && read_only
            }
        };
        if !valid {
            return Err("修复不能改变操作类型，当前支持查询及 INSERT、UPDATE、DELETE".into());
        }
        Ok(true)
    }

    pub(super) fn capture(
        &mut self,
        number: usize,
        result: &QueryResponse,
        changed: u64,
        stmt: &rusqlite::Statement<'_>,
    ) {
        let mut info = SampleInfo::new(result.columns.len());
        let columns = result
            .columns
            .iter()
            .take(SAMPLE_COLUMNS)
            .map(|s| info.text(s))
            .collect();
        let rows = result
            .rows
            .iter()
            .take(SAMPLE_ROWS)
            .map(|row| {
                row.iter()
                    .take(SAMPLE_COLUMNS)
                    .map(|cell| match cell {
                        Value::String(s) => Value::String(info.text(s)),
                        Value::Object(_) => {
                            sample::binary(cell["hex"].as_str().map_or(0, |s| s.len() / 2))
                        }
                        _ => cell.clone(),
                    })
                    .collect()
            })
            .collect();
        self.sample = Some(Sample {
            info,
            sqlite_stats: StatementStats::read(stmt),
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
            sqlite_stats: sample.sqlite_stats,
            sample: sample.info,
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
