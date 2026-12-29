use crate::{postgres_error, timeout_error, transaction_script, ActiveQuery, QueryEditSource, QueryResponse, QueryStatementSummary, MAX_RESULT_ROWS, QUERY_TIMEOUT};
use futures_util::StreamExt;
use serde_json::Value;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use crate::postgres_connection::Client;

mod diagnostic;
pub(crate) use diagnostic::Failure;

const MAX_RESULT_BYTES: usize = 8 * 1024 * 1024;
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

/// A local future deadline does not stop PostgreSQL's background connection
/// task. Cancel through its separate socket, then wait for ROLLBACK on the
/// original connection to acknowledge that pending work has finished.
pub async fn cancel_and_rollback(client: &Client) -> Result<(), String> {
    let cancel = tokio::time::timeout(CLEANUP_TIMEOUT, client.cancel_token().cancel_query()).await;
    match rollback(client).await {
        Ok(()) => Ok(()),
        Err(error) => Err(format!("{error}{}", if matches!(cancel, Ok(Ok(()))) { "" } else { "；取消请求未确认送达" })),
    }
}

pub async fn rollback(client: &Client) -> Result<(), String> {
    // CancelRequest travels on a separate socket. A late packet can abort
    // ROLLBACK itself. Retry only this idempotent cleanup, on this connection,
    // within the original budget. Never replay user SQL or COMMIT.
    let cleanup = async {
        match client.batch_execute("ROLLBACK").await {
            Err(error) if error.code() == Some(&tokio_postgres::error::SqlState::QUERY_CANCELED) => {
                client.batch_execute("ROLLBACK").await
            }
            result => result,
        }
    };
    tokio::time::timeout(CLEANUP_TIMEOUT, cleanup)
        .await.map_err(|_| "清理 PostgreSQL 事务超时（2 秒）".to_string())?
        .map_err(|error| postgres_error("清理 PostgreSQL 事务失败", &error))
}

/// COMMIT can succeed before its reply is lost. Even a subsequent successful
/// ROLLBACK cannot prove that the commit failed, so never label that case as
/// rolled back. The caller discards this managed transaction after an error.
pub async fn finish_transaction(client: &Client, commit: bool, budget: Duration) -> Result<(), String> {
    let command = if commit { "COMMIT" } else { "ROLLBACK" };
    match tokio::time::timeout(budget, client.batch_execute(command)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) if !error.is_closed() && error.as_db_error().is_some() => {
            let message = postgres_error(if commit { "提交事务失败" } else { "回滚事务失败" }, &error);
            match rollback(client).await {
                Ok(()) => Err(format!("[TX_MISSING] [TX_ROLLED_BACK] {message}；事务已回滚")),
                Err(cleanup) => Err(format!("[TX_MISSING] [TX_OUTCOME_UNKNOWN] {message}；{cleanup}；事务结果未知，请核对数据库")),
            }
        }
        result => {
            let cleanup = cancel_and_rollback(client).await;
            if !commit && cleanup.is_ok() { return Ok(()); }
            let reason = if result.is_err() { "请求超时".to_string() } else { "连接断开".to_string() };
            Err(format!("[TX_MISSING] [TX_OUTCOME_UNKNOWN] {}{reason}；事务结果未知，请核对数据库后再操作{}",
                if commit { "提交事务" } else { "回滚事务" }, cleanup.err().map(|error| format!("；{error}")).unwrap_or_default()))
        }
    }
}

fn strip_comments(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start();
        if let Some(comment) = sql.strip_prefix("--") {
            sql = comment.split_once(['\n', '\r']).map(|(_, rest)| rest).unwrap_or("");
        } else if let Some(comment) = sql.strip_prefix("/*") {
            // PostgreSQL block comments may nest. Scan bytes only for ASCII delimiters;
            // all slices are at these delimiters, so Unicode SQL remains intact.
            let bytes = comment.as_bytes();
            let mut depth = 1;
            let mut index = 0;
            while index + 1 < bytes.len() && depth > 0 {
                match &bytes[index..index + 2] {
                    b"/*" => {
                        depth += 1;
                        index += 2;
                    }
                    b"*/" => {
                        depth -= 1;
                        index += 2;
                    }
                    _ => index += 1,
                }
            }
            if depth > 0 {
                return "";
            }
            sql = &comment[index..];
        } else {
            return sql;
        }
    }
}
fn allowed(sql: &str) -> bool {
    // A keyword need not be followed by whitespace: SELECT(1) and
    // EXPLAIN(FORMAT JSON) are both valid PostgreSQL syntax.
    let sql = strip_comments(sql);
    let end = sql
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(sql.len());
    matches!(
        sql[..end].to_ascii_lowercase().as_str(),
        "select" | "with" | "explain" | "show" | "values"
    )
}

