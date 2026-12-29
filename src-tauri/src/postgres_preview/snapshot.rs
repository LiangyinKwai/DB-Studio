//! Binary COPY across two independent sessions. Keep exact numeric, array,
//! bytea and timestamp values out of JS, shell arguments and temporary files.
use super::catalog::{begin, Plan, Table};
use super::{error, qualified, quote, Job, Result, Source};
use crate::{
    preview::{Task, MAX_BYTES, MAX_ROWS},
    preview_docker::Instance,
};
use futures_util::{SinkExt, TryStreamExt};
use std::io::Cursor;
use tokio_postgres::Client;

struct Data {
    rows: u64,
    bytes: Vec<u8>,
    sequences: Vec<(i64, bool)>,
}
#[derive(Default)]
pub(super) struct Snapshot {
    data: Vec<Data>,
    pub rows: usize,
    pub bytes: usize,
}

fn columns(t: &Table) -> String {
    t.columns
        .iter()
        .map(|c| quote(&c.name))
        .collect::<Vec<_>>()
        .join(",")
}

impl Plan {
    pub(super) async fn snapshot(
        &self,
        client: &Client,
        source: &Source,
        job: &Job,
    ) -> Result<Snapshot> {
        begin(client, false).await?;
        let result = self.copy_tables(client, source, job).await;
        client.batch_execute("ROLLBACK").await.map_err(error)?;
        result
    }

    async fn copy_tables(&self, client: &Client, source: &Source, job: &Job) -> Result<Snapshot> {
        self.check(client, source, false).await?;
        let mut snapshot = Snapshot::default();
        for table in &self.catalog.tables {
            job.phase("copy", &table.name, snapshot.rows);
            let target = qualified(&self.schema, &table.name);
            // A bounded count avoids copying thousands of rows from a table
            // which cannot fit, including when pg_class has stale estimates.
            let limit = MAX_ROWS + 1 - snapshot.rows;
            let count_sql =
                format!("SELECT count(*) FROM (SELECT FROM ONLY {target} LIMIT {limit}) bounded");
            let rows = client
                .query_one(&count_sql, &[])
                .await
                .map_err(error)?
                .get::<_, i64>(0) as u64;
            if rows as usize >= limit {
                return Err("副本超过 20,000 行，已停止复制，不会使用截断快照".into());
            }
            let query = format!(
                "COPY (SELECT {} FROM ONLY {target} LIMIT {limit}) TO STDOUT (FORMAT binary)",
                columns(table)
            );
            let stream = client.copy_out(&query).await.map_err(error)?;
            tokio::pin!(stream);
            let mut bytes = Vec::new();
            while let Some(chunk) = stream.try_next().await.map_err(error)? {
                snapshot.bytes += chunk.len();
                if snapshot.bytes > MAX_BYTES {
                    return Err("副本超过 32 MiB，已停止复制，不会使用截断快照".into());
                }
                bytes.extend_from_slice(&chunk);
            }

            let mut sequences = Vec::with_capacity(table.sequences.len());
            for seq in &table.sequences {
                let query = format!("SELECT last_value, is_called FROM {}", seq.name);
                let row = client.query_one(&query, &[]).await.map_err(error)?;
                sequences.push((row.get(0), row.get(1)));
            }
            snapshot.rows += rows as usize;
            snapshot.data.push(Data {
                rows,
                bytes,
                sequences,
            });
        }
        Ok(snapshot)
    }

    // Only fixed bootstrap statements run as administrator. Catalog DDL and
    // candidate SQL run as separate roles with no cluster-wide privileges.
    async fn bootstrap(&self, instance: &mut Instance) -> Result<Client> {
        let admin = instance.postgres("template1", false).await?;
        let actual: i32 = admin
            .query_one(
                "SELECT current_setting('server_version_num')::int / 10000",
                &[],
            )
            .await
            .map_err(error)?
            .get(0);
        if actual as u32 != self.catalog.env.major {
            return Err("本机镜像与源库的 PostgreSQL 主版本不一致，请重新核对镜像".into());
        }
        let env = &self.catalog.env;
        admin
            .batch_execute(&format!(
                "CREATE ROLE kb_builder NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
            CREATE ROLE kb_trial LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '{}'",
                instance.password()
            ))
            .await
            .map_err(|_| "无法创建 PostgreSQL 副本受限账号")?;
        if self.database == "postgres" {
            admin
                .batch_execute("ALTER DATABASE postgres RENAME TO kb_bootstrap")
                .await
                .map_err(error)?;
        }
        let db = quote(&self.database);
        let options = env.locale.options();
        admin.execute(
            &format!("CREATE DATABASE {db} WITH TEMPLATE template0 OWNER kb_builder ENCODING 'UTF8' {options}"),
            &[],
        ).await.map_err(|e|format!("无法匹配源库的编码或排序环境 · {}", error(e)))?;
        admin.batch_execute(&format!("REVOKE ALL ON DATABASE {db} FROM PUBLIC; GRANT CONNECT ON DATABASE {db} TO kb_trial")).await.map_err(error)?;
        drop(admin);
        let builder = instance.postgres(&self.database, false).await?;
        builder.batch_execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO kb_builder;
            SET ROLE kb_builder; SET search_path=pg_catalog; SET standard_conforming_strings=on").await.map_err(error)?;
        if super::locale::Locale::read(&builder, env.major).await? != env.locale {
            return Err("副本的排序规则、语言环境或版本与源库不同，已停止预演".into());
        }
        let schema = quote(&self.schema);
        if self.schema != "public" {
            builder
                .execute(&format!("CREATE SCHEMA {schema}"), &[])
                .await
                .map_err(error)?;
        }
        builder
            .execute(&format!("GRANT USAGE ON SCHEMA {schema} TO kb_trial"), &[])
            .await
            .map_err(error)?;
        self.configure(&builder).await?;
        Ok(builder)
    }

