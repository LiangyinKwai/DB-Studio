//! In-memory, source-bound plans, cancellation and one-use confirmations.
//! Each engine has an independent registry. No connection credentials or
//! imported rows are persisted in the workspace or on disk.
pub(crate) mod sample;
pub(crate) mod script;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::{oneshot, watch};
use tokio::time::timeout;
use uuid::Uuid;

pub(crate) const MAX_TABLES: usize = 12;
pub(crate) const MAX_ROWS: usize = 20_000;
pub(crate) const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_PENDING: usize = 6;

pub(crate) type Result<T, E = String> = std::result::Result<T, E>;
pub(crate) const EXPIRED: &str = "预演已失效或目标已改变，请重新预演";
pub(crate) const TIMEOUT: &str = "隔离预演超时，已停止，原库未写入";
pub(crate) const CANCELLED: &str = "已停止预演，原库未写入";
pub(crate) const LIFE: Duration = Duration::from_secs(600);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Request {
    pub plan_id: String,
    pub query_id: String,
    pub sql: String,
    #[serde(default)]
    pub table: Option<String>,
    #[serde(default)]
    pub row_count: Option<usize>,
    #[serde(default)]
    pub patch: Option<Patch>,
    // Opt in on the copy consent screen. Only PostgreSQL write repairs
    // may return row values beyond explicit SQL result sets.
    #[serde(default)]
    pub compare_rows: bool,
    #[serde(default)]
    pub time_checks: Vec<TimeCheck>,
    pub task: Task,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TimeCheck {
    pub row: usize,
    pub field: String,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Task {
    Import,
    Inspect,
    Repair,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Confirmation {
    pub ticket: String,
    pub sql: String,
    pub table: String,
    pub row_count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Patch {
    pub from: usize,
    pub to: usize,
    pub sql: String,
    pub number: usize,
    pub transaction_script: bool,
    pub read_only: bool,
    pub sql_mode: String,
}
// The UI and the native check share an issuance time. Starting the UI timer
// after an IPC round trip would extend the apparent approval window.
pub(crate) struct Receipt {
    id: String,
    expires_at_ms: u128,
}

impl Receipt {
    pub(crate) fn attach(self, report: &mut Value, key: &str) {
        report[key] = json!(self.id);
        report["validForMs"] = json!(LIFE.as_millis());
        report["expiresAtMs"] = json!(self.expires_at_ms);
    }
}

pub(crate) struct Pending<S, P> {
    pub id: String,
    pub issued: Instant,
    issued_wall: SystemTime,
    _release: oneshot::Sender<()>,
    source: S,
    pub plan: P,
    pub approved: Option<Confirmation>,
}

impl<S, P> Pending<S, P> {
    // Monotonic time can pause on laptop sleep. Check wall time too, but
    // never let a clock adjustment extend the monotonic ten-minute window.
    fn valid(&self) -> bool {
        self.issued.elapsed() < LIFE && self.issued_wall.elapsed().is_ok_and(|age| age < LIFE)
    }
}

pub(crate) struct Store<S, P> {
    pub pending: Vec<Pending<S, P>>,
    job: Option<Arc<Progress>>,
}
pub(crate) struct Registry<S, P>(Arc<Mutex<Store<S, P>>>);
impl<S, P> Default for Registry<S, P> {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Store {
            pending: Vec::new(),
            job: None,
        })))
    }
}

struct Progress {
    id: String,
    state: Mutex<Value>,
    stop: watch::Sender<bool>,
}

pub(crate) struct Job<S, P> {
    registry: Arc<Mutex<Store<S, P>>>,
    progress: Arc<Progress>,
}

