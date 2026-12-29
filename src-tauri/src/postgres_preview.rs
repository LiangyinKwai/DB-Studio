//! Source access, isolated replica and single-use import confirmations.
//! The desktop never executes a repair against the source database.
mod catalog;
mod display;
mod enumeration;
mod explain;
mod impact;
mod insert;
mod inserted;
mod locale;
mod replay;
mod sequence;
mod snapshot;
#[cfg(test)]
mod tests;

use crate::postgres_connection::Client;
#[cfg(test)]
use crate::preview::LIFE;
use crate::preview::{self, Confirmation, Request, Result, Task};
use crate::{preview_docker as docker, ConnectionProfile};
use catalog::Plan;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::time::timeout;

pub(crate) type Service = preview::Registry<Source, Plan>;
type Job = preview::Job<Source, Plan>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Target {
    pub connection_id: String,
    pub database: String,
    pub schema: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Source {
    pub(super) id: String,
    database: String,
    schema: String,
    host: String,
    port: u16,
    user: String,
    tls: bool,
    ca_path: Option<String>,
}

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 63 && !name.chars().any(char::is_control)
}
fn valid_schema(name: &str) -> bool {
    valid_name(name) && !name.starts_with("pg_") && name != "information_schema" && name != "$user"
}
fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
fn qualified(schema: &str, name: &str) -> String {
    format!("{}.{}", quote(schema), quote(name))
}

fn error(e: tokio_postgres::Error) -> String {
    let Some(db) = e.as_db_error() else {
        return format!("PostgreSQL 通信或数据转换失败 · {e}");
    };
    diagnostic(db.code().code(), db.message())
}

fn diagnostic(code: &str, message: &str) -> String {
    let hint = match code {
        "23502" => "必填列缺少值",
        "23503" => "外键约束冲突",
        "23505" => "唯一值重复",
        "23514" => "检查约束未通过",
        "22P02" => "数据格式不匹配",
        "22001" => "值超过字段长度",
        "22003" => "数值超出范围",
        "22007" => "日期或时间格式不匹配",
        "22008" => "日期或时间超出范围",
        "22012" => "除数不能为零",
        "2202E" => "数组维度或下标无效",
        "42501" => "权限不足",
        "55P03" => "获取表锁超时",
        "57014" => "语句已取消或超时",
        _ => "PostgreSQL",
    };
    let message: String = message.chars().take(320).collect();
    format!("{hint}（{code}）· {message}")
}

impl Target {
    pub fn validate(&self, profile: &ConnectionProfile) -> Result<()> {
        if profile.id != self.connection_id
            || profile.driver != "postgres"
            || !valid_name(&self.database)
            || matches!(self.database.as_str(), "template0" | "template1")
        {
            return Err("仅支持已连接的 PostgreSQL 业务数据库".into());
        }
        Ok(())
    }
}

impl Source {
    pub fn bind(profile: &ConnectionProfile, target: &Target) -> Result<Self> {
        target.validate(profile)?;
        let schema = target
            .schema
            .as_deref()
            .filter(|name| valid_schema(name))
            .ok_or("请先选择一个可用的业务 Schema")?;
        Ok(Self {
            id: profile.id.clone(),
            database: target.database.clone(),
            schema: schema.into(),
            host: profile.host.clone(),
            port: profile.port,
            user: profile.user.clone(),
            tls: crate::postgres_connection::verified(profile)?,
            ca_path: profile.postgres_ca_cert_path.clone(),
        })
    }
}

// Resolve the schema and literal rules *before* redacting SQL for any model.
pub(crate) async fn repair_context(client: &Client, target: &Target) -> Result<Value> {
    let row = client
        .query_one(
            "SELECT pg_catalog.current_database()::text, pg_catalog.current_schema()::text,
                pg_catalog.current_setting('standard_conforming_strings'),
                pg_catalog.current_setting('server_encoding')",
            &[],
        )
        .await
        .map_err(error)?;
    if row.get::<_, &str>(0) != target.database
        || row.get::<_, &str>(2) != "on"
        || row.get::<_, &str>(3) != "UTF8"
    {
        return Err("请核对当前数据库，SQL 修复需要 UTF8 和 standard_conforming_strings=on".into());
    }
    let schema = target
        .schema
        .as_deref()
        .or(row.get::<_, Option<&str>>(1))
        .filter(|s| valid_schema(s))
        .ok_or("请先选择一个可用的业务 Schema")?;
    let exists = client
        .query_one(
            "SELECT EXISTS(SELECT FROM pg_catalog.pg_namespace
                       WHERE nspname=$1 AND pg_catalog.has_schema_privilege(oid,'USAGE'))",
            &[&schema],
        )
        .await
        .map_err(error)?;
    if !exists.get::<_, bool>(0) {
        return Err("请核对当前 Schema 的访问权限".into());
    }
    Ok(json!({"dialect":"postgres","sqlMode":"on","schema":schema}))
}

