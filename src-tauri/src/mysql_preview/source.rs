//! The real connection is used only for metadata and a bounded, consistent
//! read. Candidate SQL and copied DDL are never sent to the source here.
use super::{docker::Instance, Job, Result};
use mysql_async::{prelude::Queryable, Conn, Pool, Row, Value};
use serde_json::{json, Value as Json};
use std::collections::BTreeSet;

pub(super) const MAX_TABLES: usize = 12;
pub(super) const MAX_ROWS: usize = 20_000;
pub(super) const MAX_BYTES: usize = 32 * 1024 * 1024;

pub(super) fn db_error(e: mysql_async::Error) -> String {
    match e {
        mysql_async::Error::Server(e) => format!(
            "{} · {}",
            e.code,
            e.message.chars().take(480).collect::<String>()
        ),
        _ => "数据库连接或传输中断，请检查连接后重试".into(),
    }
}

pub(super) fn quote(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}
pub(super) fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && !name.chars().any(char::is_control) && name.chars().count() <= 64
}
pub(super) fn valid_database(name: &str) -> bool {
    valid_name(name)
        && !matches!(
            name.to_ascii_lowercase().as_str(),
            "mysql" | "sys" | "information_schema" | "performance_schema"
        )
}
fn setting(name: &str) -> Result<&str> {
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err("字符集或排序规则无法在副本还原".into());
    }
    Ok(name)
}
fn string(row: &Row, i: usize) -> Result<String> {
    if let Some(Value::Int(n)) = row.as_ref(i) {
        return Ok(n.to_string());
    }
    if let Some(Value::UInt(n)) = row.as_ref(i) {
        return Ok(n.to_string());
    }
    row.get_opt::<String, _>(i)
        .and_then(std::result::Result::ok)
        .ok_or_else(|| "无法读取完整的表或会话信息".into())
}