fn first_keyword(sql: &str) -> String {
    let sql = strip_comments(sql);
    let end = sql
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(sql.len());
    sql[..end].to_ascii_lowercase()
}

/// Locate top-level statements without splitting quoted strings, dollar-quoted
/// bodies, or nested comments. Validate the complete batch before sending it.
pub(crate) fn sql_statements(sql: &str) -> Vec<&str> {
    scan_sql_statements(sql).0
}

fn scan_sql_statements(sql: &str) -> (Vec<&str>, bool) {
    scan_with_words(sql, None)
}

/// Share the lexer with repair validation so nested comments and literals
/// can never change the apparent command or transaction boundaries.
pub(crate) fn preview_words(sql: &str) -> Vec<String> {
    let mut words = vec![];
    scan_with_words(sql, Some(&mut words));
    words
}

fn scan_with_words<'a>(sql: &'a str, mut words: Option<&mut Vec<String>>) -> (Vec<&'a str>, bool) {
    let bytes = sql.as_bytes();
    let mut index = 0;
    let mut has_content = false;
    let mut statements = Vec::new();
    let mut start = 0;
    let mut comments_closed = true;

    while index < bytes.len() {
        match bytes[index] {
            b' ' | b'\t' | b'\r' | b'\n' => index += 1,
            b'-' if bytes.get(index + 1) == Some(&b'-') => {
                index += 2;
                while index < bytes.len() && !matches!(bytes[index], b'\n' | b'\r') {
                    index += 1;
                }
            }
            b'/' if bytes.get(index + 1) == Some(&b'*') => {
                index += 2;
                let mut depth = 1usize;
                while index < bytes.len() && depth > 0 {
                    if bytes.get(index..index + 2) == Some(b"/*") {
                        depth += 1;
                        index += 2;
                    } else if bytes.get(index..index + 2) == Some(b"*/") {
                        depth -= 1;
                        index += 2;
                    } else {
                        index += 1;
                    }
                }
                comments_closed = depth == 0;
            }
            b';' => {
                if has_content {
                    statements.push(&sql[start..index]);
                    has_content = false;
                }
                index += 1;
                start = index;
            }
            b'\'' => {
                has_content = true;
                let escape_string = index > 0
                    && matches!(bytes[index - 1], b'e' | b'E')
                    && (index < 2 || !(is_identifier_byte(bytes[index - 2]) || bytes[index - 2] == b'$'));
                index = skip_quoted(bytes, index, b'\'', escape_string);
            }
            b'"' => {
                has_content = true;
                index = skip_quoted(bytes, index, b'"', false);
            }
            b'$' => {
                if let Some(delimiter_len) = dollar_quote_delimiter(bytes, index) {
                    has_content = true;
                    let delimiter = &bytes[index..index + delimiter_len];
                    index += delimiter_len;
                    if let Some(offset) = find_bytes(&bytes[index..], delimiter) {
                        index += offset + delimiter_len;
                    } else {
                        // Leave an unterminated dollar quote for PostgreSQL to
                        // report.  The remainder is still one statement.
                        index = bytes.len();
                    }
                } else {
                    has_content = true;
                    index += 1;
                }
            }
            b if is_identifier_byte(b) => {
                has_content = true;
                let begin = index;
                index += 1;
                while index < bytes.len() && (is_identifier_byte(bytes[index]) || bytes[index] == b'$') {
                    index += 1;
                }
                if let Some(words) = &mut words {
                    words.push(sql[begin..index].to_ascii_uppercase());
                }
            }
            _ => {
                has_content = true;
                index += 1;
            }
        }
    }

    if has_content {
        statements.push(&sql[start..]);
    }
    (statements, comments_closed)
}

fn is_identifier_byte(byte: u8) -> bool {
    // Treat UTF-8 bytes as identifier bytes as well.  PostgreSQL permits
    // non-ASCII characters in unquoted identifiers; considering them part of
    // the preceding token keeps a name such as `表$tag$` from being mistaken
    // for a dollar-quote opener.
    byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 0x80
}

