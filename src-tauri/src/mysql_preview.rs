//! A plan authorizes a scope to copy, never a source write. Only a successful
//! full INSERT rehearsal can mint a one-use, exact-content confirmation.
use crate::preview_docker as docker;
mod explain;
mod insert;
mod replay;
mod source;
#[cfg(test)]
use crate::preview::EXPIRED;
#[cfg(test)]
use crate::preview::LIFE;
use crate::preview::{self, Result, Task};
pub(crate) use crate::preview::{Confirmation, Request};
use crate::ConnectionProfile;
use mysql_async::{prelude::Queryable, Pool};
use serde::Deserialize;
use serde_json::{json, Value};
use source::{Plan, Snapshot};
use std::time::{Duration, Instant};
use tokio::time::timeout;
pub(crate) type Service = preview::Registry<Source, Plan>;
type Job = preview::Job<Source, Plan>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Target {
    pub connection_id: String,
    pub database: String,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Source {
    pub(super) id: String,
    driver: String,
    database: String,
    host: String,
    port: u16,
    user: String,
    tls: bool,
}
impl Source {
    pub fn bind(profile: &ConnectionProfile, target: &Target) -> Result<Self> {
        if profile.id != target.connection_id
            || !profile.mysql_protocol()
            || !source::valid_database(&target.database)
        {
            return Err("仅支持已连接的 MySQL 或 MariaDB 业务数据库".into());
        }
        Ok(Self {
            id: profile.id.clone(),
            driver: profile.driver.clone(),
            database: target.database.clone(),
            host: profile.host.clone(),
            port: profile.port,
            user: profile.user.clone(),
            tls: profile.tls,
        })
    }
}

// Repair only needs the actual dialect and quoting mode, not a full list
// of collations. Use the target database's pool, including non-default DBs.
pub(crate) async fn repair_context(pool: &Pool, source: &Source) -> Result<Value> {
    let mut conn = pool.get_conn().await.map_err(source::db_error)?;
    let (version, database, mode): (String, Option<String>, String) = conn
        .query_first("SELECT VERSION(), DATABASE(), @@SESSION.sql_mode")
        .await
        .map_err(source::db_error)?
        .ok_or("无法核对当前 SQL 模式")?;
    if database.as_deref() != Some(source.database.as_str()) {
        return Err("连接的数据库与失败语句不一致，请重新执行查询".into());
    }
    let dialect = if version.to_ascii_lowercase().contains("mariadb") {
        "mariadb"
    } else {
        "mysql"
    };
    Ok(json!({"dialect":dialect,"sqlMode":mode}))
}

impl Service {
    pub async fn plan(&self, pool: &Pool, source: Source, tables: Vec<String>) -> Result<Value> {
        let plan = timeout(
            Duration::from_secs(15),
            Plan::inspect(pool, &source.database, tables),
        )
        .await
        .map_err(|_| "读取预演范围超时")??;
        let mut info = plan.description();
        self.remember(source, plan, None)?
            .attach(&mut info, "planId");
        Ok(info)
    }

    pub async fn run(&self, pool: &Pool, source: Source, request: Request) -> Result<Value> {
        let started = Instant::now();
        let job = self.register(&request.query_id)?;
        let plan = self.take(&request.plan_id, &source, false)?.plan;
        let (rows, program) = match (
            &request.task,
            &request.patch,
            request.table.as_ref(),
            request.row_count,
        ) {
            (Task::Repair, Some(patch), None, None) => (
                None,
                Some(replay::compile(&request.sql, patch, &plan.schema.env.mode)?),
            ),
            (Task::Import | Task::Inspect, None, Some(name), Some(count)) => (
                Some(insert::checked(&plan, &request.sql, name, count)?),
                None,
            ),
            _ => return Err("预演请求与任务不匹配".into()),
        };
        if let Some(reason) = plan.schema.write_block {
            if rows.is_some() || program.as_ref().is_some_and(|p| p.writes) {
                return Err(reason.into());
            }
        }
        let snapshot: Snapshot = job.during(35, plan.snapshot(pool, &job)).await?;
        let copied = snapshot.count;
        let bytes = snapshot.bytes;
        let env = &plan.schema.env;
        job.phase("start", "", copied);
        // Once creation has begun, always obtain the ID so cancellation can
        // delete this exact container, including before its daemon is ready.
        job.check()?;
        let mut instance =
            docker::Instance::create(docker::client()?, &plan.digest, env.maria(), env.lower)
                .await?;
        let outcome: Result<Value> = job
            .during(120, async {
                instance.start().await?;
                let mut conn = plan.restore(&mut instance, snapshot, &job).await?;
                let version: Option<String> = conn
                    .query_first("SELECT VERSION()")
                    .await
                    .map_err(source::db_error)?;
                let mut result = job
                    .during(35, async {
                        if let Some(program) = program.as_ref() {
                            program.run(&mut conn, &job).await
                        } else if let Some(rows) = rows {
                            let inspect = request.task == Task::Inspect;
                            job.phase(if inspect { "inspect" } else { "import" }, "", 0);
                            insert::rehearse(&mut conn, &request.sql, rows, inspect, &job).await
                        } else {
                            Err("未找到预演内容".into())
                        }
                    })
                    .await?;
                if let Some(program) = &program {
                    job.check()?;
                    if let Some(summary) =
                        explain::estimate(&mut conn, &program.statements[program.target]).await
                    {
                        result["plan"] = summary;
                    }
                }
                result["replica"] = json!({
                    "version": version, "image": env.image, "sourceVersion": env.version,
                    "tables": plan.schema.tables.len(), "rows": copied, "bytes": bytes
                });
                Ok(result)
            })
            .await;
        job.phase("cleanup", "", copied);
        instance.remove().await?;
        job.check()?;
        self.finish(source, plan, request, outcome?, started)
    }

    pub async fn apply(
        &self,
        pool: &Pool,
        source: Source,
        confirmation: Confirmation,
    ) -> Result<Value> {
        let plan = self.approved(&source, &confirmation)?;
        insert::apply(
            pool,
            plan,
            &confirmation.sql,
            &confirmation.table,
            confirmation.row_count,
        )
        .await
    }
}

#[cfg(test)]
mod tests;
