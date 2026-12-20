use super::*;
use serde_json::json;
use std::{env, fs};
struct Fixture {
    profile: ConnectionProfile,
    sessions: Sessions,
    file: PathBuf,
}

impl Fixture {
    async fn new() -> Self {
        let file = env::temp_dir().join(format!("keybay-{}.db", uuid::Uuid::new_v4()));
        Connection::open(&file).unwrap().execute_batch(
            "CREATE TABLE \"it.em\"(id INTEGER PRIMARY KEY, name TEXT NOT NULL, b BLOB, display TEXT AS (upper(name)));
             CREATE UNIQUE INDEX named ON \"it.em\"(name);
             INSERT INTO \"it.em\" VALUES(9223372036854775807, 'hello', x'00ff');
             CREATE VIEW v AS SELECT name FROM \"it.em\";"
        ).unwrap();
        let profile: ConnectionProfile = serde_json::from_value(json!({
            "id":"test","driver":"sqlite","name":"test","database":"main",
            "host":"","port":0,"user":"","sqlitePath":file
        }))
        .unwrap();
        let sessions = Sessions::default();
        sessions.connect(&profile).await.unwrap();
        Self {
            profile,
            file,
            sessions,
        }
    }

    async fn sql(&self, sql: &str, read_only: bool) -> Result<QueryResponse> {
        self.request(json!({"sql":sql}), read_only).await
    }

    async fn request(&self, request: Value, read_only: bool) -> Result<QueryResponse> {
        self.checked_request(request, read_only)
            .await
            .map_err(|err| err.message().to_owned())
    }

    async fn checked_request(
        &self,
        mut request: Value,
        read_only: bool,
    ) -> std::result::Result<QueryResponse, MutationError> {
        request["connectionId"] = json!("test");
        request["queryId"] = json!("run");
        request["database"] = json!("main");
        self.sessions
            .execute(
                &self.profile,
                serde_json::from_value(request).unwrap(),
                read_only,
            )
            .await
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.file);
    }
}

#[path = "repair_tests.rs"]
mod repair_tests;

#[path = "batch_tests.rs"]
mod batch_tests;

#[tokio::test]
async fn file_catalog_ddl_and_lossless_values() {
    let f = Fixture::new().await;
    let items = f.sessions.objects(&f.profile).await.unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[1].kind, "view");
    let detail = f
        .sessions
        .details(&f.profile, "it.em".into())
        .await
        .unwrap();
    assert!(detail.columns[0].primary_key && detail.columns[3].generated);
    assert!(detail.indexes[0].unique);
    assert!(detail.definition.unwrap().contains("CREATE TABLE"));
    let result = f
        .sql("SELECT * FROM main.\"it.em\"; -- read", true)
        .await
        .unwrap();
    assert_eq!(
        json!(result.rows),
        json!([["9223372036854775807","hello",{"$dbStudio":"sqlite-binary","hex":"00ff"},"HELLO"]])
    );
    assert!(
        f.sql("PRAGMA table_info('it.em')", true)
            .await
            .unwrap()
            .rows
            .len()
            >= 3
    );
    assert_eq!(
        f.sql("UPDATE \"it.em\" SET name='a;b', b=NULL", false)
            .await
            .unwrap()
            .row_count,
        1
    );
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "a;b"
    );
    assert!(f
        .sessions
        .details(&f.profile, "missing' OR 1".into())
        .await
        .is_err());
}

#[tokio::test]
async fn reject_cross_file_transactions_and_hidden_writes() {
    let f = Fixture::new().await;
    for sql in [
        "ATTACH ':memory:' AS other",
        "PRAGMA writable_schema=ON",
        "BEGIN",
        "COMMIT",
        "SAVEPOINT other",
        "DELETE FROM \"it.em\"; SELECT 1",
        "SELECT 1; DELETE FROM \"it.em\"",
        "PRAGMA query_only=OFF",
        "CREATE TEMP TABLE temp_test(x)",
    ] {
        for mode in [true, false] {
            assert!(f.sql(sql, mode).await.is_err(), "{sql}");
        }
    }
    for sql in [
        "DELETE FROM \"it.em\"",
        "WITH n AS (SELECT 1) UPDATE \"it.em\" SET name='x'",
        "DROP TABLE \"it.em\"",
    ] {
        assert!(f.sql(sql, true).await.is_err(), "{sql}");
    }
    assert!(f
        .sql(
            "UPDATE \"it.em\" SET name=CAST(x'ff' AS TEXT) RETURNING name",
            false
        )
        .await
        .is_err());
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
}