fn dollar_quote_delimiter(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'$') {
        return None;
    }
    // A dollar quote must be separated from a preceding identifier.  Without
    // this check `table$tag$` (a valid unquoted identifier) could be mistaken
    // for the start of a function body and hide a second statement.
    if start > 0 && is_identifier_byte(bytes[start - 1]) {
        return None;
    }
    let mut index = start + 1;
    if bytes.get(index) == Some(&b'$') {
        return Some(2);
    }
    if !matches!(bytes.get(index), Some(byte) if byte.is_ascii_alphabetic() || *byte == b'_' || *byte >= 0x80) {
        return None;
    }
    index += 1;
    while let Some(byte) = bytes.get(index) {
        if !is_identifier_byte(*byte) {
            break;
        }
        index += 1;
    }
    (bytes.get(index) == Some(&b'$')).then_some(index - start + 1)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

// PostgreSQL retains E-string escapes across a newline separating two
// quoted parts. SQL line comments count as whitespace, block comments do not.
fn continued_string(bytes: &[u8], mut index: usize) -> Option<usize> {
    let mut newline = false;
    while index < bytes.len() {
        match bytes[index] {
            b' ' | b'\t' | 0x0b | 0x0c => index += 1,
            b'\r' | b'\n' => {
                newline = true;
                index += 1;
            }
            b'-' if bytes.get(index + 1) == Some(&b'-') => {
                index += 2;
                while index < bytes.len() && !matches!(bytes[index], b'\n' | b'\r') {
                    index += 1;
                }
            }
            b'\'' if newline => return Some(index + 1),
            _ => return None,
        }
    }
    None
}

fn skip_quoted(bytes: &[u8], start: usize, quote: u8, escape_string: bool) -> usize {
    let mut index = start + 1;
    while index < bytes.len() {
        if escape_string && bytes[index] == b'\\' {
            // The escaped byte cannot be a statement delimiter.  Skipping one
            // byte is enough because all SQL delimiters are ASCII.
            index = (index + 2).min(bytes.len());
        } else if bytes[index] == quote {
            if bytes.get(index + 1) == Some(&quote) {
                index += 2;
            } else if escape_string {
                match continued_string(bytes, index + 1) {
                    Some(after_quote) => index = after_quote,
                    None => return index + 1,
                }
            } else {
                return index + 1;
            }
        } else {
            index += 1;
        }
    }
    index
}

fn validate_write_batch(sql: &str) -> Result<Vec<&str>, String> {
    let statements = sql_statements(sql);
    if statements.is_empty() {
        return Err("SQL 不能为空或只有注释".into());
    }
    for (index, statement) in statements.iter().enumerate() {
        if !allowed_write(statement) {
            return Err(format!(
                "第 {} 条 SQL 含事务或会话控制。请单独执行 BEGIN、COMMIT 或 ROLLBACK，或使用事务按钮",
                index + 1
            ));
        }
    }
    Ok(statements)
}

fn postgres_bool_columns(statement: &tokio_postgres::Statement) -> Vec<bool> {
    statement
        .columns()
        .iter()
        .map(|column| *column.type_() == tokio_postgres::types::Type::BOOL)
        .collect()
}

fn postgres_cell_value(raw: Option<&str>, is_bool: bool) -> Value {
    match raw {
        None => Value::Null,
        Some("t") if is_bool => Value::Bool(true),
        Some("f") if is_bool => Value::Bool(false),
        Some(value) => Value::String(value.to_string()),
    }
}

fn can_describe_result_types(sql: &str) -> bool {
    matches!(
        first_keyword(sql).as_str(),
        "select" | "with" | "values" | "table" | "insert" | "update" | "delete"
    )
}

/// Transaction control remains owned by the application's transaction buttons.
fn allowed_write(sql: &str) -> bool {
    !matches!(
        first_keyword(sql).as_str(),
        "" | "begin"
            | "start"
            | "commit"
            | "rollback"
            | "end"
            | "prepare"
            | "deallocate"
            | "abort"
            | "savepoint"
            | "release"
    )
}

async fn query_edit_source(client: &Client, statement: &tokio_postgres::Statement, relation: Option<&[String]>) -> Option<QueryEditSource> {
    let parts = relation?;
    if !(1..=2).contains(&parts.len()) || parts.iter().any(|part| part.is_empty() || part.contains('\0')) {
        return None;
    }
    let qualified = parts.iter().map(|part| format!("\"{}\"", part.replace('"', "\"\""))).collect::<Vec<_>>().join(".");
    let oid = statement.columns().first()?.table_oid()?;
    let attributes = statement.columns().iter().map(|column| {
        if column.table_oid() != Some(oid) { return None; }
        column.column_id().filter(|&number| number > 0).map(Value::from)
    }).collect::<Option<Vec<_>>>()?;
    let row = client.query_opt(
        "SELECT n.nspname, c.relname FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.oid = $1 AND c.oid = pg_catalog.to_regclass($2)
           AND c.relpersistence <> 't'
           AND (c.relkind = 'p' OR (c.relkind = 'r' AND NOT EXISTS
                (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid)))",
        &[&oid, &qualified],
    ).await.ok()??;
    Some(QueryEditSource { object_id: oid.to_string(), schema: row.get(0), name: row.get(1), attributes })
}

