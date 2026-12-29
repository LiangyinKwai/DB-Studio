//! Reproduce database-wide collation defaults and reject drift. Using JSON
//! for the catalog avoids referencing columns absent in older major versions.
use super::{error, Result};
use tokio_postgres::Client;

#[derive(PartialEq, Eq)]
pub(super) struct Locale {
    pub collate: String,
    pub ctype: String,
    pub provider: &'static str,
    pub name: Option<String>,
    pub version: Option<String>,
    rules: Option<String>,
}

impl Locale {
    pub async fn read(client: &Client, major: u32) -> Result<Self> {
        let actual = if major >= 15 {
            "pg_database_collation_actual_version(d.oid)"
        } else {
            "NULL::text"
        };
        let sql = format!(
            "SELECT d.datcollate::text,d.datctype::text,
                coalesce(to_jsonb(d)->>'datlocprovider','c'),
                coalesce(to_jsonb(d)->>'datlocale',to_jsonb(d)->>'daticulocale'),
                to_jsonb(d)->>'daticurules',to_jsonb(d)->>'datcollversion',{actual}
             FROM pg_database d WHERE datname=current_database()"
        );
        let row = client.query_one(&sql, &[]).await.map_err(error)?;
        let provider = match row.get::<_, &str>(2) {
            "i" if major >= 15 => "icu",
            "b" if major >= 17 => "builtin",
            "c" => "libc",
            _ => return Err("当前数据库的排序提供程序不支持隔离预演".into()),
        };
        let name: Option<String> = row.get(3);
        let rules: Option<String> = row.get(4);
        let stored: Option<String> = row.get(5);
        let version: Option<String> = row.get(6);
        if stored.is_some() && version != stored {
            return Err("数据库记录的排序版本与当前系统不一致，请核对排序规则和索引".into());
        }
        if provider != "libc" && name.as_deref().is_none_or(str::is_empty)
            || rules.as_ref().is_some_and(|s| s.len() > 64 * 1024)
        {
            return Err("无法完整还原数据库的区域或自定义排序规则".into());
        }
        Ok(Self {
            provider,
            name,
            rules,
            version,
            collate: row.get(0),
            ctype: row.get(1),
        })
    }

    pub fn options(&self) -> String {
        let literal = |s: &str| format!("'{}'", s.replace('\'', "''"));
        let mut result = format!(
            "LC_COLLATE {} LC_CTYPE {}",
            literal(&self.collate),
            literal(&self.ctype)
        );
        if self.provider == "libc" {
            return result;
        }
        let provider = self.provider;
        result.push_str(&format!(
            " LOCALE_PROVIDER {provider} {provider}_LOCALE {}",
            literal(self.name.as_deref().unwrap_or_default())
        ));
        if let Some(rules) = &self.rules {
            result.push_str(&format!(" ICU_RULES {}", literal(rules)));
        }
        result
    }
}
