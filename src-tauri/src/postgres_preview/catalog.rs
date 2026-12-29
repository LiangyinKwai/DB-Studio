//! Collect only catalog information until the user confirms the copy scope.
//! DDL comes from pg_catalog on a transaction pinned to a safe search path.
use super::enumeration::EnumType;
use super::locale::Locale;
use super::{error, qualified, quote, valid_name, Result, Source};
use crate::preview::{MAX_BYTES, MAX_ROWS, MAX_TABLES};
use crate::preview_docker as docker;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use tokio_postgres::Client;

#[derive(PartialEq, Eq)]
pub(super) struct Environment {
    pub version: String,
    pub major: u32,
    pub image: String,
    pub locale: Locale,
    pub timezone: String,
    pub datestyle: String,
    pub intervalstyle: String,
    pub array_nulls: String,
    pub bytea_output: String,
    pub float_digits: String,
    pub null_equals: String,
    pub read_only: bool,
    database_oid: u32,
    server: String,
    role: String,
}

impl Environment {
    async fn read(client: &Client, source: &Source) -> Result<Self> {
        let row = client.query_one(
            "SELECT current_database()::text AS db, current_user::text AS role, d.oid,
             current_setting('server_version_num')::int / 10000 AS major, current_setting('server_version') AS version,
             current_setting('TimeZone') AS zone, current_setting('DateStyle') AS date_style,
             current_setting('IntervalStyle') AS interval_style, current_setting('server_encoding') AS encoding,
             current_setting('standard_conforming_strings') AS standard_strings,
             current_setting('array_nulls') AS array_nulls,
             current_setting('bytea_output') AS bytea_output,
             current_setting('extra_float_digits') AS float_digits,
             current_setting('transform_null_equals') AS null_equals,
             coalesce(inet_server_addr()::text,'local') || '/' || coalesce(inet_server_port()::text,'') AS server,
             pg_is_in_recovery() OR current_setting('default_transaction_read_only')='on' AS read_only,
             EXISTS(SELECT FROM pg_namespace WHERE nspname=$1 AND has_schema_privilege(oid,'USAGE')) AS usable
             FROM pg_database d WHERE datname=current_database()",
            &[&source.schema],
        ).await.map_err(error)?;
        let major = row.get::<_, i32>("major") as u32;
        if row.get::<_, &str>("db") != source.database || !row.get::<_, bool>("usable") {
            return Err("请核对当前数据库和 Schema 的访问权限".into());
        }
        if !(14..=19).contains(&major) {
            return Err("需要 PostgreSQL 14 至 19 及同主版本官方镜像".into());
        }
        if row.get::<_, &str>("encoding") != "UTF8"
            || row.get::<_, &str>("standard_strings") != "on"
        {
            return Err("预演需要 UTF8 数据库和 standard_conforming_strings=on".into());
        }
        Ok(Self {
            role: row.get("role"),
            database_oid: row.get("oid"),
            version: row.get("version"),
            major,
            image: format!("postgres:{major}"),
            locale: Locale::read(client, major).await?,
            timezone: row.get("zone"),
            datestyle: row.get("date_style"),
            intervalstyle: row.get("interval_style"),
            array_nulls: row.get("array_nulls"),
            bytea_output: row.get("bytea_output"),
            float_digits: row.get("float_digits"),
            null_equals: row.get("null_equals"),
            server: row.get("server"),
            read_only: row.get("read_only"),
        })
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Sequence {
    pub name: String,
    pub options: String,
    pub data_type: String,
    pub owned_by: String,
    pub identity: bool,
    pub can_advance: bool,
    pub numbered_key: Option<String>,
    oid: u32,
}
#[derive(PartialEq, Eq)]
pub(super) struct Column {
    pub name: String,
    // A scalar conversion error can offer single-label replacements. Never
    // offer to replace an entire array with a label.
    pub enum_oid: Option<u32>,
    pub identity_always: bool,
    pub insertable: bool,
}
#[derive(PartialEq, Eq)]
pub(super) struct Table {
    pub name: String,
    pub columns: Vec<Column>,
    pub create: String,
    pub indexes: Vec<String>,
    pub constraints: Vec<String>,
    pub foreign_keys: Vec<String>,
    pub sequences: Vec<Sequence>,
    pub grants: Vec<String>,
    oid: u32,
}

impl Table {
    async fn read(
        client: &Client,
        schema: &str,
        name: &str,
        enums: &mut BTreeSet<u32>,
    ) -> Result<(Self, i64)> {
        let target = qualified(schema, name);
        let row=client.query_opt(
            "SELECT c.oid, greatest(c.reltuples::bigint,0), c.relkind='r' AND c.relpersistence='p'
               AND NOT c.relispartition AND am.amname='heap' AND NOT EXISTS(
                 SELECT FROM pg_inherits i WHERE c.oid IN (i.inhrelid,i.inhparent)),
             c.relrowsecurity OR c.relforcerowsecurity,
             EXISTS(SELECT FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),
             EXISTS(SELECT FROM pg_rewrite r WHERE r.ev_class=c.oid),
             has_table_privilege(c.oid,'SELECT'),
             has_table_privilege(c.oid,'INSERT') AS can_insert,
             has_table_privilege(c.oid,'UPDATE') AS can_update,
             has_table_privilege(c.oid,'DELETE') AS can_delete
             FROM pg_class c JOIN pg_namespace ns ON ns.oid=c.relnamespace
             LEFT JOIN pg_am am ON am.oid=c.relam WHERE ns.nspname=$1 AND c.relname=$2",
            &[&schema,&name]).await.map_err(error)?.ok_or_else(||format!("未找到表 {target}，请核对 Schema 和大小写"))?;
        let oid: u32 = row.get(0);
        if !row.get::<_, Option<bool>>(2).unwrap_or(false) {
            return Err(format!("{name} 不是普通持久表，暂不支持视图、分区或继承表"));
        }
        if row.get::<_, bool>(3) {
            return Err(format!(
                "{name} 启用了行级安全策略（RLS），无法保证副本与源库可见行一致"
            ));
        }
        if row.get::<_, bool>(4) || row.get::<_, bool>(5) {
            return Err(format!("{name} 包含自定义触发器或改写规则，不支持隔离预演"));
        }
        if !row.get::<_, bool>(6) {
            return Err(format!("没有读取整张表 {name} 的权限"));
        }
        let fields=client.query(
            "SELECT a.attname::text,format_type(a.atttypid,a.atttypmod),a.attnotnull,
                a.attgenerated::text, a.attidentity::text,pg_get_expr(def.adbin,def.adrelid),
                t.typnamespace='pg_catalog'::regnamespace AND t.oid<16384
                  AND t.typtype IN ('b','r','m') AND t.typname !~ '^_?reg',
                CASE WHEN a.attcollation<>t.typcollation THEN a.attcollation::regcollation::text END,
                a.attcollation<16384, seq.oid, seq.relname::text,
                seq.relnamespace=(SELECT relnamespace FROM pg_class WHERE oid=a.attrelid) AS same_namespace,
                format_type(opts.seqtypid,NULL) AS sequence_type,
                format('INCREMENT BY %s MINVALUE %s MAXVALUE %s START WITH %s CACHE %s %s',
                    opts.seqincrement,opts.seqmin,opts.seqmax,opts.seqstart,opts.seqcache,
                    CASE WHEN opts.seqcycle THEN 'CYCLE' ELSE 'NO CYCLE' END) AS sequence_options,
                has_sequence_privilege(seq.oid,'SELECT') AS visible,
                pg_get_expr(def.adbin,def.adrelid)=format('nextval(%L::regclass)',seq.oid::regclass::text) AS owned_default,
                has_column_privilege(a.attrelid,a.attnum,'INSERT') AS insertable,
                has_column_privilege(a.attrelid,a.attnum,'UPDATE') AS updatable,
                has_sequence_privilege(seq.oid,'USAGE,UPDATE') AS can_advance,
                opts.seqcache = 1 AND NOT opts.seqcycle AND a.atttypid=opts.seqtypid AND EXISTS(
                    SELECT FROM pg_index idx WHERE idx.indrelid=a.attrelid AND idx.indisunique
                    AND idx.indisvalid AND idx.indnkeyatts=1 AND idx.indkey[0]=a.attnum
                    AND idx.indpred IS NULL AND idx.indexprs IS NULL
                ) AS predictable,
                CASE WHEN t.typtype='e' THEN t.oid END AS enum_oid,
                elem.oid AS enum_element
             FROM pg_attribute a JOIN pg_type t ON a.atttypid=t.oid
             LEFT JOIN pg_type elem ON t.typelem=elem.oid AND elem.typarray=t.oid
               AND elem.typtype='e' AND t.typtype='b' AND t.typnamespace=elem.typnamespace
             LEFT JOIN pg_attrdef def ON def.adrelid=a.attrelid AND def.adnum=a.attnum
             LEFT JOIN LATERAL (
               SELECT c.oid,c.relname,c.relnamespace FROM pg_depend dep
               JOIN pg_class c ON dep.objid=c.oid AND c.relkind='S'
               WHERE dep.refobjid=a.attrelid AND dep.refobjsubid=a.attnum
                 AND dep.classid='pg_class'::regclass AND dep.refclassid='pg_class'::regclass
                 AND dep.deptype IN ('a','i')
             ) seq ON true LEFT JOIN pg_sequence opts ON seq.oid=opts.seqrelid
             WHERE a.attrelid=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum", &[&oid]
        ).await.map_err(error)?;
        if fields.is_empty() || fields.len() > 512 {
            return Err(format!("{name} 需要有 1 至 512 列"));
        }
        let mut inserts = vec![];
        let mut updates = vec![];
        let mut columns = vec![];
        let mut sequences = vec![];
        let mut definitions = vec![];
        for field in fields {
            let col: String = field.get(0);
            let ty: &str = field.get(1);
            let generated: &str = field.get(3);
            let identity: &str = field.get(4);
            let default: Option<&str> = field.get(5);
            if !valid_name(&col) || !field.get::<_, bool>(8) {
                return Err(format!("{name}.{col} 含不支持的字段名或排序规则"));
            }
            let enum_oid = field.get::<_, Option<u32>>("enum_oid");
            if let Some(oid) = enum_oid.or_else(|| field.get("enum_element")) {
                enums.insert(oid);
            } else if !field.get::<_, bool>(6) {
                return Err(format!("{name}.{col} 含不支持的自定义类型或对象引用，仅支持内置类型和同 Schema 的枚举及枚举数组"));
            }
            let insertable = field.get::<_, bool>("insertable");
            if insertable {
                inserts.push(quote(&col));
            }
            if field.get::<_, bool>("updatable") {
                updates.push(quote(&col));
            }
            let mut ddl = format!("{} {ty}", quote(&col));
            if let Some(collation) = field.get::<_, Option<&str>>(7) {
                ddl.push_str(&format!(" COLLATE {collation}"));
            }
            if let Some(seq_id) = field.get::<_, Option<u32>>(9) {
                let seq_name: &str = field.get(10);
                if !valid_name(seq_name)
                    || !field.get::<_, bool>("same_namespace")
                    || !field.get::<_, bool>("visible")
                {
                    return Err(format!(
                        "需要 {name}.{col} 所属同 Schema 序列的 SELECT 权限"
                    ));
                }
                let seq = Sequence {
                    oid: seq_id,
                    name: qualified(schema, seq_name),
                    options: field.get("sequence_options"),
                    data_type: field.get("sequence_type"),
                    identity: !identity.is_empty(),
                    can_advance: field.get("can_advance"),
                    numbered_key: field.get::<_, bool>("predictable").then(|| col.clone()),
                    owned_by: format!("{target}.{}", quote(&col)),
                };
                if seq.identity {
                    let mode = if identity == "a" {
                        "ALWAYS"
                    } else {
                        "BY DEFAULT"
                    };
                    ddl.push_str(&format!(
                        " GENERATED {mode} AS IDENTITY (SEQUENCE NAME {} {})",
                        seq.name, seq.options
                    ));
                } else if !field
                    .get::<_, Option<bool>>("owned_default")
                    .unwrap_or(false)
                {
                    return Err(format!("{name}.{col} 序列与默认值不一致，未复制"));
                }
                sequences.push(seq);
            } else if !identity.is_empty()
                || default.is_some_and(|v| v.to_ascii_lowercase().contains("nextval("))
            {
                return Err(format!("{name}.{col} 使用外部序列，无法确认复制范围"));
            }
            if generated.is_empty() {
                if let Some(sql) = default {
                    ddl.push_str(&format!(" DEFAULT {sql}"));
                }
                columns.push(Column {
                    name: col,
                    enum_oid,
                    identity_always: identity == "a",
                    insertable,
                });
            } else {
                let storage = match generated {
                    "s" => "STORED",
                    "v" => "VIRTUAL",
                    _ => return Err("不支持的生成列类型".into()),
                };
                ddl.push_str(&format!(
                    " GENERATED ALWAYS AS ({}) {storage}",
                    default.ok_or("生成列缺少定义")?
                ));
            }
            if field.get::<_, bool>(2) {
                ddl.push_str(" NOT NULL");
            }
            definitions.push(ddl);
        }
        if columns.is_empty() {
            return Err(format!("{name} 没有可以复制的字段"));
        }
        // Preserve table and per-column DML rights on the worker. A repair
        // must not succeed merely because the copier owns the replica.
        let mut grants = vec!["SELECT".to_owned()];
        for (privilege, table_level, allowed) in [
            ("INSERT", row.get::<_, bool>("can_insert"), inserts),
            ("UPDATE", row.get::<_, bool>("can_update"), updates),
        ] {
            if table_level {
                grants.push(privilege.to_owned());
            } else if !allowed.is_empty() {
                grants.push(format!("{privilege} ({})", allowed.join(",")));
            }
        }
        if row.get::<_, bool>("can_delete") {
            grants.push("DELETE".into());
        }
        let create = format!("CREATE TABLE {target} ({})", definitions.join(", "));
        let mut constraints = vec![];
        let mut foreign_keys = vec![];
        for c in client
            .query(
                "SELECT conname::text,contype::text,pg_get_constraintdef(oid,false),
             convalidated AND coalesce((to_jsonb(c)->>'conenforced')::boolean,true)
             FROM pg_constraint c WHERE conrelid=$1 ORDER BY conname",
                &[&oid],
            )
            .await
            .map_err(error)?
        {
            let kind: &str = c.get(1);
            if !c.get::<_, bool>(3) {
                return Err(format!("{name} 包含尚未验证或未启用的约束"));
            }
            if kind == "n" {
                continue;
            } // PG 18 NOT NULL is also represented by attnotnull.
            let ddl = format!(
                "ALTER TABLE {target} ADD CONSTRAINT {} {}",
                quote(c.get(0)),
                c.get::<_, &str>(2)
            );
            match kind {
                "c" | "p" | "u" => constraints.push(ddl),
                "f" => foreign_keys.push(ddl),
                _ => return Err(format!("{name} 含不支持的约束类型 {kind}")),
            }
        }
        let mut indexes = vec![];
        for idx in client.query(
            "SELECT pg_get_indexdef(i.indexrelid),i.indisvalid AND i.indisready AND i.indislive
             FROM pg_index i WHERE i.indrelid=$1 AND NOT EXISTS (
             SELECT FROM pg_constraint c WHERE c.conindid=i.indexrelid AND c.contype IN ('p','u','x'))
             ORDER BY i.indexrelid", &[&oid]).await.map_err(error)? {
            if !idx.get::<_,bool>(1){return Err(format!("{name} 有索引正在创建或重建"));}
            indexes.push(idx.get(0));
        }
        let size = create.len()
            + constraints
                .iter()
                .chain(&foreign_keys)
                .chain(&indexes)
                .map(String::len)
                .sum::<usize>();
        if size > 512 * 1024 {
            return Err(format!("{name} 表定义过大，无法预演"));
        }
        Ok((
            Self {
                name: name.into(),
                grants,
                oid,
                columns,
                sequences,
                create,
                constraints,
                indexes,
                foreign_keys,
            },
            row.get(1),
        ))
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Catalog {
    pub env: Environment,
    pub enums: Vec<EnumType>,
    pub tables: Vec<Table>,
}

type Link = (String, String, String, String);

fn closure(schema: &str, roots: &[String], links: Vec<Link>) -> Result<BTreeSet<String>> {
    let mut names: BTreeSet<_> = roots.iter().cloned().collect();
    if names.len() != roots.len() || roots.iter().any(|name| !valid_name(name)) {
        return Err("表名无效或选择重复".into());
    }
    loop {
        let before = names.len();
        if before > MAX_TABLES {
            return Err(format!("外键关联范围超过 {MAX_TABLES} 张表，请缩小范围"));
        }
        for (a, left, b, right) in &links {
            if (a == schema && names.contains(left)) || (b == schema && names.contains(right)) {
                if a != schema || b != schema || !valid_name(left) || !valid_name(right) {
                    return Err("外键引用了其他 Schema，无法在已确认的范围内完整预演".into());
                }
                names.insert(left.clone());
                names.insert(right.clone());
            }
        }
        if names.len() == before {
            return Ok(names);
        }
    }
}

impl Catalog {
    async fn read(client: &Client, source: &Source, roots: &[String]) -> Result<(Self, Vec<i64>)> {
        let env = Environment::read(client, source).await?;
        let schema = &source.schema;
        let links = if roots.is_empty() {
            vec![]
        } else {
            client.query(
                "SELECT DISTINCT a.nspname::text,s.relname::text,b.nspname::text,d.relname::text
                 FROM pg_constraint fk JOIN pg_class s ON s.oid=fk.conrelid JOIN pg_class d ON d.oid=fk.confrelid
                 JOIN pg_namespace a ON a.oid=s.relnamespace JOIN pg_namespace b ON b.oid=d.relnamespace
                 WHERE fk.contype='f' AND (a.nspname=$1 OR b.nspname=$1) LIMIT 8193",
                 &[schema]).await.map_err(error)?.into_iter().map(|r|(r.get(0),r.get(1),r.get(2),r.get(3))).collect::<Vec<Link>>()
        };
        if links.len() > 8192 {
            return Err("当前 Schema 的外键过多，无法完整核对".into());
        }
        let mut tables = vec![];
        let mut estimates = vec![];
        let mut enum_ids = BTreeSet::new();
        for name in closure(schema, roots, links)? {
            let (table, estimate) = Table::read(client, schema, &name, &mut enum_ids).await?;
            tables.push(table);
            estimates.push(estimate);
        }
        let enums = EnumType::read(client, schema, enum_ids).await?;
        Ok((Self { env, enums, tables }, estimates))
    }
}
pub(crate) struct Plan {
    pub(super) schema: String,
    pub(super) database: String,
    pub(super) roots: Vec<String>,
    pub(super) catalog: Catalog,
    pub(super) digest: String,
    estimates: Vec<i64>,
}

pub(super) async fn begin(client: &Client, write: bool) -> Result<()> {
    let access = if write {
        "READ WRITE"
    } else {
        "ISOLATION LEVEL REPEATABLE READ READ ONLY"
    };
    client
        .batch_execute(&format!(
            "BEGIN {access};
        SET LOCAL search_path=pg_catalog; SET LOCAL lock_timeout='3s';
        SET LOCAL statement_timeout='25s'; SET LOCAL idle_in_transaction_session_timeout='45s';
        SET LOCAL row_security=off"
        ))
        .await
        .map_err(error)
}
impl Plan {
    pub(super) async fn inspect(
        client: &Client,
        source: &Source,
        roots: Vec<String>,
    ) -> Result<Self> {
        if roots.len() > MAX_TABLES {
            return Err("请选择至多 12 张普通表".into());
        }
        begin(client, false).await?;
        let result = Catalog::read(client, source, &roots).await;
        client.batch_execute("ROLLBACK").await.map_err(error)?;
        let (catalog, estimates) = result?;
        let digest = docker::local_image(&docker::client()?, &catalog.env.image).await?;
        Ok(Self {
            schema: source.schema.clone(),
            database: source.database.clone(),
            catalog,
            roots,
            digest,
            estimates,
        })
    }
    pub(super) fn description(&self) -> Value {
        let env = &self.catalog.env;
        let tables = self
            .catalog
            .tables
            .iter()
            .zip(&self.estimates)
            .map(|(t, n)| {
                json!({
                    "name":t.name,"estimate":n,"dependency":!self.roots.contains(&t.name),
                    "sequences":t.sequences.len(),
                    "canInsert":t.columns.iter().any(|column|column.insertable)
                })
            })
            .collect::<Vec<_>>();
        json!({"database":self.database,"schema":self.schema,"version":env.version,"image":env.image,
            "mode":"on","collation":env.locale.collate,"ctype":env.locale.ctype,"timezone":env.timezone,
            "localeProvider":env.locale.provider, "locale":env.locale.name,"localeVersion":env.locale.version,
            "dateStyle":env.datestyle,"intervalStyle":env.intervalstyle,
            "arrayNulls":env.array_nulls, "byteaOutput":env.bytea_output,
            "extraFloatDigits":env.float_digits, "transformNullEquals":env.null_equals,
            "enums":self.catalog.enums.iter().map(EnumType::description).collect::<Vec<_>>(),
            "tables":tables,"writeBlock":env.read_only.then_some("源库为只读，仅能预演查询"),
            "maxTables":MAX_TABLES,"maxRows":MAX_ROWS,"maxBytes":MAX_BYTES})
    }
    // Lock before the first catalog read in the transaction. A concurrent DDL
    // must either wait, or be reflected in the catalog comparison below.
    pub(super) async fn check(&self, client: &Client, source: &Source, write: bool) -> Result<()> {
        for table in &self.catalog.tables {
            let target = qualified(&self.schema, &table.name);
            if write && self.roots.contains(&table.name) {
                // Parsing the INSERT takes the target's RowExclusiveLock
                // for the transaction, without executing defaults or rows.
                // LOCK TABLE ... ROW EXCLUSIVE requires table-level rights,
                // which would reject valid column-only INSERT grants.
                client
                    .prepare(&format!("INSERT INTO {target} DEFAULT VALUES"))
                    .await
                    .map_err(error)?;
            } else {
                client
                    .batch_execute(&format!("LOCK TABLE ONLY {target} IN ACCESS SHARE MODE"))
                    .await
                    .map_err(error)?;
            }
        }
        let (current, _) = Catalog::read(client, source, &self.roots).await?;
        if current != self.catalog {
            return Err(
                "表结构、权限、外键、索引、枚举、序列定义或源库环境已改变，请重新预演".into(),
            );
        }
        Ok(())
    }
}