impl Service {
    pub async fn plan(
        &self,
        client: &Client,
        source: Source,
        tables: Vec<String>,
    ) -> Result<Value> {
        let plan = match timeout(
            Duration::from_secs(15),
            Plan::inspect(client, &source, tables),
        )
        .await
        {
            Ok(plan) => plan?,
            Err(_) => {
                crate::query::cancel_and_rollback(client)
                    .await
                    .map_err(|err| format!("读取预演范围超时 · 未能确认只读事务已结束 · {err}"))?;
                return Err("读取预演范围超时".into());
            }
        };
        let mut info = plan.description();
        info["tlsVerified"] = json!(client.verified_tls());
        self.remember(source, plan, None)?
            .attach(&mut info, "planId");
        Ok(info)
    }

    pub async fn run(
        &self,
        client: &Client,
        source: Source,
        request: Request,
    ) -> Result<Value, crate::query::Failure> {
        let started = Instant::now();
        let job = self.register(&request.query_id)?;
        let plan = self.take(&request.plan_id, &source, false)?.plan;
        let (rows, program) = match (
            &request.task,
            &request.patch,
            request.table.as_ref(),
            request.row_count,
        ) {
            (Task::Repair, Some(patch), None, None) => {
                (None, Some(replay::compile(&request.sql, patch)?))
            }
            (Task::Import | Task::Inspect, None, Some(name), Some(count)) => (
                Some(insert::checked(&plan, &request.sql, name, count)?),
                None,
            ),
            _ => return Err("预演请求与任务不匹配".into()),
        };
        let env = &plan.catalog.env;
        if env.read_only && (rows.is_some() || program.as_ref().is_some_and(|p| p.writes)) {
            return Err("源库为只读，仅能预演查询".into());
        }
        let snapshot = match job.during(35, plan.snapshot(client, &source, &job)).await {
            Err(message) if matches!(message.as_str(), preview::CANCELLED | preview::TIMEOUT) => {
                // Dropping the COPY/lock future alone leaves its backend
                // running. Cancel and close the read transaction explicitly.
                crate::query::cancel_and_rollback(client)
                    .await
                    .map_err(|err| format!("{message} · 未能确认只读事务已结束 · {err}"))?;
                return Err(message.into());
            }
            result => result?,
        };
        let copied = snapshot.rows;
        let bytes = snapshot.bytes;
        job.phase("start", "", copied);
        job.check()?;
        // Once a container exists every path, including cancellation, goes
        // through remove() before any result or ticket is handed to the UI.
        let mut instance =
            docker::Instance::create_postgres(docker::client()?, &plan.digest, env.major).await?;
        let outcome: Result<Value, crate::query::Failure> = job.during(120, async {
            instance.start().await?;
            let inspect = request.task == Task::Inspect;
            let trial = plan.restore(&mut instance, snapshot, &job, &request.task).await?;
            let version: String = trial
                .query_one("SELECT current_setting('server_version')", &[])
                .await.map_err(error)?.get(0);
            let mut result = job.during(35, async {
                match (program, rows) {
                    (Some(program), _) => replay::run(
                        &program, &trial, &job, &plan, request.compare_rows.then_some(&mut instance),
                    ).await,
                    (_, Some(rows)) if inspect => insert::inspect(&trial, &plan, rows, &job).await.map_err(Into::into),
                    (_, Some(rows)) => {
                        job.phase("import", "", 0);
                        insert::rehearse(&trial, &plan, &request.sql, rows, &request.time_checks).await.map_err(Into::into)
                    }
                    _ => Err("未找到预演内容".into()),
                }
            }).await?;
            result["replica"] = json!({
                "version": version,
                "image": env.image,
                "sourceVersion": env.version,
                "schema": plan.schema,
                "tables": plan.catalog.tables.len(),
                "rows": copied,
                "bytes": bytes,
                "sequences": plan.catalog.tables.iter().map(|t| t.sequences.len()).sum::<usize>()
            });
            Ok(result)
        }).await;
        job.phase("cleanup", "", copied);
        instance.remove().await?;
        job.check()?;
        self.finish(source, plan, request, outcome?, started)
            .map_err(Into::into)
    }

    pub async fn apply(
        &self,
        client: &Client,
        source: Source,
        confirmation: Confirmation,
    ) -> Result<Value> {
        let plan = self.approved(&source, &confirmation)?;
        insert::apply(client, &source, plan, confirmation).await
    }
}
