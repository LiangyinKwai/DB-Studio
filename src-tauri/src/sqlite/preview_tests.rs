use super::*;

impl Fixture {
    async fn preview_request(&self, name: &str, sql: &str, changes: u64) -> Value {
        let details = self
            .sessions
            .details(&self.profile, name.into())
            .await
            .unwrap();
        json!({
            "connectionId":"test", "database":"main", "schema":"main","queryId":"preview",
            "sqliteBatch":true, "expectedTransaction":false, "expectedSqliteChanges":changes,
            "expectedSqliteTable":name, "expectedSqliteDdl":details.definition,
            "expectedSqliteSchemaVersion":details.sqlite_schema_version, "sql":sql
        })
    }

    async fn preview(&self, request: Value) -> std::result::Result<ImportPreview, MutationError> {
        self.sessions
            .preview_import(
                &self.profile,
                serde_json::from_value(request).unwrap(),
                None,
            )
            .await
    }
}

#[tokio::test]
async fn preview_runs_trigger_writes_only_on_the_private_copy_and_preserves_file_bytes() {
    let f = Fixture::new().await;
    f.request(
        json!({
            "sqliteBatch":true,
            "sql":r#"CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
            CREATE TABLE audit(msg TEXT);
            CREATE TRIGGER stamp AFTER INSERT ON items BEGIN
                INSERT INTO audit VALUES (new.name);
                UPDATE "it.em" SET name=new.name;
            END;"#
        }),
        false,
    )
    .await
    .unwrap();
    let request = f
        .preview_request(
            "items",
            r#"INSERT OR ABORT INTO "main"."items" ("name") VALUES ('一'),('二');
        INSERT OR ABORT INTO main.items(name) VALUES ('三');"#,
            3,
        )
        .await;
    let original = fs::read(&f.file).unwrap();
    let report = f.preview(request.clone()).await.unwrap();
    assert_eq!(report.direct, 3);
    assert_eq!(report.total, 9);
    assert!(json!(report)["elapsedMs"].is_number());
    let mut duplicate = request.clone();
    duplicate["sql"] =
        json!("INSERT INTO items(name) VALUES('x'); INSERT INTO items(name) VALUES('x')");
    let MutationError::Script(failure) = f.preview(duplicate).await.unwrap_err() else {
        panic!("missing statement error");
    };
    assert_eq!(failure.statement.unwrap().number, 2);
    assert_eq!(failure.rollback, Rollback::Succeeded);
    let mut mismatch = request;
    mismatch["expectedSqliteChanges"] = json!(4);
    assert!(f
        .preview(mismatch)
        .await
        .unwrap_err()
        .message()
        .contains("实际影响 3 行"));
    assert_eq!(fs::read(&f.file).unwrap(), original);
    assert_eq!(
        f.sql("SELECT name FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
    for table in ["items", "audit", "sqlite_sequence"] {
        assert_eq!(
            f.sql(&format!("SELECT count(*) FROM {table}"), true)
                .await
                .unwrap()
                .rows[0][0],
            "0"
        );
    }
}

#[tokio::test]
async fn preview_rejects_missing_guards_stale_schema_and_active_transaction() {
    let f = Fixture::new().await;
    f.sql("CREATE TABLE other(name)", false).await.unwrap();
    let request = f
        .preview_request(
            "it.em",
            r#"INSERT INTO "it.em"(id,name) VALUES (1,'new')"#,
            1,
        )
        .await;
    for field in [
        "expectedSqliteTable",
        "expectedSqliteDdl",
        "expectedSqliteChanges",
        "expectedTransaction",
        "sqliteBatch",
    ] {
        let mut unguarded = request.clone();
        unguarded.as_object_mut().unwrap().remove(field);
        assert!(f.preview(unguarded).await.is_err(), "{field}");
    }
    for sql in [
        "INSERT INTO other VALUES('wrong')",
        r#"UPDATE "it.em" SET name='oops'"#,
        r#"BEGIN; INSERT INTO "it.em"(id,name) VALUES(1,'x'); COMMIT;"#,
        "ATTACH ':memory:' AS other",
        r#"INSERT INTO "it.em"(id,name) VALUES(1,'x') RETURNING *"#,
        "CREATE TABLE another(x)",
    ] {
        let mut invalid = request.clone();
        invalid["sql"] = json!(sql);
        assert!(f.preview(invalid).await.is_err(), "{sql}");
    }
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(r#"UPDATE "it.em" SET name='pending'"#, false)
        .await
        .unwrap();
    assert!(f
        .preview(request.clone())
        .await
        .unwrap_err()
        .message()
        .contains("手动事务"));
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "pending"
    );
    f.sessions.finish(&f.profile, None, false).await.unwrap();
    f.sql("CREATE INDEX another_idx ON other(name)", false)
        .await
        .unwrap();
    assert!(f
        .preview(request)
        .await
        .unwrap_err()
        .message()
        .contains("结构已改变"));
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
}

#[tokio::test]
async fn preview_honors_wal_snapshot_nondefault_page_size_and_deferred_constraints() {
    let f = Fixture::new().await;
    let writer = Connection::open(&f.file).unwrap();
    writer
        .execute_batch("PRAGMA page_size=8192; VACUUM;")
        .unwrap();
    let wal: String = writer
        .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(wal, "wal");
    writer
        .execute_batch(
            r#"CREATE TABLE child(p REFERENCES "it.em"(id) DEFERRABLE INITIALLY DEFERRED);
        INSERT INTO "it.em"(id,name) VALUES(1,'wal');"#,
        )
        .unwrap();
    let request = f
        .preview_request("child", "INSERT INTO child VALUES(1)", 1)
        .await;
    assert_eq!(f.preview(request.clone()).await.unwrap().total, 1);
    let mut invalid = request;
    invalid["sql"] = json!("INSERT INTO child VALUES(2)");
    assert!(f
        .preview(invalid)
        .await
        .unwrap_err()
        .message()
        .contains("FOREIGN KEY"));
    assert_eq!(
        writer
            .query_row("SELECT count(*) FROM child", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn preview_limits_both_snapshot_size_and_in_memory_growth() {
    let f = Fixture::new().await;
    let writer = Connection::open(&f.file).unwrap();
    writer
        .execute_batch(
            "CREATE TABLE big(data);
        INSERT INTO big VALUES(zeroblob(31*1024*1024));",
        )
        .unwrap();
    let request = f
        .preview_request("big", "INSERT INTO big VALUES(zeroblob(2*1024*1024))", 1)
        .await;
    let growth = f.preview(request.clone()).await.unwrap_err();
    assert!(growth.message().contains("32 MiB"), "{growth:?}");
    assert_eq!(
        writer
            .query_row("SELECT count(*) FROM big", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    writer
        .execute_batch("INSERT INTO big VALUES(zeroblob(2*1024*1024))")
        .unwrap();
    assert!(f
        .preview(request)
        .await
        .unwrap_err()
        .message()
        .contains("32 MiB"));
}

#[tokio::test]
async fn preview_cancellation_never_reaches_the_original_file() {
    let f = Fixture::new().await;
    let request = f
        .preview_request(
            "it.em",
            r#"INSERT INTO "it.em"(id,name)
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n)
        SELECT sum(i),'stop' FROM n"#,
            1,
        )
        .await;
    let original = fs::read(&f.file).unwrap();
    let (cancelled, ()) = tokio::join!(f.preview(request), async {
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert!(f.sessions.cancel("preview").unwrap());
    });
    assert!(cancelled.unwrap_err().message().contains("取消"));
    assert!(!f.sessions.cancel("preview").unwrap());
    assert_eq!(original, fs::read(&f.file).unwrap());
}

#[tokio::test]
async fn inspection_collects_conflicts_in_original_order_and_isolates_trigger_failures() {
    let f = Fixture::new().await;
    let writer = Connection::open(&f.file).unwrap();
    writer
        .execute_batch(
            r#"CREATE TABLE audit (entry TEXT UNIQUE);
        CREATE TRIGGER log BEFORE INSERT ON "it.em" BEGIN
          INSERT INTO audit VALUES (substr(NEW.name,1,1));
          SELECT CASE WHEN NEW.name='x' THEN RAISE(FAIL,'denied') END;
        END;"#,
        )
        .unwrap();
    let request = f.preview_request("it.em", "", 5).await;
    let before = fs::read(&f.file).unwrap();
    let mut rows: Vec<_> = ["1,'hello'", "2,'x'", "3,'xyz'", "4,'test'", "4,'other'"]
        .into_iter()
        .map(|values| format!(r#"INSERT OR ABORT INTO "it.em"(id,name) VALUES({values})"#))
        .collect();
    let report = f
        .sessions
        .preview_import(
            &f.profile,
            serde_json::from_value(request.clone()).unwrap(),
            Some(rows.clone()),
        )
        .await
        .unwrap();
    let issues = report.issues.unwrap();
    assert_eq!(issues.iter().map(|i| i.row).collect::<Vec<_>>(), [1, 2, 5]);
    assert!(issues[0].message.contains("UNIQUE") && issues[1].message.contains("denied"));
    assert_eq!(report.direct, 2);
    rows[0].push_str("; DELETE FROM audit");
    assert!(f
        .sessions
        .preview_import(
            &f.profile,
            serde_json::from_value(request).unwrap(),
            Some(rows)
        )
        .await
        .is_err());
    assert_eq!(before, fs::read(&f.file).unwrap());
}
