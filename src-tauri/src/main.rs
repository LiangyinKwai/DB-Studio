use keyring::{Entry, Error as KeyringError};
use mysql_async::prelude::Queryable;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{command, AppHandle, Manager, State};
use tokio::time::timeout;
use postgres_connection::{connect as connect_postgres, CancelToken, Client};

mod ai;
mod catalog;
mod clipboard;
mod connection_activity;
mod mysql;
mod mysql_sql;
mod mysql_preview;
mod postgres_connection;
mod postgres_preview;
mod preview;
mod preview_docker;
mod query;
mod query_context;
#[path = "redis.rs"]
mod redis_adapter;
mod redis_mutation;
mod sqlite;
#[cfg(test)]
mod sqlite_workspace_test;
mod transaction_script;
use catalog::{DatabaseInfo, DatabaseSchema, ObjectDetails, SchemaObject};

const KEYRING_SERVICE: &str = "com.dbstudio.desktop";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECTION_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RESULT_ROWS: usize = 1_000;

fn default_ssl_mode() -> String {
    "disable".into()
}
fn default_driver() -> String {
    "postgres".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionProfile {
    id: String,
    name: String,
    #[serde(default = "default_driver")]
    driver: String,
    host: String,
    port: u16,
    database: String,
    user: String,
    #[serde(alias = "ssl_mode", default = "default_ssl_mode")]
    ssl_mode: String,
    #[serde(default)]
    tls: bool,
    #[serde(default)]
    redis_db: Option<i64>,
    #[serde(default)]
    redis_ca_cert_path: Option<String>,
    #[serde(default, alias = "sslrootcert", alias = "postgres_ca_cert_path", skip_serializing_if = "Option::is_none")]
    postgres_ca_cert_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sqlite_path: Option<String>,
}

impl ConnectionProfile {
    fn mysql_protocol(&self) -> bool {
        self.driver.eq_ignore_ascii_case("mysql") || self.driver.eq_ignore_ascii_case("mariadb")
    }
}

#[derive(Debug, Deserialize)]
struct SaveConnectionRequest {
    profile: ConnectionProfile,
    password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryRequest {
    connection_id: String,
    sql: String,
    #[serde(default, deserialize_with = "deserialize_optional_database")]
    database: Option<String>,
    #[serde(default)]
    query_id: Option<String>,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    read_only: bool,
    #[serde(default)]
    console: bool,
    #[serde(default)]
    console_id: Option<String>,
    #[serde(default)]
    expected_mysql_no_backslash_escapes: Option<bool>,
    #[serde(default)]
    expected_transaction: Option<bool>,
    #[serde(default)]
    expected_affected_rows: Option<usize>,
    #[serde(default)]
    expected_columns: Option<Vec<String>>,
    #[serde(default)]
    sqlite_batch: bool,
    #[serde(default)]
    sqlite_export: bool,
    #[serde(default)]
    expected_sqlite_table: Option<String>,
    #[serde(default)]
    expected_sqlite_ddl: Option<String>,
    #[serde(default)]
    expected_sqlite_schema_version: Option<i64>,
    #[serde(default)]
    expected_sqlite_changes: Option<u64>,
    #[serde(default)]
    outside_transaction: bool,
    #[serde(default)]
    single_statement: bool,
    #[serde(default)]
    transaction_script: bool,
    #[serde(default)]
    query_edit_relation: Option<Vec<String>>,
}

fn deserialize_optional_database<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match Option::<Value>::deserialize(deserializer)? {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(Value::Number(value)) if value.as_i64().is_some() => Ok(Some(value.to_string())),
        _ => Err(serde::de::Error::custom("database 必须是字符串或整数")),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedisKeyRenameRequest {
    connection_id: String,
    #[serde(default)]
    database: Option<i64>,
    key: String,
    new_key: String,
    #[serde(default = "default_read_only")]
    read_only: bool,
}
fn default_read_only() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedisKeyCopyRequest {
    #[serde(flatten)] target: RedisKeyRenameRequest,
    preserve_ttl: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedisKeyCreateRequest {
    connection_id: String,
    #[serde(default)]
    database: Option<i64>,
    #[serde(flatten)]
    draft: redis_mutation::KeyCreate,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedisCellEditRequest {
    connection_id: String,
    #[serde(default)]
    database: Option<i64>,
    #[serde(flatten)]
    edit: redis_mutation::CellEdit,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedisKeyOperationRequest {
    connection_id: String,
    database: i64,
    #[serde(flatten)]
    edit: redis_mutation::KeyOperation,
}

#[derive(Debug, Serialize)]
struct QueryResponse {
    statement_count: usize,
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
    #[serde(rename = "sqliteTypes", skip_serializing_if = "Option::is_none")]
    sqlite_types: Option<Vec<String>>,
    #[serde(rename = "sqliteSchemaChanged", skip_serializing_if = "Option::is_none")]
    sqlite_schema_changed: Option<bool>,
    #[serde(rename = "editSource", skip_serializing_if = "Option::is_none")]
    edit_source: Option<QueryEditSource>,
    row_count: usize,
    elapsed_ms: f64,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated_reason: Option<String>,
    #[serde(rename = "queryId")]
    query_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    transaction_script: Option<transaction_script::End>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    statement_summaries: Vec<QueryStatementSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct QueryEditSource {
    object_id: String,
    schema: String,
    name: String,
    // PostgreSQL describes source attributes by ordinal. MySQL supplies original names.
    attributes: Vec<Value>,
}

#[derive(Debug, Serialize)]
struct QueryStatementSummary {
    sql: String,
    elapsed_ms: f64,
    row_count: Option<usize>,
    has_result_set: bool,
    truncated: bool,
}

impl QueryStatementSummary {
    fn transaction_control(sql: &str, started: Instant) -> Self {
        Self {
            sql: sql.trim().to_string(),
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            row_count: None,
            has_result_set: false,
            truncated: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionStatus {
    connection_id: String,
    connected: bool,
    database: Option<String>,
    server_version: Option<String>,
    latency_ms: Option<f64>,
}

#[derive(Clone)]
struct ActiveQuery {
    token: CancelToken,
    cancelled: Arc<AtomicBool>,
    live: Arc<tokio::sync::Mutex<bool>>,
}

#[derive(Default)]
struct RedisConsoleSession {
    closed: tokio::sync::watch::Sender<bool>,
    connecting: tokio::sync::Mutex<()>,
}

impl RedisConsoleSession {
    fn close(&self) {
        self.closed.send_replace(true);
    }

    async fn cancelled(&self) {
        let mut closed = self.closed.subscribe();
        while !*closed.borrow_and_update() {
            if closed.changed().await.is_err() { break; }
        }
    }
}

type OperationGates = connection_activity::Gates<tokio::sync::Mutex<()>>;

#[derive(Default)]
struct BackendState {
    ai: ai::Service,
    mysql_previews: mysql_preview::Service,
    postgres_previews: postgres_preview::Service,
    profile_updates: tokio::sync::Mutex<()>,
    profile_gates: connection_activity::ProfileGates,
    sqlite: sqlite::Sessions,
    /// Long-lived connections are owned by application state. Query commands
    /// use a short-lived session so each query has an independent transaction
    /// and cancellation token.
    connections: Mutex<std::collections::HashMap<String, Arc<Client>>>,
    /// Explicit write transactions stay alive until the user commits or
    /// rolls them back. Keys include the selected database.
    transactions: Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<Client>>>>,
    postgres_operation_gates: OperationGates,
    redis_connections: Mutex<
        std::collections::HashMap<
            String,
            Arc<tokio::sync::Mutex<redis::aio::MultiplexedConnection>>,
        >,
    >,
    redis_console_connections: Mutex<
        std::collections::HashMap<
            String,
            Arc<tokio::sync::Mutex<redis::aio::MultiplexedConnection>>,
        >,
    >,
    redis_console_sessions: Mutex<std::collections::HashMap<String, Arc<RedisConsoleSession>>>,
    mysql_connections: Mutex<std::collections::HashMap<String, Arc<mysql_async::Pool>>>,
    mysql_transactions:
        Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<mysql_async::Conn>>>>,
    mysql_operation_gates: OperationGates,
    queries: Mutex<std::collections::HashMap<String, ActiveQuery>>,
    /// Passwords are held only for the lifetime of this process. This avoids
    /// prompting macOS Keychain again for every schema refresh and query.
    session_passwords: Mutex<std::collections::HashMap<String, String>>,
}

#[command]
async fn ai_request(
    app: AppHandle,
    state: State<'_, BackendState>,
    action: ai::Action,
) -> Result<Value, String> {
    let path = config_path(&app)?.with_file_name("ai.json");
    state.ai.dispatch(path, action).await
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path.join("connections.json"))
}

fn read_profiles(app: &AppHandle) -> Result<Vec<ConnectionProfile>, String> {
    let path = config_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn write_profiles(app: &AppHandle, profiles: &[ConnectionProfile]) -> Result<(), String> {
    let path = config_path(app)?;
    let bytes = serde_json::to_vec_pretty(profiles).map_err(|e| e.to_string())?;
    atomic_replace(&path, &bytes).map_err(|e| state_error("保存连接配置失败", e))
}

fn atomic_replace(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn keyring_entry(id: &str) -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, id).map_err(|e| e.to_string())
}

fn env_profile() -> Option<(ConnectionProfile, String)> {
    let host = env::var("DB_STUDIO_PGHOST").ok()?;
    let password = env::var("PGPASSWORD").ok()?;
    Some((
        ConnectionProfile {
            id: "environment-postgres".into(),
            name: "环境变量 PostgreSQL".into(),
            driver: "postgres".into(),
            host,
            port: env::var("PGPORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(5432),
            database: env::var("PGDATABASE").unwrap_or_else(|_| "postgres".into()),
            user: env::var("PGUSER").unwrap_or_default(),
            ssl_mode: env::var("PGSSLMODE").unwrap_or_else(|_| "disable".into()),
            tls: false,
            redis_db: None,
            redis_ca_cert_path: None,
            postgres_ca_cert_path: env::var("PGSSLROOTCERT").ok(),
            sqlite_path: None,
        },
        password,
    ))
}

fn password_for(profile: &ConnectionProfile) -> Result<String, String> {
    if profile.id == "environment-postgres" {
        return env::var("PGPASSWORD").map_err(|_| "尚未配置 PGPASSWORD".into());
    }
    match keyring_entry(&profile.id)?.get_password() {
        Ok(password) => Ok(password),
        // Redis commonly runs without AUTH on a private local instance. An
        // absent keychain entry therefore means an empty password for Redis;
        // PostgreSQL keeps the stricter error so a missing credential is
        // visible instead of silently retrying.
        Err(KeyringError::NoEntry) if profile.driver == "redis" => Ok(String::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn remember_password(
    state: &BackendState,
    profile: &ConnectionProfile,
    password: &str,
) -> Result<(), String> {
    if profile.id.is_empty() || profile.id == "environment-postgres" {
        return Ok(());
    }
    state
        .session_passwords
        .lock()
        .map_err(|error| state_error("保存会话凭据失败", error))?
        .insert(profile.id.clone(), password.to_string());
    Ok(())
}

fn password_for_session(
    state: &BackendState,
    profile: &ConnectionProfile,
) -> Result<String, String> {
    if profile.driver == "sqlite" { return Ok(String::new()); }
    if profile.id != "environment-postgres" {
        if let Some(password) = state
            .session_passwords
            .lock()
            .map_err(|error| state_error("读取会话凭据失败", error))?
            .get(&profile.id)
            .cloned()
        {
            return Ok(password);
        }
    }
    let password = password_for(profile)?;
    remember_password(state, profile, &password)?;
    Ok(password)
}

fn find_profile(
    app: &AppHandle,
    state: &BackendState,
    id: &str,
) -> Result<(ConnectionProfile, String), String> {
    if id == "environment-postgres" {
        return env_profile().ok_or_else(|| "环境变量连接未配置".into());
    }
    let profile = read_profiles(app)?
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "连接配置不存在".to_string())?;
    let password = password_for_session(state, &profile)?;
    Ok((profile, password))
}

fn postgres_error(context: &str, error: &tokio_postgres::Error) -> String {
    if error.is_closed() || error.code().is_some_and(|code| code.code().starts_with("08") || matches!(code.code(), "57P01" | "57P02" | "57P03")) {
        return format!("[PG_CONNECTION_LOST] {context}：{error}");
    }
    if error.code() == Some(&tokio_postgres::error::SqlState::QUERY_CANCELED) {
        return "查询已取消".into();
    }
    if let Some(db_error) = error.as_db_error() {
        let code = db_error.code().code();
        return format!("{context}（{code}）：{}", db_error.message());
    }
    format!("{context}：{error}")
}

fn timeout_error(context: &str) -> String {
    format!("{context}超时（{} 秒）", QUERY_TIMEOUT.as_secs())
}

fn state_error(context: &str, error: impl std::fmt::Display) -> String {
    format!("{context}：{error}")
}

fn query_id(requested: Option<String>) -> String {
    requested
        .and_then(|id| {
            let id = id.trim().to_string();
            (!id.is_empty()).then_some(id)
        })
        .unwrap_or_else(|| format!("query-{}", uuid::Uuid::new_v4()))
}

async fn ping(client: &Client) -> Result<(String, String), String> {
    let row = timeout(
        QUERY_TIMEOUT,
        client.query_one("SELECT current_database(), version()", &[]),
    )
    .await
    .map_err(|_| timeout_error("检查数据库连接"))?
    .map_err(|error| postgres_error("检查数据库连接失败", &error))?;
    Ok((row.get(0), row.get(1)))
}

async fn acquire_query_client(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    database: Option<&str>,
) -> Result<Client, String> {
    // A persistent connection is used for lifecycle/status operations. Query
    // sessions remain isolated to avoid interleaving transactions on clones.
    let (mut profile, password) = find_profile(app, state, connection_id)?;
    if let Some(database) = database.filter(|value| !value.trim().is_empty()) {
        profile.database = database.to_string();
    }
    connect_postgres(&profile, &password).await
}

async fn mysql_pool_for_database(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    database: Option<&str>,
) -> Result<Arc<mysql_async::Pool>, String> {
    let _access = state.access_profile(connection_id)?;
    let (mut profile, password) = find_profile(app, state, connection_id)?;
    if !profile.mysql_protocol() {
        return Err("当前连接不是 MySQL 驱动".into());
    }
    let configured_database = profile.database.clone();
    let selected_database = database
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(&configured_database)
        .to_string();
    profile.database = selected_database.clone();
    let key = if selected_database.is_empty() || selected_database == configured_database {
        connection_id.to_string()
    } else {
        format!("{connection_id}\u{1f}{selected_database}")
    };
    if let Some(pool) = state
        .mysql_connections
        .lock()
        .map_err(|error| state_error("读取 MySQL 连接状态失败", error))?
        .get(&key)
        .cloned()
    {
        return Ok(pool);
    }
    let pool = Arc::new(mysql::connect(&profile, &password)?);
    state
        .mysql_connections
        .lock()
        .map_err(|error| state_error("保存 MySQL 连接状态失败", error))?
        .insert(key, pool.clone());
    Ok(pool)
}

async fn mysql_operation_guard(state: &BackendState, key: &str) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
    operation_guard(&state.mysql_operation_gates, key, "MySQL / MariaDB").await
}

async fn mysql_transaction_client(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    database: Option<&str>,
) -> Result<(String, Arc<tokio::sync::Mutex<mysql_async::Conn>>), String> {
    let (profile, _) = find_profile(app, state, connection_id)?;
    let selected = database
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(&profile.database);
    let key = format!("{connection_id}\u{1f}{selected}");
    if let Some(client) = state
        .mysql_transactions
        .lock()
        .map_err(|error| state_error("读取 MySQL 事务状态失败", error))?
        .get(&key)
        .cloned()
    {
        return Ok((key, client));
    }
    let pool = mysql_pool_for_database(app, state, connection_id, Some(selected)).await?;
    let mut conn = timeout(QUERY_TIMEOUT, pool.get_conn()).await.map_err(|_| timeout_error("获取 MySQL 事务连接"))?.map_err(|error| format!("获取 MySQL 事务连接失败：{error}"))?;
    timeout(QUERY_TIMEOUT, conn.query_drop("START TRANSACTION")).await.map_err(|_| timeout_error("开启 MySQL 事务"))?.map_err(|error| format!("开启 MySQL 事务失败：{error}"))?;
    let client = Arc::new(tokio::sync::Mutex::new(conn));
    state
        .mysql_transactions
        .lock()
        .map_err(|error| state_error("保存 MySQL 事务状态失败", error))?
        .insert(key.clone(), client.clone());
    Ok((key, client))
}

async fn catalog_client_for_database(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    database: Option<&str>,
) -> Result<Arc<Client>, String> {
    let _access = state.access_profile(connection_id)?;
    let (mut profile, password) = find_profile(app, state, connection_id)?;
    let database = database
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(&profile.database)
        .to_string();
    let key = if database == profile.database {
        connection_id.to_string()
    } else {
        format!("{connection_id}\u{1f}{database}")
    };
    if let Some(client) = state
        .connections
        .lock()
        .map_err(|error| state_error("读取连接状态失败", error))?
        .get(&key)
        .cloned()
        .filter(|client| !client.is_closed())
    {
        return Ok(client);
    }
    profile.database = database;
    let client = Arc::new(connect_postgres(&profile, &password).await?);
    state
        .connections
        .lock()
        .map_err(|error| state_error("更新连接状态失败", error))?
        .insert(key, client.clone());
    Ok(client)
}

fn transaction_key(connection_id: &str, database: Option<&str>, profile_database: &str) -> String {
    let database = database
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(profile_database);
    format!("{connection_id}\u{1f}{database}")
}

async fn postgres_operation_guard(state: &BackendState, key: &str) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
    operation_guard(&state.postgres_operation_gates, key, "PostgreSQL").await
}

async fn operation_guard(
    registry: &OperationGates, key: &str, driver: &str,
) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
    let gate = connection_activity::gate(registry, key)?;
    timeout(QUERY_TIMEOUT, gate.lock_owned()).await.map_err(|_| timeout_error(&format!("等待 {driver} 数据库操作")))
}

async fn transaction_client(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    database: Option<&str>,
) -> Result<(String, Arc<tokio::sync::Mutex<Client>>), String> {
    let (mut profile, password) = find_profile(app, state, connection_id)?;
    let key = transaction_key(connection_id, database, &profile.database);
    if let Some(client) = state
        .transactions
        .lock()
        .map_err(|error| state_error("读取事务状态失败", error))?
        .get(&key)
        .cloned()
    {
        return Ok((key, client));
    }
    profile.database = database
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(&profile.database)
        .to_string();
    let client = Arc::new(tokio::sync::Mutex::new(
        connect_postgres(&profile, &password).await?,
    ));
    {
        let guard = client.lock().await;
        match timeout(QUERY_TIMEOUT, guard.batch_execute("BEGIN; SET LOCAL statement_timeout = '30000ms'")).await {
            Ok(result) => result.map_err(|error| postgres_error("开启写入事务失败", &error))?,
            Err(_) => {
                let _ = query::cancel_and_rollback(&guard).await;
                return Err(timeout_error("开启写入事务"));
            }
        }
    }
    state
        .transactions
        .lock()
        .map_err(|error| state_error("保存事务状态失败", error))?
        .insert(key.clone(), client.clone());
    Ok((key, client))
}

fn redis_database(profile: &ConnectionProfile) -> Result<i64, String> {
    let database = match profile.redis_db {
        Some(value) => value,
        None if profile.database.trim().is_empty() => 0,
        None => profile
            .database
            .trim()
            .parse::<i64>()
            .map_err(|_| "Redis database 必须是非负整数".to_string())?,
    };
    if !(0..=2147483647).contains(&database) {
        return Err("Redis database 必须是非负整数".into());
    }
    Ok(database)
}

fn selected_redis_database(
    profile: &ConnectionProfile,
    database: Option<i64>,
) -> Result<(i64, i64), String> {
    let default_database = redis_database(profile)?;
    let database = database.unwrap_or(default_database);
    if !(0..=2147483647).contains(&database) {
        return Err("Redis database 必须是非负整数".into());
    }
    Ok((default_database, database))
}

fn redis_connection_key(connection_id: &str, default_database: i64, database: i64) -> String {
    if database == default_database {
        connection_id.to_string()
    } else {
        format!("{connection_id}\u{1f}{database}")
    }
}

// The shared browser connection must stay on the same profile through
// lookup, a possible reconnect and the end of the command.
struct RedisClient {
    connection: Arc<tokio::sync::Mutex<redis::aio::MultiplexedConnection>>,
    database: i64,
    _access: tokio::sync::OwnedRwLockReadGuard<()>,
}

async fn redis_client_for(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    database: Option<i64>,
) -> Result<RedisClient, String> {
    let access = state.access_profile(connection_id)?;
    let (profile, password) = find_profile(app, state, connection_id)?;
    if profile.driver != "redis" {
        return Err("当前连接不是 Redis 驱动".into());
    }
    let (default_database, database) = selected_redis_database(&profile, database)?;
    let key = redis_connection_key(connection_id, default_database, database);
    let cached = state.redis_connections.lock()
        .map_err(|error| state_error("读取 Redis 连接状态失败", error))?
        .get(&key).cloned();
    let connection = if let Some(client) = cached {
        client
    } else {
        let client = redis_adapter::connect(
            &profile.host,
            profile.port,
            database,
            &profile.user,
            &password,
            profile.tls,
            profile.redis_ca_cert_path.as_deref(),
        ).await?;
        // A concurrent first read may already have opened this database.
        state.redis_connections.lock()
            .map_err(|error| state_error("保存 Redis 连接状态失败", error))?
            .entry(key).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(client))).clone()
    };
    Ok(RedisClient { connection, database, _access: access })
}

async fn reconnect_redis(
    app: &AppHandle, state: &BackendState, connection_id: &str, database: Option<i64>,
) -> Result<redis::aio::MultiplexedConnection, String> {
    let (profile, password) = find_profile(app, state, connection_id)?;
    if profile.driver != "redis" { return Err("当前连接不是 Redis 驱动".into()); }
    let (_, database) = selected_redis_database(&profile, database)?;
    redis_adapter::connect(&profile.host, profile.port, database, &profile.user,
        &password, profile.tls, profile.redis_ca_cert_path.as_deref()).await
}

fn redis_console_key(connection_id: &str, console_id: &str) -> String {
    format!("{connection_id}\u{1f}console\u{1f}{console_id}")
}

async fn redis_console_client_for(
    app: &AppHandle,
    state: &BackendState,
    connection_id: &str,
    console_id: &str,
    database: Option<i64>,
) -> Result<(Arc<tokio::sync::Mutex<redis::aio::MultiplexedConnection>>, Arc<RedisConsoleSession>), String> {
    if console_id.trim().is_empty() {
        return Err("Redis 控制台缺少会话标识".into());
    }
    let access = state.access_profile(connection_id)?;
    let (profile, password) = find_profile(app, state, connection_id)?;
    if profile.driver != "redis" {
        return Err("当前连接不是 Redis 驱动".into());
    }
    let (_, database) = selected_redis_database(&profile, database)?;
    let key = redis_console_key(connection_id, console_id);
    // Disconnect must see the reservation before it can replace this
    // profile, but must still be able to cancel a pending socket or BLPOP.
    let session = reserve_redis_console(state, &key)?;
    drop(access);
    connect_reserved_console(state, &key, session, || async {
        redis_adapter::connect(
            &profile.host,
            profile.port,
            database,
            &profile.user,
            &password,
            profile.tls,
            profile.redis_ca_cert_path.as_deref(),
        )
        .await
    }).await
}

async fn run_redis_console_operation<T>(
    session: &RedisConsoleSession,
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::select! {
        biased;
        _ = session.cancelled() => Err("Redis 控制台已关闭，命令不会继续等待；已发送命令的执行结果可能未知".into()),
        result = operation => result,
    }
}

fn reserve_redis_console(state: &BackendState, key: &str) -> Result<Arc<RedisConsoleSession>, String> {
    let session = state.redis_console_sessions.lock()
        .map_err(|error| state_error("读取 Redis 控制台状态失败", error))?
        .entry(key.to_string()).or_default().clone();
    Ok(session)
}

async fn connect_reserved_console<F, Fut>(
    state: &BackendState, key: &str, session: Arc<RedisConsoleSession>, connect: F,
) -> Result<(Arc<tokio::sync::Mutex<redis::aio::MultiplexedConnection>>, Arc<RedisConsoleSession>), String>
where F: FnOnce() -> Fut, Fut: std::future::Future<Output = Result<redis::aio::MultiplexedConnection, String>> {
    let client = run_redis_console_operation(&session, async {
        let _connecting = session.connecting.lock().await;
        if let Some(client) = state.redis_console_connections.lock()
            .map_err(|error| state_error("读取 Redis 控制台状态失败", error))?.get(key).cloned() {
            return Ok(client);
        }
        let client = Arc::new(tokio::sync::Mutex::new(connect().await?));
        // Release uses the same lock order. An old connect cannot reinsert
        // its socket after close, disconnect or a new session for this key.
        let sessions = state.redis_console_sessions.lock()
            .map_err(|error| state_error("保存 Redis 控制台状态失败", error))?;
        if !sessions.get(key).is_some_and(|current| Arc::ptr_eq(current, &session)) || *session.closed.borrow() {
            return Err("Redis 控制台已关闭".into());
        }
        state.redis_console_connections.lock()
            .map_err(|error| state_error("保存 Redis 控制台状态失败", error))?
            .insert(key.to_string(), client.clone());
        Ok(client)
    }).await?;
    Ok((client, session))
}

fn release_redis_console_session(state: &BackendState, key: &str) -> Result<bool, String> {
    let mut sessions = state.redis_console_sessions.lock()
        .map_err(|error| state_error("清理 Redis 控制台状态失败", error))?;
    let session = sessions.remove(key);
    if let Some(session) = &session { session.close(); }
    let client = state.redis_console_connections.lock()
        .map_err(|error| state_error("清理 Redis 控制台连接失败", error))?.remove(key);
    // Never await the client mutex or send DISCARD behind a blocking command.
    // Cancelling the operation drops its last socket handle; redis-rs then
    // aborts the canonical multiplexed driver, discarding MULTI/WATCH state.
    Ok(session.is_some() || client.is_some())
}

fn release_redis_connection_consoles(state: &BackendState, connection_id: &str) -> Result<(), String> {
    let prefix = format!("{connection_id}\u{1f}");
    let mut sessions = state.redis_console_sessions.lock()
        .map_err(|error| state_error("清理 Redis 控制台状态失败", error))?;
    sessions.retain(|key, session| {
        if key.starts_with(&prefix) { session.close(); false } else { true }
    });
    state.redis_console_connections.lock()
        .map_err(|error| state_error("清理 Redis 控制台连接失败", error))?
        .retain(|key, _| !key.starts_with(&prefix));
    Ok(())
}

#[command]
fn release_redis_console(state: State<'_, BackendState>, connection_id: String, console_id: String) -> Result<bool, String> {
    if console_id.trim().is_empty() { return Err("Redis 控制台缺少会话标识".into()); }
    release_redis_console_session(&state, &redis_console_key(&connection_id, &console_id))
}

#[command]
async fn write_clipboard_text(text: String) -> Result<(), String> {
    clipboard::write_text(text).await
}

#[command]
async fn save_binary_file(file_name: String, contents: Vec<u8>) -> Result<bool, String> {
    let name = file_name.rsplit(['/', '\\']).next().unwrap_or("export.xlsx").to_string();
    if !name.to_ascii_lowercase().ends_with(".xlsx") || contents.len() > 32 * 1024 * 1024 {
        return Err("仅支持不超过 32 MiB 的 XLSX 文件".into());
    }
    if !contents.starts_with(b"PK") { return Err("XLSX 文件内容无效".into()); }
    tokio::task::spawn_blocking(move || {
        let Some(path) = rfd::FileDialog::new().set_file_name(name).add_filter("Excel 工作簿", &["xlsx"]).save_file() else { return Ok(false); };
        if !path.extension().is_some_and(|extension| extension.to_string_lossy().eq_ignore_ascii_case("xlsx")) {
            return Err("请使用 .xlsx 扩展名".into());
        }
        std::fs::write(path, contents).map_err(|error| format!("写入 XLSX 失败：{error}"))?;
        Ok(true)
    }).await.map_err(|error| format!("打开保存对话框失败：{error}"))?
}

#[command]
async fn save_text_file(file_name: String, contents: String) -> Result<bool, String> {
    let clean_name = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("export.txt")
        .trim();
    let clean_name = if clean_name.is_empty() {
        "export.txt"
    } else {
        clean_name
    };
    let extension = std::path::Path::new(clean_name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("txt")
        .to_ascii_lowercase();
    if !matches!(extension.as_str(), "csv" | "sql" | "txt" | "json") {
        return Err("仅支持 csv、sql、txt、json 导出".into());
    }
    let name = clean_name.to_string();
    tokio::task::spawn_blocking(move || {
        let dialog = rfd::FileDialog::new()
            .set_file_name(&name)
            .add_filter("文本文件", &["csv", "sql", "txt", "json"]);
        let Some(path) = dialog.save_file() else {
            return Ok(false);
        };
        let chosen_extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(chosen_extension.as_str(), "csv" | "sql" | "txt" | "json") {
            return Err("仅支持 csv、sql、txt、json 导出".into());
        }
        std::fs::write(path, contents).map_err(|error| format!("写入文件失败：{error}"))?;
        Ok(true)
    })
    .await
    .map_err(|error| format!("打开保存对话框失败：{error}"))?
}

#[command]
async fn choose_connection_ca_file() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        Ok(rfd::FileDialog::new()
            .add_filter("PEM certificate", &["pem", "crt", "cer"])
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| format!("打开 CA 文件选择器失败：{error}"))?
}

#[command]
async fn list_connections(app: AppHandle) -> Result<Vec<ConnectionProfile>, String> {
    let mut profiles = read_profiles(&app)?;
    if let Some((profile, _)) = env_profile() {
        profiles.insert(0, profile);
    }
    Ok(profiles)
}

#[command]
async fn save_connection(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: SaveConnectionRequest,
) -> Result<ConnectionProfile, String> {
    let mut profile = request.profile;
    if profile.id.is_empty() {
        profile.id = format!(
            "{}-{}",
            match profile.driver.to_ascii_lowercase().as_str() {
                "redis" => "redis",
                "mysql" => "mysql",
                "mariadb" => "mariadb",
                "sqlite" => "sqlite",
                _ => "pg",
            },
            uuid::Uuid::new_v4()
        );
    }
    if profile.id == "environment-postgres" {
        return Err("环境变量连接不能编辑".into());
    }
    profile.driver.make_ascii_lowercase();
    if profile.name.trim().is_empty() {
        return Err("连接名称不能为空".into());
    }
    if profile.driver == "sqlite" {
        sqlite::probe(sqlite::path(&profile)?).await?;
        profile.database = "main".into();
        profile.host.clear();
        profile.port = 0;
        profile.user.clear();
        profile.tls = false;
        profile.redis_db = None;
        profile.redis_ca_cert_path = None;
    } else if profile.host.trim().is_empty() || profile.port == 0 {
        return Err("主机和端口不能为空".into());
    }
    if profile.mysql_protocol() || profile.driver == "postgres" {
        if profile.user.trim().is_empty()
            || (profile.driver == "postgres" && profile.database.trim().is_empty())
        {
            return Err(if profile.mysql_protocol() {
                "MySQL / MariaDB 连接需要用户名（默认数据库可留空）".into()
            } else {
                "PostgreSQL 连接需要数据库和用户名".into()
            });
        }
        if profile.driver == "postgres" {
            profile.tls = postgres_connection::verified(&profile)?;
            profile.ssl_mode = if profile.tls { "verify-full" } else { "disable" }.into();
            profile.postgres_ca_cert_path = profile.postgres_ca_cert_path
                .filter(|path| profile.tls && !path.trim().is_empty());
        }
    } else if profile.driver == "redis" {
        let database = redis_database(&profile)?;
        profile.database = database.to_string();
        profile.redis_db = Some(database);
    } else if profile.driver != "sqlite" {
        return Err("不支持此数据库类型".into());
    }
    let _update = state.profile_updates.lock().await;
    let _edit = state.edit_profile(&profile.id)?;
    let mut profiles = read_profiles(&app)?;
    let existing = profiles.iter().find(|item| item.id == profile.id);
    if existing.is_some_and(|old| (old.driver == "sqlite") != (profile.driver == "sqlite")) {
        return Err("切换本地文件与网络数据库时，请新建连接".into());
    }
    if profile.driver == "sqlite" {
        state.sqlite.check_profile_change(&profile.id)?;
    } else {
        profile.sqlite_path = None;
        let password = if request.password.is_empty() {
            if existing.is_none() && profile.driver != "redis" {
                return Err("密码不能为空".into());
            }
            password_for_session(&state, &profile).map_err(|_| "密码不能为空".to_string())?
        } else {
            keyring_entry(&profile.id)?
                .set_password(&request.password)
                .map_err(|e| state_error("保存密码到系统钥匙串失败", e))?;
            request.password
        };
        remember_password(&state, &profile, &password)?;
    }
    profiles.retain(|item| item.id != profile.id);
    profiles.push(profile.clone());
    write_profiles(&app, &profiles)?;
    disconnect_clients(&state, &profile.id).await?;
    Ok(profile)
}

#[command]
async fn choose_sqlite_file() -> Result<Option<String>, String> {
    rfd::AsyncFileDialog::new()
        .set_title("选择 SQLite 数据库")
        .pick_file().await
        .map(|file| file.path().to_str().map(str::to_owned).ok_or_else(|| "文件路径不是有效的 UTF-8".to_string()))
        .transpose()
}

#[command]
async fn test_connection(
    state: State<'_, BackendState>,
    request: SaveConnectionRequest,
) -> Result<String, String> {
    if request.profile.driver == "sqlite" {
        sqlite::probe(sqlite::path(&request.profile)?).await?;
        return Ok("连接成功".into());
    }
    let password = if request.password.is_empty() && !request.profile.id.is_empty() {
        password_for_session(&state, &request.profile)?
    } else {
        request.password
    };
    // Testing an unsaved draft must not replace credentials for the saved profile.
    if request.profile.driver.eq_ignore_ascii_case("redis") {
        let database = redis_database(&request.profile)?;
        let mut client = redis_adapter::connect(
            &request.profile.host,
            request.profile.port,
            database,
            &request.profile.user,
            &password,
            request.profile.tls,
            request.profile.redis_ca_cert_path.as_deref(),
        )
        .await?;
        let _ = redis_adapter::ping(&mut client).await?;
    } else if request.profile.mysql_protocol() {
        let pool = mysql::connect(&request.profile, &password)?;
        let _ = mysql::ping(&pool).await?;
        pool.disconnect()
            .await
            .map_err(|e| format!("关闭 MySQL 测试连接失败：{e}"))?;
    } else {
        let client = connect_postgres(&request.profile, &password).await?;
        let _ = ping(&client).await?;
    }
    Ok("连接成功".into())
}

#[command]
async fn delete_connection(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
) -> Result<bool, String> {
    if connection_id == "environment-postgres" {
        return Err("环境变量连接不能删除".into());
    }
    let _update = state.profile_updates.lock().await;
    let _edit = state.edit_profile(&connection_id)?;
    let mut profiles = read_profiles(&app)?;
    let Some(existing) = profiles.iter().find(|profile| profile.id == connection_id) else {
        return Ok(false);
    };
    if existing.driver == "sqlite" {
        state.sqlite.check_profile_change(&connection_id)?;
    } else {
        match keyring_entry(&connection_id)?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => {}
            Err(error) => return Err(state_error("删除系统钥匙串凭据失败", error)),
        }
    }
    profiles.retain(|profile| profile.id != connection_id);
    write_profiles(&app, &profiles)?;
    disconnect_clients(&state, &connection_id).await?;
    state
        .session_passwords
        .lock()
        .map_err(|error| state_error("清理会话凭据失败", error))?
        .remove(&connection_id);
    Ok(true)
}

#[command]
async fn connect_connection(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
) -> Result<ConnectionStatus, String> {
    let _access = state.access_profile(&connection_id)?;
    // A probe of the old path must not resurrect a replaced SQLite session.
    let profile_guard = state.profile_updates.lock().await;
    let (profile, password) = find_profile(&app, &state, &connection_id)?;
    let started = Instant::now();
    if profile.driver == "sqlite" {
        return state.sqlite.connect(&profile).await;
    }
    drop(profile_guard);
    if profile.mysql_protocol() {
        let pool = mysql::connect(&profile, &password)?;
        let (database, server_version) = mysql::ping(&pool).await?;
        state
            .mysql_connections
            .lock()
            .map_err(|error| state_error("保存 MySQL 连接状态失败", error))?
            .retain(|key, _| {
                key != &connection_id && !key.starts_with(&format!("{connection_id}\u{1f}"))
            });
        state
            .mysql_connections
            .lock()
            .map_err(|error| state_error("保存 MySQL 连接状态失败", error))?
            .insert(connection_id.clone(), Arc::new(pool));
        return Ok(ConnectionStatus {
            connection_id,
            connected: true,
            database,
            server_version: Some(server_version),
            latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
        });
    }
    if profile.driver.eq_ignore_ascii_case("redis") {
        let database = redis_database(&profile)?;
        let mut client = redis_adapter::connect(
            &profile.host,
            profile.port,
            database,
            &profile.user,
            &password,
            profile.tls,
            profile.redis_ca_cert_path.as_deref(),
        )
        .await?;
        let response = redis_adapter::ping(&mut client).await?;
        state
            .redis_connections
            .lock()
            .map_err(|error| state_error("保存 Redis 连接状态失败", error))?
            .retain(|key, _| {
                key != &connection_id && !key.starts_with(&format!("{connection_id}\u{1f}"))
            });
        release_redis_connection_consoles(&state, &connection_id)?;
        state
            .redis_connections
            .lock()
            .map_err(|error| state_error("保存 Redis 连接状态失败", error))?
            .insert(
                connection_id.clone(),
                Arc::new(tokio::sync::Mutex::new(client)),
            );
        return Ok(ConnectionStatus {
            connection_id,
            connected: true,
            database: Some(database.to_string()),
            server_version: Some(response),
            latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
        });
    }
    let client = connect_postgres(&profile, &password).await?;
    let (database, server_version) = ping(&client).await?;
    state
        .connections
        .lock()
        .map_err(|error| state_error("更新连接状态失败", error))?
        .insert(connection_id.clone(), Arc::new(client));
    Ok(ConnectionStatus {
        connection_id,
        connected: true,
        database: Some(database),
        server_version: Some(server_version),
        latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
    })
}

fn remove_connection_entries<T>(
    entries: &Mutex<std::collections::HashMap<String, T>>,
    connection_id: &str,
    context: &str,
) -> Result<Vec<T>, String> {
    let prefix = format!("{connection_id}\u{1f}");
    let mut entries = entries
        .lock()
        .map_err(|error| state_error(context, error))?;
    let keys = entries
        .keys()
        .filter(|key| key.as_str() == connection_id || key.starts_with(&prefix))
        .cloned()
        .collect::<Vec<_>>();
    Ok(keys
        .into_iter()
        .filter_map(|key| entries.remove(&key))
        .collect())
}

async fn disconnect_clients(state: &BackendState, connection_id: &str) -> Result<(), String> {
    state.postgres_previews.discard_sources(|source| source.id == connection_id)?;
    state.mysql_previews.discard_sources(|source| source.id == connection_id)?;
    state.sqlite.disconnect(connection_id).await?;
    remove_connection_entries(&state.connections, connection_id, "清理连接状态失败")?;
    remove_connection_entries(
        &state.redis_connections,
        connection_id,
        "清理 Redis 连接状态失败",
    )?;
    release_redis_connection_consoles(state, connection_id)?;
    remove_connection_entries(&state.transactions, connection_id, "清理事务状态失败")?;
    // A pool cannot finish disconnecting while an explicit transaction holds
    // one of its connections. Release those sessions before closing any pool.
    let transactions = remove_connection_entries(
        &state.mysql_transactions,
        connection_id,
        "清理 MySQL 事务状态失败",
    )?;
    let pools = remove_connection_entries(
        &state.mysql_connections,
        connection_id,
        "清理 MySQL 连接状态失败",
    )?;
    for transaction in transactions {
        let _ = timeout(CONNECTION_CLEANUP_TIMEOUT, async {
            transaction.lock().await.query_drop("ROLLBACK").await
        })
        .await;
    }
    for pool in pools {
        // In-flight requests may still own a connection. Keep UI disconnect
        // bounded even if a server has stopped responding to that request.
        let _ = timeout(
            CONNECTION_CLEANUP_TIMEOUT,
            pool.as_ref().clone().disconnect(),
        )
        .await;
    }
    Ok(())
}

#[command]
async fn disconnect_connection(
    state: State<'_, BackendState>,
    connection_id: String,
) -> Result<ConnectionStatus, String> {
    let _exclusive = state.lock_profile(&connection_id)?;
    disconnect_clients(&state, &connection_id).await?;
    Ok(ConnectionStatus {
        connection_id,
        connected: false,
        database: None,
        server_version: None,
        latency_ms: None,
    })
}

#[command]
async fn connection_status(
    state: State<'_, BackendState>,
    connection_id: String,
) -> Result<ConnectionStatus, String> {
    let _access = state.access_profile(&connection_id)?;
    if let Some(status) = state.sqlite.status(&connection_id).await? {
        return Ok(status);
    }
    let mysql_pool = {
        let connections = state
            .mysql_connections
            .lock()
            .map_err(|error| state_error("读取 MySQL 连接状态失败", error))?;
        connections.get(&connection_id).cloned()
    };
    if let Some(pool) = mysql_pool {
        let started = Instant::now();
        return match mysql::ping(&pool).await {
            Ok((database, server_version)) => Ok(ConnectionStatus {
                connection_id,
                connected: true,
                database,
                server_version: Some(server_version),
                latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
            }),
            Err(error) => {
                state
                    .mysql_connections
                    .lock()
                    .map_err(|lock_error| state_error("更新 MySQL 连接状态失败", lock_error))?
                    .remove(&connection_id);
                Err(error)
            }
        };
    }
    let redis_client = {
        let connections = state
            .redis_connections
            .lock()
            .map_err(|error| state_error("读取 Redis 连接状态失败", error))?;
        connections.get(&connection_id).cloned()
    };
    if let Some(client) = redis_client {
        let started = Instant::now();
        let mut client = client.lock().await;
        return match redis_adapter::ping(&mut client).await {
            Ok(response) => Ok(ConnectionStatus {
                connection_id,
                connected: true,
                database: None,
                server_version: Some(response),
                latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
            }),
            Err(error) => {
                state
                    .redis_connections
                    .lock()
                    .map_err(|lock_error| state_error("更新 Redis 连接状态失败", lock_error))?
                    .remove(&connection_id);
                Err(error)
            }
        };
    }
    let client = state
        .connections
        .lock()
        .map_err(|error| state_error("读取连接状态失败", error))?
        .get(&connection_id)
        .cloned();
    let Some(client) = client else {
        return Ok(ConnectionStatus {
            connection_id,
            connected: false,
            database: None,
            server_version: None,
            latency_ms: None,
        });
    };
    let started = Instant::now();
    match ping(&client).await {
        Ok((database, server_version)) => Ok(ConnectionStatus {
            connection_id,
            connected: true,
            database: Some(database),
            server_version: Some(server_version),
            latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
        }),
        Err(error) => {
            state
                .connections
                .lock()
                .map_err(|lock_error| state_error("更新连接状态失败", lock_error))?
                .remove(&connection_id);
            Err(error)
        }
    }
}

#[command]
async fn list_redis_keys(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<i64>,
    cursor: u64,
    pattern: Option<String>,
    count: Option<usize>,
) -> Result<redis_adapter::RedisKeyPage, String> {
    let client = redis_client_for(&app, &state, &connection_id, database).await?;
    let mut client = client.connection.lock().await;
    redis_adapter::scan_with_reconnect(&mut client, cursor, pattern.as_deref().unwrap_or(""), count.unwrap_or(200),
        || reconnect_redis(&app, &state, &connection_id, database)).await
}

#[command]
async fn list_redis_databases(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
) -> Result<Vec<redis_adapter::RedisDatabaseInfo>, String> {
    let client = redis_client_for(&app, &state, &connection_id, None).await?;
    let database = client.database;
    let mut client = client.connection.lock().await;
    redis_adapter::databases_with_reconnect(&mut client, database,
        || reconnect_redis(&app, &state, &connection_id, None)).await
}

#[command]
async fn get_redis_ttl(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<i64>,
    key: String,
) -> Result<i64, String> {
    let client = redis_client_for(&app, &state, &connection_id, database).await?;
    let mut client = client.connection.lock().await;
    redis_adapter::get_ttl(&mut client, &key).await
}

#[command]
async fn get_redis_value(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<i64>,
    key: String,
) -> Result<redis_adapter::RedisValueResponse, String> {
    let client = redis_client_for(&app, &state, &connection_id, database).await?;
    let mut client = client.connection.lock().await;
    redis_adapter::get_value(&mut client, &key).await
}

#[command]
async fn execute_redis_command(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: QueryRequest,
) -> Result<redis_adapter::RedisCommandResponse, String> {
    let command = redis_adapter::tokenize(&request.sql)?;
    let Some(_) = command.first() else {
        return Err("Redis 命令不能为空".into());
    };
    let selects_console_db = request.console && matches!(command.as_slice(), [name, db]
        if name.eq_ignore_ascii_case("SELECT") && db.parse::<u32>().is_ok());
    if request.read_only && !selects_console_db && !redis_adapter::is_read_command(&command) {
        return Err("当前连接已锁定为只读，不能执行该 Redis 命令".into());
    }
    let database = request
        .database
        .as_deref()
        .map(|value| {
            value
                .parse::<i64>()
                .map_err(|_| "Redis database 必须是非负整数".to_string())
        })
        .transpose()?;
    if request.console {
        let (client, session) = redis_console_client_for(
            &app,
            &state,
            &request.connection_id,
            request.console_id.as_deref().unwrap_or_default(),
            database,
        )
        .await?;
        return run_redis_console_operation(&session, async {
            let mut client = client.lock().await;
            redis_adapter::console_with_reconnect(&mut client, &request.sql,
                || reconnect_redis(&app, &state, &request.connection_id, database)).await
        }).await;
    }
    let client = redis_client_for(&app, &state, &request.connection_id, database).await?;
    let mut client = client.connection.lock().await;
    redis_adapter::execute_command(&mut client, &request.sql).await
}

#[command]
async fn delete_redis_key(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<i64>,
    key: String,
    read_only: Option<bool>,
) -> Result<i64, String> {
    let read_only = read_only.unwrap_or(true);
    redis_mutation::require_write(read_only)?;
    let client = redis_client_for(&app, &state, &connection_id, database).await?;
    let mut client = client.connection.lock().await;
    redis_mutation::delete_key(&mut client, &key, read_only).await
}

#[command]
async fn rename_redis_key(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: RedisKeyRenameRequest,
) -> Result<bool, String> {
    redis_mutation::require_write(request.read_only)?;
    let client = redis_client_for(&app, &state, &request.connection_id, request.database).await?;
    let mut client = client.connection.lock().await;
    redis_mutation::rename_key(
        &mut client,
        &request.key,
        &request.new_key,
        request.read_only,
    )
    .await
}

#[command]
async fn create_redis_key(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: RedisKeyCreateRequest,
) -> Result<(), String> {
    redis_mutation::require_write(request.draft.read_only)?;
    let client = redis_client_for(&app, &state, &request.connection_id, request.database).await?;
    let mut client = client.connection.lock().await;
    redis_mutation::create_key(&mut client, &request.draft).await
}

#[command]
async fn copy_redis_key(app: AppHandle, state: State<'_, BackendState>, request: RedisKeyCopyRequest) -> Result<(), String> {
    let target = request.target;
    redis_mutation::require_write(target.read_only)?;
    let client = redis_client_for(&app, &state, &target.connection_id, target.database).await?;
    let mut client = client.connection.lock().await;
    redis_mutation::copy_key(&mut client, &target.key, &target.new_key, request.preserve_ttl, target.read_only).await
}

#[command]
async fn save_redis_cell(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: RedisCellEditRequest,
) -> Result<(), String> {
    redis_mutation::require_write(request.edit.read_only)?;
    let client = redis_client_for(&app, &state, &request.connection_id, request.database).await?;
    let mut client = client.connection.lock().await;
    redis_mutation::save_cell(&mut client, &request.edit).await
}

#[command]
async fn operate_redis_key(app: AppHandle, state: State<'_, BackendState>, request: RedisKeyOperationRequest) -> Result<(), String> {
    redis_mutation::require_write(request.edit.read_only)?;
    let client = redis_client_for(&app, &state, &request.connection_id, Some(request.database)).await?;
    let mut client = client.connection.lock().await;
    redis_mutation::operate_key(&mut client, &request.edit).await
}

#[command]
async fn get_query_context(
    state: State<'_, BackendState>,
    app: AppHandle,
    connection_id: String,
    database: Option<String>,
) -> Result<query_context::QueryContext, String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return Ok(sqlite::context());
    }
    if profile.mysql_protocol() {
        let pool =
            mysql_pool_for_database(&app, &state, &connection_id, database.as_deref()).await?;
        return timeout(QUERY_TIMEOUT, async {
            let mut client = pool.get_conn().await.map_err(|error| error.to_string())?;
            let database = client
                .query_first::<Option<String>, _>("SELECT DATABASE()")
                .await
                .map_err(|error| error.to_string())?
                .flatten()
                .unwrap_or_default();
            Ok(query_context::QueryContext {
                default_schema: (!database.is_empty()).then(|| database.clone()),
                search_path: vec![],
                database,
            })
        })
        .await
        .map_err(|_| timeout_error("读取执行位置"))?;
    }
    // Inspect a fresh session, independent of catalog and transaction sessions.
    let client = acquire_query_client(&app, &state, &connection_id, database.as_deref()).await?;
    query_context::inspect(&client).await
}

fn invalidate_catalog_client(app: &AppHandle, state: &BackendState, connection_id: &str, database: Option<&str>, failed: &Arc<Client>) -> Result<(), String> {
    let (profile, _) = find_profile(app, state, connection_id)?;
    let selected = database.filter(|value| !value.trim().is_empty()).unwrap_or(&profile.database);
    let key = if selected == profile.database { connection_id.to_string() } else { format!("{connection_id}\u{1f}{selected}") };
    let mut clients = state.connections.lock().map_err(|error| state_error("更新连接状态失败", error))?;
    if clients.get(&key).is_some_and(|current| Arc::ptr_eq(current, failed)) { clients.remove(&key); }
    Ok(())
}

macro_rules! retry_mysql_catalog {
    ($operation:expr, $context:expr) => {{
        let result = timeout(QUERY_TIMEOUT, $operation).await.map_err(|_| timeout_error($context))?;
        if result.as_ref().err().is_some_and(|error| error.contains("[MYSQL_CONNECTION_LOST]")) {
            timeout(QUERY_TIMEOUT, $operation).await.map_err(|_| timeout_error($context))?
        } else { result }
    }};
}

// Catalog operations are read-only. Retry once only when the driver has
// confirmed that the specific connection used by the failed read closed.
macro_rules! retry_closed_catalog {
    ($client:ident, $invalidate:expr, $reconnect:expr, $operation:expr) => {{
        let result = $operation.await;
        if result.as_ref().err().is_none_or(|error| !$client.is_closed() && !error.contains("[PG_CONNECTION_LOST]")) { result } else {
            $invalidate?;
            let $client = $reconnect.await?;
            $operation.await
        }
    }};
}

#[command]
async fn release_postgres_catalog(app: AppHandle, state: State<'_, BackendState>, connection_id: String, database: String) -> Result<(), String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver != "postgres" || profile.database == database { return Err("不能删除连接配置中的默认数据库，请先修改连接配置".into()); }
    let key = format!("{connection_id}\u{1f}{database}");
    if state.transactions.lock().map_err(|e| state_error("读取事务状态失败", e))?.contains_key(&key) { return Err("该数据库有未提交事务".into()); }
    state.connections.lock().map_err(|e| state_error("释放数据库连接失败", e))?.remove(&key);
    Ok(())
}

#[command]
fn release_mysql_database_pool(app: AppHandle, state: State<'_, BackendState>, connection_id: String, database: String) -> Result<(), String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if !profile.mysql_protocol() || profile.database == database { return Err("不能移除默认数据库连接池".into()); }
    let key = format!("{connection_id}\u{1f}{database}");
    state.mysql_connections.lock().map_err(|e| state_error("释放数据库连接失败", e))?.remove(&key);
    Ok(())
}

#[command]
async fn mysql_character_settings(app: AppHandle, state: State<'_, BackendState>, connection_id: String, database: Option<String>, table: Option<String>) -> Result<Value, String> {
    let pool = mysql_pool_for_database(&app, &state, &connection_id, None).await?;
    timeout(QUERY_TIMEOUT, mysql::character_settings(&pool, database.as_deref(), table.as_deref())).await.map_err(|_| timeout_error("读取 MySQL 字符集"))?
}

#[command]
async fn list_schemas(
    state: State<'_, BackendState>,
    app: AppHandle,
    connection_id: String,
    database: Option<String>,
) -> Result<Vec<DatabaseSchema>, String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return Ok(vec![DatabaseSchema { id: "main".into(), name: "main".into(), owner: None, comment: None }]);
    }
    if profile.mysql_protocol() {
        let pool =
            mysql_pool_for_database(&app, &state, &connection_id, database.as_deref()).await?;
        return retry_mysql_catalog!(mysql::list_schemas(&pool), "读取 MySQL 数据库");
    }
    let client =
        catalog_client_for_database(&app, &state, &connection_id, database.as_deref()).await?;
    retry_closed_catalog!(client, invalidate_catalog_client(&app, &state, &connection_id, database.as_deref(), &client), catalog_client_for_database(&app, &state, &connection_id, database.as_deref()), catalog::list_schemas(&client))
}

#[command]
async fn list_databases(
    state: State<'_, BackendState>,
    app: AppHandle,
    connection_id: String,
) -> Result<Vec<DatabaseInfo>, String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return Ok(vec![DatabaseInfo { name: "main".into(), allow_connections: true, current: true }]);
    }
    if profile.mysql_protocol() {
        let pool = mysql_pool_for_database(&app, &state, &connection_id, None).await?;
        return retry_mysql_catalog!(mysql::list_databases(&pool), "读取 MySQL 数据库列表");
    }
    let client = catalog_client_for_database(&app, &state, &connection_id, None).await?;
    retry_closed_catalog!(client, invalidate_catalog_client(&app, &state, &connection_id, None, &client), catalog_client_for_database(&app, &state, &connection_id, None), catalog::list_databases(&client))
}

