//! SQLite's prepare/tail parser determines each statement. Prepare only when
//! ready to execute: the preceding statement may have created this table.
use super::*;
use crate::{
    transaction_script::{self, End, StatementLocation},
    QueryStatementSummary,
};
use std::ffi::CString;

const MAX_STATEMENTS: usize = 20_000;
const PREVIEW_BYTES: usize = 256;

#[derive(Default, Clone)]
pub(super) struct Position {
    number: usize,
    start: usize,
    len: usize,
    since: Option<Instant>,
    elapsed: Option<Duration>,
}

impl Position {
    pub(super) fn stop_timer(&mut self) {
        if self.elapsed.is_none() {
            self.elapsed = self.since.map(|start| start.elapsed());
        }
    }

    pub(super) fn error(&self, source: &str, message: String) -> ScriptError {
        let mut error = ScriptError::from(message);
        if let Some(since) = self.since {
            let from = source[..self.start].encode_utf16().count();
            let to = from
                + source[self.start..self.start + self.len]
                    .trim_end()
                    .encode_utf16()
                    .count();
            error.statement = Some(StatementLocation {
                number: self.number,
                from,
                to,
            });
            error.elapsed_ms = Some(
                self.elapsed
                    .unwrap_or_else(|| since.elapsed())
                    .as_secs_f64()
                    * 1000.,
            );
        }
        error
    }
}

// SQLite -- comments extend through LF, and block comments do not nest.
fn trivia(mut sql: &str, separators: bool) -> &str {
    loop {
        sql = sql.trim_start_matches(|c: char| {
            c.is_ascii_whitespace() || c == '\u{feff}' || (separators && c == ';')
        });
        if sql.starts_with("--") {
            sql = sql.split_once('\n').map_or("", |(_, tail)| tail);
        } else if let Some(comment) = sql.strip_prefix("/*") {
            sql = comment.split_once("*/").map_or("", |(_, tail)| tail);
        } else {
            return sql;
        }
    }
}

// The native read-only check still applies to the prepared statement,
// including WITH clauses that resolve to INSERT/UPDATE/DELETE.
pub(super) fn is_select(sql: &str) -> bool {
    let sql = trivia(sql, true);
    let first = &sql[..sql.bytes().take_while(u8::is_ascii_alphabetic).count()];
    first.eq_ignore_ascii_case("select") || first.eq_ignore_ascii_case("with")
}

enum Boundary {
    Begin,
    Finish(End),
}

// Consume only strict wrappers. No user-provided transaction control SQL
// ever reaches SQLite, including an inner COMMIT or ROLLBACK TO.
fn boundary(sql: &str) -> Option<(Boundary, &str)> {
    let mut rest = sql;
    let mut word = || {
        let len = rest.bytes().take_while(u8::is_ascii_alphabetic).count();
        let token = &rest[..len];
        rest = trivia(&rest[len..], false);
        token
    };
    let kind = match word().to_ascii_uppercase().as_str() {
        "BEGIN" => Boundary::Begin,
        "COMMIT" | "END" => Boundary::Finish(End::Commit),
        "ROLLBACK" => Boundary::Finish(End::Rollback),
        _ => return None,
    };
    let mut next = word();
    if matches!(kind, Boundary::Begin) && next.eq_ignore_ascii_case("DEFERRED") {
        next = word();
    }
    if !next.is_empty() && !next.eq_ignore_ascii_case("TRANSACTION") {
        return None;
    }
    let n = sql.len() - rest.len();
    if rest.is_empty() {
        Some((kind, sql))
    } else if rest.starts_with(';') {
        Some((kind, &sql[..n + 1]))
    } else {
        None
    }
}

// Failed prepares do not expose a tail. Use SQLite's own completeness test
// solely to locate the failing statement, never to execute or authorize it.
fn failed_text<'a>(sql: &'a str, job: &Job, session: &Session) -> &'a str {
    for (offset, _) in sql.match_indices(';') {
        if job.check(session).is_err() {
            break;
        }
        let candidate = &sql[..=offset];
        let Ok(c_sql) = CString::new(candidate) else {
            break;
        };
        // SAFETY: c_sql is NUL-terminated and lives through this synchronous call.
        if unsafe { rusqlite::ffi::sqlite3_complete(c_sql.as_ptr()) } == 1 {
            return candidate;
        }
    }
    sql
}

fn preview(text: &str) -> String {
    let text = text.trim_end();
    if text.len() <= PREVIEW_BYTES {
        return text.to_owned();
    }
    let end = text.floor_char_boundary(PREVIEW_BYTES - '…'.len_utf8());
    format!("{}…", &text[..end])
}

pub(super) enum Mode<'a> {
    Repair {
        read_only: bool,
        guard: &'a mut repair::Guard,
    },
    Normal {
        read_only: bool,
        manual: bool,
    },
    ImportPreview,
}