// The image repository is fixed here. No renderer value can select a Docker
// image, and previews never download or build an image.
pub(super) fn image_name(version: &str) -> Result<String> {
    let maria = version.to_ascii_lowercase().contains("mariadb");
    let release = if maria {
        version.strip_prefix("5.5.5-").unwrap_or(version)
    } else {
        version
    };
    let mut parts = release.split('.');
    let major = parts.next().and_then(|s| s.parse::<u8>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u8>().ok());
    match (maria, major, minor) {
        (true, 10..=12, Some(n)) => Ok(format!("mariadb:{major}.{n}")),
        (false, 8..=9, Some(n)) => Ok(format!("mysql:{major}.{n}")),
        _ => Err("本阶段支持 MySQL 8/9、MariaDB 10/11/12，同主次版本的本地镜像".into()),
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Environment {
    pub version: String,
    pub image: String,
    pub mode: String,
    pub lower: u8,
    account: String,
    server: String,
    charset: String,
    collation: String,
    client_collation: String,
    offset: String,
    auto_increment: String,
    auto_offset: String,
}

impl Environment {
    pub fn maria(&self) -> bool {
        self.image.starts_with("mariadb:")
    }
    async fn read(conn: &mut Conn, database: &str) -> Result<Self> {
        let row: Row = conn.query_first(
            "SELECT VERSION(),DATABASE(),@@SESSION.sql_mode,@@lower_case_table_names,
             DEFAULT_CHARACTER_SET_NAME,DEFAULT_COLLATION_NAME,@@collation_connection,
             TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW()),@@auto_increment_increment,@@auto_increment_offset,
             @@foreign_key_checks,@@unique_checks,CURRENT_USER(),CONCAT(@@hostname, '/', @@server_id)
             FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=DATABASE()"
        ).await.map_err(db_error)?.ok_or("请先选择要预演的数据库")?;
        if string(&row, 1)? != database {
            return Err("实际连接的数据库与待预演目标不一致".into());
        }
        let lower: u8 = string(&row, 3)?.parse().map_err(|_| "无法核对大小写规则")?;
        if lower > 1 {
            return Err("源库表名大小写规则与 Linux 副本不兼容".into());
        }
        if string(&row, 10)? != "1" || string(&row, 11)? != "1" {
            return Err("请先启用源库的外键和唯一性检查".into());
        }
        let offset: i32 = string(&row, 7)?.parse().map_err(|_| "无法核对时区")?;
        let version = string(&row, 0)?;
        let image = image_name(&version)?;
        let mode = string(&row, 2)?;
        if mode.split(',').any(|s| {
            matches!(
                s,
                "NO_TABLE_OPTIONS" | "NO_FIELD_OPTIONS" | "NO_KEY_OPTIONS" | "ORACLE" | "MSSQL"
            )
        }) {
            return Err("当前 SQL 模式无法完整还原表定义".into());
        }
        Ok(Self {
            image,
            version,
            mode,
            lower,
            account: string(&row, 12)?,
            server: string(&row, 13)?,
            charset: string(&row, 4)?,
            collation: string(&row, 5)?,
            client_collation: string(&row, 6)?,
            offset: format!(
                "{}{:02}:{:02}",
                if offset < 0 { "-" } else { "+" },
                offset.abs() / 60,
                offset.abs() % 60
            ),
            auto_increment: string(&row, 8)?,
            auto_offset: string(&row, 9)?,
        })
    }
    async fn configure(&self, conn: &mut Conn, seed: bool) -> Result<()> {
        let mut mode = self.mode.clone();
        if seed && !mode.split(',').any(|s| s == "NO_AUTO_VALUE_ON_ZERO") {
            if !mode.is_empty() {
                mode.push(',')
            }
            mode.push_str("NO_AUTO_VALUE_ON_ZERO");
        }
        conn.exec_drop("SET SESSION sql_mode=?,time_zone=?,collation_connection=?,auto_increment_increment=?,auto_increment_offset=?",
            (mode,&self.offset,&self.client_collation, self.auto_increment.parse::<u32>().map_err(|_|"增量无效")?, self.auto_offset.parse::<u32>().map_err(|_|"自增起点无效")?))
            .await.map_err(db_error)
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Table {
    pub name: String,
    pub columns: Vec<String>,
    select: Vec<String>,
    ddl: String,
}
impl Table {
    async fn read(conn: &mut Conn, db: &str, name: &str) -> Result<(Self, u64)> {
        let row: Option<Row> = conn.exec_first("SELECT TABLE_NAME,TABLE_TYPE,ENGINE,COALESCE(TABLE_ROWS,0),
            EXISTS(SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=? AND EVENT_OBJECT_TABLE=?)
            FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",(db,name,db,name)).await.map_err(db_error)?;
        let row = row.ok_or_else(|| format!("表 {name} 不存在或无权读取"))?;
        if string(&row, 0)? != name {
            return Err(format!("请核对 {name} 的大小写"));
        }
        if string(&row, 1)? != "BASE TABLE" || !string(&row, 2)?.eq_ignore_ascii_case("InnoDB") {
            return Err(format!(
                "{name} 不是 InnoDB 基表，暂不支持预演视图或其他引擎"
            ));
        }
        if string(&row, 4)? != "0" {
            return Err(format!("{name} 包含触发器，无法保证隔离预演与正式写入一致"));
        }
        let estimate = string(&row, 3)?.parse().unwrap_or(0);
        let target = format!("{}.{}", quote(db), quote(name));
        let ddl: Row = conn
            .query_first(format!("SHOW CREATE TABLE {target}"))
            .await
            .map_err(db_error)?
            .ok_or("无法读取建表语句")?;
        let ddl = string(&ddl, 1)?;
        let upper = ddl.to_ascii_uppercase();
        if ddl.len() > 512 * 1024
            || !upper.starts_with("CREATE TABLE ")
            || !upper.contains("ENGINE=INNODB")
            || [
                "DATA DIRECTORY",
                "INDEX DIRECTORY",
                "TABLESPACE ",
                "WITH SYSTEM VERSIONING",
                "ENGINE_ATTRIBUTE",
                "CONNECTION=",
            ]
            .iter()
            .any(|k| upper.contains(k))
        {
            return Err(format!("{name} 包含副本不支持的表选项或定义过大"));
        }
        let fields: Vec<(String, String, Option<String>)> = conn
            .exec(
                "SELECT COLUMN_NAME,DATA_TYPE,GENERATION_EXPRESSION FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION",
                (db, name),
            )
            .await
            .map_err(db_error)?;
        if fields.is_empty() || fields.len() > 512 {
            return Err(format!("{name} 字段数应在 1 至 512 之间"));
        }
        let mut columns = Vec::new();
        let mut select = Vec::new();
        for (column, kind, expr) in fields {
            if expr.is_some_and(|s| !s.is_empty()) {
                continue;
            }
            if !valid_name(&column) {
                return Err(format!("{name} 含不支持的字段名"));
            }
            let q = quote(&column);
            let expr = match kind.to_ascii_lowercase().as_str() {
                "geometry" | "point" | "linestring" | "polygon" | "multipoint"
                | "multilinestring" | "multipolygon" | "geometrycollection" | "vector" => {
                    return Err(format!("{name} 含空间或向量字段，无法无损还原"))
                }
                "bit" => format!("CAST({q} AS UNSIGNED)"),
                _ => q,
            };
            columns.push(column);
            select.push(expr);
        }
        if columns.is_empty() {
            return Err(format!("{name} 缺少可复制字段"));
        }
        Ok((
            Self {
                name: name.to_owned(),
                columns,
                select,
                ddl,
            },
            estimate,
        ))
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Schema {
    pub database: String,
    pub env: Environment,
    pub tables: Vec<Table>,
    pub write_block: Option<&'static str>,
}
pub(super) struct Plan {
    pub schema: Schema,
    pub roots: Vec<String>,
    pub digest: String,
    estimates: Vec<u64>,
}

type Relation = (String, String, String, String);

fn dependencies(
    database: &str,
    roots: &[String],
    relations: &[Relation],
) -> Result<BTreeSet<String>> {
    let mut selected: BTreeSet<_> = roots.iter().cloned().collect();
    if selected.len() != roots.len() || roots.iter().any(|name| !valid_name(name)) {
        return Err("表名无效或选择重复".into());
    }
    loop {
        let count = selected.len();
        if count > MAX_TABLES {
            return Err(format!("外键关联范围超过 {MAX_TABLES} 张表，请缩小范围"));
        }
        for (a, left, b, right) in relations {
            if (a == database && selected.contains(left))
                || (b == database && selected.contains(right))
            {
                if a != database || b != database || !valid_name(left) || !valid_name(right) {
                    return Err("涉及跨库外键，无法创建完整的隔离副本".into());
                }
                selected.insert(left.clone());
                selected.insert(right.clone());
            }
        }
        if count == selected.len() {
            return Ok(selected);
        }
    }
}

// On MySQL an empty information_schema.TRIGGERS is inconclusive without
// TRIGGER visibility. Accept only explicit, unambiguous grants to this
// account. Unknown role/wildcard combinations may still rehearse SELECTs.
// MariaDB exposes trigger existence even when the definition is redacted.
fn sees_triggers(grants: &[String], db: &str, name: &str) -> bool {
    if grants.iter().any(|g| g.starts_with("REVOKE ")) {
        return false;
    }
    let escaped = db.replace('_', "\\_").replace('%', "\\%");
    let scopes = [
        "*.* TO ".to_string(),
        format!("{}.* TO ", quote(db)),
        format!("{}.* TO ", quote(&escaped)),
        format!("{}.{} TO ", quote(db), quote(name)),
    ];
    grants.iter().any(|grant| {
        let Some((rights, target)) = grant
            .strip_prefix("GRANT ")
            .and_then(|s| s.split_once(" ON "))
        else {
            return false;
        };
        rights
            .bytes()
            .all(|b| b.is_ascii_uppercase() || matches!(b, b' ' | b',' | b'_'))
            && (rights == "ALL PRIVILEGES" || rights.split(", ").any(|r| r == "TRIGGER"))
            && scopes.iter().any(|scope| target.starts_with(scope))
    })
}

impl Schema {
    async fn read(conn: &mut Conn, database: &str, roots: &[String]) -> Result<(Self, Vec<u64>)> {
        if !valid_database(database) || roots.len() > MAX_TABLES {
            return Err("请选择业务数据库和至多 12 张表".into());
        }
        let env = Environment::read(conn, database).await?;
        let links: Vec<Relation> = if roots.is_empty() {
            Vec::new()
        } else {
            conn.exec(
            "SELECT DISTINCT TABLE_SCHEMA,TABLE_NAME,REFERENCED_TABLE_SCHEMA,REFERENCED_TABLE_NAME
            FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_NAME IS NOT NULL
            AND (TABLE_SCHEMA=? OR REFERENCED_TABLE_SCHEMA=?) LIMIT 8193",(database,database)).await.map_err(db_error)?
        };
        if links.len() > 8192 {
            return Err("当前库外键关系过多，无法完整核对".into());
        }
        let names = dependencies(database, roots, &links)?;
        let write_block = if !env.maria() && !names.is_empty() {
            let grants: Vec<String> = conn.query("SHOW GRANTS").await.map_err(db_error)?;
            names.iter().any(|name| !sees_triggers(&grants, database, name))
                .then_some("当前账号无法确认全部触发器信息，仅支持查询预演。请联系管理员核对所选表的 TRIGGER 权限")
        } else {
            None
        };
        let mut tables = Vec::new();
        let mut estimates = Vec::new();
        for name in names {
            let (table, rows) = Table::read(conn, database, &name).await?;
            estimates.push(rows);
            tables.push(table);
        }
        Ok((
            Self {
                database: database.into(),
                env,
                tables,
                write_block,
            },
            estimates,
        ))
    }
}

impl Plan {
    pub async fn inspect(pool: &Pool, database: &str, roots: Vec<String>) -> Result<Self> {
        let mut conn = pool.get_conn().await.map_err(db_error)?;
        let (schema, estimates) = Schema::read(&mut conn, database, &roots).await?;
        drop(conn);
        let digest =
            super::docker::local_image(&super::docker::client()?, &schema.env.image).await?;
        Ok(Self {
            schema,
            roots,
            digest,
            estimates,
        })
    }

    pub fn description(&self) -> Json {
        let env = &self.schema.env;
        let tables: Vec<Json> = self
            .schema
            .tables
            .iter()
            .zip(&self.estimates)
            .map(|(table, estimate)| {
                json!({
                    "name": table.name,
                    "estimate": estimate,
                    "dependency": !self.roots.contains(&table.name)
                })
            })
            .collect();
        json!({
            "database": self.schema.database, "version": env.version, "image": env.image,
            "mode": env.mode, "collation": env.collation, "tables": tables,
            "writeBlock": self.schema.write_block, "maxTables": MAX_TABLES,
            "maxRows": MAX_ROWS, "maxBytes": MAX_BYTES
        })
    }

    /// Lock the metadata before comparing SHOW CREATE on this same transaction.
    /// No unreviewed table rows are copied if the FK graph changes.
    pub async fn check(&self, conn: &mut Conn) -> Result<()> {
        // MySQL chooses the client collation on handshake, but a pool reset
        // restores the server default. Pin only this temporary session to the
        // reviewed collation, then re-read and compare every setting.
        conn.exec_drop(
            "SET SESSION collation_connection=?",
            (&self.schema.env.client_collation,),
        )
        .await
        .map_err(db_error)?;
        for table in &self.schema.tables {
            let target = format!("{}.{}", quote(&self.schema.database), quote(&table.name));
            conn.query_drop(format!("SELECT 1 FROM {target} LIMIT 0"))
                .await
                .map_err(db_error)?;
        }
        let (actual, _) = Schema::read(conn, &self.schema.database, &self.roots).await?;
        if actual != self.schema {
            return Err("表定义、关联范围、自增值或会话设置已变化，请刷新后重新预演".into());
        }
        Ok(())
    }

    pub async fn snapshot(&self, pool: &Pool, job: &Job) -> Result<Snapshot> {
        let mut conn = pool.get_conn().await.map_err(db_error)?;
        conn.query_drop("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .await
            .map_err(db_error)?;
        conn.query_drop("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
            .await
            .map_err(db_error)?;
        let result = async {
            self.check(&mut conn).await?;
            let mut snapshot = Snapshot::default();
            for table in &self.schema.tables {
                job.phase("copy", &table.name, snapshot.count);
                let mut data = Vec::new();
                let target = format!("{}.{}", quote(&self.schema.database), quote(&table.name));
                let query = format!(
                    "SELECT {} FROM {target} LIMIT {}",
                    table.select.join(","),
                    MAX_ROWS + 1 - snapshot.count
                );
                let mut result = conn.exec_iter(query, ()).await.map_err(db_error)?;
                while let Some(row) = result.next().await.map_err(db_error)? {
                    let values = row.unwrap();
                    snapshot.count += 1;
                    snapshot.bytes += values
                        .iter()
                        .map(|v| match v {
                            Value::Bytes(b) => b.len() + 16,
                            _ => 16,
                        })
                        .sum::<usize>();
                    if snapshot.count > MAX_ROWS || snapshot.bytes > MAX_BYTES {
                        return Err(
                            "副本超出 20,000 行或 32 MiB 的上限，已停止复制，未使用抽样替代".into(),
                        );
                    }
                    data.push(values);
                }
                snapshot.tables.push(data);
            }
            Ok(snapshot)
        }
        .await;
        conn.query_drop("ROLLBACK").await.map_err(db_error)?;
        result
    }

    /// The privileged account only constructs the isolated schema. The
    /// statement under review runs on a new, DML-only connection.
    pub async fn restore(
        &self,
        instance: &mut Instance,
        snap: Snapshot,
        job: &Job,
    ) -> Result<Conn> {
        let env = &self.schema.env;
        let mut admin = instance.connect(None).await?;
        let version: String = admin
            .query_first("SELECT VERSION()")
            .await
            .map_err(db_error)?
            .ok_or("无法核对隔离实例版本")?;
        if image_name(&version)? != env.image {
            return Err("镜像内部数据库版本与源库不匹配".into());
        }
        let db = quote(&self.schema.database);
        admin
            .query_drop(format!(
                "CREATE DATABASE {db} CHARACTER SET {} COLLATE {}",
                setting(&env.charset)?,
                setting(&env.collation)?
            ))
            .await
            .map_err(db_error)?;
        admin
            .query_drop(format!("USE {db}"))
            .await
            .map_err(db_error)?;
        env.configure(&mut admin, true).await?;
        admin
            .query_drop("SET FOREIGN_KEY_CHECKS=0")
            .await
            .map_err(db_error)?;
        let mut done = 0;
        for (table, rows) in self.schema.tables.iter().zip(snap.tables) {
            job.phase("restore", &table.name, done);
            admin
                .exec_drop(&table.ddl, ())
                .await
                .map_err(|e| format!("还原 {} 表定义失败 · {}", table.name, db_error(e)))?;
            let cols = table
                .columns
                .iter()
                .map(|c| quote(c))
                .collect::<Vec<_>>()
                .join(",");
            let params = format!("({})", vec!["?"; table.columns.len()].join(","));
            let base = format!("INSERT INTO {} ({cols}) VALUES ", quote(&table.name));
            let per = (8192 / table.columns.len()).clamp(1, 256);
            for batch in rows.chunks(per) {
                let statement = format!("{base}{}", vec![params.as_str(); batch.len()].join(","));
                let values = batch.iter().flatten().cloned().collect::<Vec<_>>();
                let result = admin
                    .exec_iter(statement, values)
                    .await
                    .map_err(|e| format!("还原表 {} 失败 · {}", table.name, db_error(e)))?;
                if result.affected_rows() != batch.len() as u64 || result.warnings() != 0 {
                    return Err(format!(
                        "表 {} 复制时出现警告或行数不符，已停止",
                        table.name
                    ));
                }
                result.drop_result().await.map_err(db_error)?;
                done += batch.len();
                job.phase("restore", &table.name, done);
            }
        }
        admin
            .query_drop("SET FOREIGN_KEY_CHECKS=1")
            .await
            .map_err(db_error)?;
        // Secret is a fresh UUID, never the source credential.
        admin
            .query_drop(format!(
                "CREATE USER 'kb_trial'@'127.0.0.1' IDENTIFIED BY '{}'",
                instance.password()
            ))
            .await
            .map_err(|_| "无法创建隔离实例的受限账号")?;
        for table in &self.schema.tables {
            admin
                .query_drop(format!(
                    "GRANT SELECT,INSERT,UPDATE,DELETE ON {db}.{} TO 'kb_trial'@'127.0.0.1'",
                    quote(&table.name)
                ))
                .await
                .map_err(db_error)?;
        }
        let _ = admin.disconnect().await;
        let mut conn = instance.connect(Some("kb_trial")).await?;
        if !self.schema.tables.is_empty() {
            conn.query_drop(format!("USE {db}"))
                .await
                .map_err(db_error)?;
        }
        env.configure(&mut conn, false).await?;
        Ok(conn)
    }
}

#[derive(Default)]
pub(super) struct Snapshot {
    pub count: usize,
    pub bytes: usize,
    tables: Vec<Vec<Vec<Value>>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visibility_needs_a_matching_trigger_grant() {
        let sees = |s: &str| sees_triggers(&[s.into()], "order_db", "sales");
        assert!(sees("GRANT ALL PRIVILEGES ON `order_db`.* TO `test`@`%`"));
        assert!(sees(
            "GRANT SELECT, INSERT, TRIGGER ON `order\\_db`.* TO `test`@`%`"
        ));
        assert!(sees("GRANT TRIGGER ON `order_db`.`sales` TO `test`@`%`"));
        assert!(sees("GRANT SELECT, TRIGGER, UPDATE ON *.* TO `test`@`%`"));
        assert!(!sees("GRANT SELECT, INSERT ON `order_db`.* TO `test`@`%`"));
        assert!(!sees(
            "GRANT TRIGGER ON `order_db`.`sales_eu` TO `test`@`%`"
        ));
        assert!(!sees("GRANT TRIGGER ON `wrong`.* TO `test`@`%`"));
        assert!(!sees("GRANT `TRIGGER`@`%` TO `test`@`%`"));
        assert!(!sees_triggers(
            &[
                "GRANT ALL PRIVILEGES ON *.* TO `test`".into(),
                "REVOKE TRIGGER ON `order_db`.* FROM `test`".into()
            ],
            "order_db",
            "sales"
        ));
    }

    #[test]
    fn dependencies_cover_cycles_and_reject_cross_schema_or_oversized_scopes() {
        let roots = vec!["a".into()];
        let link = |left: &str, right: &str| ("db".into(), left.into(), "db".into(), right.into());
        let graph = vec![link("c", "b"), link("a", "b"), link("b", "c")];
        assert_eq!(dependencies("db", &roots, &graph).unwrap().len(), 3);
        let mut cross = link("other", "a");
        cross.0 = "private".into();
        assert!(dependencies("db", &roots, &[cross]).is_err());
        let too_many: Vec<_> = (0..MAX_TABLES)
            .map(|i| link(&format!("table{i}"), "a"))
            .collect();
        assert!(dependencies("db", &roots, &too_many).is_err());
    }
}
