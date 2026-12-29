//! A narrow IPC boundary for opt-in inference. This service has no handle to
//! any database, connection profile, editor, row data or query history.
mod protocol;
const DOCKER: &str = "docker://model-runner";
mod settings;
#[cfg(test)]
mod tests;
use protocol::Input;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use settings::{Draft, ModelListRequest, Vault};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;

type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Settings,
    DockerModels,
    ListModels {
        id: String,
        request: ModelListRequest,
    },
    Save {
        draft: Draft,
    },
    Test {
        id: String,
        draft: Draft,
    },
    Suggest {
        id: String,
        revision: String,
        input: Input,
    },
    Cancel {
        id: String,
    },
}

enum Prepared {
    View(Value),
    Models {
        url: reqwest::Url,
        key: String,
        timeout: u64,
    },
    Call {
        url: reqwest::Url,
        key: String,
        model: String,
        timeout: u64,
        input: Option<Box<Input>>,
    },
}

#[derive(Default)]
pub struct Service {
    vault: Arc<Mutex<Vault>>,
    active: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

struct Pending<'a>(&'a Service, &'a str);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.active.lock() {
            active.remove(self.1);
        }
    }
}

impl Service {
    pub async fn dispatch(&self, path: PathBuf, action: Action) -> Result<Value> {
        let id = match &action {
            Action::DockerModels => return protocol::docker_models().await,
            Action::Cancel { id } => {
                let mut active = self.active.lock().map_err(|_| "模型状态不可用")?;
                if let Some(pending) = active.get_mut(id) {
                    let (empty, _) = oneshot::channel();
                    let _ = std::mem::replace(pending, empty).send(());
                }
                return Ok(json!(true));
            }
            Action::Suggest { id, .. }
            | Action::Test { id, .. }
            | Action::ListModels { id, .. } => Some(id.clone()),
            _ => None,
        };
        let vault = self.vault.clone();
        let work = async move {
            // File I/O and Keychain prompts never run on the async executor.
            let prepared = tokio::task::spawn_blocking(move || {
                vault
                    .lock()
                    .map_err(|_| "模型配置不可用")?
                    .prepare(&path, action)
            })
            .await
            .map_err(|_| "读取模型配置失败")??;
            match prepared {
                Prepared::View(value) => Ok(value),
                Prepared::Models { url, key, timeout } => {
                    protocol::list_models(url, key, timeout).await
                }
                Prepared::Call {
                    url,
                    key,
                    model,
                    timeout,
                    input,
                } => protocol::chat(url, key, model, timeout, input.as_deref()).await,
            }
        };
        let Some(id) = id else {
            return work.await;
        };
        let (sender, cancel) = oneshot::channel();
        {
            let mut active = self.active.lock().map_err(|_| "模型状态不可用")?;
            if id.is_empty() || id.len() > 128 || active.contains_key(&id) || active.len() >= 4 {
                return Err("模型请求重复或并发过多，请稍后重试".into());
            }
            active.insert(id.clone(), sender);
        }
        let _guard = Pending(self, &id);
        tokio::select! { biased;
            _ = cancel => Err("已停止模型请求".into()),
            result = work => result,
        }
    }
}