pub(super) fn run(
    db: &Connection,
    request: &QueryRequest,
    job: &Job,
    session: &Session,
    mut mode: Mode<'_>,
    position: &mut Position,
) -> Result<(QueryResponse, u64)> {
    let read_only = matches!(
        mode,
        Mode::Repair {
            read_only: true,
            ..
        } | Mode::Normal {
            read_only: true,
            ..
        }
    );
    let allow_wrapper = matches!(
        mode,
        Mode::Repair {
            read_only: false,
            ..
        } | Mode::Normal {
            read_only: false,
            manual: false
        }
    );
    let mut pending = trivia(&request.sql, true);
    let mut summaries = Vec::new();
    let mut response = transaction_script::empty_response(&job.id);
    let mut wrapper = false;
    let mut changes = 0_u64;
    let mut ignored = None;
    let mut count = 0;
    while !pending.is_empty() {
        let started = Instant::now();
        *position = Position {
            number: summaries.len() + 1,
            start: request.sql.len() - pending.len(),
            len: pending.len(),
            since: Some(started),
            elapsed: None,
        };
        if position.number > MAX_STATEMENTS {
            position.len = failed_text(pending, job, session).len();
            return Err(format!(
                "SQLite 每批最多执行 {MAX_STATEMENTS} 条 SQL，请拆分后执行"
            ));
        }
        job.check(session)?;
        if let Some((control, text)) = boundary(pending) {
            position.len = text.len();
            let tail = trivia(&pending[text.len()..], true);
            match control {
                Boundary::Begin if position.number == 1 && allow_wrapper => wrapper = true,
                Boundary::Finish(end) if wrapper && tail.is_empty() => {
                    response.transaction_script = Some(end)
                }
                _ => {
                    return Err(
                        "事务控制只能用于独立可写脚本的最外层，请先结束手动事务并检查脚本边界"
                            .into(),
                    )
                }
            }
            summaries.push(QueryStatementSummary::transaction_control(
                &preview(text),
                started,
            ));
            pending = tail;
            continue;
        }
        if request.transaction_script && !wrapper {
            position.len = failed_text(pending, job, session).len();
            return Err("SQLite 事务脚本必须以 BEGIN 或 BEGIN TRANSACTION 开始".into());
        }

        let mut parser = Batch::new(db, pending);
        let mut stmt = match parser.next() {
            Ok(Some(stmt)) => stmt,
            Ok(None) => break,
            Err(e) => {
                position.len = failed_text(pending, job, session).len();
                // SQLInputError includes the entire unprocessed script. Only
                // report SQLite's diagnostic and the selected editor range.
                return Err(match e {
                    rusqlite::Error::SqlInputError { msg, .. } => format!("SQLite：{msg}"),
                    other => error(other),
                });
            }
        };
        // With no bindings expanded_sql is the exact native prepared prefix.
        // Never advance by a rewritten or substituted string.
        if stmt.parameter_count() != 0 {
            position.len = failed_text(pending, job, session).len();
            return Err("SQLite 脚本不支持未绑定的 SQL 参数".into());
        }
        let text = stmt
            .expanded_sql()
            .filter(|text| !text.is_empty() && pending.starts_with(text))
            .ok_or("无法确定 SQLite 语句边界，已停止执行")?;
        position.len = text.len();
        if matches!(mode, Mode::ImportPreview)
            && (stmt.column_count() != 0
                || !text[..text.bytes().take_while(u8::is_ascii_alphabetic).count()]
                    .eq_ignore_ascii_case("insert"))
        {
            return Err("试导入只允许向目标表执行不带 RETURNING 的 INSERT".into());
        }
        let repaired = match &mut mode {
            Mode::Repair { guard, .. } => guard.check(position.start, &text, stmt.readonly())?,
            _ => false,
        };
        let (result, affected) = collect_statement(db, &mut stmt, request, job, read_only)?;
        if let Mode::Repair { guard, .. } = &mut mode {
            if repaired {
                guard.capture(position.number, &result, affected, &stmt);
            }
        }
        changes = changes.checked_add(affected).ok_or("SQLite 写入行数溢出")?;
        if affected == 0
            && ignored.is_none()
            && text
                .get(..6)
                .is_some_and(|head| head.eq_ignore_ascii_case("INSERT"))
        {
            let mut skipped = position.clone();
            skipped.stop_timer();
            ignored = Some(skipped);
        }
        summaries.push(QueryStatementSummary {
            sql: preview(&text),
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.,
            row_count: Some(result.row_count),
            has_result_set: !result.columns.is_empty(),
            truncated: result.truncated,
        });
        response = result;
        count += 1;
        pending = trivia(&pending[text.len()..], true);
    }
    if summaries.is_empty() {
        return Err("SQL 不能为空".into());
    }
    if wrapper && response.transaction_script.is_none() {
        return Err("SQLite 事务脚本缺少末尾的 COMMIT、END 或 ROLLBACK".into());
    }
    if let Some(expected) = request.expected_sqlite_changes {
        if changes != expected {
            if let Some(first) = ignored {
                *position = first;
            }
            return Err(format!(
                "预期写入 {expected} 行，实际影响 {changes} 行，请检查约束和触发器"
            ));
        }
    }
    response.statement_count = count;
    response.statement_summaries = summaries;
    Ok((response, changes))
}