#[cfg(test)]
pub async fn execute_read_only(
    client: &mut Client,
    sql: &str,
    cancelled: &Arc<AtomicBool>,
    query_id: &str,
    started: Instant,
) -> Result<QueryResponse, String> {
    execute_read_only_with_source(client, sql, cancelled, query_id, started, None).await.map_err(|error| error.message)
}

pub async fn execute_read_only_with_source(
    client: &mut Client,
    sql: &str,
    cancelled: &Arc<AtomicBool>,
    query_id: &str,
    started: Instant,
    relation: Option<&[String]>,
) -> Result<QueryResponse, Failure> {
    if !allowed(sql) {
        return Err("当前连接仅允许只读 SQL（SELECT / WITH / EXPLAIN / SHOW / VALUES）".into());
    }
    if cancelled.load(Ordering::Acquire) {
        return Err("查询已取消".into());
    }
    let deadline = tokio::time::Instant::from_std(started + QUERY_TIMEOUT);
    let mut limit_cancel_requested = false;
    // The same deadline covers transaction setup, parsing, waiting for the first
    // result and draining the complete stream. A per-request timeout does not
    // bound Stream::next(), which can otherwise wait forever after headers arrive.
    let result = tokio::time::timeout_at(deadline, async {
        client
            .batch_execute("BEGIN READ ONLY; SET LOCAL statement_timeout = '30000ms'")
            .await
            .map_err(|e| postgres_error("开启只读事务失败", &e))?;
        if cancelled.load(Ordering::Acquire) {
            return Err("查询已取消".into());
        }
        // Extended protocol Parse rejects multiple statements while preserving
        // semicolons inside strings and dollar quotes. Keep simple-query text
        // results to preserve numeric precision and support PostgreSQL SHOW.
        let statement = client
            .prepare(sql)
            .await
            .map_err(|e| Failure::statement("查询校验失败", &e, sql, cancelled))?;
        let bool_columns = postgres_bool_columns(&statement);
        let stream = client
            .simple_query_raw(sql)
            .await
            .map_err(|e| Failure::statement("查询失败", &e, sql, cancelled))?;
        futures_util::pin_mut!(stream);
        let mut columns = Vec::new();
        let mut rows = Vec::new();
        let mut bytes = 0usize;
        let mut truncated_reason = None;
        while let Some(message) = stream.next().await {
            if cancelled.load(Ordering::Acquire) {
                return Err("查询已取消".into());
            }
            let message = match message {
                Ok(message) => message,
                Err(error) => return Err(Failure::statement("读取查询结果失败", &error, sql, cancelled)),
            };
            match message {
                tokio_postgres::SimpleQueryMessage::RowDescription(description) => {
                    columns = description.iter().map(|c| c.name().to_string()).collect();
                }
                tokio_postgres::SimpleQueryMessage::Row(row) => {
                    // Once the cap is reached, discard subsequent rows without
                    // retaining them. Draining to ReadyForQuery keeps the client
                    // reusable and avoids racing an internal CancelRequest.
                    if limit_cancel_requested {
                        continue;
                    }
                    let row_bytes = (0..row.len())
                        .filter_map(|i| row.get(i))
                        .map(str::len)
                        .sum::<usize>();
                    let reason = if rows.len() >= MAX_RESULT_ROWS {
                        Some("row_limit")
                    } else if bytes + row_bytes > MAX_RESULT_BYTES {
                        Some("result_size")
                    } else {
                        None
                    };
                    if let Some(reason) = reason {
                        truncated_reason = Some(reason.to_string());
                        limit_cancel_requested = true;
                        continue;
                    }
                    bytes += row_bytes;
                    rows.push(
                        (0..row.len())
                            .map(|i| {
                                postgres_cell_value(
                                    row.get(i),
                                    bool_columns.get(i).copied().unwrap_or(false),
                                )
                            })
                            .collect(),
                    );
                }
                _ => {}
            }
        }
        let edit_source = if rows.is_empty() { None } else { query_edit_source(client, &statement, relation).await };
        Ok::<_, Failure>(QueryResponse {
            sqlite_types: None,
            sqlite_schema_changed: None,
            row_count: rows.len(),
            statement_count: 1,
            columns,
            rows,
            edit_source,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            truncated: truncated_reason.is_some(),
            truncated_reason,
            query_id: query_id.to_string(),
            transaction_script: None,
            statement_summaries: vec![],
        })
    })
    .await;

    // Always leave the connection reusable, including parse errors, cancellation,
    // server errors and stream timeouts. Cleanup has its own short, bounded grace.
    let result = match result {
        Ok(result) => result,
        Err(_) => {
            let _ = cancel_and_rollback(client).await;
            Err(timeout_error("查询").into())
        }
    };
    let _ = rollback(client).await;
    if cancelled.load(Ordering::Acquire) {
        Err("查询已取消".into())
    } else {
        result
    }
}

