//! Each profile serializes work on its file. Only a manual transaction keeps
//! its connection between operations. SQL cannot change that transaction,
//! attach other files, or persist connection settings across tabs.
mod batch;
mod preview;
mod repair;
use super::{
    catalog::{ObjectIndex, SchemaColumn},
    query_context::QueryContext,
    timeout_error,
    transaction_script::{End, Rollback, ScriptError},
    ConnectionProfile, ConnectionStatus, MutationError, ObjectDetails, QueryRequest, QueryResponse,
    SchemaObject, MAX_RESULT_ROWS, QUERY_TIMEOUT,
};
pub use preview::ImportPreview;
pub use repair::{Patch, RepairPreview};
use rusqlite::{
    config::DbConfig,
    fallible_iterator::FallibleIterator,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    types::ValueRef,
    Batch, Connection, OpenFlags,
};
use serde_json::Value;
use std::collections::HashMap;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

const RESULT_BYTES: usize = 8 * 1024 * 1024;
const EXPORT_ROWS: usize = 10_000;
type Result<T> = std::result::Result<T, String>;
fn error(e: rusqlite::Error) -> String {
    format!("SQLite：{e}")
}

pub fn path(profile: &ConnectionProfile) -> Result<PathBuf> {
    let path = PathBuf::from(profile.sqlite_path.as_deref().unwrap_or_default());
    if !path.is_absolute() || !path.is_file() {
        return Err("请选择现有的 SQLite 数据库文件".into());
    }
    Ok(path)
}

fn open(path: PathBuf, read_only: bool) -> Result<Connection> {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let db = Connection::open_with_flags(path, flags).map_err(error)?;
    configure(db, read_only)
}

fn configure(db: Connection, read_only: bool) -> Result<Connection> {
    db.busy_timeout(Duration::from_secs(2)).map_err(error)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
        .map_err(error)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)
        .map_err(error)?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, (RESULT_BYTES * 2) as i32)
        .map_err(error)?;
    db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)
        .map_err(error)?;
    db.execute_batch("PRAGMA foreign_keys=ON").map_err(error)?;
    if read_only {
        db.execute_batch("PRAGMA query_only=ON").map_err(error)?;
    }
    Ok(db)
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|e| format!("SQLite 任务失败：{e}"))?
}

pub async fn probe(file: PathBuf) -> Result<()> {
    blocking(move || {
        open(file, true)?
            .query_row("SELECT count(*) FROM main.sqlite_schema", [], |_| Ok(()))
            .map_err(error)
    })
    .await
}

pub fn context() -> QueryContext {
    QueryContext {
        database: "main".into(),
        default_schema: Some("main".into()),
        search_path: vec!["main".into()],
    }
}

#[derive(Default)]
pub struct Sessions {
    files: Mutex<HashMap<String, Arc<Session>>>,
    jobs: Jobs,
}

#[derive(Default)]
struct Session {
    file: PathBuf,
    closed: AtomicBool,
    transaction: Arc<tokio::sync::Mutex<Option<Connection>>>,
}

impl Session {
    // Acquire in request order, before moving the guard to a blocking worker.
    // A dropped invoke future must not unlock a connection still in use.
    async fn with_lock<T: Send + 'static>(
        self: Arc<Self>,
        wake_on_cancel: Option<&tokio::sync::Notify>,
        op: impl FnOnce(Arc<Self>, &mut Option<Connection>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let lock = tokio::time::timeout(QUERY_TIMEOUT, self.transaction.clone().lock_owned());
        let mut tx = match wake_on_cancel {
            Some(cancel) => tokio::select! {
                result = lock => result,
                _ = cancel.notified() => return Err("SQLite 查询已取消".into()),
            },
            None => lock.await,
        }
        .map_err(|_| timeout_error("等待 SQLite 操作"))?;
        blocking(move || {
            if self.closed.load(Ordering::Acquire) {
                return Err("SQLite 连接已断开".into());
            }
            op(self, &mut tx)
        })
        .await
    }
}

#[derive(Default)]
struct Cancellation {
    requested: AtomicBool,
    queued: tokio::sync::Notify,
}

type Jobs = Arc<Mutex<HashMap<String, Arc<Cancellation>>>>;

// Also unregister if a queued invocation is abandoned or times out.
struct Job {
    jobs: Option<Jobs>,
    id: String,
    cancelled: Arc<Cancellation>,
    start: Instant,
}

