//! Docker Desktop transport for a single rehearsal. No published port, host
//! mount, Docker context, user-supplied image, or shell interpolation.
use super::Result;
use mysql_async::{Conn, OptsBuilder};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

const API: &str = "http://localhost/v1.44";
const UNAVAILABLE: &str = "未连接本机 Docker Desktop，请检查 Docker 是否在运行";
const LABEL: &str = "com.keybay.preview";
const EXPIRE: &str = "180";
const RELAY: &str = r#"
# The temporary initialization daemon has networking disabled. Only the final
# server accepts connections on the private loopback inside this container.
for ((i=0;i<240;i++)); do
  # mysql_async sees a Unix socket but the daemon sees loopback. Populate
  # MySQL's authentication cache using the image's native TLS client before
  # mysql_async connects. MariaDB uses its native challenge on loopback.
  if [[ -x /usr/bin/mysql && ! -x /usr/bin/mariadb ]]; then
    if ! /usr/bin/mysql --no-defaults --protocol=TCP -h127.0.0.1 -u"$KB_USER" --ssl-mode=REQUIRED -e 'SELECT 1' >/dev/null 2>&1; then
      sleep 0.25
      continue
    fi
  fi
  if { exec 3<>/dev/tcp/127.0.0.1/3306; } 2>/dev/null; then
    cat <&3 &
    reader=$!
    cat >&3
    kill "$reader" 2>/dev/null || :
    exit 0
  fi
  sleep 0.25
done
exit 1
"#;

pub(super) fn client() -> Result<Client> {
    #[cfg(not(unix))]
    return Err("Docker 隔离预演目前需要本机 Unix 套接字".into());
    #[cfg(unix)]
    {
        use std::path::PathBuf;
        let home = std::env::var_os("HOME").ok_or(UNAVAILABLE)?;
        let path = PathBuf::from(home).join(".docker/run/docker.sock");
        let path = if path.exists() {
            path
        } else {
            PathBuf::from("/var/run/docker.sock")
        };
        let _ = rustls::crypto::ring::default_provider().install_default();
        Client::builder()
            .unix_socket(path)
            .http1_only()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(12))
            .connect_timeout(Duration::from_secs(4))
            .build()
            .map_err(|_| UNAVAILABLE.into())
    }
}

fn id(value: &Value) -> Result<&str> {
    value["Id"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|x| x.is_ascii_hexdigit()))
        .ok_or_else(|| "Docker 没有返回有效实例标识".to_string())
}

pub(super) async fn local_image(client: &Client, tag: &str) -> Result<String> {
    let response = client
        .get(format!("{API}/images/{tag}/json"))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if response.status() == StatusCode::NOT_FOUND {
        return Err(format!("本机缺少同版本镜像，请先运行 docker pull {tag}"));
    }
    if !response.status().is_success() {
        return Err(UNAVAILABLE.into());
    }
    let image: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
    let digest = image["Id"].as_str().ok_or(UNAVAILABLE)?;
    if digest.len() != 71
        || !digest.starts_with("sha256:")
        || !digest[7..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("无法确认本机镜像标识".into());
    }
    Ok(digest.to_owned())
}

// Verify what the daemon actually started before sending any table DDL or
// rows. A local image can request additional volumes in its own metadata.
fn isolated(info: &Value, digest: &str) -> bool {
    let host = &info["HostConfig"];
    info["Image"] == digest
        && info["State"]["Running"] == true
        && host["NetworkMode"] == "none"
        && host["AutoRemove"] == true
        && host["ReadonlyRootfs"] == true
        && host["Privileged"] == false
        && host["PublishAllPorts"] == false
        && (host["PortBindings"].is_null()
            || host["PortBindings"]
                .as_object()
                .is_some_and(|ports| ports.is_empty()))
        && host["Tmpfs"]["/var/lib/mysql"].is_string()
        && info["Mounts"]
            .as_array()
            .is_some_and(|mounts| mounts.iter().all(|mount| mount["Type"] == "tmpfs"))
}

pub(super) struct Instance {
    client: Client,
    digest: String,
    container: String,
    secret: String,
    worker_key: String,
    relay: Option<tokio::task::JoinHandle<()>>,
}