#[command]
async fn get_schema_objects(
    state: State<'_, BackendState>,
    app: AppHandle,
    connection_id: String,
    schema_name: Option<String>,
    database: Option<String>,
) -> Result<Vec<SchemaObject>, String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.objects(&profile).await;
    }
    if profile.mysql_protocol() {
        let pool =
            mysql_pool_for_database(&app, &state, &connection_id, database.as_deref()).await?;
        return retry_mysql_catalog!(mysql::load_schema_objects(&pool, schema_name.as_deref()), "读取 MySQL 对象目录");
    }
    let client =
        catalog_client_for_database(&app, &state, &connection_id, database.as_deref()).await?;
    retry_closed_catalog!(client, invalidate_catalog_client(&app, &state, &connection_id, database.as_deref(), &client), catalog_client_for_database(&app, &state, &connection_id, database.as_deref()), catalog::load_schema_objects(&client, schema_name.as_deref()))
}

#[command]
async fn get_object_details(
    state: State<'_, BackendState>,
    app: AppHandle,
    connection_id: String,
    object_id: String,
    kind: Option<String>,
    database: Option<String>,
) -> Result<ObjectDetails, String> {
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.details(&profile, object_id).await;
    }
    if profile.mysql_protocol() {
        let pool =
            mysql_pool_for_database(&app, &state, &connection_id, database.as_deref()).await?;
        return retry_mysql_catalog!(mysql::load_object_details(&pool, &object_id, kind.as_deref()), "读取 MySQL 对象详情");
    }
    let client =
        catalog_client_for_database(&app, &state, &connection_id, database.as_deref()).await?;
    retry_closed_catalog!(client, invalidate_catalog_client(&app, &state, &connection_id, database.as_deref(), &client), catalog_client_for_database(&app, &state, &connection_id, database.as_deref()), catalog::load_object_details(&client, &object_id, kind.as_deref()))
}

