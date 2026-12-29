//! A plan authorizes a scope to copy, never a source write. Only a successful
//! full INSERT rehearsal can mint a one-use, exact-content confirmation.
mod docker;
mod insert;
mod replay;
mod source;
use crate::ConnectionProfile;
use mysql_async::{prelude::Queryable, Pool};
use serde::Deserialize;
use serde_json::{json, Value};
use source::{Plan, Snapshot};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::{sync::watch, time::timeout};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
const EXPIRED: &str = "预演已失效或目标已改变，请重新预演";
const CANCELLED: &str = "已停止预演，原库未写入";
const LIFE: Duration = Duration::from_secs(600);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Target {
    pub connection_id: String,
    pub database: String,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Source {
    id: String,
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Request {
    plan_id: String,
    query_id: String,
    sql: String,
    #[serde(default)]
    table: Option<String>,
    #[serde(default)]
    row_count: Option<usize>,
    #[serde(default)]
    patch: Option<replay::Patch>,
    task: Task,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Task {
    Import,
    Inspect,
    Repair,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Confirmation {
    ticket: String,
    sql: String,
    table: String,
    row_count: usize,
}

struct Pending {
    id: String,
    issued: Instant,
    source: Source,
    plan: Plan,
    approved: Option<Confirmation>,
}

#[derive(Default)]
struct Store {
    pending: Vec<Pending>,
    job: Option<Arc<Progress>>,
}
#[derive(Default)]
pub(crate) struct Service(Arc<Mutex<Store>>);

struct Progress {
    id: String,
    state: Mutex<Value>,
    stop: watch::Sender<bool>,
}

struct Job {
    registry: Arc<Mutex<Store>>,
    progress: Arc<Progress>,
}

impl Job {
    fn phase(&self, stage: &str, table: &str, count: usize) {
        if let Ok(mut state) = self.progress.state.lock() {
            *state = json!({"stage":stage,"table":table,"count":count});
        }
    }
    async fn during<T>(
        &self,
        seconds: u64,
        f: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        let mut stop = self.progress.stop.subscribe();
        if *stop.borrow() {
            return Err(CANCELLED.into());
        }
        tokio::select! {
            biased;
            _=stop.changed()=>Err(CANCELLED.into()),
            value=timeout(Duration::from_secs(seconds), f)=>value.map_err(|_|"隔离预演超时，已停止，原库未写入".to_string())?,
        }
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        if let Ok(mut store) = self.registry.lock() {
            if store
                .job
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(p, &self.progress))
            {
                store.job = None;
            }
        }
    }
}

impl Service {
    fn store(&self) -> Result<std::sync::MutexGuard<'_, Store>> {
        self.0.lock().map_err(|_| "无法访问预演状态".into())
    }
    fn remember(
        &self,
        source: Source,
        plan: Plan,
        approved: Option<Confirmation>,
    ) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        let mut store = self.store()?;
        store.pending.retain(|entry| entry.issued.elapsed() < LIFE);
        if store.pending.len() >= 6 {
            store.pending.remove(0);
        }
        store.pending.push(Pending {
            id: id.clone(),
            source,
            plan,
            approved,
            issued: Instant::now(),
        });
        let weak = Arc::downgrade(&self.0);
        // No imported rows or credentials persist to disk or the query history.
        tokio::spawn(async move {
            tokio::time::sleep(LIFE).await;
            if let Some(registry) = weak.upgrade() {
                if let Ok(mut store) = registry.lock() {
                    store.pending.retain(|entry| entry.issued.elapsed() < LIFE);
                }
            }
        });
        Ok(id)
    }
    fn take(&self, id: &str, source: &Source, approved: bool) -> Result<Pending> {
        let mut store = self.store()?;
        let idx = store
            .pending
            .iter()
            .position(|entry| {
                entry.id == id
                    && &entry.source == source
                    && entry.approved.is_some() == approved
                    && entry.issued.elapsed() < LIFE
            })
            .ok_or(EXPIRED)?;
        Ok(store.pending.remove(idx))
    }
    pub fn discard(&self, id: &str) -> Result<()> {
        self.store()?.pending.retain(|p| p.id != id);
        Ok(())
    }
    pub fn progress(&self, id: &str) -> Result<Value> {
        let store = self.store()?;
        let Some(job) = store.job.as_ref().filter(|p| p.id == id) else {
            return Ok(Value::Null);
        };
        let state = job.state.lock().map_err(|_| "无法读取预演进度")?.clone();
        Ok(state)
    }
    pub fn cancel(&self, id: &str) -> Result<bool> {
        let store = self.store()?;
        if let Some(job) = store.job.as_ref().filter(|p| p.id == id) {
            job.stop.send_replace(true);
            return Ok(true);
        }
        Ok(false)
    }

    fn register(&self, id: &str) -> Result<Job> {
        let mut store = self.store()?;
        if id.is_empty() || id.len() > 160 || store.job.is_some() {
            return Err("有其他隔离预演正在运行，请稍后重试".into());
        }
        let progress = Arc::new(Progress {
            id: id.into(),
            state: Mutex::new(json!({"stage":"check"})),
            stop: watch::channel(false).0,
        });
        store.job = Some(progress.clone());
        Ok(Job {
            registry: self.0.clone(),
            progress,
        })
    }

    pub async fn plan(&self, pool: &Pool, source: Source, tables: Vec<String>) -> Result<Value> {
        let plan = timeout(
            Duration::from_secs(15),
            Plan::inspect(pool, &source.database, tables),
        )
        .await
        .map_err(|_| "读取预演范围超时")??;
        let mut info = plan.description();
        info["planId"] = json!(self.remember(source, plan, None)?);
        info["validForMs"] = json!(LIFE.as_millis());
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
        if *job.progress.stop.borrow() {
            return Err(CANCELLED.into());
        }
        let mut instance =
            docker::Instance::create(docker::client()?, &plan.digest, env.maria(), env.lower)
                .await?;
        let outcome = job
            .during(120, async {
                instance.start().await?;
                let mut conn = plan.restore(&mut instance, snapshot, &job).await?;
                let version: Option<String> = conn
                    .query_first("SELECT VERSION()")
                    .await
                    .map_err(source::db_error)?;
                let mut result = job
                    .during(35, async {
                        if let Some(program) = program {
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
                result["replica"] = json!({
                    "version": version, "image": env.image, "sourceVersion": env.version,
                    "tables": plan.schema.tables.len(), "rows": copied, "bytes": bytes
                });
                Ok(result)
            })
            .await;
        job.phase("cleanup", "", copied);
        instance.remove().await?;
        if *job.progress.stop.borrow() {
            return Err(CANCELLED.into());
        }
        let mut result = outcome?;
        if request.task == Task::Import {
            let approval = Confirmation {
                ticket: String::new(),
                sql: request.sql,
                table: request.table.ok_or(EXPIRED)?,
                row_count: request.row_count.ok_or(EXPIRED)?,
            };
            result["ticket"] = json!(self.remember(source, plan, Some(approval))?);
            result["validForMs"] = json!(LIFE.as_millis());
        }
        result["elapsedMs"] = json!(started.elapsed().as_secs_f64() * 1000.);
        Ok(result)
    }

    pub async fn apply(
        &self,
        pool: &Pool,
        source: Source,
        confirmation: Confirmation,
    ) -> Result<Value> {
        let pending = self.take(&confirmation.ticket, &source, true)?;
        let review = pending.approved.ok_or(EXPIRED)?;
        if review.sql != confirmation.sql
            || review.table != confirmation.table
            || review.row_count != confirmation.row_count
        {
            return Err(EXPIRED.into());
        }
        insert::apply(
            pool,
            pending.plan,
            &review.sql,
            &review.table,
            review.row_count,
        )
        .await
    }
}

#[cfg(test)]
mod tests;