#[tokio::test]
async fn result_limits_and_cancellation() {
    let f = Fixture::new().await;
    for count in [1000, 1001] {
        let result = f.sql(&format!("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<{count}) SELECT * FROM n"),true).await.unwrap();
        assert_eq!(result.truncated, count > 1000);
        assert_eq!(result.rows.len(), 1000);
    }
    let result = f.sql("SELECT zeroblob(4194304)", true).await.unwrap();
    assert_eq!(result.truncated_reason.as_deref(), Some("result_size"));
    let (response, ()) = tokio::join!(
        f.sql(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n",
            true
        ),
        async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(f.sessions.cancel("run").unwrap());
        }
    );
    assert!(response.unwrap_err().contains("取消"));
    assert!(!f.sessions.cancel("run").unwrap());
    assert!(f.sql("SELECT 1", true).await.is_ok());
}

#[tokio::test]
async fn ddl_foreign_keys_and_returning_are_atomic() {
    let f = Fixture::new().await;
    f.sql(
        "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id REFERENCES \"it.em\"(id))",
        false,
    )
    .await
    .unwrap();
    assert!(f
        .sql("INSERT INTO child VALUES(1, 0)", false)
        .await
        .is_err());
    let rows = f
        .sql(
            "INSERT INTO child VALUES(1, 9223372036854775807) RETURNING id",
            false,
        )
        .await
        .unwrap()
        .rows;
    assert_eq!(rows[0][0], "1");
    let sql = "WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<1002)
        INSERT INTO child(id) SELECT i FROM n RETURNING id";
    assert!(f.sql(sql, false).await.unwrap_err().contains("已回滚"));
    assert_eq!(
        f.sql("SELECT count(*) FROM child", true)
            .await
            .unwrap()
            .rows[0][0],
        "1"
    );
}