// DDL deparsing needs a stable lookup context. Use a dedicated connection so
// search_path changes cannot leak into a shared catalog or user's transaction.
#[command]
async fn get_object_ddl_details(
    state: State<'_, BackendState>, app: AppHandle, connection_id: String,
    object_id: String, kind: Option<String>, database: Option<String>,
) -> Result<ObjectDetails, String> {
    let (mut profile, password) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.details(&profile, object_id).await;
    }
    if profile.mysql_protocol() {
        let pool = mysql_pool_for_database(&app, &state, &connection_id, database.as_deref()).await?;
        return retry_mysql_catalog!(mysql::load_object_details(&pool, &object_id, kind.as_deref()), "读取 MySQL 对象详情");
    }
    if let Some(name) = database.as_deref().filter(|value| !value.trim().is_empty()) {
        profile.database = name.to_string();
    }
    let client = connect_postgres(&profile, &password).await?;
    timeout(QUERY_TIMEOUT, client.batch_execute("SET search_path TO pg_catalog"))
        .await.map_err(|_| timeout_error("设置 DDL 读取环境"))?
        .map_err(|error| postgres_error("设置 DDL 读取环境失败", &error))?;
    catalog::load_object_details(&client, &object_id, kind.as_deref()).await
}

#[command]
async fn get_schema(
    state: State<'_, BackendState>,
    app: AppHandle,
    connection_id: String,
) -> Result<Vec<String>, String> {
    let objects = get_schema_objects(state, app, connection_id, None, None).await?;
    Ok(objects
        .into_iter()
        .map(|object| object.qualified_name)
        .collect())
}

