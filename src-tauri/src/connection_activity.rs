//! Database operations may run in parallel, but a profile cannot be
//! replaced halfway through a BEGIN, a preview or a confirmed write.
use crate::postgres_connection::Client;
use crate::{state_error, ActiveQuery, BackendState};
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

pub(crate) type Gates<T> = Mutex<HashMap<String, Weak<T>>>;
pub(crate) type ProfileGates = Gates<RwLock<()>>;

// Holders and waiters own the lock. Visiting many databases should not
// retain one lock per database for the lifetime of the desktop session.
pub(crate) fn gate<T: Default>(registry: &Gates<T>, key: &str) -> Result<Arc<T>, String> {
    let mut gates = registry
        .lock()
        .map_err(|e| state_error("读取数据库操作锁失败", e))?;
    gates.retain(|_, gate| gate.strong_count() > 0);
    if let Some(gate) = gates.get(key).and_then(Weak::upgrade) {
        return Ok(gate);
    }
    let gate = Arc::new(T::default());
    gates.insert(key.to_string(), Arc::downgrade(&gate));
    Ok(gate)
}

fn has_transaction<T>(sessions: &Mutex<HashMap<String, T>>, id: &str) -> Result<bool, String> {
    let sessions = sessions
        .lock()
        .map_err(|e| state_error("读取事务状态失败", e))?;
    let prefix = format!("{id}\u{1f}");
    Ok(sessions.keys().any(|key| key.starts_with(&prefix)))
}

// Reads and writes share the same query IDs. A dropped future must release
// its ID even if it exits before the normal completion path.
pub(crate) struct RegisteredQuery<'a> {
    state: &'a BackendState,
    id: &'a str,
    pub(crate) active: ActiveQuery,
}

impl RegisteredQuery<'_> {
    pub(crate) async fn finish(&self) {
        // Wait for an in-flight CancelRequest before reusing a connection.
        *self.active.live.lock().await = false;
    }
}

impl Drop for RegisteredQuery<'_> {
    fn drop(&mut self) {
        if let Ok(mut live) = self.active.live.try_lock() {
            *live = false;
        }
        if let Ok(mut queries) = self.state.queries.lock() {
            queries.remove(self.id);
        }
    }
}

impl BackendState {
    pub(crate) fn register_postgres_query<'a>(
        &'a self,
        client: &Client,
        id: &'a str,
    ) -> Result<RegisteredQuery<'a>, String> {
        let active = ActiveQuery {
            token: client.cancel_token(),
            cancelled: Arc::new(AtomicBool::new(false)),
            live: Arc::new(tokio::sync::Mutex::new(true)),
        };
        let mut queries = self
            .queries
            .lock()
            .map_err(|e| state_error("注册查询失败", e))?;
        if queries.contains_key(id) {
            return Err("相同 queryId 的查询仍在执行".into());
        }
        queries.insert(id.to_string(), active.clone());
        Ok(RegisteredQuery {
            state: self,
            id,
            active,
        })
    }

    pub(crate) async fn cancel_postgres_query(&self, id: &str) -> Result<bool, String> {
        let active = self
            .queries
            .lock()
            .map_err(|e| state_error("读取查询状态失败", e))?
            .get(id)
            .cloned();
        match active {
            Some(active) => crate::cancel_postgres_query(&active).await,
            None => Ok(false),
        }
    }

    // Fail fast rather than queue a command against a different server.
    pub(crate) fn access_profile(&self, id: &str) -> Result<OwnedRwLockReadGuard<()>, String> {
        gate(&self.profile_gates, id)?
            .try_read_owned()
            .map_err(|_| "连接正在断开或更改配置，请核对目标后重试".to_owned())
    }

    pub(crate) fn lock_profile(&self, id: &str) -> Result<OwnedRwLockWriteGuard<()>, String> {
        gate(&self.profile_gates, id)?
            .try_write_owned()
            .map_err(|_| "该连接有操作正在执行，请完成后再试".to_owned())
    }

    pub(crate) fn edit_profile(&self, id: &str) -> Result<OwnedRwLockWriteGuard<()>, String> {
        let exclusive = self.lock_profile(id)?;
        if has_transaction(&self.transactions, id)?
            || has_transaction(&self.mysql_transactions, id)?
        {
            return Err("请先提交或回滚该连接下的所有手动事务，再修改或删除连接".into());
        }
        Ok(exclusive)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_changes_are_exclusive_per_connection_and_do_not_queue() {
        let state = BackendState::default();
        let first = state.access_profile("dev").unwrap();
        let parallel = state.access_profile("dev").unwrap();
        let other = state.edit_profile("development").unwrap();
        assert!(state.edit_profile("dev").is_err());
        assert!(state.access_profile("development").is_err());
        drop(first);
        assert!(state.lock_profile("dev").is_err());
        drop(parallel);
        let edit = state.edit_profile("dev").unwrap();
        assert!(state.access_profile("dev").is_err());
        assert!(state.edit_profile("dev").is_err());
        drop((edit, other));
        let _again = state.access_profile("dev").unwrap();
        assert_eq!(state.profile_gates.lock().unwrap().len(), 1);
    }

    #[test]
    fn transaction_check_includes_non_default_databases_and_exact_profile_only() {
        let sessions = Mutex::new(HashMap::from([
            (crate::transaction_key("dev", Some("reports"), "app"), ()),
            (crate::transaction_key("mysql", None, ""), ()),
        ]));
        assert!(has_transaction(&sessions, "dev").unwrap());
        assert!(has_transaction(&sessions, "mysql").unwrap());
        assert!(!has_transaction(&sessions, "de").unwrap());
        assert!(!has_transaction(&sessions, "dev2").unwrap());
    }
}