impl Job {
    fn register(jobs: &Jobs, id: String) -> Result<Self> {
        let cancelled = Arc::new(Cancellation::default());
        let mut entries = jobs.lock().map_err(|e| e.to_string())?;
        if entries.contains_key(&id) {
            return Err("查询编号已被占用".into());
        }
        entries.insert(id.clone(), cancelled.clone());
        Ok(Self {
            jobs: Some(jobs.clone()),
            id,
            cancelled,
            start: Instant::now(),
        })
    }

    fn unregister(&mut self) {
        if let Some(jobs) = self.jobs.take() {
            jobs.lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&self.id);
        }
    }

    fn install_progress_handler(&self, db: &mut Connection, session: &Arc<Session>) -> Result<()> {
        let cancelled = self.cancelled.clone();
        let target = session.clone();
        let start = self.start;
        db.progress_handler(
            1000,
            Some(move || {
                cancelled.requested.load(Ordering::Acquire)
                    || target.closed.load(Ordering::Acquire)
                    || start.elapsed() >= QUERY_TIMEOUT
            }),
        )
        .map_err(error)
    }

    fn check(&self, session: &Session) -> Result<()> {
        if self.cancelled.requested.load(Ordering::Acquire)
            || session.closed.load(Ordering::Acquire)
        {
            return Err("SQLite 查询已取消".into());
        }
        if self.start.elapsed() >= QUERY_TIMEOUT {
            return Err(timeout_error("SQLite 查询"));
        }
        Ok(())
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        self.unregister();
    }
}

fn main_only(name: Option<&str>) -> Result<()> {
    if name.is_some_and(|v| !v.is_empty() && v != "main") {
        return Err("SQLite 仅支持当前文件的 main 数据库".into());
    }
    Ok(())
}

impl Sessions {
    async fn check(&self, id: &str, path: PathBuf) -> Result<ConnectionStatus> {
        let start = Instant::now();
        probe(path).await?;
        Ok(ConnectionStatus {
            connection_id: id.to_owned(),
            connected: true,
            database: Some("main".into()),
            server_version: Some(rusqlite::version().into()),
            latency_ms: Some(start.elapsed().as_secs_f64() * 1000.),
        })
    }

    pub async fn connect(&self, profile: &ConnectionProfile) -> Result<ConnectionStatus> {
        let file = path(profile)?;
        let status = self.check(&profile.id, file.clone()).await?;
        let mut files = self.files.lock().map_err(|e| e.to_string())?;
        if let Some(session) = files.get(&profile.id) {
            if session.file != file {
                return Err("SQLite 文件已改变，请先断开旧连接".into());
            }
        } else {
            files.insert(
                profile.id.clone(),
                Arc::new(Session {
                    file,
                    ..Session::default()
                }),
            );
        }
        Ok(status)
    }

    pub async fn status(&self, id: &str) -> Result<Option<ConnectionStatus>> {
        let file = self
            .files
            .lock()
            .map_err(|e| e.to_string())?
            .get(id)
            .map(|session| session.file.clone());
        match file {
            Some(path) => self.check(id, path).await.map(Some),
            None => Ok(None),
        }
    }

    fn session(&self, profile: &ConnectionProfile) -> Result<Arc<Session>> {
        self.files
            .lock()
            .map_err(|e| e.to_string())?
            .get(&profile.id)
            .filter(|s| s.file.to_str() == profile.sqlite_path.as_deref())
            .cloned()
            .ok_or_else(|| "请先连接 SQLite 文件".into())
    }

    // Called under BackendState::profile_updates, shared with BEGIN/connect.
    // The explicit Disconnect action is the only profile action that may
    // discard pending edits.
    pub fn check_profile_change(&self, id: &str) -> Result<()> {
        let files = self.files.lock().map_err(|e| e.to_string())?;
        if let Some(session) = files.get(id) {
            let tx = session
                .transaction
                .try_lock()
                .map_err(|_| "SQLite 正在执行操作，请完成后再修改连接")?;
            if tx.is_some() {
                return Err("SQLite 连接有未提交事务，请先提交或回滚再修改连接".into());
            }
        }
        Ok(())
    }

    pub async fn disconnect(&self, id: &str) -> Result<()> {
        let session = self.files.lock().map_err(|e| e.to_string())?.remove(id);
        if let Some(session) = session {
            session.closed.store(true, Ordering::Release);
            let mut tx = session.transaction.clone().lock_owned().await;
            if let Some(db) = tx.take() {
                blocking(move || db.execute_batch("ROLLBACK").map_err(error)).await?;
            }
        }
        Ok(())
    }

