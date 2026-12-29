mod workspace_test;
use super::*;
use mysql_async::{prelude::Queryable, Conn};
use serde_json::from_value;
#[cfg(test)]
mod transport_tests {
    use super::super::docker::*;
    use mysql_async::prelude::Queryable;

    #[tokio::test]
    #[ignore = "requires Docker Desktop and both local database images"]
    async fn docker_isolated_transport() {
        for tag in ["mysql:8.4", "mariadb:11.4"] {
            let engine = client().unwrap();
            let digest = local_image(&engine, tag).await.unwrap();
            let mut db = Instance::create(engine, &digest, tag.starts_with("maria"), 0)
                .await
                .unwrap();
            db.start().await.unwrap();
            let result = db.connect(None).await;
            let mut conn = match result {
                Ok(conn) => conn,
                Err(e) => {
                    db.remove().await.unwrap();
                    panic!("{tag}: {e}");
                }
            };
            let version: String = conn.query_first("SELECT version()").await.unwrap().unwrap();
            println!("{tag}: {version}");
            assert!(version.starts_with(tag.split_once(':').unwrap().1));
            drop(conn);
            db.remove().await.unwrap();
        }
    }
}

fn fixture() -> (ConnectionProfile, Pool, Source) {
    fixture_as("keybay")
}

fn fixture_as(user: &str) -> (ConnectionProfile, Pool, Source) {
    let db = std::env::var("MYSQL_DATABASE").unwrap();
    let engine = std::env::var("KEYBAY_FIXTURE_ENGINE").unwrap();
    assert!(
        db.starts_with("kb_trial_")
            && db.len() == 25
            && db[9..].bytes().all(|b| b.is_ascii_hexdigit())
    );
    assert!(matches!(engine.as_str(), "mysql" | "mariadb"));
    let name = if engine == "mysql" {
        "MySQL · 测试库"
    } else {
        "MariaDB · 测试库"
    };
    let port = std::env::var("KEYBAY_FIXTURE_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let profile: ConnectionProfile = from_value(json!({
        "driver": engine, "id": "preview-test", "name": name,
        "host": "127.0.0.1", "port": port, "user": user, "database": db
    }))
    .unwrap();
    let pool = crate::mysql::connect(&profile, &std::env::var("MYSQL_PASSWORD").unwrap()).unwrap();
    let source = Source::bind(
        &profile,
        &Target {
            database: db,
            connection_id: profile.id.clone(),
        },
    )
    .unwrap();
    (profile, pool, source)
}