#[command]
async fn begin_transaction(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<String>,
) -> Result<bool, String> {
    let _access = state.access_profile(&connection_id)?;
    // Serialize BEGIN with profile edits so they cannot discard a new transaction.
    let profile_guard = state.profile_updates.lock().await;
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.begin(&profile, database.as_deref()).await;
    }
    drop(profile_guard);
    if profile.mysql_protocol() {
        let key = transaction_key(&connection_id, database.as_deref(), &profile.database);
        let _operation = mysql_operation_guard(&state, &key).await?;
        if state
            .mysql_transactions
            .lock()
            .map_err(|error| state_error("读取 MySQL 事务状态失败", error))?
            .contains_key(&key)
        {
            return Err("当前连接已经有一个未提交事务".into());
        }
        let _ = mysql_transaction_client(&app, &state, &connection_id, database.as_deref()).await?;
        return Ok(true);
    }
    let key = transaction_key(&connection_id, database.as_deref(), &profile.database);
    let _operation = postgres_operation_guard(&state, &key).await?;
    if state
        .transactions
        .lock()
        .map_err(|error| state_error("读取事务状态失败", error))?
        .contains_key(&key)
    {
        return Err("当前连接已经有一个未提交事务".into());
    }
    let _ = transaction_client(&app, &state, &connection_id, database.as_deref()).await?;
    Ok(true)
}