impl<S, P> Job<S, P> {
    pub fn check(&self) -> Result<()> {
        if *self.progress.stop.borrow() {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }
    pub fn phase(&self, stage: &str, table: &str, count: usize) {
        if let Ok(mut state) = self.progress.state.lock() {
            *state = json!({"stage":stage,"table":table,"count":count});
        }
    }
    pub async fn during<T, E: From<String>>(
        &self,
        seconds: u64,
        f: impl std::future::Future<Output = Result<T, E>>,
    ) -> Result<T, E> {
        let mut stop = self.progress.stop.subscribe();
        if *stop.borrow() {
            return Err(CANCELLED.to_owned().into());
        }
        tokio::select! {
            biased;
            _=stop.changed()=>Err(CANCELLED.to_owned().into()),
            value=timeout(Duration::from_secs(seconds), f)=>value.map_err(|_|TIMEOUT.to_string())?,
        }
    }
}
impl<S, P> Drop for Job<S, P> {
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

impl<S: PartialEq + Send + 'static, P: Send + 'static> Registry<S, P> {
    pub fn store(&self) -> Result<std::sync::MutexGuard<'_, Store<S, P>>> {
        self.0.lock().map_err(|_| "无法访问预演状态".into())
    }
    pub fn remember(&self, source: S, plan: P, approved: Option<Confirmation>) -> Result<Receipt> {
        let id = Uuid::new_v4().to_string();
        let mut store = self.store()?;
        store.pending.retain(Pending::valid);
        if store.pending.len() >= MAX_PENDING {
            store.pending.remove(0);
        }
        let (release, released) = oneshot::channel();
        let issued_wall = SystemTime::now();
        let expires_at_ms = issued_wall
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| "请检查本机时间后重新预演")?
            .as_millis()
            + LIFE.as_millis();
        store.pending.push(Pending {
            _release: release,
            issued_wall,
            id: id.clone(),
            source,
            plan,
            approved,
            issued: Instant::now(),
        });
        let weak = Arc::downgrade(&self.0);
        // Consuming, discarding or evicting a plan also releases its timer.
        // A busy workspace should not retain a task per past preview.
        tokio::spawn(async move {
            if timeout(LIFE, released).await.is_ok() {
                return;
            }
            if let Some(registry) = weak.upgrade() {
                if let Ok(mut store) = registry.lock() {
                    store.pending.retain(Pending::valid);
                }
            }
        });
        Ok(Receipt { id, expires_at_ms })
    }
    pub fn take(&self, id: &str, source: &S, approved: bool) -> Result<Pending<S, P>> {
        let mut store = self.store()?;
        store.pending.retain(Pending::valid);
        let idx = store
            .pending
            .iter()
            .position(|entry| {
                entry.id == id && &entry.source == source && entry.approved.is_some() == approved
            })
            .ok_or(EXPIRED)?;
        Ok(store.pending.remove(idx))
    }
    // Reconnecting to an identical host or restoring a previous TLS
    // profile must not revive an earlier copy grant or import ticket.
    pub fn discard_sources(&self, matches: impl Fn(&S) -> bool) -> Result<()> {
        self.store()?
            .pending
            .retain(|entry| !matches(&entry.source));
        Ok(())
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

    pub fn register(&self, id: &str) -> Result<Job<S, P>> {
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

    /// Consume the ticket before checking its payload. A failed write or
    /// mismatched payload always requires a fresh successful rehearsal.
    pub fn approved(&self, source: &S, confirmation: &Confirmation) -> Result<P> {
        let entry = self.take(&confirmation.ticket, source, true)?;
        let expected = entry.approved.ok_or(EXPIRED)?;
        if expected.sql != confirmation.sql
            || expected.table != confirmation.table
            || expected.row_count != confirmation.row_count
        {
            return Err(EXPIRED.into());
        }
        Ok(entry.plan)
    }

    pub fn finish(
        &self,
        source: S,
        plan: P,
        request: Request,
        mut report: Value,
        started: Instant,
    ) -> Result<Value> {
        if request.task == Task::Import {
            let row_count = request.row_count.ok_or(EXPIRED)?;
            if row_count == 0
                || report["direct"].as_u64() != Some(row_count as u64)
                || report.get("issues").is_some()
            {
                return Err("预演结果与导入行数不符，请重新试导入".into());
            }
            let approved = Confirmation {
                ticket: String::new(),
                sql: request.sql,
                table: request.table.ok_or(EXPIRED)?,
                row_count,
            };
            self.remember(source, plan, Some(approved))?
                .attach(&mut report, "ticket");
        }
        report["elapsedMs"] = json!(started.elapsed().as_secs_f64() * 1000.);
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestStore = Registry<&'static str, u8>;

    #[tokio::test]
    async fn bounded_one_shot_plans_expire_by_either_clock() {
        let svc = TestStore::default();
        let first = svc.remember("a", 1, None).unwrap();
        let issued_wall = svc.store().unwrap().pending[0].issued_wall;
        assert_eq!(
            first.expires_at_ms,
            issued_wall
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis()
                + 600_000
        );
        for _ in 0..MAX_PENDING {
            svc.remember("a", 2, None).unwrap();
        }
        assert_eq!(svc.store().unwrap().pending.len(), MAX_PENDING);
        assert!(svc.take(&first.id, &"a", false).is_err());

        let id = svc.remember("a", 3, None).unwrap();
        assert!(svc.take(&id.id, &"b", false).is_err());
        assert!(svc.take(&id.id, &"a", true).is_err());
        assert_eq!(svc.take(&id.id, &"a", false).unwrap().plan, 3);
        assert!(svc.take(&id.id, &"a", false).is_err());

        let stale = svc.remember("a", 4, None).unwrap();
        svc.store().unwrap().pending.last_mut().unwrap().issued_wall -= LIFE;
        assert!(svc.take(&stale.id, &"a", false).is_err());
        let old = svc.remember("a", 5, None).unwrap();
        svc.store().unwrap().pending.last_mut().unwrap().issued -= LIFE;
        assert!(svc.take(&old.id, &"a", false).is_err());
        let discarded = svc.remember("a", 6, None).unwrap();
        svc.discard(&discarded.id).unwrap();
        assert!(svc.take(&discarded.id, &"a", false).is_err());
    }

    #[tokio::test]
    async fn disconnect_revokes_copy_grants_and_confirmations_for_only_that_profile() {
        let svc = TestStore::default();
        let copy = svc.remember("dev", 1, None).unwrap();
        let apply = svc
            .remember(
                "dev",
                2,
                Some(Confirmation {
                    ticket: String::new(),
                    sql: "INSERT".into(),
                    table: "items".into(),
                    row_count: 1,
                }),
            )
            .unwrap();
        let other = svc.remember("development", 3, None).unwrap();
        svc.discard_sources(|source| *source == "dev").unwrap();
        assert!(svc.take(&copy.id, &"dev", false).is_err());
        assert!(svc.take(&apply.id, &"dev", true).is_err());
        assert_eq!(svc.take(&other.id, &"development", false).unwrap().plan, 3);
    }

    #[tokio::test]
    async fn incomplete_rehearsal_cannot_authorize_import() {
        let svc = TestStore::default();
        let import = || {
            serde_json::from_value(json!({
                "task":"import","queryId":"q","planId":"p","table":"t","rowCount":2,"sql":"insert"
            }))
            .unwrap()
        };
        for report in [
            json!({}),
            json!({"direct":1}),
            json!({"direct":2,"issues":[]}),
        ] {
            assert!(svc
                .finish("a", 1, import(), report, Instant::now())
                .is_err());
            assert!(svc.store().unwrap().pending.is_empty());
        }
        let result = svc
            .finish("a", 1, import(), json!({"direct":2}), Instant::now())
            .unwrap();
        let confirm = Confirmation {
            sql: "changed".into(),
            table: "t".into(),
            row_count: 2,
            ticket: result["ticket"].as_str().unwrap().into(),
        };
        assert_eq!(svc.approved(&"a", &confirm).unwrap_err(), EXPIRED);
        assert!(svc.store().unwrap().pending.is_empty());
    }

    #[tokio::test]
    async fn cancellation_is_scoped_and_cleanup_releases_the_slot() {
        let svc = TestStore::default();
        let job = svc.register("q").unwrap();
        assert!(svc.register("other").is_err());
        assert!(!svc.cancel("other").unwrap());
        job.phase("copy", "products", 24);
        assert_eq!(svc.progress("q").unwrap()["count"], 24);
        assert!(svc.cancel("q").unwrap());
        assert_eq!(
            job.during(1, async { Ok::<_, String>(()) })
                .await
                .unwrap_err(),
            CANCELLED
        );
        drop(job);
        assert_eq!(svc.progress("q").unwrap(), Value::Null);
        let new = svc.register("other").unwrap();
        assert!(!svc.cancel("q").unwrap());
        assert!(new.check().is_ok());
    }
}
