use super::*;

impl Fixture {
    async fn script_error(&self, sql: &str, read_only: bool) -> ScriptError {
        match self
            .checked_request(json!({"sqliteBatch":true,"sql":sql}), read_only)
            .await
            .unwrap_err()
        {
            MutationError::Script(error) => error,
            error => panic!("expected structured script error, got {error:?}"),
        }
    }
}

#[tokio::test]
async fn batch_prepares_in_order_preserves_trigger_bodies_and_returns_final_rows() {
    let f = Fixture::new().await;
    let sql = r#"-- 说明; 🚀
        ; CREATE TABLE messages (id INTEGER PRIMARY KEY, msg);
        CREATE TABLE log (t);
        CREATE TRIGGER log_new AFTER INSERT ON messages BEGIN
          INSERT INTO log VALUES (CASE WHEN new.id > 0 THEN 'a;''b' ELSE 'end;' END);
          INSERT INTO log VALUES (new.msg /* ; */);
        END;
        INSERT INTO messages VALUES(1, '中文; -- hello');
        SELECT t AS [a;b] FROM log; -- ignored ; "#;
    let result = f
        .request(json!({"sqliteBatch":true,"sql":sql}), false)
        .await
        .unwrap();
    assert_eq!(result.statement_count, 5);
    assert_eq!(result.statement_summaries.len(), 5);
    assert_eq!(result.statement_summaries[3].row_count, Some(1));
    assert_eq!(result.columns, ["a;b"]);
    assert_eq!(json!(result.rows), json!([["a;'b"], ["中文; -- hello"]]));
    assert_eq!(json!(result)["sqliteSchemaChanged"], true);
    assert_eq!(json!(result)["sqliteTypes"], json!(["t", "t"]));
    let read = f
        .request(
            json!({"sqliteBatch":true, "sql":"SELECT 'a;b'; SELECT count(*) FROM messages"}),
            true,
        )
        .await
        .unwrap();
    assert_eq!(read.rows[0][0], "1");
    assert_eq!(read.sqlite_schema_changed, Some(false));
}