    pub(super) async fn configure(&self, client: &Client) -> Result<()> {
        let env = &self.catalog.env;
        client
            .query_one(
                "SELECT set_config('TimeZone',$1,false),
                        set_config('DateStyle',$2,false),
                        set_config('IntervalStyle',$3,false),
                        set_config('array_nulls',$4,false),
                        set_config('bytea_output',$5,false),
                        set_config('extra_float_digits',$6,false),
                        set_config('transform_null_equals',$7,false)",
                &[
                    &env.timezone,
                    &env.datestyle,
                    &env.intervalstyle,
                    &env.array_nulls,
                    &env.bytea_output,
                    &env.float_digits,
                    &env.null_equals,
                ],
            )
            .await
            .map_err(error)?;
        Ok(())
    }

    pub(super) async fn restore(
        &self,
        instance: &mut Instance,
        snapshot: Snapshot,
        job: &Job,
        task: &Task,
    ) -> Result<Client> {
        let builder = self.bootstrap(instance).await?;
        for definition in &self.catalog.enums {
            job.check()?;
            definition.restore(&builder, &self.schema).await?;
        }
        let tables = &self.catalog.tables;
        for table in tables {
            job.phase("restore", &table.name, 0);
            for seq in table.sequences.iter().filter(|s| !s.identity) {
                builder
                    .execute(
                        &format!(
                            "CREATE SEQUENCE {} AS {} {}",
                            seq.name, seq.data_type, seq.options
                        ),
                        &[],
                    )
                    .await
                    .map_err(error)?;
            }
            builder
                .execute(&table.create, &[])
                .await
                .map_err(|e| format!("还原表 {} 失败 · {}", table.name, error(e)))?;
        }
        let mut copied = 0;
        for (table, data) in tables.iter().zip(snapshot.data) {
            job.phase("restore", &table.name, copied);
            let target = qualified(&self.schema, &table.name);
            let query = format!(
                "COPY {target} ({}) FROM STDIN (FORMAT binary)",
                columns(table)
            );
            let sink = builder.copy_in(&query).await.map_err(error)?;
            tokio::pin!(sink);
            sink.as_mut()
                .send(Cursor::new(data.bytes))
                .await
                .map_err(error)?;
            let inserted = sink.as_mut().finish().await.map_err(error)?;
            if inserted != data.rows {
                return Err(format!("{} 的快照行数校验失败", table.name));
            }
            copied += inserted as usize;
            for (seq, (value, called)) in table.sequences.iter().zip(data.sequences) {
                if !seq.identity {
                    builder
                        .execute(
                            &format!("ALTER SEQUENCE {} OWNED BY {}", seq.name, seq.owned_by),
                            &[],
                        )
                        .await
                        .map_err(error)?;
                }
                builder
                    .query_one(
                        "SELECT pg_catalog.setval($1::text::regclass,$2,$3)",
                        &[&seq.name, &value, &called],
                    )
                    .await
                    .map_err(error)?;
                let rights = if seq.can_advance {
                    "USAGE,SELECT"
                } else {
                    "SELECT"
                };
                builder
                    .execute(
                        &format!("GRANT {rights} ON SEQUENCE {} TO kb_trial", seq.name),
                        &[],
                    )
                    .await
                    .map_err(error)?;
            }
            for ddl in table.constraints.iter().chain(&table.indexes) {
                builder
                    .execute(ddl, &[])
                    .await
                    .map_err(|e| format!("还原 {} 的约束或索引失败 · {}", table.name, error(e)))?;
            }
            builder
                .execute(
                    &format!(
                        "GRANT {} ON TABLE {target} TO kb_trial",
                        table.grants.join(", ")
                    ),
                    &[],
                )
                .await
                .map_err(error)?;
        }
        // Adding foreign keys last also validates existing rows and supports cycles.
        for table in tables {
            for ddl in &table.foreign_keys {
                builder
                    .execute(ddl, &[])
                    .await
                    .map_err(|e| format!("还原 {} 的外键失败 · {}", table.name, error(e)))?;
            }
        }
        match task {
            Task::Inspect => super::insert::install_inspector(&builder, &self.schema).await?,
            Task::Repair => {
                // Freshly restored tables have no planner statistics. Collect
                // them here as their owner, exclusively in the local replica.
                for table in tables {
                    job.check()?;
                    job.phase("statistics", &table.name, 0);
                    let name = qualified(&self.schema, &table.name);
                    builder
                        .execute(&format!("ANALYZE {name}"), &[])
                        .await
                        .map_err(error)?;
                }
            }
            Task::Import => {}
        }
        drop(builder);
        let trial = instance.postgres(&self.database, true).await?;
        self.configure(&trial).await?;
        trial
            .query_one(
                "SELECT set_config('search_path',pg_catalog.quote_ident($1),false)",
                &[&self.schema],
            )
            .await
            .map_err(error)?;
        Ok(trial)
    }
}
