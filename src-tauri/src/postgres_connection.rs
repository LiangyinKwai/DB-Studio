//! One transport policy for the PostgreSQL session and its cancellation
//! requests. A CancelRequest opens a second socket and needs the original
//! connector, including a private CA that may no longer be on disk.
use crate::{postgres_error, ConnectionProfile, CONNECT_TIMEOUT};
use rustls::{
    pki_types::{pem::PemObject, CertificateDer},
    ClientConfig, RootCertStore,
};
use std::{
    future::Future,
    io::Read,
    ops::{Deref, DerefMut},
    path::Path,
};
use tokio::time::timeout;
use tokio_postgres::{config::SslMode, Error, NoTls};
use tokio_postgres_rustls::MakeRustlsConnect;

pub(crate) struct Client {
    raw: tokio_postgres::Client,
    tls: Option<MakeRustlsConnect>,
}

impl Deref for Client {
    type Target = tokio_postgres::Client;
    fn deref(&self) -> &Self::Target {
        &self.raw
    }
}

impl DerefMut for Client {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.raw
    }
}

#[derive(Clone)]
pub(crate) struct CancelToken {
    token: tokio_postgres::CancelToken,
    tls: Option<MakeRustlsConnect>,
}

impl Client {
    pub(crate) fn verified_tls(&self) -> bool {
        self.tls.is_some()
    }

    pub(crate) fn cancel_token(&self) -> CancelToken {
        CancelToken {
            token: self.raw.cancel_token(),
            tls: self.tls.clone(),
        }
    }
}

impl CancelToken {
    pub(crate) async fn cancel_query(&self) -> Result<(), Error> {
        match &self.tls {
            Some(tls) => self.token.cancel_query(tls.clone()).await,
            None => self.token.cancel_query(NoTls).await,
        }
    }
}

pub(crate) fn verified(profile: &ConnectionProfile) -> Result<bool, String> {
    match profile.ssl_mode.trim().to_ascii_lowercase().as_str() {
        "disable" => Ok(profile.tls),
        "verify-full" => Ok(true),
        _ => Err("PostgreSQL 仅支持 sslMode=disable 或 verify-full，请重新选择 TLS 设置".into()),
    }
}

fn custom_roots(path: &Path) -> Result<RootCertStore, String> {
    const MAX_BYTES: u64 = 4 * 1024 * 1024;
    let invalid = "无法读取 PostgreSQL CA 证书，请检查文件路径和访问权限";
    let meta = path.metadata().map_err(|_| invalid)?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err("PostgreSQL CA 证书需要是 4 MiB 以内的 PEM 文件".into());
    }
    let mut data = Vec::new();
    std::fs::File::open(path)
        .map_err(|_| invalid)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|_| invalid)?;
    if data.len() as u64 > MAX_BYTES {
        return Err("PostgreSQL CA 证书文件超过 4 MiB".into());
    }
    let invalid = "PostgreSQL CA 证书格式无效，请选择包含 CA 证书的 PEM 文件";
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(&data) {
        roots.add(cert.map_err(|_| invalid)?).map_err(|_| invalid)?;
    }
    if roots.is_empty() {
        return Err(invalid.into());
    }
    Ok(roots)
}

fn connector(ca_path: Option<&str>) -> Result<MakeRustlsConnect, String> {
    let roots = if let Some(path) = ca_path.map(str::trim).filter(|s| !s.is_empty()) {
        // An explicit bundle is the entire trust store for this connection.
        // Never fall back to system certificates on file or validation errors.
        custom_roots(Path::new(path))?
    } else {
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        if roots.is_empty() {
            return Err("未找到可用的系统根证书，请指定 PostgreSQL CA 证书".into());
        }
        roots
    };
    let config =
        ClientConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
            .with_safe_default_protocol_versions()
            .map_err(|_| "无法初始化 PostgreSQL TLS")?
            .with_root_certificates(roots)
            .with_no_client_auth();
    Ok(MakeRustlsConnect::new(config))
}

fn drive(connection: impl Future<Output = Result<(), Error>> + Send + 'static) {
    tokio::spawn(async move {
        if let Err(error) = connection.await {
            eprintln!("PostgreSQL connection error: {error}");
        }
    });
}

fn tls_error(error: Error) -> String {
    if error.as_db_error().is_some() {
        return postgres_error("连接数据库失败", &error);
    }
    // Preserve the actionable distinction between a refused socket and a
    // failed TLS handshake without printing credentials or certificate data.
    use std::error::Error as _;
    let context = error.to_string().to_ascii_lowercase();
    let detail = error
        .source()
        .map(|e| e.to_string().to_ascii_lowercase())
        .unwrap_or_default();
    if detail.contains("not valid for") || detail.contains("notvalidforname") {
        "PostgreSQL TLS 证书与主机名不匹配，请核对主机名或 IP".into()
    } else if detail.contains("unknown issuer") || detail.contains("unknownissuer") {
        "PostgreSQL TLS 证书不受信任，请核对 CA 证书和服务器证书链".into()
    } else if detail.contains("expired") || detail.contains("not valid yet") {
        "PostgreSQL TLS 证书不在有效期内，请核对证书和系统时间".into()
    } else if context.contains("tls") || context.contains("ssl") || detail.contains("tls") {
        "PostgreSQL TLS 握手失败，请检查服务器是否启用 TLS、主机名和证书".into()
    } else {
        postgres_error("连接数据库失败", &error)
    }
}

pub(crate) async fn connect(profile: &ConnectionProfile, password: &str) -> Result<Client, String> {
    if profile.host.trim().is_empty()
        || profile.port == 0
        || profile.database.trim().is_empty()
        || profile.user.trim().is_empty()
    {
        return Err("数据库连接参数不完整".into());
    }
    let verified = verified(profile)?;
    let mut config = tokio_postgres::Config::new();
    config
        .host(&profile.host)
        .port(profile.port)
        .dbname(&profile.database)
        .user(&profile.user)
        .password(password)
        .connect_timeout(CONNECT_TIMEOUT);
    timeout(CONNECT_TIMEOUT, async {
        if verified {
            if profile.host.starts_with('/') {
                return Err("PostgreSQL TLS 需要证书中的主机名或 IP，无法用于 Unix 套接字".into());
            }
            let ca = profile.postgres_ca_cert_path.clone();
            let tls = tokio::task::spawn_blocking(move || connector(ca.as_deref()))
                .await
                .map_err(|_| "无法加载 PostgreSQL TLS 证书")??;
            let (raw, connection) = config
                .ssl_mode(SslMode::Require)
                .connect(tls.clone())
                .await
                .map_err(tls_error)?;
            drive(connection);
            Ok(Client {
                raw,
                tls: Some(tls),
            })
        } else {
            // NoTls alone does not disable the driver's default 'prefer' mode.
            let (raw, connection) = config
                .ssl_mode(SslMode::Disable)
                .connect(NoTls)
                .await
                .map_err(|e| postgres_error("连接数据库失败", &e))?;
            drive(connection);
            Ok(Client { raw, tls: None })
        }
    })
    .await
    .map_err(|_| "连接数据库超时（10 秒）".to_string())?
}

#[cfg(test)]
mod tests;