#[tokio::test]
async fn batch_errors_select_utf16_statement_and_preserve_prior_manual_work() {
    let f = Fixture::new().await;
    let prefix = "/* 😀 */ CREATE TABLE 新表(a); -- 中文\n; /* next; */  ";
    let invalid = "INSERT INTO 新表 VALUES ('a;b', 2);";
    let source = format!("{prefix}{invalid} SELECT 2;");
    let failure = f.script_error(&source, false).await;
    let at = failure.statement.unwrap();
    assert_eq!(at.number, 2);
    assert_eq!(at.from, prefix.encode_utf16().count());
    assert_eq!(at.to, at.from + invalid.encode_utf16().count());
    assert!(failure.elapsed_ms.is_some());
    assert_eq!(failure.rollback, Rollback::Succeeded);
    assert_eq!(f.sessions.objects(&f.profile).await.unwrap().len(), 2);
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(r#"UPDATE "it.em" SET name='prior'"#, false)
        .await
        .unwrap();
    let failure = f.script_error(r#"INSERT INTO "it.em"(id,name) VALUES (1,'new'); UPDATE "it.em" SET name='new'; SELECT 1;"#,false).await;
    assert_eq!(failure.statement.unwrap().number, 2);
    assert_eq!(failure.rollback, Rollback::Savepoint);
    assert_eq!(
        json!(f.sql("SELECT * FROM v", true).await.unwrap().rows),
        json!([["prior"]])
    );
    let failure = f.script_error("BEGIN; SELECT 1; COMMIT;", false).await;
    assert_eq!(failure.rollback, Rollback::Savepoint);
    f.sessions.finish(&f.profile, None, true).await.unwrap();
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "prior"
    );
}

#[tokio::test]
async fn batch_wrappers_are_atomic_and_cannot_escape_guards() {
    let f = Fixture::new().await;
    let rollback = f.request(json!({"sqliteBatch":true, "sql":"; -- x\n BEGIN /* ; */ TRANSACTION; CREATE TABLE gone(x); INSERT INTO gone VALUES(1); SELECT x FROM gone; ROLLBACK TRANSACTION; -- trailing"}),false).await.unwrap();
    assert_eq!(rollback.transaction_script, Some(End::Rollback));
    assert_eq!(rollback.statement_count, 3);
    assert_eq!(rollback.statement_summaries.len(), 5);
    assert_eq!(rollback.sqlite_schema_changed, Some(false));
    assert_eq!(rollback.rows[0][0], "1");
    assert!(f.sql("SELECT * FROM gone", true).await.is_err());
    for bad in [
        "BEGIN; CREATE TABLE gone(x); END; SELECT 1;",
        "CREATE TABLE gone(x); COMMIT; SELECT 1;",
        "BEGIN; CREATE TABLE gone(x);",
        "CREATE TABLE gone(x); RELEASE keybay_statement;",
        "CREATE TABLE gone(x); ATTACH ':memory:' AS extra;",
        "BEGIN; CREATE TABLE gone(x); ROLLBACK TO keybay_statement; END;",
        "BEGIN; CREATE TABLE gone(x); BEGIN; END;",
        "CREATE TABLE gone(x); PRAGMA query_only=OFF;",
        "BEGIN IMMEDIATE; CREATE TABLE gone(x); COMMIT;",
    ] {
        let failure = f.script_error(bad, false).await;
        assert_eq!(failure.rollback, Rollback::Succeeded, "{bad}");
        assert!(f.sql("SELECT * FROM gone", true).await.is_err(), "{bad}");
    }
    let hidden_write = f
        .script_error(r#"SELECT 1; DELETE FROM "it.em"; SELECT 2"#, true)
        .await;
    assert_eq!(hidden_write.statement.unwrap().number, 2);
    assert_eq!(hidden_write.rollback, Rollback::NotStarted);
    let committed = f.request(json!({"sqliteBatch":true,"transactionScript":true,"sql":"BEGIN; CREATE TABLE kept(x); INSERT INTO kept VALUES('a'); END TRANSACTION"}),false).await.unwrap();
    assert_eq!(committed.transaction_script, Some(End::Commit));
    assert_eq!(
        f.sql("SELECT * FROM kept", true).await.unwrap().rows[0][0],
        "a"
    );
    assert!(f
        .request(
            json!({"sqliteBatch":true,"expectedAffectedRows":1,"sql":"DELETE FROM kept; SELECT 1"}),
            false
        )
        .await
        .is_err());
    assert!(f
        .request(
            json!({"sqliteBatch":true,"singleStatement":true,"sql":"DELETE FROM kept; SELECT 1"}),
            false
        )
        .await
        .is_err());
    assert_eq!(
        f.sql("SELECT * FROM kept", true).await.unwrap().rows[0][0],
        "a"
    );
}

#[tokio::test]
async fn structure_checks_version_target_and_schema_kinds_before_execution() {
    let f = Fixture::new().await;
    let details = f
        .sessions
        .details(&f.profile, "it.em".into())
        .await
        .unwrap();
    let table_sql = details.definition.unwrap();
    let version = details.sqlite_schema_version.unwrap();
    let mut request = json!({
        "sqliteBatch":true, "expectedSqliteTable":"it.em", "expectedSqliteDdl":table_sql,
        "expectedSqliteSchemaVersion":version,
        "sql":r#"ALTER TABLE "it.em" ADD COLUMN c; CREATE INDEX idx ON "it.em"(c);"#
    });
    f.sql(r#"CREATE INDEX fresh_idx ON "it.em"(name)"#, false)
        .await
        .unwrap();
    assert!(f
        .request(request.clone(), false)
        .await
        .unwrap_err()
        .contains("数据库结构已改变"));
    request["expectedSqliteSchemaVersion"] = Value::Null;
    request["expectedSqliteDdl"] = json!("stale");
    assert!(f
        .request(request.clone(), false)
        .await
        .unwrap_err()
        .contains("目标表"));
    request["expectedSqliteDdl"] = json!(table_sql);
    let success = f.request(request, false).await.unwrap();
    assert_eq!(success.sqlite_schema_changed, Some(true));
    let after = f
        .sessions
        .details(&f.profile, "it.em".into())
        .await
        .unwrap();
    assert_ne!(after.sqlite_schema_version, Some(version));
    assert!(after.columns.iter().any(|column| column.name == "c"));
    let inspect = Connection::open(&f.file).unwrap();
    inspect
        .execute_batch("CREATE VIRTUAL TABLE search USING fts5(content)")
        .unwrap();
    let objects = f.sessions.objects(&f.profile).await.unwrap();
    assert!(objects.iter().any(|o| o.name == "search"));
    assert!(!objects.iter().any(|o| o.name.starts_with("search_")));
    for name in ["search", "search_data", "v"] {
        let ddl: String = inspect
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name=?1",
                [name],
                |row| row.get(0),
            )
            .unwrap();
        let guard = json!({"expectedSqliteTable":name,"expectedSqliteDdl":ddl,"sql":"CREATE TABLE should_fail(x)"});
        assert!(f
            .request(guard, false)
            .await
            .unwrap_err()
            .contains("目标表"));
    }
}

#[tokio::test]
async fn import_counts_ignore_trigger_side_effects_and_export_has_separate_limits() {
    let f = Fixture::new().await;
    f.request(json!({
        "sqliteBatch":true,
        "sql":"CREATE TABLE items(x); CREATE TABLE log(t); CREATE TRIGGER skip BEFORE INSERT ON items BEGIN INSERT INTO log VALUES(1); SELECT CASE WHEN new.x=0 THEN raise(ignore) END; END;"
    }),false).await.unwrap();
    let import = json!({
        "sqliteBatch":true,"expectedSqliteChanges":2,
        "sql":"INSERT INTO items VALUES(0); INSERT INTO items VALUES(1);"
    });
    let skipped = f.checked_request(import, false).await.unwrap_err();
    assert!(skipped.message().contains("实际影响 1 行"));
    assert_eq!(
        f.sql("SELECT count(*) FROM log", true).await.unwrap().rows[0][0],
        "0"
    );
    let sql = "INSERT INTO items VALUES(1);".repeat(10_000);
    let full = f
        .request(
            json!({"sqliteBatch":true,"expectedSqliteChanges":10000,"sql":sql}),
            false,
        )
        .await
        .unwrap();
    assert_eq!(full.statement_count, 10_000);
    let details = f
        .sessions
        .details(&f.profile, "items".into())
        .await
        .unwrap();
    let export = json!({
        "sqliteExport":true,"sql":"SELECT * FROM items",
        "expectedSqliteTable":"items","expectedSqliteDdl":details.definition,
        "expectedSqliteSchemaVersion":details.sqlite_schema_version
    });
    assert!(f
        .request(
            json!({"sqliteExport":true,"sql":"PRAGMA table_info(items)"}),
            true
        )
        .await
        .is_err());
    let normal = f.sql("SELECT * FROM items", true).await.unwrap();
    assert!(normal.truncated);
    assert_eq!(normal.rows.len(), 1_000);
    let exported = f.request(export.clone(), true).await.unwrap();
    assert!(!exported.truncated);
    assert_eq!(exported.rows.len(), 10_000);
    f.sql("INSERT INTO items VALUES(2)", false).await.unwrap();
    let extra = f.request(export.clone(), true).await.unwrap();
    assert_eq!(extra.rows.len(), 10_000);
    assert_eq!(extra.truncated_reason.as_deref(), Some("row_limit"));
    let large = f
        .request(
            json!({"sqliteExport":true,"sql":"SELECT zeroblob(4194304)"}),
            true,
        )
        .await
        .unwrap();
    assert_eq!(large.truncated_reason.as_deref(), Some("result_size"));
    assert!(f.request(export.clone(), false).await.is_err());
    assert!(f
        .request(json!({"sqliteExport":true,"sql":"DELETE FROM items"}), true)
        .await
        .is_err());
    assert!(f
        .request(
            json!({"sqliteExport":true,"sql":"SELECT 1; SELECT 2"}),
            true
        )
        .await
        .is_err());
    f.sql("ALTER TABLE items ADD COLUMN c", false)
        .await
        .unwrap();
    assert!(f
        .request(export, true)
        .await
        .unwrap_err()
        .contains("结构已改变"));
}

#[tokio::test]
async fn cancellation_and_database_rollback_preserve_distinct_transaction_outcomes() {
    let f = Fixture::new().await;
    f.sessions.begin(&f.profile, None).await.unwrap();
    f.sql(r#"UPDATE "it.em" SET name='before'"#, false)
        .await
        .unwrap();
    let script = r#"UPDATE "it.em" SET name='during';
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n;"#;
    let (cancelled, ()) = tokio::join!(f.script_error(script, false), async {
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert!(f.sessions.cancel("run").unwrap());
    });
    assert!(cancelled.message.contains("取消"));
    assert_eq!(cancelled.rollback, Rollback::Savepoint);
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "before"
    );
    let conflict = f
        .script_error(
            r#"SELECT 1; INSERT OR ROLLBACK INTO "it.em"(name) VALUES('before')"#,
            false,
        )
        .await;
    assert_eq!(conflict.rollback, Rollback::Succeeded);
    assert!(conflict.message.contains("[TX_ROLLED_BACK]"));
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
}

#[tokio::test]
async fn failed_commit_reports_the_control_statement_and_truncated_returning_stops_batch() {
    let f = Fixture::new().await;
    f.sql(
        r#"CREATE TABLE child(p REFERENCES "it.em"(id) DEFERRABLE INITIALLY DEFERRED)"#,
        false,
    )
    .await
    .unwrap();
    let failure = f
        .script_error("BEGIN; INSERT INTO child VALUES(1); COMMIT;", false)
        .await;
    assert_eq!(failure.statement.unwrap().number, 3);
    assert_eq!(failure.rollback, Rollback::Succeeded);
    assert!(
        failure.message.contains("FOREIGN KEY"),
        "{}",
        failure.message
    );
    let failure=f.script_error(r#"UPDATE "it.em" SET name='changed'; INSERT INTO child VALUES(NULL) RETURNING zeroblob(4194304); SELECT 1;"#,false).await;
    assert_eq!(failure.statement.unwrap().number, 2);
    assert_eq!(failure.rollback, Rollback::Succeeded);
    assert!(failure.message.contains("RETURNING"));
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
    assert!(f
        .sql("SELECT * FROM child", true)
        .await
        .unwrap()
        .rows
        .is_empty());
}