    pub fn cancel(&self, id: &str) -> Result<bool> {
        let jobs = self.jobs.lock().map_err(|e| e.to_string())?;
        let Some(cancelled) = jobs.get(id) else {
            return Ok(false);
        };
        cancelled.requested.store(true, Ordering::Release);
        cancelled.queued.notify_one();
        Ok(true)
    }

    pub async fn begin(&self, profile: &ConnectionProfile, database: Option<&str>) -> Result<bool> {
        main_only(database)?;
        self.session(profile)?
            .with_lock(None, |session, tx| {
                if tx.is_some() {
                    return Err("当前连接已经有一个未提交事务".into());
                }
                let db = open(session.file.clone(), false)?;
                db.execute_batch("BEGIN DEFERRED").map_err(error)?;
                *tx = Some(db);
                Ok(true)
            })
            .await
    }

    pub async fn finish(
        &self,
        profile: &ConnectionProfile,
        database: Option<&str>,
        commit: bool,
    ) -> Result<bool> {
        main_only(database)?;
        self.session(profile)?.with_lock(None, move |_, tx| {
            let db = tx.as_ref().ok_or("[TX_MISSING] 当前没有未提交事务")?;
            if let Err(e) = db.execute_batch(if commit { "COMMIT" } else { "ROLLBACK" }) {
                if db.is_autocommit() {
                    *tx = None;
                    return Err(format!("[TX_MISSING] [TX_OUTCOME_UNKNOWN] SQLite 事务已结束，请核对数据库：{e}"));
                }
                // E.g. a deferred foreign key violation leaves the transaction open.
                return Err(format!("SQLite 事务仍未结束，可修正后重试或回滚：{e}"));
            }
            *tx = None;
            Ok(true)
        }).await
    }

    pub async fn execute(
        &self,
        profile: &ConnectionProfile,
        mut request: QueryRequest,
        read_only: bool,
    ) -> std::result::Result<QueryResponse, MutationError> {
        let is_batch = request.sqlite_batch;
        let read_only = read_only || request.read_only;
        let result = async {
            main_only(request.database.as_deref())?;
            main_only(request.schema.as_deref())?;
            if request.sql.contains('\0') {
                return Err("SQL 不能包含空字符".to_string());
            }
            if is_batch
                && (request.single_statement
                    || request.expected_affected_rows.is_some()
                    || request.expected_columns.is_some())
            {
                return Err("单条写入校验不能用于批量 SQL".into());
            }
            if !is_batch
                && (request.transaction_script || request.expected_sqlite_changes.is_some())
            {
                return Err("SQLite 脚本需要显式启用批量执行".into());
            }
            if request.sqlite_export && (!read_only || is_batch || !batch::is_select(&request.sql))
            {
                return Err("SQLite 导出只允许单条只读查询".into());
            }
            if read_only && request.expected_sqlite_changes.is_some() {
                return Err("当前 SQLite 查询已锁定为只读".into());
            }
            let session = self.session(profile)?;
            let job = Job::register(&self.jobs, super::query_id(request.query_id.take()))?;
            let cancel = job.cancelled.clone();
            session
                .with_lock(Some(&cancel.queued), move |session, tx| {
                    job.check(&session)?;
                    if tx.is_none() && request.expected_transaction == Some(true) {
                        return Err("[TX_MISSING] SQLite 事务已结束，操作已取消".into());
                    }
                    if tx.is_some()
                        && (request.outside_transaction
                            || request.expected_transaction == Some(false))
                    {
                        return Err("当前连接已有未提交事务，请先提交或回滚".into());
                    }
                    Ok(execute_statement(tx, session, job, &request, read_only))
                })
                .await
        }
        .await;
        result
            .unwrap_or_else(|message| Err(message.into()))
            .map_err(|error| {
                if is_batch {
                    MutationError::Script(error)
                } else {
                    MutationError::Message(error.message)
                }
            })
    }

