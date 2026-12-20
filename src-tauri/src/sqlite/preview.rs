//! SQLite rehearsal never opens the source file for writing. The memory
//! connection is private to this operation and never enters Sessions.
use super::*;
use rusqlite::backup::{Backup, StepResult};

const MAX_BYTES: i64 = 32 * 1024 * 1024;
const SIZE_ERROR: &str = "SQLite 预演要求原库和内存副本均不超过 32 MiB";

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issues: Option<Vec<ImportIssue>>,
    pub direct: u64,
    pub total: u64,
    pub elapsed_ms: f64,
}

#[derive(Debug, serde::Serialize)]
pub struct ImportIssue {
    pub row: usize,
    pub message: String,
}

impl Sessions {
    pub async fn preview_import(
        &self,
        profile: &ConnectionProfile,
        mut request: QueryRequest,
        rows: Option<Vec<String>>,
    ) -> std::result::Result<ImportPreview, MutationError> {
        main_only(request.database.as_deref())?;
        main_only(request.schema.as_deref())?;
        if profile.driver != "sqlite"
            || request.connection_id != profile.id
            || !request.sqlite_batch
            || request.read_only
            || request.single_statement
            || request.transaction_script
            || request.sqlite_export
            || request.expected_transaction != Some(false)
            || request.expected_sqlite_changes.unwrap_or(0) == 0
            || request
                .expected_sqlite_table
                .as_deref()
                .is_none_or(str::is_empty)
            || request
                .expected_sqlite_ddl
                .as_deref()
                .is_none_or(str::is_empty)
            || request.expected_columns.is_some()
            || request.expected_affected_rows.is_some()
            || request.sql.len() > RESULT_BYTES
            || request.sql.contains('\0')
        {
            return Err(
                "试导入需要明确的 SQLite 目标表、原始建表 SQL、预期行数和非事务批量写入模式".into(),
            );
        }
        if let Some(rows) = &rows {
            if !request.sql.is_empty()
                || rows.len() > EXPORT_ROWS
                || Some(rows.len() as u64) != request.expected_sqlite_changes
                || rows.iter().map(String::len).sum::<usize>() > RESULT_BYTES
                || rows
                    .iter()
                    .any(|sql| !sql.starts_with("INSERT OR ABORT INTO ") || sql.contains('\0'))
            {
                return Err("逐行检查需要与数据行数相同的单行 INSERT，合计不超过 8 MiB".into());
            }
        }
        let session = self.session(profile)?;
        let job = Job::register(&self.jobs, crate::query_id(request.query_id.take()))?;
        let cancel = job.cancelled.clone();
        session
            .with_lock(Some(&cancel.queued), move |session, tx| {
                job.check(&session)?;
                if tx.is_some() {
                    return Err("请先提交或回滚手动事务，再试导入".into());
                }
                let copy = snapshot(&session, &job, &request);
                let db = job.check(&session).and(copy)?;
                Ok(rehearse(db, &session, job, &request, rows))
            })
            .await?
            .map_err(MutationError::Script)
    }
}

fn page_limit(db: &Connection, max_pages: i64) -> Result<()> {
    let actual: i64 = db
        .query_row(
            &format!("PRAGMA main.max_page_count={max_pages}"),
            [],
            |row| row.get(0),
        )
        .map_err(error)?;
    if actual != max_pages {
        return Err(SIZE_ERROR.into());
    }
    Ok(())
}

pub(super) fn snapshot(
    session: &Arc<Session>,
    job: &Job,
    request: &QueryRequest,
) -> Result<Connection> {
    let mut source = open(session.file.clone(), true)?;
    job.install_progress_handler(&mut source, session)?;
    source.execute_batch("BEGIN").map_err(error)?;
    // Pin one source snapshot before inspecting its size or copying pages.
    // The backup API may replace the destination's schema cookie, so the
    // original schema_version must be checked here, on this snapshot.
    let version = schema_version(&source)?;
    let pages: i64 = source
        .query_row("PRAGMA main.page_count", [], |row| row.get(0))
        .map_err(error)?;
    let page_size: i64 = source
        .query_row("PRAGMA main.page_size", [], |row| row.get(0))
        .map_err(error)?;
    if !(512..=65536).contains(&page_size) || pages <= 0 || pages > MAX_BYTES / page_size {
        return Err(SIZE_ERROR.into());
    }
    check_edit_target(&source, request, version)?;
    job.check(session)?;
    let max_pages = MAX_BYTES / page_size;
    let mut copy = configure(Connection::open_in_memory().map_err(error)?, false)?;
    copy.execute_batch(&format!(
        "PRAGMA temp_store=MEMORY; PRAGMA main.page_size={page_size}"
    ))
    .map_err(error)?;
    page_limit(&copy, max_pages)?;
    {
        let backup = Backup::new(&source, &mut copy).map_err(error)?;
        loop {
            job.check(session)?;
            let step = backup.step(64).map_err(error)?;
            if !matches!(step, StepResult::More | StepResult::Done) {
                return Err("SQLite 数据库正忙，无法创建预演副本".into());
            }
            if i64::from(backup.progress().pagecount) != pages {
                return Err("SQLite 快照大小已改变，已停止预演".into());
            }
            if step == StepResult::Done {
                break;
            }
        }
    }
    drop(source);
    let copied_size: i64 = copy
        .query_row("PRAGMA main.page_size", [], |row| row.get(0))
        .map_err(error)?;
    if copied_size != page_size {
        return Err("SQLite 副本页面大小不一致，已停止预演".into());
    }
    page_limit(&copy, max_pages)?;
    Ok(copy)
}

