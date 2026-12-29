//! Docker Desktop transport for a single rehearsal. No published port, host
//! mount, Docker context, user-supplied image, or shell interpolation.
use crate::preview::Result;
use mysql_async::{Conn, OptsBuilder};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

const API: &str = "http://localhost/v1.44";
const UNAVAILABLE: &str = "未连接本机 Docker Desktop，请检查 Docker 是否在运行";
const LABEL: &str = "com.keybay.preview";
const REQUEST: &str = "com.keybay.preview.request";
const EXPIRE: &str = "180";
const DISCONNECTED: &str = "无法连接 Docker 内的临时数据库，请检查镜像及可用内存";
const PG_RELAY: &str = r#"
for ((i=0;i<240;i++)); do
  if pg_isready -q -h 127.0.0.1 -p 5432 -U postgres && { exec 3<>/dev/tcp/127.0.0.1/5432; } 2>/dev/null; then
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
fn isolated(info: &Value, digest: &str, storage: &str) -> bool {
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
        && host["Tmpfs"][storage].is_string()
        && info["Mounts"]
            .as_array()
            .is_some_and(|mounts| mounts.iter().all(|mount| mount["Type"] == "tmpfs"))
}

// A lost create response can leave a container that was never started. In
// that state neither AutoRemove nor the entrypoint time limit will run.
struct PendingCreate {
    client: Option<Client>,
    name: String,
    digest: String,
    request: String,
}

fn unstarted_id<'a>(info: &'a Value, name: &str, digest: &str, request: &str) -> Option<&'a str> {
    if info["Name"] != format!("/{name}")
        || info["Image"] != digest
        || info["Config"]["Labels"][REQUEST] != request
        || info["State"]["Status"] != "created"
        || info["State"]["Running"] != false
    {
        return None;
    }
    id(info).ok()
}

