//! Only the public configuration is serializable to the renderer. Never
//! use a database connection's keyring entry for a model credential.
use super::*;
use reqwest::Url;
use std::path::Path;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    enabled: bool,
    endpoint: String,
    model: String,
    timeout_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: "http://127.0.0.1:11434/v1".into(),
            model: String::new(),
            timeout_secs: 60,
        }
    }
}

impl Config {
    fn check(&mut self, require_model: bool) -> Result<Url> {
        self.endpoint = self.endpoint.trim().trim_end_matches('/').into();
        self.model = self.model.trim().into();
        if (require_model || self.enabled) && self.model.is_empty() {
            return Err("请填写服务实际提供的模型名称".into());
        }
        if self.model.len() > 256
            || self.model.contains(char::is_control)
            || !(5..=180).contains(&self.timeout_secs)
        {
            return Err("模型名最长 256 字节，超时须在 5 到 180 秒之间".into());
        }
        if self.endpoint == DOCKER {
            if self.model.contains("..")
                || self.model.starts_with('/')
                || !self
                    .model
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"./:_-".contains(&c))
            {
                return Err("请使用已在 Docker 中安装的模型名".into());
            }
            return Url::parse(DOCKER).map_err(|_| "Docker 模型地址无效".into());
        }
        let invalid = "请填写不含账号、密钥、查询参数或片段的模型服务地址";
        if self.endpoint.len() > 2048
            || self.endpoint.contains(char::is_whitespace)
            || self.endpoint.contains(['\\', '@'])
            || self.endpoint.contains(char::is_control)
            || !self.endpoint.contains("://")
        {
            return Err(invalid.into());
        }
        let mut url = Url::parse(&self.endpoint).map_err(|_| invalid)?;
        if url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid.into());
        }
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if url.scheme() != "https" && !(local && url.scheme() == "http") {
            return Err("远程模型必须使用 HTTPS。HTTP 仅限 localhost、127.0.0.1 或 [::1]".into());
        }
        let path = url.path().trim_end_matches('/');
        if path.is_empty() {
            url.set_path("/v1/chat/completions");
        } else if !path.ends_with("/chat/completions") {
            url.set_path(&format!("{path}/chat/completions"));
        }
        Ok(url)
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
enum KeyMode {
    #[default]
    None,
    Session,
    Keychain,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    config: Config,
    revision: String,
    key_mode: KeyMode,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Credential {
    Keep,
    Remove,
    Replace { key: String, persist: bool },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    config: Config,
    revision: String,
    credential: Credential,
}

// No model ID or prompt is required to discover models. A list request
// cannot change the stored configuration or authorize a new key binding.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelListRequest {
    revision: String,
    endpoint: String,
    reviewed_url: String,
    timeout_secs: u64,
    credential: Credential,
}

#[derive(Serialize, Deserialize)]
struct Secret {
    endpoint: String,
    key: String,
}

#[derive(Default)]
pub(super) struct Vault {
    session: Option<(String, Secret)>,
    #[cfg(test)]
    simulated: HashMap<String, String>,
}

const KEY_ERROR: &str = "无法访问系统钥匙串，请重新输入密钥或选择仅本次使用";
#[cfg(not(test))]
fn entry(id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("com.dbstudio.desktop.ai", id).map_err(|_| KEY_ERROR.into())
}

impl Vault {
    fn store(&mut self, id: &str, value: &str) -> Result<()> {
        #[cfg(test)]
        {
            self.simulated.insert(id.into(), value.into());
            Ok(())
        }
        #[cfg(not(test))]
        {
            entry(id)?.set_password(value).map_err(|_| KEY_ERROR.into())
        }
    }

    fn fetch(&self, id: &str) -> Result<String> {
        #[cfg(test)]
        {
            self.simulated.get(id).cloned().ok_or(KEY_ERROR.into())
        }
        #[cfg(not(test))]
        {
            entry(id)?.get_password().map_err(|_| KEY_ERROR.into())
        }
    }

    fn forget(&mut self, id: &str) -> bool {
        #[cfg(test)]
        {
            self.simulated.remove(id);
            true
        }
        #[cfg(not(test))]
        {
            entry(id).is_ok_and(|e| {
                matches!(e.delete_credential(), Ok(()) | Err(keyring::Error::NoEntry))
            })
        }
    }