fn restrict_import(db: &mut Connection, request: &QueryRequest) -> Result<()> {
    let target = request.expected_sqlite_table.clone().ok_or("缺少目标表")?;
    db.authorizer(Some(move |ctx: AuthContext<'_>| {
        if ctx.accessor.is_none() {
            match ctx.action {
                AuthAction::Insert { table_name }
                    if ctx.database_name != Some("main") || table_name != target =>
                {
                    return Authorization::Deny
                }
                AuthAction::Update { .. } | AuthAction::Delete { .. } => {
                    return Authorization::Deny
                }
                _ => {}
            }
        }
        authorize(ctx)
    }))
    .map_err(error)?;
    Ok(())
}

// This operation runs only on a fresh private copy. A failing trigger may
// use RAISE(FAIL) after side effects, so restore the savepoint for each bad
// row before testing subsequent ones. Earlier accepted rows remain visible.
fn inspect_rows(
    db: &mut Connection,
    request: &QueryRequest,
    job: &Job,
    session: &Session,
    rows: &[String],
) -> Result<Vec<ImportIssue>> {
    let mut issues = Vec::new();
    let mut size = 0;
    for (index, sql) in rows.iter().enumerate() {
        job.check(session)?;
        db.execute_batch("SAVEPOINT keybay_inspect")
            .map_err(error)?;
        restrict_import(db, request)?;
        // rusqlite's extra_check feature rejects a second statement.
        let result = db.execute(sql, []);
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .map_err(error)?;
        let issue = match result {
            Ok(1) => None,
            Ok(0) => Some("此记录被触发器或约束忽略".to_string()),
            Ok(_) => return Err("逐行检查只允许一次插入一条记录".into()),
            Err(e)
                if e.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
                    && !db.is_autocommit() =>
            {
                Some(error(e))
            }
            Err(e) => return Err(error(e)),
        };
        if let Some(message) = issue {
            db.execute_batch("ROLLBACK TO keybay_inspect")
                .map_err(error)?;
            let message = message[..message.floor_char_boundary(512)].to_owned();
            size += message.len();
            if size > RESULT_BYTES {
                return Err("问题列表过大，请拆分文件".into());
            }
            issues.push(ImportIssue {
                row: index + 1,
                message,
            });
        }
        db.execute_batch("RELEASE keybay_inspect").map_err(error)?;
    }
    Ok(issues)
}

fn rehearse(
    mut db: Connection,
    session: &Arc<Session>,
    mut job: Job,
    request: &QueryRequest,
    rows: Option<Vec<String>>,
) -> std::result::Result<ImportPreview, ScriptError> {
    let mut position = batch::Position::default();
    let result = (|| -> Result<(u64, u64, Option<Vec<ImportIssue>>)> {
        job.check(session)?;
        job.install_progress_handler(&mut db, session)?;
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)
            .map_err(error)?;
        db.execute_batch("BEGIN").map_err(error)?;
        let before = db.total_changes();
        if let Some(rows) = rows {
            let issues = inspect_rows(&mut db, request, &job, session, &rows)?;
            let passed = rows.len() - issues.len();
            // A diagnostic pass can skip failing rows. It cannot certify
            // the batch and must never stand in for the grouped rehearsal.
            db.execute_batch("ROLLBACK").map_err(error)?;
            return Ok((passed as u64, db.total_changes() - before, Some(issues)));
        }
        restrict_import(&mut db, request)?;
        let (_, direct) = batch::run(
            &db,
            request,
            &job,
            session,
            batch::Mode::ImportPreview,
            &mut position,
        )?;
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .map_err(error)?;
        job.check(session)?;
        // Deferred foreign keys are evaluated only at commit. Commit the
        // disposable copy so these failures are reported during rehearsal.
        db.execute_batch("COMMIT").map_err(error)?;
        Ok((direct, db.total_changes() - before, None))
    })();
    job.unregister();
    let result = job.check(session).and(result);
    // Closing a private in-memory database also rolls back failed attempts.
    drop(db);
    let (direct, total, issues) = result.map_err(|message| {
        // SQLITE_FULL here refers to the copy's page quota, not to free
        // space on the user's disk. Keep that context in native diagnostics.
        let message = match message.strip_prefix("SQLite：") {
            Some(detail) => format!("SQLite 内存副本（上限 32 MiB）：{detail}"),
            None => message,
        };
        let mut failure = position.error(&request.sql, message).with_rollback(Ok(()));
        failure.rollback_detail = Some("试导入副本已丢弃，原数据库未写入".into());
        failure
    })?;
    Ok(ImportPreview {
        issues,
        direct,
        total,
        elapsed_ms: job.start.elapsed().as_secs_f64() * 1000.,
    })
}