    async fn read_catalog<T: Send + 'static>(
        &self,
        profile: &ConnectionProfile,
        read: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.session(profile)?
            .with_lock(None, move |session, tx| match tx {
                Some(db) => read(db),
                None => {
                    // Metadata and schema_version must describe one snapshot.
                    let db = open(session.file.clone(), true)?;
                    db.execute_batch("BEGIN").map_err(error)?;
                    read(&db)
                }
            })
            .await
    }

    pub async fn objects(&self, profile: &ConnectionProfile) -> Result<Vec<SchemaObject>> {
        self.read_catalog(profile, |db| catalog(db, None)).await
    }

    pub async fn details(&self, profile: &ConnectionProfile, id: String) -> Result<ObjectDetails> {
        self.read_catalog(profile, move |db| details(db, id)).await
    }
}

fn schema_version(db: &Connection) -> Result<i64> {
    db.query_row("PRAGMA main.schema_version", [], |row| row.get(0))
        .map_err(error)
}

fn check_edit_target(db: &Connection, request: &QueryRequest, version: i64) -> Result<()> {
    if request
        .expected_sqlite_schema_version
        .is_some_and(|expected| expected != version)
    {
        return Err("SQLite 数据库结构已改变，请刷新后重试".into());
    }
    match (&request.expected_sqlite_table, &request.expected_sqlite_ddl) {
        (None, None) => Ok(()),
        (Some(name), Some(ddl)) => {
            let matches = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema AS s
                 JOIN pragma_table_list AS t ON t.schema='main' AND t.name=s.name AND t.type='table'
                 WHERE s.type='table' AND s.name=?1 AND s.sql=?2 AND s.name NOT GLOB 'sqlite_*')",
                    [name, ddl],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(error)?;
            if matches {
                Ok(())
            } else {
                Err("SQLite 目标表已改变或不是普通表，请刷新结构后重试".into())
            }
        }
        _ => Err("SQLite 目标表和原始建表 SQL 必须一同提供".into()),
    }
}

fn execute_statement(
    tx: &mut Option<Connection>,
    session: Arc<Session>,
    mut job: Job,
    request: &QueryRequest,
    read_only: bool,
) -> std::result::Result<QueryResponse, ScriptError> {
    let manual = tx.is_some();
    let mut position = batch::Position::default();
    let mut local;
    let db = match tx {
        Some(db) => db,
        None => {
            local = open(session.file.clone(), read_only)?;
            &mut local
        }
    };
    // In generated edits an obsolete "column" must not silently become a
    // string literal in the WHERE clause. Preserve user SQL compatibility.
    let dqs = (request.expected_affected_rows.is_some() || request.expected_sqlite_ddl.is_some())
        && db
            .db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML)
            .map_err(error)?;
    // The outermost RELEASE commits an automatic write. In manual mode the
    // savepoint protects earlier work from failed edits and conversion errors.
    if read_only {
        db.execute_batch("PRAGMA query_only=ON").map_err(error)?;
        if !manual {
            db.execute_batch("BEGIN").map_err(error)?;
        }
    } else {
        db.execute_batch("SAVEPOINT keybay_statement")
            .map_err(error)?;
    }
    let start = job.start;
    let response = (|| {
        if dqs {
            db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)
                .map_err(error)?;
        }
        job.install_progress_handler(db, &session)?;
        let version = if read_only
            && request.expected_sqlite_schema_version.is_none()
            && request.expected_sqlite_table.is_none()
            && request.expected_sqlite_ddl.is_none()
        {
            None
        } else {
            let version = schema_version(db)?;
            check_edit_target(db, request, version)?;
            Some(version)
        };
        db.authorizer(Some(authorize)).map_err(error)?;
        let mut result = if request.sqlite_batch {
            batch::run(
                db,
                request,
                &job,
                &session,
                batch::Mode::Normal { read_only, manual },
                &mut position,
            )?
            .0
        } else {
            run(db, request, &job, read_only)?
        };
        result.sqlite_schema_changed = Some(match version {
            Some(before) if !read_only && result.transaction_script != Some(End::Rollback) => {
                before != schema_version(db)?
            }
            _ => false,
        });
        Ok(result)
    })();
    // Stop accepting cancellation before deciding whether to commit.
    job.unregister();
    let response = job.check(&session).and(response);
    if response.is_err() {
        position.stop_timer();
    }
    let closing = Instant::now();
    let commit = response
        .as_ref()
        .is_ok_and(|r| r.transaction_script != Some(End::Rollback));
    let cleanup = (|| -> rusqlite::Result<()> {
        db.progress_handler(0, None::<fn() -> bool>)?;
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        if dqs {
            db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, true)?;
        }
        if read_only {
            db.execute_batch("PRAGMA query_only=OFF")?;
        } else if commit {
            db.execute_batch("RELEASE keybay_statement")?;
        } else if !db.is_autocommit() {
            db.execute_batch("ROLLBACK TO keybay_statement; RELEASE keybay_statement")?;
        }
        Ok(())
    })();
    if let Err(e) = cleanup {
        // A failed RELEASE (including deferred constraint failures) must
        // never return a handle with pending writes to the session.
        let uncertain = if db.is_autocommit() {
            !manual && commit
        } else {
            db.execute_batch("ROLLBACK").is_err()
        };
        *tx = None;
        let marker = match (manual, uncertain) {
            (true, true) => "[TX_MISSING] [TX_OUTCOME_UNKNOWN] ",
            (true, false) => "[TX_MISSING] [TX_ROLLED_BACK] ",
            (false, true) => "[TX_OUTCOME_UNKNOWN] ",
            _ => "",
        };
        let mut failure = position.error(&request.sql, format!("{marker}SQLite：{e}"));
        failure.rollback = if uncertain {
            Rollback::Unconfirmed
        } else {
            Rollback::Succeeded
        };
        failure.rollback_detail = Some(
            if uncertain {
                "请核对数据库中的实际修改"
            } else {
                "SQLite 事务已回滚"
            }
            .into(),
        );
        return Err(failure);
    }
    // SQLite can roll back the whole transaction on interruption or ON
    // CONFLICT ROLLBACK. Never reuse that handle in autocommit mode.
    if tx.as_ref().is_some_and(Connection::is_autocommit) {
        *tx = None;
        let reason = response.err().unwrap_or_default();
        return Err(position
            .error(
                &request.sql,
                format!("[TX_MISSING] [TX_ROLLED_BACK] SQLite 事务已回滚：{reason}"),
            )
            .with_rollback(Ok(())));
    }
    let mut response = response.map_err(|message| {
        let mut failure = position.error(&request.sql, message);
        if !read_only {
            if manual {
                failure.rollback = Rollback::Savepoint;
                failure.rollback_detail = Some("本次操作已撤销，先前的手动事务仍未提交".into());
            } else {
                failure.rollback = Rollback::Succeeded;
                failure.rollback_detail = Some("本次操作已回滚".into());
            }
        }
        failure
    })?;
    if response.transaction_script.is_some() {
        if let Some(summary) = response.statement_summaries.last_mut() {
            summary.elapsed_ms += closing.elapsed().as_secs_f64() * 1000.;
        }
    }
    response.elapsed_ms = start.elapsed().as_secs_f64() * 1000.;
    Ok(response)
}