#[command]
async fn commit_transaction(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<String>,
) -> Result<bool, String> {
    let _access = state.access_profile(&connection_id)?;
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.finish(&profile, database.as_deref(), true).await;
    }
    if profile.mysql_protocol() {
        let key = transaction_key(&connection_id, database.as_deref(), &profile.database);
        let _operation = mysql_operation_guard(&state, &key).await?;
        let client = state
            .mysql_transactions
            .lock()
            .map_err(|error| state_error("读取 MySQL 事务状态失败", error))?
            .remove(&key)
            .ok_or_else(|| "[TX_MISSING] 当前没有未提交事务".to_string())?;
        let result = timeout(QUERY_TIMEOUT, client.lock().await.query_drop("COMMIT")).await;
        match result {
            Ok(Ok(())) => return Ok(true),
            Err(_) => return Err("[TX_MISSING] [TX_OUTCOME_UNKNOWN] 提交 MySQL 事务超时；结果未知，请检查数据库后再操作".into()),
            Ok(Err(error)) if error.is_fatal() => return Err(format!("[TX_MISSING] [TX_OUTCOME_UNKNOWN] 提交 MySQL 事务时连接断开；结果未知，请检查数据库：{error}")),
            Ok(Err(error)) => {
                state.mysql_transactions.lock().map_err(|e| state_error("恢复 MySQL 事务状态失败", e))?.insert(key, client);
                return Err(format!("提交 MySQL 事务失败：{error}"));
            }
        }
    }
    let key = transaction_key(&connection_id, database.as_deref(), &profile.database);
    let _operation = postgres_operation_guard(&state, &key).await?;
    let client = state
        .transactions
        .lock()
        .map_err(|error| state_error("读取事务状态失败", error))?
        .remove(&key)
        .ok_or_else(|| "[TX_MISSING] 当前没有未提交事务".to_string())?;
    let commit_result = {
        let guard = client.lock().await;
        query::finish_transaction(&guard, true, QUERY_TIMEOUT).await
    };
    commit_result?;
    Ok(true)
}