pub async fn execute_write(
    client: &Client,
    sql: &str,
    cancelled: &Arc<AtomicBool>,
    query_id: &str,
    started: Instant,
    transaction_already_open: bool,
) -> Result<QueryResponse, Failure> {
    execute_write_with_types(
        client,
        sql,
        cancelled,
        query_id,
        started,
        transaction_already_open,
        None,
    )
    .await
}

async fn execute_write_with_types(
    client: &Client,
    sql: &str,
    cancelled: &Arc<AtomicBool>,
    query_id: &str,
    started: Instant,
    transaction_already_open: bool,
    prepared_bool_columns: Option<Vec<bool>>,
) -> Result<QueryResponse, Failure> {
    if cancelled.load(Ordering::Acquire) {
        return Err("查询已取消".into());
    }
    let statements = validate_write_batch(sql)?;
    let statement_count = statements.len();
    // Send the complete script once. PostgreSQL executes a simple-query batch in
    // one implicit transaction (or the existing app transaction), so an error in
    // a later statement does not leave earlier ALTER/UPDATE statements committed.
    let deadline = tokio::time::Instant::from_std(started + QUERY_TIMEOUT);
    let result = tokio::time::timeout_at(deadline, async {
        // Send setup separately: prepending SET to a script would turn utility
        // statements such as CREATE DATABASE into an implicit transaction.
        // Reapply for every request in case a preceding user script changed it.
        let setup = format!("SET {}statement_timeout = '{}'", if transaction_already_open { "LOCAL " } else { "" }, QUERY_TIMEOUT.as_millis());
        client.batch_execute(&setup).await.map_err(|error| postgres_error("设置 PostgreSQL 查询超时失败", &error))?;
        if cancelled.load(Ordering::Acquire) { return Err("查询已取消".into()); }
        let bool_columns = match prepared_bool_columns {
            Some(columns) => columns,
            None if statement_count == 1 && can_describe_result_types(statements[0]) => {
                let prepared = client.prepare(statements[0]).await.map_err(|error| {
                    Failure::statement("第 1 条 SQL 执行失败", &error, statements[0], cancelled)
                        .in_script(sql, statements[0])
                })?;
                if cancelled.load(Ordering::Acquire) { return Err("查询已取消".into()); }
                postgres_bool_columns(&prepared)
            }
            None => Vec::new(),
        };
        let mut statement_started = Instant::now();
        let stream = client
            .simple_query_raw(sql)
            .await
            .map_err(|e| Failure::statement("写入执行失败", &e, sql, cancelled))?;
        futures_util::pin_mut!(stream);
        let mut columns = Vec::new();
        let mut rows: Vec<Vec<Value>> = Vec::new();
        let mut affected_rows = 0usize;
        let mut completed = 0usize;
        let mut statement_summaries = Vec::with_capacity(statement_count);
        let mut has_result_set = false;
        let mut bytes = 0usize;
        let mut truncated_reason = None;
        // After dispatch a Stop is only a request. The batch may have
        // committed already, or failed for another reason. Drain through
        // ReadyForQuery within the original deadline and keep the server's
        // actual result. Managed transactions check Stop before committing.
        while let Some(message) = stream.next().await {
            let message = message.map_err(|error| {
                Failure::statement(&format!("第 {} 条 SQL 执行失败", completed + 1), &error, sql, cancelled)
            })?;
            match message {
                tokio_postgres::SimpleQueryMessage::RowDescription(description) => {
                    // The workspace displays the last statement's result only.
                    columns = description.iter().map(|c| c.name().to_string()).collect();
                    rows.clear();
                    bytes = 0;
                    truncated_reason = None;
                    has_result_set = true;
                }
                tokio_postgres::SimpleQueryMessage::Row(row) => {
                    if truncated_reason.is_some() {
                        continue;
                    }
                    let row_bytes = (0..row.len())
                        .filter_map(|i| row.get(i))
                        .map(str::len)
                        .sum::<usize>();
                    if rows.len() >= MAX_RESULT_ROWS {
                        truncated_reason = Some("row_limit".to_string());
                        continue;
                    }
                    if bytes + row_bytes > MAX_RESULT_BYTES {
                        truncated_reason = Some("result_size".to_string());
                        continue;
                    }
                    bytes += row_bytes;
                    rows.push(
                        (0..row.len())
                            .map(|i| {
                                postgres_cell_value(
                                    row.get(i),
                                    bool_columns.get(i).copied().unwrap_or(false),
                                )
                            })
                            .collect(),
                    );
                }
                tokio_postgres::SimpleQueryMessage::CommandComplete(count) => {
                    let finished = Instant::now();
                    affected_rows = count as usize;
                    if let Some(statement) = statements.get(completed) {
                        statement_summaries.push(QueryStatementSummary {
                            sql: statement.trim().to_string(),
                            elapsed_ms: finished.duration_since(statement_started).as_secs_f64() * 1000.0,
                            row_count: Some(if has_result_set { rows.len() } else { affected_rows }),
                            has_result_set,
                            truncated: truncated_reason.is_some() && has_result_set,
                        });
                    }
                    statement_started = finished;
                    completed += 1;
                    if !has_result_set {
                        columns.clear();
                        rows.clear();
                        truncated_reason = None;
                    }
                    has_result_set = false;
                }
                _ => {}
            }
        }
        if statement_count > 1 && !rows.is_empty() && bool_columns.is_empty() && !transaction_already_open {
            if let Some(&last) = statements.last().filter(|stmt| can_describe_result_types(stmt)) {
                if let Ok(prepared) = client.prepare(last).await {
                    let described = postgres_bool_columns(&prepared);
                    if described.iter().any(|&is_bool| is_bool) {
                        for row in &mut rows {
                            for (index, cell) in row.iter_mut().enumerate() {
                                if described.get(index).copied().unwrap_or(false) {
                                    if let Some(raw) = cell.as_str() {
                                        *cell = postgres_cell_value(Some(raw), true);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if completed != statement_count {
            statement_summaries.clear();
        }
        Ok::<_, Failure>(QueryResponse {
            sqlite_types: None,
            sqlite_schema_changed: None,
            row_count: if columns.is_empty() {
                affected_rows
            } else {
                rows.len()
            },
            columns,
            rows,
            edit_source: None,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            truncated: truncated_reason.is_some(),
            truncated_reason,
            statement_count,
            transaction_script: None,
            statement_summaries,
            query_id: query_id.to_string(),
        })
    })
    .await;
    match result {
        Ok(Err(error)) if !transaction_already_open && error.message.starts_with("[PG_CONNECTION_LOST]") => {
            Err(format!("[PG_OUTCOME_UNKNOWN] {}；执行结果未知，请核对数据库，不要直接重试", error.message).into())
        }
        Ok(result) => result,
        Err(_) => {
            let cleanup = cancel_and_rollback(client).await;
            if transaction_already_open && cleanup.is_ok() {
                Err(format!("[TX_ROLLED_BACK] {}；事务已回滚", timeout_error("写入查询")).into())
            } else {
                let marker = if transaction_already_open { "[TX_MISSING] [TX_OUTCOME_UNKNOWN]" } else { "[PG_OUTCOME_UNKNOWN]" };
                Err(format!("{marker} {}；执行结果未知，请核对数据库，不要直接重试{}", timeout_error("写入查询"),
                    cleanup.err().map(|error| format!("；{error}")).unwrap_or_default()).into())
            }
        }
    }
}

pub(crate) async fn execute_transaction_script(
    client: &Client,
    sql: &str,
    active: &ActiveQuery,
    query_id: &str,
    started: Instant,
) -> Result<QueryResponse, transaction_script::ScriptError> {
    let (statements, comments_closed) = scan_sql_statements(sql);
    if !comments_closed { return Err("事务脚本的块注释未闭合，未执行任何语句".to_string().into()); }
    let (body, end) = transaction_script::body(&statements, false)?;
    for (index, statement) in body.iter().enumerate() {
        if !allowed_write(statement) {
            return Err(transaction_script::ScriptError::from("此语句含额外的事务或会话控制".to_string()).at(sql, &statements, index + 1, false));
        }
    }
    let deadline = tokio::time::Instant::from_std(started + QUERY_TIMEOUT);
    let mut current_statement = 0;
    let execution = tokio::time::timeout_at(deadline, async {
        let begin_started = Instant::now();
        client.batch_execute("BEGIN").await.map_err(|error| postgres_error("开启脚本事务失败", &error))?;
        let mut summaries = vec![QueryStatementSummary::transaction_control(statements[0], begin_started)];
        let mut result = transaction_script::empty_response(query_id);
        for (index, statement) in body.iter().enumerate() {
            current_statement = index + 1;
            if active.cancelled.load(Ordering::Acquire) { return Err("查询已取消".into()); }
            // Let PostgreSQL verify the statement boundary using the actual
            // session settings before sending anything via simple query.
            let prepared = client.prepare(statement).await
                .map_err(|error| Failure::statement("SQL 校验失败", &error, statement, &active.cancelled))?;
            let bool_columns = postgres_bool_columns(&prepared);
            result = execute_write_with_types(client, statement, &active.cancelled, query_id, started, true, Some(bool_columns))
                .await.map_err(|mut failure| {
                    if let Some(detail) = failure.message.strip_prefix("第 1 条 SQL ") {
                        failure.message = detail.to_owned();
                    }
                    failure
                })?;
            summaries.append(&mut result.statement_summaries);
        }
        result.statement_summaries = summaries;
        Ok::<_, Failure>(result)
    }).await;

    // Once finishing starts, Stop can no longer race the final COMMIT.
    let can_cancel = std::mem::replace(&mut *active.live.lock().await, false);
    let mut result = match execution {
        Ok(Ok(result)) if !active.cancelled.load(Ordering::Acquire) && tokio::time::Instant::now() < deadline => result,
        outcome => {
            // The live lock above waits for a user CancelRequest to finish.
            // Sending a second one can interrupt the following ROLLBACK.
            // A deadline or a failed CancelRequest may leave work in flight.
            let needs_cancel = can_cancel && (outcome.is_err() || active.cancelled.load(Ordering::Acquire));
            let cause = match outcome {
                Ok(Err(error)) => error.in_script(sql, statements[current_statement]),
                _ if active.cancelled.load(Ordering::Acquire) => "查询已取消".into(),
                _ => timeout_error("执行事务脚本").into(),
            };
            // Only native prefixes describe cleanup. Quoted data and
            // server diagnostics may contain the same text.
            let rollback = if cause.message.starts_with("[TX_ROLLED_BACK]") {
                Ok(())
            } else if cause.message.starts_with("[TX_MISSING] [TX_OUTCOME_UNKNOWN]") {
                Err((transaction_script::Rollback::Unconfirmed, "未能确认事务回滚".to_string()))
            } else if needs_cancel {
                cancel_and_rollback(client).await
                    .map_err(|detail| (transaction_script::Rollback::Unconfirmed, detail))
            } else {
                rollback(client).await
                    .map_err(|detail| (transaction_script::Rollback::Unconfirmed, detail))
            };
            let mut failure = transaction_script::ScriptError::from(cause.message)
                .at(sql, &statements, current_statement, false).with_rollback(rollback);
            failure.sql_offset = cause.sql_offset;
            return Err(failure);
        }
    };
    let end_started = Instant::now();
    if let Err(cause) = finish_transaction(client, end == transaction_script::End::Commit,
        deadline.saturating_duration_since(tokio::time::Instant::now())).await {
        let rollback = if cause.starts_with("[TX_MISSING] [TX_ROLLED_BACK]") { Ok(()) }
            else { Err((transaction_script::Rollback::Unconfirmed, "未能确认事务结果".to_string())) };
        return Err(transaction_script::ScriptError::from(cause)
            .at(sql, &statements, statements.len() - 1, false).with_rollback(rollback));
    }
    result.statement_summaries.push(QueryStatementSummary::transaction_control(statements[statements.len() - 1], end_started));
    result.statement_count = body.len();
    result.elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    result.transaction_script = Some(end);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_prefix_supports_postgres_comments_and_punctuation() {
        assert!(allowed("/*x*/ SELECT 1"));
        assert!(allowed("/* 中文 /* nested */ comment */SELECT(1)"));
        assert!(allowed("EXPLAIN(FORMAT JSON) SELECT 1"));
        assert!(allowed(
            "-- comment\nWITH/*x*/ q AS (SELECT 1) SELECT * FROM q"
        ));
        assert!(!allowed("--x\n UPDATE x SET y=1"));
        assert!(!allowed("/* unterminated SELECT 1"));
        assert!(!allowed("selected"));
    }

    #[test]
    fn write_mode_rejects_transaction_control_statements() {
        assert!(allowed_write("UPDATE app.orders SET status = 'PAID'"));
        assert!(allowed_write(
            "WITH x AS (DELETE FROM app.orders RETURNING *) SELECT * FROM x"
        ));
        assert!(!allowed_write("COMMIT"));
        assert!(!allowed_write("ROLLBACK"));
        for control in [
            "COMMIT",
            "ROLLBACK",
            "ABORT",
            "BEGIN",
            "START TRANSACTION",
            "SAVEPOINT s",
            "RELEASE s",
            "PREPARE TRANSACTION 's'",
        ] {
            let batch = format!("SELECT 1; /* leading /* nested */ comment */ {control};");
            assert!(validate_write_batch(&batch).is_err(), "{batch}");
        }
    }

    #[test]
    fn postgres_multiline_literals_keep_statement_boundaries() {
        for literal in [
            "$标签$内部;内容$标签$",
            "$👋$;SELECT$👋$",
            "E'prefix'\n'\\';suffix'",
            "e'prefix' -- comment ;\r\n'\\';suffix'",
            "E'one'\n'\\'two'\n'\\';three'",
        ] {
            let sql = format!("SELECT {literal} FROM foo$tag$; SELECT 2;");
            let statements = sql_statements(&sql);
            assert_eq!(statements.len(), 2, "{sql}");
            assert_eq!(statements[1], " SELECT 2");
            assert_eq!(preview_words(statements[0]).last().unwrap(), "FOO$TAG$");
        }
        assert_eq!(sql_statements("SELECT E'x' /*\n*/ '\\'; SELECT 2;").len(), 2);
        assert_eq!(sql_statements("SELECT value$$tag$ FROM t; SELECT 2;").len(), 2);
    }

    #[test]
    fn statement_scanner_allows_utility_ddl_and_quoted_semicolons() {
        for sql in [
            "CREATE SCHEMA shopify_test;",
            "ALTER TABLE shopify_test.orders ADD COLUMN note text;",
            "DROP TABLE shopify_test.orders;",
            "CREATE TABLE shopify_test.notes (body text DEFAULT 'a;b');",
            "CREATE TABLE shopify_test.notes (body text DEFAULT E'a\\\\;b');",
            "CREATE TABLE shopify_test.notes (\"column;name\" text);",
            "DO $$ BEGIN RAISE NOTICE 'a;b'; END $$;",
            "DO $body$ BEGIN PERFORM 1; END $body$; -- trailing comment;\n",
            "/* leading; /* nested; */ comment */ CREATE TABLE shopify_test.notes (id bigint);",
        ] {
            assert_eq!(sql_statements(sql).len(), 1, "{sql}");
            assert!(validate_write_batch(sql).is_ok(), "{sql}");
        }
    }

    #[test]
    fn statement_scanner_accepts_multiple_top_level_statements() {
        for sql in [
            "CREATE TABLE shopify_test.one (id bigint); CREATE TABLE shopify_test.two (id bigint);",
            "CREATE TABLE shopify_test.one (id bigint); -- comment\n DROP TABLE shopify_test.two;",
            "CREATE TABLE shopify_test.one (id bigint); /* comment; */ ALTER TABLE shopify_test.one ADD COLUMN note text;",
            "CREATE TABLE table$tag$ (id bigint); DROP TABLE shopify_test.two;",
            "CREATE TABLE 表$tag$ (id bigint); DROP TABLE shopify_test.two;",
        ] {
            assert!(sql_statements(sql).len() > 1, "{sql}");
            assert!(validate_write_batch(sql).is_ok(), "{sql}");
        }
        assert_eq!(sql_statements("/* only a comment; */").len(), 0);
        assert!(validate_write_batch("/* only a comment; */").is_err());
        assert_eq!(
            sql_statements(";; SELECT 1; -- trailing\n; SELECT 'x;y'; ;").len(),
            2
        );
        assert_eq!(validate_write_batch("ALTER TABLE upsell.upsell_cart_modules ADD COLUMN IF NOT EXISTS enable_celebration BOOLEAN NOT NULL DEFAULT FALSE; COMMENT ON COLUMN upsell.upsell_cart_modules.enable_celebration IS '阶梯奖励解锁特效开关；仅 TIERED_REWARDS 使用';").unwrap().len(), 2);
    }

    #[test]
    fn postgres_boolean_cells_decode_wire_flags_without_touching_text_columns() {
        assert_eq!(postgres_cell_value(Some("t"), true), Value::Bool(true));
        assert_eq!(postgres_cell_value(Some("f"), true), Value::Bool(false));
        assert_eq!(postgres_cell_value(None, true), Value::Null);
        assert_eq!(postgres_cell_value(Some("t"), false), Value::String("t".into()));
        assert_eq!(postgres_cell_value(Some("f"), false), Value::String("f".into()));
    }
}