impl Instance {
    pub(super) async fn create(
        client: Client,
        digest: &str,
        maria: bool,
        lower_case: u8,
    ) -> Result<Self> {
        let secret = Uuid::new_v4().simple().to_string();
        let name = format!("keybay-preview-{}", Uuid::new_v4().simple());
        let server = if maria { "mariadbd" } else { "mysqld" };
        // Use the inspected digest, so retagging an image during confirmation
        // cannot change the image that receives the snapshot.
        let body = json!({
            "Image":digest, "Labels":{(LABEL):"mysql"},
            "Entrypoint":["/usr/bin/timeout","-k","5",EXPIRE,"/usr/local/bin/docker-entrypoint.sh"],
            "Cmd":[server,"--skip-log-bin","--local-infile=0","--bind-address=127.0.0.1",
                   "--innodb-buffer-pool-size=64M","--max-connections=12","--skip-name-resolve",
                   format!("--lower-case-table-names={lower_case}")],
            "Env":[format!("MYSQL_ROOT_PASSWORD={secret}"),"MYSQL_ROOT_HOST=127.0.0.1"],
            "HostConfig":{
                "NetworkMode":"none","AutoRemove":true,"ReadonlyRootfs":true,
                "Memory":805306368,"MemorySwap":805306368,"NanoCpus":2000000000_i64,
                "PidsLimit":192,"SecurityOpt":["no-new-privileges:true"],
                "LogConfig":{"Type":"none"},
                "Tmpfs":{"/var/lib/mysql":"rw,noexec,nosuid,nodev,size=448m",
                         "/run/mysqld":"rw,nosuid,nodev,size=8m,mode=1777",
                         "/tmp":"rw,noexec,nosuid,nodev,size=64m,mode=1777"}
            }
        });
        let response = client
            .post(format!("{API}/containers/create?name={name}"))
            .json(&body)
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if !response.status().is_success() {
            return Err(format!(
                "Docker 创建隔离实例失败（{}），请检查镜像与本机资源",
                response.status()
            ));
        }
        let value: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
        let container = id(&value)?.to_owned();
        Ok(Self {
            client,
            digest: digest.into(),
            container,
            secret,
            worker_key: Uuid::new_v4().simple().to_string(),
            relay: None,
        })
    }