#[command]
async fn rollback_transaction(
    app: AppHandle,
    state: State<'_, BackendState>,
    connection_id: String,
    database: Option<String>,
) -> Result<bool, String> {
    let _access = state.access_profile(&connection_id)?;
    let (profile, _) = find_profile(&app, &state, &connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.finish(&profile, database.as_deref(), false).await;
    }
    if profile.mysql_protocol() {
        let key = transaction_key(&connection_id, database.as_deref(), &profile.database);
        let _operation = mysql_operation_guard(&state, &key).await?;
        let client = state
            .mysql_transactions
            .lock()
            .map_err(|error| state_error("读取 MySQL 事务状态失败", error))?
            .remove(&key)
            .ok_or_else(|| "[TX_MISSING] 当前没有未提交事务".to_string())?;
        timeout(QUERY_TIMEOUT, client.lock().await.query_drop("ROLLBACK")).await
            .map_err(|_| "[TX_MISSING] 回滚 MySQL 事务超时，请核对目标库状态".to_string())?
            .map_err(|error| format!("[TX_MISSING] 回滚 MySQL 事务失败：{error}"))?;
        return Ok(true);
    }
    let key = transaction_key(&connection_id, database.as_deref(), &profile.database);
    let _operation = postgres_operation_guard(&state, &key).await?;
    let client = state
        .transactions
        .lock()
        .map_err(|error| state_error("读取事务状态失败", error))?
        .remove(&key)
        .ok_or_else(|| "[TX_MISSING] 当前没有未提交事务".to_string())?;
    query::finish_transaction(&*client.lock().await, false, QUERY_TIMEOUT).await?;
    Ok(true)
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum MutationError {
    Message(String),
    Postgres(query::Failure),
    Script(transaction_script::ScriptError),
}

impl From<query::Failure> for MutationError {
    fn from(error: query::Failure) -> Self {
        if error.sql_offset.is_some() { Self::Postgres(error) } else { Self::Message(error.message) }
    }
}

impl From<String> for MutationError {
    fn from(message: String) -> Self { Self::Message(message) }
}

impl From<&str> for MutationError {
    fn from(message: &str) -> Self { Self::Message(message.to_string()) }
}

impl MutationError {
    fn message(&self) -> &str {
        match self {
            Self::Message(message) => message,
            Self::Postgres(error) => &error.message,
            Self::Script(error) => &error.message,
        }
    }
}

async fn execute_mutation_with_client(
    state: &BackendState,
    client: &Client,
    sql: &str,
    query_id: &str,
    started: Instant,
    transaction_already_open: bool,
    transaction_script: bool,
) -> Result<QueryResponse, MutationError> {
    let registration = state.register_postgres_query(client, query_id)?;
    let active = &registration.active;
    let result = if transaction_script {
        query::execute_transaction_script(client, sql, active, query_id, started).await.map_err(MutationError::Script)
    } else {
        query::execute_write(client, sql, &active.cancelled, query_id, started, transaction_already_open).await.map_err(MutationError::from)
    };
    registration.finish().await;
    // PostgreSQL does not acknowledge CancelRequest delivery. If cancellation
    // raced a successful response, end this managed transaction instead of
    // allowing a delayed packet to cancel its next user statement.
    if transaction_already_open && active.cancelled.load(Ordering::Acquire) && result.is_ok() {
        return Err("查询已取消".into());
    }
    result
}

// A dedicated connection keeps snapshot settings and cancellation independent
// from the editor. Serialize against manual transactions on this database.
async fn postgres_preview_client(
    app: &AppHandle, state: &BackendState, target: &postgres_preview::Target,
) -> Result<(tokio::sync::OwnedMutexGuard<()>, Client, ConnectionProfile), String> {
    let key = transaction_key(&target.connection_id, Some(&target.database), "");
    let guard = postgres_operation_guard(state, &key).await?;
    let (mut profile, password) = find_profile(app, state, &target.connection_id)?;
    target.validate(&profile)?;
    if state.transactions.lock().map_err(|_| "读取事务状态失败")?.contains_key(&key) {
        return Err("请先提交或回滚手动事务，再进行隔离预演或正式导入".into());
    }
    profile.database = target.database.clone();
    let client = connect_postgres(&profile, &password).await?;
    Ok((guard, client, profile))
}

#[command]
async fn postgres_repair_context(
    app: AppHandle, state: State<'_, BackendState>, target: postgres_preview::Target,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, client, _profile) = postgres_preview_client(&app, &state, &target).await?;
    timeout(QUERY_TIMEOUT, postgres_preview::repair_context(&client, &target))
        .await.map_err(|_| timeout_error("读取 SQL 修复环境"))?
}

#[command]
async fn postgres_preview_plan(
    app: AppHandle, state: State<'_, BackendState>, target: postgres_preview::Target, tables: Vec<String>,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, client, profile) = postgres_preview_client(&app, &state, &target).await?;
    let source = postgres_preview::Source::bind(&profile, &target)?;
    state.postgres_previews.plan(&client, source, tables).await
}

#[command]
async fn preview_postgres(
    app: AppHandle, state: State<'_, BackendState>, target: postgres_preview::Target, request: preview::Request,
) -> Result<Value, MutationError> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, client, profile) = postgres_preview_client(&app, &state, &target).await?;
    let source = postgres_preview::Source::bind(&profile, &target)?;
    state.postgres_previews.run(&client, source, request).await.map_err(Into::into)
}

