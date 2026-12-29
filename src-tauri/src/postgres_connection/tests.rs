use super::*;
use serde_json::json;
use std::time::Duration;

fn profile() -> ConnectionProfile {
    serde_json::from_value(json!({
        "id":"tls-test", "name":"PostgreSQL", "host":"localhost", "port":5432,
        "database":"db", "user":"dbstudio_test"
    }))
    .unwrap()
}

#[test]
fn old_profiles_stay_plain_and_explicit_tls_never_downgrades() {
    let mut p = profile();
    assert!(!verified(&p).unwrap());
    p.tls = true;
    assert!(verified(&p).unwrap());
    p.tls = false;
    p.ssl_mode = "VERIFY-FULL".into();
    assert!(verified(&p).unwrap());
    for mode in ["prefer", "allow", "require", "verify-ca", "unknown", ""] {
        p.ssl_mode = mode.into();
        assert!(verified(&p).is_err());
    }
}

#[test]
fn bad_custom_ca_cannot_fall_back_to_system_trust() {
    let path = std::env::temp_dir().join(format!("keybay-ca-{}", uuid::Uuid::new_v4()));
    assert!(custom_roots(&path).is_err());
    for text in [
        "",
        "invalid",
        "-----BEGIN CERTIFICATE-----\n???\n-----END CERTIFICATE-----\n",
    ] {
        std::fs::write(&path, text).unwrap();
        assert!(custom_roots(&path).is_err());
    }
    std::fs::remove_file(&path).unwrap();
}

async fn rejected(p: &ConnectionProfile, password: &str) -> String {
    match connect(p, password).await {
        Ok(_) => panic!("a TLS connection unexpectedly skipped verification"),
        Err(error) => {
            assert!(!error.contains(password));
            error
        }
    }
}

#[tokio::test]
#[ignore = "run scripts/verify-postgres-tls.sh against an isolated fixture only"]
async fn tls_transport() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut p = profile();
    p.port = std::env::var("KEYBAY_FIXTURE_PORT")
        .unwrap()
        .parse()
        .unwrap();
    p.database = std::env::var("POSTGRES_DB").unwrap();
    assert!(p.database.starts_with("kb_trial_"));
    p.ssl_mode = "verify-full".into();
    p.postgres_ca_cert_path = Some(std::env::var("DB_STUDIO_TEST_PGCA").unwrap());
    let password = std::env::var("POSTGRES_PASSWORD").unwrap();
    let client = connect(&p, &password).await.unwrap();
    let row = client
        .query_one(
            "SELECT ssl, version FROM pg_stat_ssl WHERE pid=pg_backend_pid()",
            &[],
        )
        .await
        .unwrap();
    assert!(row.get::<_, bool>(0));
    println!(
        "PASS verified PostgreSQL transport {}",
        row.get::<_, String>(1)
    );

    let mut other = p.clone();
    other.postgres_ca_cert_path = Some(std::env::var("DB_STUDIO_TEST_PGBADCA").unwrap());
    let rejection = rejected(&other, &password).await;
    assert!(rejection.contains("CA"), "{rejection}");
    other = p.clone();
    other.host = "127.0.0.1".into();
    let mismatch = rejected(&other, &password).await;
    assert!(mismatch.contains("主机名"), "{mismatch}");
    println!("PASS untrusted CA and mismatched host refused");

    // A server that declines the SSLRequest must not get a startup packet.
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    other.port = server.local_addr().unwrap().port();
    let plain = async {
        let (mut socket, _) = server.accept().await.unwrap();
        let mut request = [0; 8];
        socket.read_exact(&mut request).await.unwrap();
        assert_eq!(request, [0, 0, 0, 8, 4, 210, 22, 47]);
        socket.write_all(b"N").await.unwrap();
        assert_eq!(socket.read(&mut request).await.unwrap(), 0);
    };
    let (reason, ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(rejected(&other, &password), plain)
    })
    .await
    .expect("TLS refusal test timed out");
    assert!(reason.contains("TLS"), "{reason}");
    println!("PASS no fallback when server refuses TLS");

    // The cancellation socket must use the same client configuration.
    let cancel = client.cancel_token();
    let (result, ()) = tokio::join!(client.batch_execute("SELECT pg_sleep(8)"), async {
        tokio::time::sleep(Duration::from_millis(160)).await;
        cancel.cancel_query().await.unwrap();
    });
    assert_eq!(
        result.unwrap_err().code(),
        Some(&tokio_postgres::error::SqlState::QUERY_CANCELED)
    );
    client.batch_execute("SELECT 1").await.unwrap();
    println!("PASS TLS cancellation and subsequent connection reuse");
}
