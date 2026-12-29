//! Both isolated engines accept only one edit at the exact UTF-16 range
//! reported by the failing engine. Verify the rest of the script too.
use super::{Patch, Result};
use crate::{
    mysql_sql, query,
    transaction_script::{self, End, ScriptError},
};

pub(crate) struct Program {
    pub statements: Vec<String>,
    pub target: usize,
    pub draft_start: usize,
    pub offset: usize,
    pub rollback: bool,
    pub read_only: bool,
    pub writes: bool,
}

pub(crate) fn compile(
    sql: &str,
    patch: &Patch,
    mysql_mode: Option<&str>,
    kind: impl Fn(&str, bool) -> Result<&'static str>,
) -> Result<Program> {
    let sql_mode = mysql_mode.unwrap_or("on");
    if patch.sql_mode != sql_mode {
        return Err("SQL 模式已变化，请重新执行原语句获取诊断".into());
    }
    if sql.len() > 1024 * 1024
        || patch.sql.len() > 256 * 1024
        || patch.sql.trim().is_empty()
        || patch.from >= patch.to
        || sql.contains('\0')
        || patch.sql.contains('\0')
        || patch.number == 0
    {
        return Err("修复范围无效，或脚本超过 1 MiB、草稿超过 256 KiB".into());
    }
    let mode = sql_mode.split(',').any(|s| s == "NO_BACKSLASH_ESCAPES");
    let mysql = mysql_mode.is_some();
    let split = |text| {
        if mysql {
            mysql_sql::preview_statements(text, mode)
        } else {
            Ok(query::sql_statements(text))
        }
    };
    let bounds = "修复只能替换一条完整 SQL，请重新执行原语句";
    let (original, begin, end, statements, offset, rollback) = if patch.transaction_script {
        if patch.read_only {
            return Err(bounds.into());
        }
        let (parts, exit) = if mysql {
            mysql_sql::transaction_statements(sql, mode).map_err(|e| e.message)?
        } else {
            let parts = query::sql_statements(sql);
            let (_, exit) = transaction_script::body(&parts, false)?;
            (parts, exit)
        };
        if parts.len() > 102 || patch.number < 2 || patch.number >= parts.len() {
            return Err("请选择完整事务中的一条语句，事务正文最多 100 条".into());
        }
        let pos = ScriptError::from(String::new())
            .at(sql, &parts, patch.number - 1, mysql)
            .statement
            .ok_or(bounds)?;
        if patch.from != pos.from || patch.to != pos.to {
            return Err(bounds.into());
        }
        let old = parts[patch.number - 1];
        let body = &parts[1..parts.len() - 1];
        (
            old,
            pos.from,
            pos.to,
            body.to_vec(),
            1,
            exit == End::Rollback,
        )
    } else {
        if patch.number != 1 || patch.from != 0 || patch.to != sql.encode_utf16().count() {
            return Err(bounds.into());
        }
        let parts = split(sql)?;
        if parts.len() != 1 {
            return Err("非事务批次可能已有语句提交，不能重复预演".into());
        }
        (sql, 0, patch.to, parts, 0, false)
    };
    let position = patch.number - 1 - offset;
    let to_byte = |target| {
        let mut n = 0;
        for (i, ch) in sql.char_indices() {
            if n == target {
                return Ok(i);
            }
            n += ch.len_utf16();
        }
        if n == target {
            Ok(sql.len())
        } else {
            Err(bounds)
        }
    };
    let range = &sql[to_byte(begin)?..to_byte(end)?];
    if range == patch.sql || range.ends_with(';') != patch.sql.ends_with(';') {
        return Err(bounds.into());
    }
    let replacement = split(&patch.sql)?;
    if replacement.len() != 1 || kind(original, true)? != kind(replacement[0], false)? {
        return Err(bounds.into());
    }
    let mut body = Vec::new();
    let mut writes = false;
    for (i, old) in statements.into_iter().enumerate() {
        let candidate = if i == position { replacement[0] } else { old };
        let verb = kind(candidate, false)?;
        writes |= verb != "query";
        if patch.read_only && writes {
            return Err("只读模式下不能预演写入".into());
        }
        body.push(candidate.to_owned());
    }
    // The splitter returns a slice of the draft. Empty statements before
    // the replacement can put its start after comments or a semicolon.
    let start = replacement[0].as_ptr() as usize - patch.sql.as_ptr() as usize;
    Ok(Program {
        statements: body,
        draft_start: patch.sql[..start].encode_utf16().count(),
        target: position,
        offset,
        rollback,
        read_only: patch.read_only,
        writes,
    })
}