// changes() retains the preceding DML count across DDL and SELECT.
fn affected_rows(db: &Connection, before: u64) -> u64 {
    if db.total_changes() == before {
        0
    } else {
        db.changes()
    }
}

fn authorize(ctx: AuthContext<'_>) -> Authorization {
    use AuthAction::*;
    match ctx.action {
        Transaction { .. }
        | Savepoint { .. }
        | Attach { .. }
        | Detach { .. }
        | CreateTempTable { .. }
        | CreateTempIndex { .. }
        | CreateTempTrigger { .. }
        | CreateTempView { .. } => Authorization::Deny,
        Function { function_name } if function_name.eq_ignore_ascii_case("load_extension") => {
            Authorization::Deny
        }
        Pragma {
            pragma_name,
            pragma_value,
        } => {
            let name = pragma_name.to_ascii_lowercase();
            if matches!(
                name.as_str(),
                "table_info"
                    | "table_xinfo"
                    | "index_list"
                    | "index_info"
                    | "index_xinfo"
                    | "foreign_key_list"
                    | "table_list"
            ) || (pragma_value.is_none()
                && matches!(
                    name.as_str(),
                    "database_list"
                        | "user_version"
                        | "schema_version"
                        | "foreign_keys"
                        | "journal_mode"
                        | "page_count"
                        | "page_size"
                        | "encoding"
                        | "compile_options"
                        | "integrity_check"
                        | "quick_check"
                ))
            {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }
        _ => Authorization::Allow,
    }
}

fn value(cell: ValueRef<'_>) -> Result<Value> {
    Ok(match cell {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::String(n.to_string()),
        ValueRef::Real(n) => {
            if n.is_finite() {
                Value::from(n)
            } else {
                Value::String(n.to_string())
            }
        }
        ValueRef::Text(bytes) => Value::String(
            std::str::from_utf8(bytes)
                .map_err(|_| "文本不是 UTF-8，请使用 hex() 读取原始字节")?
                .into(),
        ),
        ValueRef::Blob(bytes) => {
            serde_json::json!({"$dbStudio":"sqlite-binary", "hex":hex::encode(bytes)})
        }
    })
}

fn run(
    db: &Connection,
    request: &QueryRequest,
    job: &Job,
    read_only: bool,
) -> Result<QueryResponse> {
    let mut batch = Batch::new(db, &request.sql);
    let mut statement = batch.next().map_err(error)?.ok_or("SQL 不能为空")?;
    if !matches!(batch.next(), Ok(None)) {
        return Err("SQLite 每次只能执行一条 SQL，请选中一条执行".into());
    }
    collect_statement(db, &mut statement, request, job, read_only).map(|(result, _)| result)
}

fn collect_statement(
    db: &Connection,
    statement: &mut rusqlite::Statement<'_>,
    request: &QueryRequest,
    job: &Job,
    read_only: bool,
) -> Result<(QueryResponse, u64)> {
    if read_only && !statement.readonly() {
        return Err("当前 SQLite 查询已锁定为只读".into());
    }
    let columns: Vec<_> = statement.column_names().map(str::to_owned).collect();
    if request
        .expected_columns
        .as_ref()
        .is_some_and(|expected| *expected != columns)
    {
        return Err("SQLite 表结构已改变，请刷新数据后再编辑".into());
    }
    let before = db.total_changes();
    let mut rows = Vec::new();
    // Preserve storage classes even when an INTEGER and TEXT serialize
    // identically. The grid uses this when targeting mixed-type primary keys.
    let mut sqlite_types = Vec::new();
    // Reuse one counting buffer across cells and avoid hex-encoding a BLOB
    // that cannot fit even before JSON escaping and metadata.
    let mut encoded = serde_json::to_vec(&columns).map_err(|e| e.to_string())?;
    let mut bytes = encoded.len() + 2;
    if bytes > RESULT_BYTES {
        return Err("SQLite 列名超过结果大小上限".into());
    }
    let row_limit = if request.sqlite_export {
        EXPORT_ROWS
    } else {
        MAX_RESULT_ROWS
    };
    let mut truncated_reason = None;
    let mut result = statement.query([]).map_err(error)?;
    while let Some(row) = result.next().map_err(error)? {
        if rows.len() == row_limit {
            truncated_reason = Some("row_limit".into());
            break;
        }
        let mut cells = Vec::with_capacity(columns.len());
        let mut types = String::with_capacity(columns.len());
        bytes += 2 + columns.len() + 3;
        for i in 0..columns.len() {
            let raw = row.get_ref(i).map_err(error)?;
            let minimum = match raw {
                ValueRef::Blob(b) => b.len() * 2,
                ValueRef::Text(t) => t.len(),
                _ => 0,
            };
            if bytes + minimum > RESULT_BYTES {
                truncated_reason = Some("result_size".into());
                break;
            }
            types.push(match raw {
                ValueRef::Null => 'n',
                ValueRef::Integer(_) => 'i',
                ValueRef::Real(_) => 'r',
                ValueRef::Text(_) => 't',
                ValueRef::Blob(_) => 'b',
            });
            let cell = value(raw)?;
            encoded.clear();
            serde_json::to_writer(&mut encoded, &cell).map_err(|e| e.to_string())?;
            bytes += encoded.len() + 1;
            if bytes > RESULT_BYTES {
                truncated_reason = Some("result_size".into());
                break;
            }
            cells.push(cell);
        }
        if truncated_reason.is_some() {
            break;
        }
        rows.push(cells);
        sqlite_types.push(types);
    }
    drop(result);
    // SQLite may reprepare at the first step if another connection changed
    // the schema since prepare(). Check again before handing out editable rows.
    if !statement
        .column_names()
        .eq(columns.iter().map(String::as_str))
    {
        return Err("SQLite 表结构已改变，请刷新数据后重试".into());
    }
    if truncated_reason.is_some() && !statement.readonly() {
        return Err("SQLite 写入返回结果超出限制，已回滚，请缩小 RETURNING 范围".into());
    }
    let affected = affected_rows(db, before);
    if let Some(count) = request.expected_affected_rows {
        if affected != count as u64 {
            return Err(format!(
                "预期影响 {count} 行，实际影响 {affected} 行，本次操作已撤销，请刷新数据"
            ));
        }
    }
    let row_count = if columns.is_empty() {
        affected as usize
    } else {
        rows.len()
    };
    Ok((
        QueryResponse {
            sqlite_schema_changed: None,
            statement_count: 1,
            columns,
            rows,
            sqlite_types: Some(sqlite_types),
            edit_source: None,
            row_count,
            elapsed_ms: job.start.elapsed().as_secs_f64() * 1000.,
            truncated: truncated_reason.is_some(),
            truncated_reason,
            query_id: job.id.clone(),
            transaction_script: None,
            statement_summaries: vec![],
        },
        affected,
    ))
}

fn catalog(db: &Connection, name: Option<&str>) -> Result<Vec<SchemaObject>> {
    let mut stmt = db.prepare(
        "SELECT s.name, s.type, c.cid, c.name, c.type, c.[notnull], c.dflt_value, c.pk, c.hidden
         FROM main.sqlite_schema AS s
         JOIN pragma_table_list AS t ON t.schema='main' AND t.name=s.name AND t.type!='shadow'
         LEFT JOIN pragma_table_xinfo(s.name, 'main') AS c ON c.hidden <> 1
         WHERE s.type IN ('table','view') AND s.name NOT GLOB 'sqlite_*' AND (?1 IS NULL OR s.name = ?1)
         ORDER BY s.name, c.cid"
    ).map_err(error)?;
    let mut objects: Vec<SchemaObject> = Vec::new();
    let mut rows = stmt.query([name]).map_err(error)?;
    while let Some(row) = rows.next().map_err(error)? {
        let name: String = row.get(0).map_err(error)?;
        if objects.last().is_none_or(|o| o.name != name) {
            objects.push(SchemaObject {
                id: name.clone(),
                schema: "main".into(),
                qualified_name: format!("main.{name}"),
                name,
                kind: row.get(1).map_err(error)?,
                columns: vec![],
                owner: None,
                comment: None,
                signature: None,
                sequence_owned_by_column: None,
            });
        }
        if let Some(cid) = row.get::<_, Option<i16>>(2).map_err(error)? {
            objects.last_mut().unwrap().columns.push(SchemaColumn {
                name: row.get(3).map_err(error)?,
                ordinal_position: cid + 1,
                data_type: row.get(4).map_err(error)?,
                postgres_type_category: None,
                nullable: !row.get::<_, bool>(5).map_err(error)?,
                default_value: row.get(6).map_err(error)?,
                primary_key: row.get::<_, i32>(7).map_err(error)? > 0,
                generated: row.get::<_, i32>(8).map_err(error)? > 1,
                comment: None,
                identity: false,
                identity_generation: None,
                sequence: None,
            });
        }
    }
    Ok(objects)
}

fn details(db: &Connection, id: String) -> Result<ObjectDetails> {
    let object = catalog(db, Some(&id))?
        .pop()
        .ok_or("SQLite 对象不存在，请刷新对象树")?;
    let definition = db
        .query_row(
            "SELECT sql FROM main.sqlite_schema WHERE name=? AND type IN ('table','view')",
            [&id],
            |row| row.get(0),
        )
        .map_err(error)?;
    let mut stmt = db.prepare("SELECT i.name, i.[unique], i.origin='pk', coalesce(s.sql, '自动索引')
            FROM pragma_index_list(?1, 'main') i LEFT JOIN main.sqlite_schema s ON s.type='index' AND s.name=i.name ORDER BY i.seq").map_err(error)?;
    let indexes = stmt
        .query_map([&id], |row| {
            Ok(ObjectIndex {
                name: row.get(0)?,
                unique: row.get(1)?,
                primary: row.get(2)?,
                definition: row.get(3)?,
            })
        })
        .map_err(error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(error)?;
    Ok(ObjectDetails {
        sqlite_schema_version: Some(schema_version(db)?),
        id,
        name: object.name,
        schema: object.schema,
        kind: object.kind,
        qualified_name: object.qualified_name,
        columns: object.columns,
        indexes,
        definition,
        owner: None,
        comment: None,
        constraints: vec![],
        signature: None,
        table_ddl: None,
        mysql: None,
        sequence: None,
        parameters: None,
        triggers: vec![],
        event: None,
        auto_increment: None,
        view_ddl: None,
    })
}

#[cfg(test)]
mod tests;
