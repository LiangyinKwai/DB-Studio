//! PostgreSQL returns a one-based character index into the exact SQL sent.
//! CodeMirror uses UTF-16 offsets into the entire execution request, including
//! any leading comments and statements before the failed one.
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_postgres::error::{ErrorPosition, SqlState};

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Failure {
    pub message: String,
    pub sql_offset: Option<usize>,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self {
            message,
            sql_offset: None,
        }
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

impl Failure {
    pub(crate) fn original_offset(error: &tokio_postgres::Error, sql: &str) -> Option<usize> {
        offset(sql, error.as_db_error()?.position()?)
    }

    pub(super) fn statement(
        context: &str,
        error: &tokio_postgres::Error,
        sql: &str,
        cancelled: &AtomicBool,
    ) -> Self {
        // SQLSTATE 57014 also covers statement_timeout and requests from
        // another connection. Only our own cancel flag implies user intent.
        let message = match error.as_db_error() {
            Some(db)
                if db.code() == &SqlState::QUERY_CANCELED && !cancelled.load(Ordering::Acquire) =>
            {
                format!("{context}（57014）：服务器中止语句 · {}", db.message())
            }
            _ => crate::postgres_error(context, error),
        };
        Self {
            message,
            sql_offset: Self::original_offset(error, sql),
        }
    }

    // Both the script splitter and validate_write_batch return subslices of sql.
    pub(super) fn in_script(mut self, sql: &str, statement: &str) -> Self {
        self.sql_offset = self.sql_offset.and_then(|offset| {
            let start = (statement.as_ptr() as usize).checked_sub(sql.as_ptr() as usize)?;
            Some(sql.get(..start)?.encode_utf16().count() + offset)
        });
        self
    }
}

fn offset(sql: &str, position: &ErrorPosition) -> Option<usize> {
    // Internal points into a server-generated query such as a function body.
    let ErrorPosition::Original(index) = *position else {
        return None;
    };
    let mut chars = sql.chars();
    let mut units = 0;
    for _ in 0..index.checked_sub(1)? {
        units += chars.next()?.len_utf16();
    }
    Some(units)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_utf16_offsets_in_the_original_execution_range() {
        let script = "BEGIN; -- 🌱\n  SELECT '猫🧪', naem;\nCOMMIT;";
        let statement = &script[script.find("SELECT").unwrap()..script.rfind(';').unwrap()];
        let local = |p| offset(statement, &ErrorPosition::Original(p));
        assert_eq!(local(1), Some(0));
        assert_eq!(local(14), Some(14));
        let failure = Failure {
            message: String::new(),
            sql_offset: local(14),
        }
        .in_script(script, statement);
        assert_eq!(
            failure.sql_offset,
            Some(script.split_once("naem").unwrap().0.encode_utf16().count())
        );
        let end = statement.chars().count() as u32 + 1;
        assert_eq!(local(end), Some(statement.encode_utf16().count()));
        assert_eq!(local(end + 1), None);
        assert_eq!(local(0), None);
        assert_eq!(
            offset(
                statement,
                &ErrorPosition::Internal {
                    position: 1,
                    query: "SELECT 1".into()
                }
            ),
            None
        );
    }
}