fn req(data: Value) -> Request {
    from_value(data).unwrap()
}
fn confirmation(ticket: &Value, sql: &str) -> Confirmation {
    Confirmation {
        ticket: ticket.as_str().unwrap().to_owned(),
        sql: sql.to_string(),
        table: "items".into(),
        row_count: 2,
    }
}
async fn count(conn: &mut Conn) -> u64 {
    conn.query_first::<u64, _>("SELECT COUNT(*) FROM items")
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
#[ignore = "scripts/verify-mysql-preview.sh provisions a disposable source"]
async fn live_preview() {
    let (profile, pool, source) = fixture();
    let mut conn = pool.get_conn().await.unwrap();
    for sql in [
        "CREATE TABLE vendors(id INT PRIMARY KEY) ENGINE=InnoDB",
        "INSERT INTO vendors VALUES(9)",
        "CREATE TABLE items(id BIGINT UNSIGNED NOT NULL PRIMARY KEY, name VARCHAR(32) NOT NULL UNIQUE, vendor INT NOT NULL DEFAULT 9, amount DECIMAL(24,4), bits BIT(9), data BLOB, upper_name VARCHAR(32) AS (UPPER(name)) STORED, FOREIGN KEY(vendor) REFERENCES vendors(id)) ENGINE=InnoDB",
        "INSERT INTO items(id,name,amount,bits,data) VALUES(9007199254740993,'手工笔记本',1234567890123456.1234,511,X'0001ff')",
    ] {
        conn.query_drop(sql).await.unwrap();
    }
    let api = Service::default();
    let settings = crate::mysql::character_settings(&pool, Some(&profile.database), Some("items"))
        .await
        .unwrap();
    assert!(settings["choices"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["charset"] == "utf8mb4"));
    let plan = || api.plan(&pool, source.clone(), vec!["items".to_owned()]);
    let info = plan().await.unwrap();
    assert!(info["writeBlock"].is_null());
    assert_eq!(info["tables"].as_array().unwrap().len(), 2);
    assert_eq!(info["tables"][1]["dependency"], true);
    assert_eq!(
        info["image"],
        if profile.driver == "mysql" {
            "mysql:8.4"
        } else {
            "mariadb:11.4"
        }
    );
    let original =
        "SELECT naem,id,amount,bits,HEX(data),upper_name,data,REPEAT('名',200),id FROM items;";
    let request = |info: &Value| {
        req(
            json!({"planId":info["planId"],"queryId":"case","task":"repair","sql":original,
        "patch":{"from":0,"to":original.encode_utf16().count(),"sql":original.replace("naem","name"),"number":1,
        "transactionScript":false,"readOnly":true,"sqlMode":info["mode"]}}),
        )
    };
    let result = api
        .run(&pool, source.clone(), request(&info))
        .await
        .unwrap();
    assert_eq!(
        result["rows"],
        json!([[
            "手工笔记本",
            "9007199254740993",
            "1234567890123456.1234",
            "511",
            "0001FF",
            "手工笔记本",
            {"binaryBytes": 3},
            format!("{}…", "名".repeat(160))
        ]])
    );
    assert_eq!(result["sample"], json!({"columnCount":9,"clipped":true}));
    assert!(result["ticket"].is_null());
    assert_eq!(result["plan"]["format"], "mysql");
    assert_eq!(result["plan"]["nodes"][0]["relation"], "items");
    assert!(result["plan"]["nodes"][0]["rows"].is_number());
    assert!(!result["plan"].to_string().contains("手工笔记本"));
    assert_eq!(result["replica"]["rows"], 2);
    assert!(api
        .run(&pool, source.clone(), request(&info))
        .await
        .is_err());
    assert_eq!(count(&mut conn).await, 1);
    println!("PASS exact snapshot, binary, decimal, bit, generated column and FK closure");

    let db = source::quote(&profile.database);
    let prefix = format!("INSERT INTO {db}.`items` (`id`, `name`, `vendor`)\nVALUES\n");
    let sql = format!(
        "{prefix}(1, CONVERT(X'61' USING utf8mb4), 9),\n(2, CONVERT(X'62' USING utf8mb4), 9);"
    );
    let job = |plan: &Value, query: &str, task: &str, rows: usize| {
        req(
            json!({"planId":plan["planId"],"queryId":"job","task":task,"table":"items","rowCount":rows,"sql":query}),
        )
    };
    let conflict =
        format!("{prefix}(1, X'61', 9),\n(1, X'62', 9),\n(3, X'63', 10),\n(4, X'61', 9);");
    let info = plan().await.unwrap();
    let result = api
        .run(&pool, source.clone(), job(&info, &conflict, "inspect", 4))
        .await
        .unwrap();
    assert!(result["ticket"].is_null());
    assert_eq!(
        result["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["row"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [2, 3, 4]
    );
    let info = plan().await.unwrap();
    assert!(api
        .run(&pool, source.clone(), job(&info, &conflict, "import", 4))
        .await
        .unwrap_err()
        .contains("1062"));
    assert_eq!(count(&mut conn).await, 1);
    println!("PASS failed batch and immediate row conflicts leave source untouched");

    let old = "UPDATE items SET naem='春季😀' WHERE vendor=9;";
    let text = format!("BEGIN;\nSELECT '🧪';\n{old}\nSELECT name FROM items; ROLLBACK;");
    let start = "BEGIN;\nSELECT '🧪';\n".encode_utf16().count();
    let info = plan().await.unwrap();
    let update = req(
        json!({"planId":info["planId"],"queryId":"batch","task":"repair","sql":text,
        "patch":{"from":start,"to":start+old.encode_utf16().count(),"sql":old.replace("naem","name"),"number":3,
        "transactionScript":true,"readOnly":false,"sqlMode":info["mode"]}}),
    );
    let result = api.run(&pool, source.clone(), update).await.unwrap();
    assert_eq!(result["direct"], 1);
    assert_eq!(result["rolledBack"], true);
    assert_eq!(result["statements"], 5);
    assert_eq!(result["plan"]["nodes"][0]["relation"], "items");
    assert!(!result["plan"].to_string().contains("春季"));
    let name: String = conn
        .query_first("SELECT name FROM items")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(name, "手工笔记本");
    println!("PASS transaction repair, UTF-16 range and disposable update");

    for case in ["expired", "sql", "schema", "data", "commit"] {
        let info = plan().await.unwrap();
        let report = api
            .run(&pool, source.clone(), job(&info, &sql, "import", 2))
            .await
            .unwrap();
        let ticket = &report["ticket"];
        assert_eq!(count(&mut conn).await, 1);
        if case == "expired" {
            // No renderer clock or button state participates in this check.
            let mut changed = source.clone();
            changed.id.push_str("-other");
            assert_eq!(
                api.apply(&pool, changed, confirmation(ticket, &sql))
                    .await
                    .unwrap_err(),
                EXPIRED
            );
            {
                let mut store = api.store().unwrap();
                let pending = store
                    .pending
                    .iter_mut()
                    .find(|entry| entry.id == ticket.as_str().unwrap())
                    .unwrap();
                pending.issued -= LIFE;
            }
            assert_eq!(
                api.apply(&pool, source.clone(), confirmation(ticket, &sql))
                    .await
                    .unwrap_err(),
                EXPIRED
            );
            assert_eq!(count(&mut conn).await, 1);
            println!("PASS native refusal of mismatched and expired confirmations");
        } else if case == "sql" {
            let different = sql.replace("X'62'", "X'63'");
            assert!(api
                .apply(&pool, source.clone(), confirmation(ticket, &different))
                .await
                .is_err());
        } else if case == "schema" {
            conn.query_drop("ALTER TABLE items ADD note TEXT NULL")
                .await
                .unwrap();
            assert!(api
                .apply(&pool, source.clone(), confirmation(ticket, &sql))
                .await
                .unwrap_err()
                .contains("变化"));
        } else if case == "data" {
            // A different writer wins the race after rehearsal. The first
            // row must not survive the unique-key conflict on the second.
            conn.query_drop("INSERT INTO items(id,name) VALUES(2,'concurrent')")
                .await
                .unwrap();
            let error = api
                .apply(&pool, source.clone(), confirmation(ticket, &sql))
                .await
                .unwrap_err();
            assert!(error.contains("1062") && error.contains("已回滚"));
            assert_eq!(count(&mut conn).await, 2);
            conn.query_drop("DELETE FROM items WHERE id=2 AND name='concurrent'")
                .await
                .unwrap();
        } else {
            let result = api
                .apply(&pool, source.clone(), confirmation(ticket, &sql))
                .await
                .unwrap();
            assert_eq!(result["row_count"], 2);
        }
        assert!(api
            .apply(&pool, source.clone(), confirmation(ticket, &sql))
            .await
            .is_err());
    }
    assert_eq!(count(&mut conn).await, 3);
    println!("PASS content and schema invalidation, exact import and single-use ticket");
    let info = plan().await.unwrap();
    let cancel = async {
        for _ in 0..100 {
            if api.progress("case").unwrap()["stage"] == "start" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert!(api.cancel("case").unwrap());
    };
    let (result, _) = tokio::join!(api.run(&pool, source.clone(), request(&info)), cancel);
    assert!(result.unwrap_err().contains("停止预演"));
    assert!(!api.cancel("case").unwrap());
    assert_eq!(count(&mut conn).await, 3);
    conn.query_drop(
        "CREATE TRIGGER detect BEFORE INSERT ON items FOR EACH ROW SET NEW.name=UPPER(NEW.name)",
    )
    .await
    .unwrap();
    assert!(plan().await.unwrap_err().contains("触发器"));
    println!("PASS cancellation and unsupported trigger detection");

    conn.query_drop("CREATE TABLE many(id INT AUTO_INCREMENT PRIMARY KEY) ENGINE=InnoDB")
        .await
        .unwrap();
    let digits="(SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9 UNION ALL SELECT 0)";
    conn.query_drop(format!("INSERT INTO many(id) SELECT NULL FROM {digits} a, {digits} b, {digits} c, {digits} d, {digits} e LIMIT 20001"))
        .await.unwrap();
    let info = api
        .plan(&pool, source.clone(), vec!["many".into()])
        .await
        .unwrap();
    let old = "SELECT idd FROM many";
    let capped = req(
        json!({"planId":info["planId"],"queryId":"over-limit","task":"repair","sql":old,
        "patch":{"from":0,"to":old.encode_utf16().count(),"sql":"SELECT id FROM many","number":1,
        "transactionScript":false,"readOnly":true,"sqlMode":info["mode"]}}),
    );
    assert!(api
        .run(&pool, source.clone(), capped)
        .await
        .unwrap_err()
        .contains("20,000"));
    assert!(api.progress("over-limit").unwrap().is_null());
    assert_eq!(
        conn.query_first::<u64, _>("SELECT COUNT(*) FROM many")
            .await
            .unwrap(),
        Some(20_001)
    );
    println!("PASS oversized source rejected without returning partial results");
}

#[test]
fn fixed_images_and_offline_guards() {
    use source::*;
    assert_eq!(image_name("8.4.13").unwrap(), "mysql:8.4");
    assert_eq!(
        image_name("5.5.5-10.11.13-MariaDB").unwrap(),
        "mariadb:10.11"
    );
    for version in ["8.4/path", "evil/host", "5.7.44", "foo"] {
        assert!(image_name(version).is_err());
    }
    for db in [
        "MYSQL",
        "sYs",
        "information_schema",
        "performance_schema",
        "bad\n",
        "",
    ] {
        assert!(!valid_database(db))
    }
    assert_eq!(quote("a`b"), "`a``b`");
}

#[tokio::test]
#[ignore = "verify-mysql-preview.sh provisions a limited account after live_preview"]
async fn limited_account() {
    let (profile, pool, source) = fixture_as("kb_reader");
    assert_eq!(profile.driver, "mysql");
    let mut conn = pool.get_conn().await.unwrap();
    let visible: u64 = conn
        .query_first(
            "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()",
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(visible, 0);
    let api = Service::default();
    let plan = || api.plan(&pool, source.clone(), vec!["items".into()]);
    let info = plan().await.unwrap();
    assert!(info["writeBlock"].as_str().unwrap().contains("TRIGGER"));
    let sql = format!(
        "INSERT INTO {}.`items` (`id`, `name`)\nVALUES\n(7, X'78');",
        source::quote(&profile.database)
    );
    let write = req(
        json!({"planId":info["planId"],"queryId":"limited-write","task":"import",
        "table":"items","rowCount":1,"sql":sql}),
    );
    assert!(api
        .run(&pool, source.clone(), write)
        .await
        .unwrap_err()
        .contains("TRIGGER"));
    let info = plan().await.unwrap();
    let query = "SELECT naem FROM items WHERE id = 1";
    let repair = req(
        json!({"planId":info["planId"],"queryId":"limited-read","task":"repair","sql":query,
        "patch":{"from":0,"to":query.encode_utf16().count(),"sql":query.replace("naem","name"),"number":1,
        "transactionScript":false,"readOnly":true,"sqlMode":info["mode"]}}),
    );
    let result = api.run(&pool, source.clone(), repair).await.unwrap();
    assert_eq!(result["rows"], json!([["a"]]));
    assert_eq!(count(&mut conn).await, 3);
    println!("PASS hidden MySQL trigger blocks DML, read-only repair still works");
}