    pub(super) async fn start(&self) -> Result<()> {
        let response = self
            .client
            .post(format!("{API}/containers/{}/start", self.container))
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if response.status() != StatusCode::NO_CONTENT {
            return Err("Docker 实例启动失败，请检查可用内存与镜像".into());
        }
        let info: Value = self
            .client
            .get(format!("{API}/containers/{}/json", self.container))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| UNAVAILABLE)?
            .json()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if !isolated(&info, &self.digest) {
            return Err("无法确认副本的网络和存储隔离，已停止预演，未传入表数据".into());
        }
        Ok(())
    }

    /// Only fixed commands run in the container. Database bytes travel through
    /// the Engine exec stream, never through CLI arguments or a client shell.
    #[cfg(unix)]
    pub(super) async fn connect(&mut self, user: Option<&str>) -> Result<Conn> {
        use std::os::unix::fs::DirBuilderExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;

        let account = user.unwrap_or("root");
        let secret = if user.is_some() {
            &self.worker_key
        } else {
            &self.secret
        };
        const DISCONNECTED: &str = "无法连接 Docker 内的临时数据库，请检查镜像及可用内存";
        let response = self
            .client
            .post(format!("{API}/containers/{}/exec", self.container))
            .json(
                &json!({"AttachStdin":true,"AttachStdout":true,"AttachStderr":true,"Tty":false,
                         "User":"mysql","Env":[format!("KB_USER={account}"),format!("MYSQL_PWD={secret}")],"Cmd":["/bin/bash","-c",RELAY]}),
            )
            .send()
            .await
            .map_err(|_| DISCONNECTED)?;
        if !response.status().is_success() {
            return Err(DISCONNECTED.into());
        }
        let exec: Value = response.json().await.map_err(|_| DISCONNECTED)?;
        let response = self
            .client
            .post(format!("{API}/exec/{}/start", id(&exec)?))
            .header("Connection", "Upgrade")
            .header("Upgrade", "tcp")
            .json(&json!({"Detach":false,"Tty":false}))
            .send()
            .await
            .map_err(|_| DISCONNECTED)?;
        if response.status() != StatusCode::SWITCHING_PROTOCOLS {
            return Err(DISCONNECTED.into());
        }
        let stream = response.upgrade().await.map_err(|_| DISCONNECTED)?;

        // mysql_async accepts a Unix socket path. Accept a single connection in
        // a 0700 directory, then immediately unlink it. Never listen on host TCP.
        struct Socket(String);
        impl Drop for Socket {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(format!("{}/s", self.0));
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let dir = format!("/tmp/kb-{}", Uuid::new_v4().simple());
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| "无法创建私有通信目录")?;
        let guard = Socket(dir);
        let path = format!("{}/s", guard.0);
        let listener = UnixListener::bind(&path).map_err(|_| "无法建立本机临时连接")?;
        if let Some(relay) = self.relay.take() {
            relay.abort();
        }
        self.relay = Some(tokio::spawn(async move {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            drop(listener);
            drop(guard);
            let (mut input, mut output) = socket.into_split();
            let (mut rx, mut tx) = tokio::io::split(stream);
            let incoming = async {
                // Docker's non-TTY multiplex header is 8 bytes. Forward stdout
                // only, with bounded streaming instead of trusting frame lengths.
                let mut header = [0; 8];
                loop {
                    rx.read_exact(&mut header).await?;
                    if header[0] != 1 {
                        return Err(std::io::Error::other("Docker relay closed"));
                    }
                    let len =
                        u32::from_be_bytes([header[4], header[5], header[6], header[7]]) as u64;
                    if tokio::io::copy(&mut (&mut rx).take(len), &mut output).await? != len {
                        return Ok(());
                    }
                    output.flush().await?;
                }
            };
            tokio::select! {
                _ = incoming => (),
                _ = tokio::io::copy(&mut input,&mut tx) => (),
            }
        }));
        let opts = OptsBuilder::default()
            .socket(Some(path))
            .prefer_socket(false)
            .user(Some(account))
            .pass(Some(secret.clone()))
            .client_found_rows(true);
        Conn::new(opts).await.map_err(|_| DISCONNECTED.into())
    }

    #[cfg(not(unix))]
    pub(super) async fn connect(&mut self, _: Option<&str>) -> Result<Conn> {
        Err(UNAVAILABLE.into())
    }

    pub(super) fn password(&self) -> &str {
        &self.worker_key
    }

    pub(super) async fn remove(mut self) -> Result<()> {
        if let Some(relay) = self.relay.take() {
            relay.abort();
        }
        let removed = remove(&self.client, &self.container).await;
        if removed {
            self.container.clear();
            Ok(())
        } else {
            Err("未能确认 Docker 清理状态，请检查本机 keybay-preview 实例".into())
        }
    }
}

async fn remove(client: &Client, container: &str) -> bool {
    let url = format!("{API}/containers/{container}?force=true&v=true");
    client
        .delete(url)
        .send()
        .await
        .is_ok_and(|r| matches!(r.status(), StatusCode::NO_CONTENT | StatusCode::NOT_FOUND))
}

impl Drop for Instance {
    fn drop(&mut self) {
        if let Some(relay) = self.relay.take() {
            relay.abort();
        }
        if self.container.is_empty() {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (client, id) = (self.client.clone(), self.container.clone());
            runtime.spawn(async move {
                let _ = remove(&client, &id).await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_unexpected_ports_volumes_or_image_before_restore() {
        let mut info = json!({
            "Image":"expected","State":{"Running":true},"Mounts":[],
            "HostConfig":{"NetworkMode":"none","AutoRemove":true,"ReadonlyRootfs":true,
                "Privileged":false,"PublishAllPorts":false,"PortBindings":{},
                "Tmpfs":{"/var/lib/mysql":"rw,noexec"}}
        });
        assert!(isolated(&info, "expected"));
        assert!(!isolated(&info, "different"));
        for (field, value) in [
            ("NetworkMode", json!("bridge")),
            ("PublishAllPorts", json!(true)),
            ("PortBindings", json!({"3306/tcp":[]})),
            ("Tmpfs", json!({})),
            ("AutoRemove", json!(false)),
            ("ReadonlyRootfs", json!(false)),
            ("Privileged", json!(true)),
        ] {
            let mut changed = info.clone();
            changed["HostConfig"][field] = value;
            assert!(!isolated(&changed, "expected"), "{field}");
        }
        info["Mounts"] = json!([{"Type":"volume"}]);
        assert!(!isolated(&info, "expected"));
        info["Mounts"] = json!([{"Type":"bind"}]);
        assert!(!isolated(&info, "expected"));
    }
}