    fn read(&self, path: &Path) -> Result<Saved> {
        let saved: Saved = match std::fs::read(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Saved::default()),
            Err(_) => return Err("读取模型配置失败".into()),
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "模型配置文件损坏")?,
        };
        if uuid::Uuid::parse_str(&saved.revision).is_err() {
            return Err("模型配置版本无效".into());
        }
        Ok(saved)
    }

    fn view(&self, saved: &Saved) -> Result<Value> {
        let mut data = serde_json::to_value(saved).map_err(|_| "无法读取模型设置")?;
        data["hasKey"] = json!(match saved.key_mode {
            KeyMode::None => false,
            KeyMode::Keychain => true,
            KeyMode::Session => self
                .session
                .as_ref()
                .is_some_and(|(id, _)| id == &saved.revision),
        });
        Ok(data)
    }

    fn resolve(
        &self,
        saved: &Saved,
        credential: Credential,
        endpoint: &str,
    ) -> Result<(KeyMode, String)> {
        if endpoint == DOCKER
            && !matches!(credential, Credential::Remove)
            && !(matches!(credential, Credential::Keep) && saved.key_mode == KeyMode::None)
        {
            return Err("Docker 本机接口无需密钥，请先移除原密钥".into());
        }
        let (mode, secret) = match credential {
            Credential::Keep => {
                let secret = match saved.key_mode {
                    KeyMode::None => return Ok((KeyMode::None, String::new())),
                    KeyMode::Session => {
                        let Some((id, secret)) = &self.session else {
                            return Err("会话密钥已失效，请在模型设置中重新填写".into());
                        };
                        if id != &saved.revision || secret.endpoint != endpoint {
                            return Err("地址已更改，请重新填写密钥".into());
                        }
                        return Ok((KeyMode::Session, secret.key.clone()));
                    }
                    KeyMode::Keychain => {
                        serde_json::from_str::<Secret>(&self.fetch(&saved.revision)?)
                            .map_err(|_| KEY_ERROR)?
                    }
                };
                if secret.endpoint != endpoint {
                    return Err("服务地址已改变，原密钥不会发送到新地址".into());
                }
                (saved.key_mode, secret.key)
            }
            Credential::Remove => return Ok((KeyMode::None, String::new())),
            Credential::Replace { key, persist } => (
                if persist {
                    KeyMode::Keychain
                } else {
                    KeyMode::Session
                },
                key,
            ),
        };
        if secret.is_empty() || secret.len() > 4096 || !secret.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err("密钥格式无效，请检查空格和换行".into());
        }
        Ok((mode, secret))
    }

    fn save(&mut self, path: &Path, old: &Saved, draft: Draft) -> Result<Value> {
        let Draft {
            mut config,
            revision,
            credential,
        } = draft;
        verify_revision(&revision, old)?;
        config.check(false)?;
        let keep = matches!(credential, Credential::Keep);
        if keep && old.key_mode != KeyMode::None && config.endpoint != old.config.endpoint {
            return Err("地址已改变，请清除原密钥或输入新密钥".into());
        }
        let (key_mode, key) = self.resolve(old, credential, &config.endpoint)?;
        let secret = Secret {
            endpoint: config.endpoint.clone(),
            key,
        };
        let saved = Saved {
            config,
            key_mode,
            revision: uuid::Uuid::new_v4().to_string(),
        };
        let data = serde_json::to_vec_pretty(&saved).map_err(|_| "模型配置序列化失败")?;
        if key_mode == KeyMode::Keychain {
            self.store(
                &saved.revision,
                &serde_json::to_string(&secret).map_err(|_| KEY_ERROR)?,
            )?;
        }
        if crate::atomic_replace(path, &data).is_err() {
            if key_mode == KeyMode::Keychain {
                self.forget(&saved.revision);
            }
            return Err("无法保存模型设置，已保留上次配置".into());
        }
        self.session = (key_mode == KeyMode::Session).then(|| (saved.revision.clone(), secret));
        let mut view = self.view(&saved)?;
        if old.key_mode == KeyMode::Keychain && !self.forget(&old.revision) {
            view["warning"] = json!("配置已保存，旧密钥未能从系统钥匙串中删除，请在钥匙串中检查 com.dbstudio.desktop.ai");
        }
        Ok(view)
    }

    pub(super) fn prepare(&mut self, path: &Path, action: Action) -> Result<Prepared> {
        let saved = self.read(path)?;
        let (mut config, credential, input) = match action {
            Action::Settings => return self.view(&saved).map(Prepared::View),
            Action::Save { draft } => return self.save(path, &saved, draft).map(Prepared::View),
            Action::ListModels { request, .. } => {
                verify_revision(&request.revision, &saved)?;
                let mut config = Config {
                    endpoint: request.endpoint,
                    timeout_secs: request.timeout_secs,
                    ..Config::default()
                };
                let chat = config.check(false)?;
                if config.endpoint == DOCKER {
                    return Err("请使用 Docker 本机模型列表".into());
                }
                // Derive the route from the same validated base as chat.
                // The URL shown in the dialog is only a consistency check.
                let url = chat.join("../models").map_err(|_| "模型列表地址无效")?;
                if url.as_str() != request.reviewed_url {
                    return Err("模型列表地址已改变，请重新核对".into());
                }
                let (_, key) = self.resolve(&saved, request.credential, &config.endpoint)?;
                return Ok(Prepared::Models {
                    url,
                    key,
                    timeout: config.timeout_secs,
                });
            }
            Action::Test { draft, .. } => {
                verify_revision(&draft.revision, &saved)?;
                (draft.config, draft.credential, None)
            }
            Action::Suggest {
                revision, input, ..
            } => {
                verify_revision(&revision, &saved)?;
                if !saved.config.enabled {
                    return Err("请先启用 AI 模型".into());
                }
                input.validate()?;
                (
                    saved.config.clone(),
                    Credential::Keep,
                    Some(Box::new(input)),
                )
            }
            Action::DockerModels | Action::Cancel { .. } => return Err("请求已取消".into()),
        };
        let url = config.check(true)?;
        let (_, key) = self.resolve(&saved, credential, &config.endpoint)?;
        Ok(Prepared::Call {
            url,
            key,
            model: config.model,
            timeout: config.timeout_secs,
            input,
        })
    }
}

fn verify_revision(revision: &str, old: &Saved) -> Result<()> {
    if revision == old.revision {
        Ok(())
    } else {
        Err("模型配置已改变，请重新打开窗口确认服务地址".into())
    }
}