#[tokio::test]
async fn manual_transaction_shares_reads_and_catalog_but_isolates_other_sessions() {
    let f = Fixture::new().await;
    let outside = || {
        open(f.file.clone(), true)
            .unwrap()
            .query_row("SELECT name FROM v", [], |row| row.get::<_, String>(0))
            .unwrap()
    };
    assert!(f.sessions.begin(&f.profile, Some("other")).await.is_err());
    f.sessions.begin(&f.profile, Some("main")).await.unwrap();
    assert!(f.sessions.begin(&f.profile, None).await.is_err());
    assert!(f.sessions.check_profile_change("test").is_err());
    assert!(f.sessions.check_profile_change("other").is_ok());
    assert!(f
        .sessions
        .finish(&f.profile, Some("other"), true)
        .await
        .is_err());
    let update = r#"UPDATE main."it.em" SET name = 'pending'"#;
    for query in [
        json!({"sql":update, "expectedTransaction":false}),
        json!({"sql":update, "outsideTransaction":true}),
        json!({"sql":update, "schema":"other"}),
        json!({"sql":update, "transactionScript":true}),
    ] {
        assert!(f.request(query, false).await.is_err());
    }
    assert!(f.sql(update, true).await.is_err());
    assert!(f.sql("COMMIT", false).await.is_err());
    assert!(f.sql("PRAGMA query_only=OFF", true).await.is_err());
    assert_eq!(
        f.sql("SELECT name FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
    f.request(
        json!({"sql":update, "expectedTransaction":true, "schema":"main"}),
        false,
    )
    .await
    .unwrap();
    f.sessions.connect(&f.profile).await.unwrap();
    let ddl = f
        .sql("CREATE TABLE extra(id INTEGER PRIMARY KEY)", false)
        .await
        .unwrap();
    assert_eq!(ddl.row_count, 0);
    assert_eq!(f.sessions.objects(&f.profile).await.unwrap().len(), 3);
    assert_eq!(
        f.sessions
            .details(&f.profile, "extra".into())
            .await
            .unwrap()
            .columns[0]
            .name,
        "id"
    );
    assert_eq!(
        f.sql("SELECT name FROM v", true).await.unwrap().rows[0][0],
        "pending"
    );
    assert_eq!(outside(), "hello");
    f.sessions
        .finish(&f.profile, Some("main"), false)
        .await
        .unwrap();
    assert_eq!(f.sessions.objects(&f.profile).await.unwrap().len(), 2);
    assert_eq!(outside(), "hello");
    let stale = f
        .request(json!({"sql":update, "expectedTransaction":true}), false)
        .await
        .unwrap_err();
    assert!(stale.contains("[TX_MISSING]"));
    assert_eq!(outside(), "hello");
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(update, false).await.unwrap();
    f.sessions.finish(&f.profile, None, true).await.unwrap();
    assert_eq!(outside(), "pending");
    f.sessions.check_profile_change("test").unwrap();
    assert!(f
        .sessions
        .finish(&f.profile, None, true)
        .await
        .unwrap_err()
        .contains("[TX_MISSING]"));
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(r#"DELETE FROM "it.em""#, false).await.unwrap();
    f.sessions.disconnect("test").await.unwrap();
    assert_eq!(outside(), "pending");
}

#[tokio::test]
async fn grid_guards_and_conversion_failures_undo_only_the_current_statement() {
    let f = Fixture::new().await;
    f.sql(
        "CREATE TABLE mixed(k PRIMARY KEY, v, b, n, g AS (typeof(k)))",
        false,
    )
    .await
    .unwrap();
    f.sql(
        "INSERT INTO mixed VALUES (1, 2.5, x'01', NULL), ('1', 'before', NULL, 0)",
        false,
    )
    .await
    .unwrap();
    let query = "SELECT * FROM main.mixed ORDER BY k";
    let initial = f.sql(query, true).await.unwrap();
    assert_eq!(initial.rows[0][0], initial.rows[1][0]);
    assert_eq!(json!(initial)["sqliteTypes"], json!(["irbnt", "ttnit"]));
    let stale_columns = f
        .request(
            json!({
                "sql":"UPDATE mixed SET v='oops' WHERE k=1 RETURNING *",
                "expectedAffectedRows":1, "expectedColumns":["k","v"]
            }),
            false,
        )
        .await
        .unwrap_err();
    assert!(stale_columns.contains("表结构已改变"));
    let missing_identifier = f
        .request(
            json!({
                "sql":r#"DELETE FROM mixed WHERE "missing"='missing' AND k=1"#,
                "expectedAffectedRows":1
            }),
            false,
        )
        .await
        .unwrap_err();
    assert!(missing_identifier.contains("missing"));
    assert_eq!(f.sql(query, true).await.unwrap().rows, initial.rows);
    let too_many = json!({"sql":"DELETE FROM mixed", "expectedAffectedRows":1});
    assert!(f
        .request(too_many.clone(), false)
        .await
        .unwrap_err()
        .contains("实际影响 2 行"));
    f.sessions.begin(&f.profile, None).await.unwrap();
    let saved = f.request(json!({
        "sql":"UPDATE main.mixed SET v = 'after' WHERE k = '1' AND typeof(k)='text' RETURNING *",
        "singleStatement":true, "expectedAffectedRows":1, "expectedTransaction":true,
        "expectedColumns":["k","v","b","n","g"]
    }), false).await.unwrap();
    assert_eq!(
        saved.rows,
        vec![vec![
            json!("1"),
            json!("after"),
            json!(null),
            json!("0"),
            json!("text")
        ]]
    );
    assert_eq!(json!(saved)["sqliteTypes"], json!(["ttnit"]));
    assert!(f.request(too_many, false).await.is_err());
    assert!(f
        .request(
            json!({"sql":"UPDATE mixed SET v=1 WHERE k=0 RETURNING *", "expectedAffectedRows":1}),
            false
        )
        .await
        .unwrap_err()
        .contains("实际影响 0 行"));
    assert!(f
        .sql("UPDATE mixed SET v=CAST(x'ff' AS TEXT) RETURNING v", false)
        .await
        .is_err());
    assert!(f.sql("UPDATE OR FAIL mixed SET k=3", false).await.is_err());
    assert_eq!(f.sql(query, true).await.unwrap().rows[0], initial.rows[0]);
    f.sessions.finish(&f.profile, None, true).await.unwrap();
    let rows = f.sql(query, true).await.unwrap().rows;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1], saved.rows[0]);
    let deleted = f
        .request(
            json!({"sql":"DELETE FROM mixed", "expectedAffectedRows":2}),
            false,
        )
        .await
        .unwrap();
    assert_eq!(deleted.row_count, 2);
}

#[tokio::test]
async fn sqlite_automatic_rollback_is_reported_and_deferred_commit_is_recoverable() {
    let f = Fixture::new().await;
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(r#"UPDATE "it.em" SET name='pending'"#, false)
        .await
        .unwrap();
    let conflict = f
        .sql(
            r#"INSERT OR ROLLBACK INTO "it.em"(name) VALUES ('pending')"#,
            false,
        )
        .await
        .unwrap_err();
    assert!(conflict.contains("[TX_ROLLED_BACK]"), "{conflict}");
    assert!(f
        .sessions
        .finish(&f.profile, None, true)
        .await
        .unwrap_err()
        .contains("[TX_MISSING]"));
    assert_eq!(
        f.sql("SELECT name FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
    f.sql(
        r#"CREATE TABLE child (p REFERENCES "it.em"(id) DEFERRABLE INITIALLY DEFERRED)"#,
        false,
    )
    .await
    .unwrap();
    // The outermost savepoint RELEASE is a commit and may fail.
    let failed_release = f
        .sql("INSERT INTO child VALUES (7)", false)
        .await
        .unwrap_err();
    assert!(failed_release.contains("FOREIGN KEY"), "{failed_release}");
    assert!(f
        .sql("SELECT p FROM child", true)
        .await
        .unwrap()
        .rows
        .is_empty());
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql("INSERT INTO child VALUES (7)", false).await.unwrap();
    let failure = f.sessions.finish(&f.profile, None, true).await.unwrap_err();
    assert!(!failure.contains("[TX_MISSING]"), "{failure}");
    assert_eq!(
        f.sql("SELECT p FROM child", true).await.unwrap().rows[0][0],
        "7"
    );
    f.sessions.finish(&f.profile, None, false).await.unwrap();
    assert!(f
        .sql("SELECT p FROM child", true)
        .await
        .unwrap()
        .rows
        .is_empty());
}

#[tokio::test]
async fn cancelled_transaction_read_removes_hooks_and_queued_writes_cannot_escape_rollback() {
    let f = Fixture::new().await;
    f.sessions.begin(&f.profile, None).await.unwrap();
    let (response, ()) = tokio::join!(
        f.sql(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n",
            true
        ),
        async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(f.sessions.cancel("run").unwrap());
        }
    );
    assert!(response.unwrap_err().contains("取消"));
    f.sql(r#"UPDATE "it.em" SET name='pending'"#, false)
        .await
        .unwrap();
    let (rolled_back, edit) = tokio::join!(
        biased;
        f.sessions.finish(&f.profile, None, false),
        f.request(json!({"sql":r#"DELETE FROM "it.em""#, "expectedTransaction":true}), false)
    );
    rolled_back.unwrap();
    assert!(edit.unwrap_err().contains("[TX_MISSING]"));
    assert_eq!(
        f.sql("SELECT name FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
}

#[tokio::test]
async fn queued_cancellation_is_prompt_and_disconnect_interrupts_active_work() {
    let f = Fixture::new().await;
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(r#"UPDATE "it.em" SET name='pending'"#, false)
        .await
        .unwrap();
    let session = f.sessions.session(&f.profile).unwrap();
    let blocker = session.transaction.lock().await;
    let (queued, ()) = tokio::join!(
        biased;
        tokio::time::timeout(Duration::from_secs(1), f.sql(r#"DELETE FROM "it.em""#, false)),
        async { assert!(f.sessions.cancel("run").unwrap()); }
    );
    assert!(queued.unwrap().unwrap_err().contains("取消"));
    assert!(!f.sessions.cancel("run").unwrap());
    drop(blocker);
    let (active, closed) = tokio::join!(
        biased;
        f.sql("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n", true),
        async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            f.sessions.disconnect("test").await
        }
    );
    assert!(active.is_err());
    closed.unwrap();
    assert!(!f.sessions.cancel("run").unwrap());
    f.sessions.connect(&f.profile).await.unwrap();
    assert_eq!(
        f.sql("SELECT name FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
}

#[tokio::test]
async fn no_creation_or_writes_after_disconnect() {
    let f = Fixture::new().await;
    assert!(f.sessions.status("test").await.unwrap().is_some());
    f.sessions.disconnect("test").await.unwrap();
    assert!(f.sql("DROP TABLE \"it.em\"", false).await.is_err());
    fs::remove_file(&f.file).unwrap();
    assert!(probe(f.file.clone()).await.is_err());
    assert!(open(f.file.clone(), false).is_err());
    assert!(!f.file.exists());
}

#[path = "preview_tests.rs"]
mod preview_tests;