#[command]
fn postgres_preview_progress(state: State<'_, BackendState>, query_id: String) -> Result<Value, String> {
    state.postgres_previews.progress(&query_id)
}

#[command]
fn discard_postgres_preview(state: State<'_, BackendState>, id: String) -> Result<(), String> {
    state.postgres_previews.discard(&id)
}

#[command]
async fn apply_postgres_import(
    app: AppHandle, state: State<'_, BackendState>, target: postgres_preview::Target, confirmation: preview::Confirmation,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, client, profile) = postgres_preview_client(&app, &state, &target).await?;
    let source = postgres_preview::Source::bind(&profile, &target)?;
    state.postgres_previews.apply(&client, source, confirmation).await
}

async fn mysql_preview_source(
    app: &AppHandle,
    state: &BackendState,
    target: &mysql_preview::Target,
) -> Result<(tokio::sync::OwnedMutexGuard<()>, Arc<mysql_async::Pool>, mysql_preview::Source), String> {
    let database = Some(target.database.as_str());
    let key = transaction_key(&target.connection_id, database, "");
    let guard = mysql_operation_guard(state, &key).await?;
    let (profile, _) = find_profile(app, state, &target.connection_id)?;
    let source = mysql_preview::Source::bind(&profile, target)?;
    if state.mysql_transactions.lock().map_err(|_| "读取事务状态失败")?.contains_key(&key) {
        return Err("请先提交或回滚手动事务，再进行隔离预演或正式导入".into());
    }
    let pool = mysql_pool_for_database(app, state, &target.connection_id, database).await?;
    Ok((guard, pool, source))
}

#[command]
async fn mysql_repair_context(
    app: AppHandle, state: State<'_, BackendState>, target: mysql_preview::Target,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, pool, source) = mysql_preview_source(&app, &state, &target).await?;
    timeout(QUERY_TIMEOUT, mysql_preview::repair_context(&pool, &source))
        .await.map_err(|_| timeout_error("读取 SQL 修复环境"))?
}

#[command]
async fn mysql_preview_plan(
    app: AppHandle, state: State<'_, BackendState>, target: mysql_preview::Target, tables: Vec<String>,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, pool, source) = mysql_preview_source(&app, &state, &target).await?;
    state.mysql_previews.plan(&pool, source, tables).await
}

#[command]
async fn preview_mysql(
    app: AppHandle, state: State<'_, BackendState>, target: mysql_preview::Target, request: mysql_preview::Request,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, pool, source) = mysql_preview_source(&app, &state, &target).await?;
    state.mysql_previews.run(&pool, source, request).await
}

#[command]
fn mysql_preview_progress(state: State<'_, BackendState>, query_id: String) -> Result<Value, String> {
    state.mysql_previews.progress(&query_id)
}

#[command]
fn discard_mysql_preview(state: State<'_, BackendState>, id: String) -> Result<(), String> {
    state.mysql_previews.discard(&id)
}

#[command]
async fn apply_mysql_import(
    app: AppHandle, state: State<'_, BackendState>, target: mysql_preview::Target, confirmation: mysql_preview::Confirmation,
) -> Result<Value, String> {
    let _access = state.access_profile(&target.connection_id)?;
    let (_guard, pool, source) = mysql_preview_source(&app, &state, &target).await?;
    state.mysql_previews.apply(&pool, source, confirmation).await
}

// A dedicated command keeps a preview request from ever falling back to
// a live mutation, even when frontend and backend versions differ.
#[command]
async fn preview_sqlite_repair(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: QueryRequest,
    patch: sqlite::Patch,
) -> Result<sqlite::RepairPreview, MutationError> {
    let _access = state.access_profile(&request.connection_id)?;
    let (profile, _) = find_profile(&app, &state, &request.connection_id)?;
    state.sqlite.preview_repair(&profile, request, patch).await
}

#[command]
async fn preview_sqlite_import(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: QueryRequest,
    rows: Option<Vec<String>>,
) -> Result<sqlite::ImportPreview, MutationError> {
    let _access = state.access_profile(&request.connection_id)?;
    let (profile, _) = find_profile(&app, &state, &request.connection_id)?;
    state.sqlite.preview_import(&profile, request, rows).await
}