impl Drop for PendingCreate {
    fn drop(&mut self) {
        let (Some(client), Ok(runtime)) =
            (self.client.take(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        let (name, digest, request) =
            (self.name.clone(), self.digest.clone(), self.request.clone());
        runtime.spawn(async move {
            // The daemon might still be provisioning. Never enumerate, delete
            // by name or force-stop an instance after an ambiguous response.
            for delay in [0, 200, 800, 2000] {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                let Ok(response) = client
                    .get(format!("{API}/containers/{name}/json"))
                    .timeout(Duration::from_secs(2))
                    .send()
                    .await
                else {
                    continue;
                };
                if !response.status().is_success() {
                    continue;
                }
                let Ok(info) = response.json::<Value>().await else {
                    continue;
                };
                let Some(container) = unstarted_id(&info, &name, &digest, &request) else {
                    return;
                };
                let removed = client
                    .delete(format!("{API}/containers/{container}?v=true"))
                    .timeout(Duration::from_secs(2))
                    .send()
                    .await;
                if removed
                    .is_ok_and(|r| r.status().is_success() || r.status() == StatusCode::NOT_FOUND)
                {
                    return;
                }
            }
        });
    }
}

pub(super) struct Instance {
    client: Client,
    digest: String,
    container: String,
    storage: &'static str,
    secret: String,
    worker_key: String,
    relays: tokio::task::JoinSet<()>,
}

impl Instance {
    pub(super) async fn create(
        client: Client,
        digest: &str,
        maria: bool,
        lower_case: u8,
    ) -> Result<Self> {
        let secret = Uuid::new_v4().simple().to_string();
        let server = if maria { "mariadbd" } else { "mysqld" };
        let image = json!({
            "Cmd":[server,"--skip-log-bin","--local-infile=0","--bind-address=127.0.0.1",
                   "--innodb-buffer-pool-size=64M","--max-connections=12","--skip-name-resolve",
                   format!("--lower-case-table-names={lower_case}")],
            "Env":[format!("MYSQL_ROOT_PASSWORD={secret}"),"MYSQL_ROOT_HOST=127.0.0.1"],
        });
        let tmpfs = json!({"/var/lib/mysql":"rw,noexec,nosuid,nodev,size=448m",
                        "/run/mysqld":"rw,nosuid,nodev,size=8m,mode=1777"});
        Self::provision(
            client,
            digest,
            secret,
            image,
            tmpfs,
            "/var/lib/mysql",
            "mysql",
        )
        .await
    }

    pub(crate) async fn create_postgres(client: Client, digest: &str, major: u32) -> Result<Self> {
        // Match the image's volume exactly, otherwise Docker can silently
        // allocate an anonymous persistent volume over our tmpfs.
        let storage = if major >= 18 {
            "/var/lib/postgresql"
        } else {
            "/var/lib/postgresql/data"
        };
        let secret = Uuid::new_v4().simple().to_string();
        let image = json!({
            "User":"postgres",
            "Cmd":["postgres","-c","listen_addresses=127.0.0.1","-c","max_connections=12",
                   "-c","shared_buffers=32MB","-c","jit=off","-c","temp_file_limit=64MB",
                   "-c","statement_timeout=25000","-c","log_min_error_statement=panic"],
            "Env":[format!("POSTGRES_PASSWORD={secret}"),format!("PGDATA={storage}/kb"),
                   "POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale=C --auth-host=scram-sha-256"]
        });
        let tmpfs = json!({(storage):"rw,noexec,nosuid,nodev,size=448m,mode=1777",
                        "/var/run/postgresql":"rw,nosuid,nodev,size=8m,mode=1777"});
        Self::provision(client, digest, secret, image, tmpfs, storage, "postgres").await
    }

    async fn provision(
        client: Client,
        digest: &str,
        secret: String,
        mut body: Value,
        mut tmpfs: Value,
        storage: &'static str,
        family: &str,
    ) -> Result<Self> {
        let mut pending = PendingCreate {
            client: Some(client.clone()),
            name: format!("keybay-preview-{}", Uuid::new_v4().simple()),
            digest: digest.into(),
            request: Uuid::new_v4().simple().to_string(),
        };
        // Lock the digest before confirmation. The local tag may change.
        body["Image"] = json!(digest);
        body["Labels"] = json!({(LABEL):family, (REQUEST):pending.request});
        body["Entrypoint"] = json!([
            "/usr/bin/timeout",
            "-k",
            "5",
            EXPIRE,
            "/usr/local/bin/docker-entrypoint.sh"
        ]);
        tmpfs["/tmp"] = json!("rw,noexec,nosuid,nodev,size=64m,mode=1777");
        body["HostConfig"] = json!({
            "NetworkMode":"none","AutoRemove":true,"ReadonlyRootfs":true,
            "Memory":805306368,"MemorySwap":805306368,"NanoCpus":2000000000_i64,
            "PidsLimit":192,"SecurityOpt":["no-new-privileges:true"],
            "LogConfig":{"Type":"none"},"Tmpfs":tmpfs
        });
        let response = client
            .post(format!("{API}/containers/create?name={}", pending.name))
            .json(&body)
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if !response.status().is_success() {
            if response.status().is_client_error() {
                pending.client = None;
            }
            return Err(format!(
                "Docker 创建隔离实例失败（{}），请检查镜像与本机资源",
                response.status()
            ));
        }
        let value: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
        let container = id(&value)?.to_owned();
        pending.client = None; // Instance now owns cleanup by immutable ID.
        Ok(Self {
            client,
            digest: digest.into(),
            container,
            storage,
            secret,
            worker_key: Uuid::new_v4().simple().to_string(),
            relays: tokio::task::JoinSet::new(),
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
        if !isolated(&info, &self.digest, self.storage) {
            return Err("无法确认副本的网络和存储隔离，已停止预演，未传入表数据".into());
        }
        Ok(())
    }

    async fn exec(
        &self,
        user: &str,
        relay: &str,
        environment: Vec<String>,
    ) -> Result<reqwest::Upgraded> {
        let response = self
            .client
            .post(format!("{API}/containers/{}/exec", self.container))
            .json(
                &json!({"AttachStdin":true,"AttachStdout":true,"AttachStderr":true,"Tty":false,
                         "User":user,"Env":environment,"Cmd":["/bin/bash","-c",relay]}),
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
        response.upgrade().await.map_err(|_| DISCONNECTED.into())
    }

    /// PG speaks its normal binary protocol over an in-process duplex stream.
    /// No TCP port or host filesystem socket exists for the temporary database.
    pub(crate) async fn postgres(
        &mut self,
        database: &str,
        worker: bool,
    ) -> Result<tokio_postgres::Client> {
        self.relays.abort_all();
        self.connect_postgres(database, worker).await
    }

    // Keep the worker connected so the read-only observer sees the
    // restored data while the worker's transaction is still uncommitted.
    pub(crate) async fn postgres_observer(
        &mut self,
        database: &str,
    ) -> Result<tokio_postgres::Client> {
        self.connect_postgres(database, true).await
    }

    async fn connect_postgres(
        &mut self,
        database: &str,
        worker: bool,
    ) -> Result<tokio_postgres::Client> {
        let stream = self.exec("postgres", PG_RELAY, vec![]).await?;
        let (client, relay) = tokio::io::duplex(128 * 1024);
        self.relays.spawn(pump(relay, stream));
        let (user, secret) = if worker {
            ("kb_trial", &self.worker_key)
        } else {
            ("postgres", &self.secret)
        };
        let (client, connection) = tokio_postgres::Config::new()
            .user(user)
            .password(secret)
            .dbname(database)
            .ssl_mode(tokio_postgres::config::SslMode::Disable)
            .connect_raw(client, tokio_postgres::NoTls)
            .await
            .map_err(|_| DISCONNECTED)?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    }

    /// Only fixed commands run in the container. Database bytes travel through
    /// the Engine exec stream, never through CLI arguments or a client shell.
    #[cfg(unix)]
    pub(super) async fn connect(&mut self, user: Option<&str>) -> Result<Conn> {
        use std::os::unix::fs::DirBuilderExt;
        use tokio::net::UnixListener;

        let account = user.unwrap_or("root");
        let secret = if user.is_some() {
            &self.worker_key
        } else {
            &self.secret
        };
        let stream = self
            .exec(
                "mysql",
                RELAY,
                vec![format!("KB_USER={account}"), format!("MYSQL_PWD={secret}")],
            )
            .await?;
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
        self.relays.abort_all();
        self.relays.spawn(async move {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            drop(listener);
            drop(guard);
            pump(socket, stream).await;
        });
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
        self.relays.abort_all();
        let removed = remove(&self.client, &self.container).await;
        if removed {
            self.container.clear();
            Ok(())
        } else {
            Err("未能确认 Docker 清理状态，请检查本机 keybay-preview 实例".into())
        }
    }
}

async fn pump(socket: impl AsyncRead + AsyncWrite + Unpin, stream: reqwest::Upgraded) {
    let (mut input, mut output) = tokio::io::split(socket);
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
            let len = u32::from_be_bytes([header[4], header[5], header[6], header[7]]) as u64;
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
        self.relays.abort_all();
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

    #[tokio::test]
    #[ignore = "requires Docker Desktop and local postgres:17 and postgres:18"]
    async fn postgres_isolated_transport() {
        for major in [17, 18] {
            let client = client().unwrap();
            let digest = local_image(&client, &format!("postgres:{major}"))
                .await
                .unwrap();
            let mut db = Instance::create_postgres(client, &digest, major)
                .await
                .unwrap();
            let result=async {
                db.start().await?;
                let pg=db.postgres("postgres",false).await?;
                let row=pg.query_one("SELECT current_setting('server_version_num')::int / 10000, inet_server_addr()::text",&[]).await.map_err(|e|e.to_string())?;
                Ok::<_,String>((row.get::<_,i32>(0),row.get::<_,String>(1)))
            }.await;
            db.remove().await.unwrap();
            let (version, addr) = result.unwrap();
            assert_eq!(version, major as i32);
            assert!(addr.starts_with("127.0.0.1"));
            println!("PASS isolated postgres {version} via Docker exec");
        }
    }

    #[test]
    fn interrupted_create_requires_every_ownership_check() {
        let info = json!({
            "Name":"/keybay-preview-local", "Id":"a".repeat(64), "Image":"digest",
            "Config":{"Labels":{(REQUEST):"attempt"}},
            "State":{"Status":"created", "Running":false}
        });
        let matches =
            |v: &Value| unstarted_id(v, "keybay-preview-local", "digest", "attempt").is_some();
        assert!(matches(&info));
        for (path, other) in [
            ("/Name", json!("/different")),
            ("/Id", json!("short")),
            ("/Image", json!("old")),
            ("/Config/Labels", json!({(REQUEST):"other"})),
            ("/Config/Labels", json!({})),
            ("/State/Status", json!("exited")),
            ("/State/Running", json!(true)),
        ] {
            let mut changed = info.clone();
            *changed.pointer_mut(path).unwrap() = other;
            assert!(!matches(&changed), "{path}");
        }
    }

    #[tokio::test]
    #[ignore = "requires Docker Desktop and postgres:18"]
    async fn unstarted_isolated_transport() {
        let client = client().unwrap();
        let digest = local_image(&client, "postgres:18").await.unwrap();
        let db = Instance::create_postgres(client.clone(), &digest, 18)
            .await
            .unwrap();
        let url = format!("{API}/containers/{}/json", db.container);
        let info = client
            .get(&url)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let name = info["Name"]
            .as_str()
            .unwrap()
            .trim_start_matches('/')
            .to_owned();
        let request = info["Config"]["Labels"][REQUEST]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            unstarted_id(&info, &name, &digest, &request),
            Some(db.container.as_str())
        );
        // Simulate losing the create response. Keep the normal owner only as
        // a fallback in this test so an assertion can never strand the fixture.
        drop(PendingCreate {
            client: Some(client.clone()),
            digest,
            name,
            request,
        });
        let mut removed = false;
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if client.get(&url).send().await.unwrap().status() == StatusCode::NOT_FOUND {
                removed = true;
                break;
            }
        }
        db.remove().await.unwrap();
        assert!(
            removed,
            "interrupted creation did not remove its unstarted instance"
        );
    }

    #[test]
    fn reject_unexpected_ports_volumes_or_image_before_restore() {
        let mut info = json!({
            "Image":"expected","State":{"Running":true},"Mounts":[],
            "HostConfig":{"NetworkMode":"none","AutoRemove":true,"ReadonlyRootfs":true,
                "Privileged":false,"PublishAllPorts":false,"PortBindings":{},
                "Tmpfs":{"/var/lib/mysql":"rw,noexec"}}
        });
        assert!(isolated(&info, "expected", "/var/lib/mysql"));
        assert!(!isolated(&info, "different", "/var/lib/mysql"));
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
            assert!(!isolated(&changed, "expected", "/var/lib/mysql"), "{field}");
        }
        info["Mounts"] = json!([{"Type":"volume"}]);
        assert!(!isolated(&info, "expected", "/var/lib/mysql"));
        info["Mounts"] = json!([{"Type":"bind"}]);
        assert!(!isolated(&info, "expected", "/var/lib/mysql"));
    }
}