#[command]
async fn execute_mutation(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: QueryRequest,
) -> Result<QueryResponse, MutationError> {
    if request.read_only {
        return Err("当前查询已锁定为只读，不能执行写入 SQL".into());
    }
    if request.sql.trim().is_empty() {
        return Err("SQL 不能为空".into());
    }
    if request.transaction_script && request.single_statement {
        return Err("单条 SQL 操作不能执行事务脚本".into());
    }
    let _access = state.access_profile(&request.connection_id)?;
    let (profile, _) = find_profile(&app, &state, &request.connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.execute(&profile, request, false).await;
    }
    let query_id = query_id(request.query_id);
    if profile.mysql_protocol() {
        let key = transaction_key(
            &request.connection_id,
            request.database.as_deref(),
            &profile.database,
        );
        let _operation = mysql_operation_guard(&state, &key).await?;
        let transaction = state
            .mysql_transactions
            .lock()
            .map_err(|error| state_error("读取 MySQL 事务状态失败", error))?
            .get(&key)
            .cloned();
        if let Some(transaction) = transaction {
            if request.outside_transaction || request.single_statement || request.transaction_script {
                return Err("请先提交或回滚目标数据库的事务".into());
            }
            let result = {
                let mut client = transaction.lock().await;
                // Reject parse/implicit-commit hazards without closing a valid
                // transaction. Use this connection's real SQL quoting mode.
                mysql::validate_write_mode(&mut client, &request.sql, true, request.expected_mysql_no_backslash_escapes).await?;
                mysql::execute_in_transaction(&mut client, &request.sql, &query_id, Instant::now())
                    .await
            };
            if result.is_err() {
                let _ = timeout(CONNECTION_CLEANUP_TIMEOUT, async {
                    transaction.lock().await.query_drop("ROLLBACK").await
                })
                .await;
                let _ = state
                    .mysql_transactions
                    .lock()
                    .map_err(|_| ())
                    .map(|mut transactions| transactions.remove(&key));
            }
            return result.map_err(|error| MutationError::Message(format!("[TX_ROLLED_BACK] MySQL 事务已回滚：{error}")));
        }
        let pool = mysql_pool_for_database(
            &app,
            &state,
            &request.connection_id,
            request.database.as_deref(),
        )
        .await?;
        if request.transaction_script {
            return mysql::execute_transaction_script(&pool, &request.sql, &query_id, Instant::now()).await.map_err(MutationError::Script);
        }
        return mysql::execute_write_with_mode(&pool, &request.sql, &query_id, Instant::now(), request.expected_mysql_no_backslash_escapes, request.single_statement).await.map_err(MutationError::Message);
    }
    if request.single_statement && query::sql_statements(&request.sql).len() != 1 {
        return Err("此操作只允许执行一条 SQL".into());
    }
    let key = transaction_key(
        &request.connection_id,
        request.database.as_deref(),
        &profile.database,
    );
    let _operation = postgres_operation_guard(&state, &key).await?;
    let transaction = state
        .transactions
        .lock()
        .map_err(|error| state_error("读取事务状态失败", error))?
        .get(&key)
        .cloned();
    let started = Instant::now();
    if let Some(transaction) = transaction {
        if request.outside_transaction || request.single_statement || request.transaction_script {
            return Err("请先提交或回滚目标数据库的事务".into());
        }
        let client = transaction.lock().await;
        let (result, setup_failed) = match query_context::apply(&client, request.schema.as_deref()).await {
            Ok(()) => (execute_mutation_with_client(&state, &client, &request.sql, &query_id, started, true, false).await, false),
            Err(error) => (Err(MutationError::Message(error)), true),
        };
        if let Err(error) = result {
            // A statement timeout already handled cleanup. Only setup can
            // time out before registering the operation. Never issue a
            // second Stop after the editor's cancellation has completed.
            let cleanup = if error.message().starts_with("[TX_ROLLED_BACK]") || error.message().starts_with("[TX_MISSING]") {
                None
            } else if setup_failed {
                Some(query::cancel_and_rollback(&client).await)
            } else {
                Some(query::rollback(&client).await)
            };
            let _ = state
                .transactions
                .lock()
                .map_err(|_| ())
                .map(|mut transactions| transactions.remove(&key));
            return match cleanup {
                None => Err(error),
                Some(Ok(())) => {
                    let message = format!("[TX_ROLLED_BACK] PostgreSQL 事务已回滚：{}", error.message());
                    match error {
                        MutationError::Postgres(failure) => Err(query::Failure { message, ..failure }.into()),
                        _ => Err(message.into()),
                    }
                }
                Some(Err(cleanup)) => Err(format!("[TX_MISSING] [TX_OUTCOME_UNKNOWN] {}；{cleanup}；事务结果未知，请核对数据库", error.message()).into()),
            };
        }
        result
    } else {
        // Ordinary requests release the gate before opening an isolated
        // session. A transaction script keeps it until the script finishes.
        let _script_guard = request.transaction_script.then_some(_operation);
        let client = acquire_query_client(
            &app,
            &state,
            &request.connection_id,
            request.database.as_deref(),
        )
        .await?;
        query_context::apply(&client, request.schema.as_deref()).await?;
        execute_mutation_with_client(&state, &client, &request.sql, &query_id, started, false, request.transaction_script).await
    }
}

#[command]
async fn execute_query(
    app: AppHandle,
    state: State<'_, BackendState>,
    request: QueryRequest,
) -> Result<QueryResponse, MutationError> {
    if request.sql.trim().is_empty() {
        return Err("SQL 不能为空".into());
    }
    let _access = state.access_profile(&request.connection_id)?;
    let (profile, _) = find_profile(&app, &state, &request.connection_id)?;
    if profile.driver == "sqlite" {
        return state.sqlite.execute(&profile, request, true).await;
    }
    let query_id = query_id(request.query_id);
    if profile.mysql_protocol() {
        let pool = mysql_pool_for_database(
            &app,
            &state,
            &request.connection_id,
            request.database.as_deref(),
        )
        .await?;
        return mysql::execute_read_only_with_source(&pool, &request.sql, &query_id, Instant::now(), request.query_edit_relation.as_deref()).await.map_err(Into::into);
    }
    let mut client = acquire_query_client(
        &app,
        &state,
        &request.connection_id,
        request.database.as_deref(),
    )
    .await?;
    query_context::apply(&client, request.schema.as_deref()).await?;
    execute_read_with_client(&state, &mut client, &request.sql, &query_id, request.query_edit_relation.as_deref()).await
}

async fn execute_read_with_client(
    state: &BackendState,
    client: &mut Client,
    sql: &str,
    query_id: &str,
    edit_relation: Option<&[String]>,
) -> Result<QueryResponse, MutationError> {
    let started = Instant::now();
    let registration = state.register_postgres_query(client, query_id)?;
    let result = query::execute_read_only_with_source(
        client, sql, &registration.active.cancelled, query_id, started, edit_relation,
    ).await;
    registration.finish().await;
    result.map_err(Into::into)
}

#[command]
async fn cancel_query(state: State<'_, BackendState>, query_id: String) -> Result<bool, String> {
    if state.postgres_previews.cancel(&query_id)? { return Ok(true); }
    if state.mysql_previews.cancel(&query_id)? { return Ok(true); }
    if state.sqlite.cancel(&query_id)? { return Ok(true); }
    if let Some(cancelled) = mysql::cancel_query(&query_id).await? { return Ok(cancelled); }
    state.cancel_postgres_query(&query_id).await
}

async fn cancel_postgres_query(active: &ActiveQuery) -> Result<bool, String> {
    let mut live = active.live.lock().await;
    if !*live { return Ok(false); }
    active.cancelled.store(true, Ordering::Release);
    timeout(CONNECTION_CLEANUP_TIMEOUT, active.token.cancel_query())
        .await
        .map_err(|_| "发送查询取消请求超时（2 秒）".to_string())?
        .map_err(|error| postgres_error("发送查询取消请求失败", &error))?;
    // Repeated Stop requests must not reach a later operation on this session.
    *live = false;
    Ok(true)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(BackendState::default())
        .invoke_handler(tauri::generate_handler![
            ai_request,
            write_clipboard_text,
            save_binary_file,
            save_text_file,
            choose_connection_ca_file,
            choose_sqlite_file,
            list_connections,
            save_connection,
            test_connection,
            delete_connection,
            connect_connection,
            disconnect_connection,
            connection_status,
            list_redis_databases,
            list_redis_keys,
            get_redis_value,
            get_redis_ttl,
            execute_redis_command,
            release_redis_console,
            delete_redis_key,
            rename_redis_key,
            create_redis_key,
            save_redis_cell,
            operate_redis_key,
            copy_redis_key,
            list_databases,
            get_query_context,
            cancel_query,
            release_postgres_catalog,
            release_mysql_database_pool,
            mysql_character_settings,
            list_schemas,
            get_schema_objects,
            get_object_details,
            get_object_ddl_details,
            get_schema,
            begin_transaction,
            commit_transaction,
            rollback_transaction,
            postgres_repair_context,
            postgres_preview_plan,
            preview_postgres,
            postgres_preview_progress,
            discard_postgres_preview,
            apply_postgres_import,
            mysql_repair_context,
            mysql_preview_plan,
            preview_mysql,
            mysql_preview_progress,
            discard_mysql_preview,
            apply_mysql_import,
            preview_sqlite_import,
            preview_sqlite_repair,
            execute_mutation,
            execute_query
        ])
        .run(tauri::generate_context!())
        .expect("error while running Keybay");
}

fn main() {
    run();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn postgres_operations_serialize_per_database_and_release_unused_gates() {
        let state = BackendState::default();
        let first = postgres_operation_guard(&state, "connection/db1").await.unwrap();
        assert!(timeout(Duration::from_millis(20), postgres_operation_guard(&state, "connection/db1")).await.is_err());
        let other = postgres_operation_guard(&state, "connection/db2").await.unwrap();
        drop(first);
        let next = postgres_operation_guard(&state, "connection/db1").await.unwrap();
        drop(other);
        drop(next);
        let _last = postgres_operation_guard(&state, "connection/db3").await.unwrap();
        assert_eq!(state.postgres_operation_gates.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn mysql_operation_locks_do_not_accumulate() {
        let state = BackendState::default();
        let first = mysql_operation_guard(&state, "shared").await.unwrap();
        for n in 0..100 {
            let _lock = mysql_operation_guard(&state, &n.to_string()).await.unwrap();
        }
        assert_eq!(state.mysql_operation_gates.lock().unwrap().len(), 2);
        assert!(timeout(Duration::from_millis(20), mysql_operation_guard(&state, "shared")).await.is_err());
        drop(first);
        let _last = mysql_operation_guard(&state, "shared").await.unwrap();
        assert_eq!(state.mysql_operation_gates.lock().unwrap().len(), 1);
    }

    #[test]
    fn generates_or_preserves_query_ids() {
        assert_eq!(query_id(Some(" q-1 ".into())), "q-1");
        assert!(query_id(None).starts_with("query-"));
    }

    #[test]
    fn generated_mysql_requests_keep_false_mode_expectations_distinct_from_absent() {
        let request: QueryRequest = serde_json::from_value(serde_json::json!({
            "connectionId": "fixture", "sql": "CREATE TABLE example (id int)",
            "expectedMysqlNoBackslashEscapes": false,
        })).unwrap();
        assert_eq!(request.expected_mysql_no_backslash_escapes, Some(false));
        let ordinary: QueryRequest = serde_json::from_value(serde_json::json!({
            "connectionId": "fixture", "sql": "SELECT 1",
        })).unwrap();
        assert_eq!(ordinary.expected_mysql_no_backslash_escapes, None);
    }

    #[test]
    fn disconnect_scope_includes_databases_and_consoles_but_preserves_other_profiles() {
        let entries = Mutex::new(std::collections::HashMap::from([
            ("conn".to_string(), 1),
            ("conn\u{1f}app".to_string(), 2),
            ("conn\u{1f}console\u{1f}tab-1".to_string(), 3),
            ("conn-other".to_string(), 4),
            ("conn-other\u{1f}app".to_string(), 5),
        ]));
        let mut removed = remove_connection_entries(&entries, "conn", "disconnect").unwrap();
        removed.sort_unstable();
        assert_eq!(removed, vec![1, 2, 3]);
        let remaining = entries.lock().unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.contains_key("conn-other"));
        assert!(remaining.contains_key("conn-other\u{1f}app"));
    }
}

#[cfg(test)]
mod integration_tests;
#[cfg(test)]
mod mysql_audit_tests;
#[cfg(test)]
mod redis_console_tests;
