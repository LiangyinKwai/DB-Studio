use super::*;

impl Fixture {
    async fn repair(
        &self,
        sql: &str,
        original: &str,
        replacement: &str,
        read_only: bool,
    ) -> std::result::Result<RepairPreview, MutationError> {
        let start = sql.find(original).unwrap();
        let from = sql[..start].encode_utf16().count();
        let request = json!({"connectionId":"test","database":"main","schema":"main","sql":sql,
            "sqliteBatch":true,"readOnly":read_only,"expectedTransaction":false,"queryId":"repair"});
        let patch =
            json!({"from":from,"to":from + original.encode_utf16().count(),"sql":replacement});
        self.sessions
            .preview_repair(
                &self.profile,
                serde_json::from_value(request).unwrap(),
                serde_json::from_value(patch).unwrap(),
            )
            .await
    }
}

#[tokio::test]
async fn repair_replays_prefix_and_suffix_and_samples_only_the_fixed_statement() {
    let f = Fixture::new().await;
    let bytes = fs::read(&f.file).unwrap();
    let old = "SELECT naem FROM recent;";
    let fixed = "SELECT name FROM recent;";
    let sql = format!(
        r#"-- 😀 included in UTF16 offset
        CREATE TABLE recent (name TEXT);
        CREATE TRIGGER log AFTER INSERT ON "it.em" BEGIN INSERT INTO recent VALUES (NEW.name); END;
        INSERT INTO "it.em"(id,name) VALUES (1, '二;三');
        {old} SELECT 123;"#
    );
    let result = f.repair(&sql, old, fixed, false).await.unwrap();
    assert_eq!(
        (
            result.number,
            result.statements,
            result.direct,
            result.total
        ),
        (4, 5, 1, 2)
    );
    assert!(result.schema_changed);
    assert_eq!(result.columns, ["name"]);
    assert_eq!(result.sample.column_count, 1);
    assert!(!result.sample.clipped);
    assert_eq!(result.rows[0][0], "二;三");
    let bad = format!("{sql} SELECT * FROM missing");
    let MutationError::Script(failure) = f.repair(&bad, old, fixed, false).await.unwrap_err()
    else {
        panic!()
    };
    assert_eq!(failure.statement.unwrap().number, 6);
    assert!(failure.message.contains("missing"));
    assert_eq!(fs::read(&f.file).unwrap(), bytes);
    assert!(f.sql("SELECT * FROM recent", true).await.is_err());
}

#[tokio::test]
async fn repair_allows_one_compatible_statement_and_rejects_changed_boundaries() {
    let f = Fixture::new().await;
    let sql = "SELECT naem FROM v;";
    let ok = f
        .repair(sql, sql, "SELECT name FROM v;", true)
        .await
        .unwrap();
    assert_eq!(ok.rows[0][0], "hello");
    for fix in [
        "SELECT 1; SELECT 2;",
        "SELECT 1; DELETE FROM v;",
        "SELECT 1; --",
        "BEGIN;",
        "SELECT 1;;",
        "DELETE FROM \"it.em\";",
        "WITH x AS (SELECT 1) DELETE FROM \"it.em\";",
        "ATTACH ':memory:' AS other;",
        "CREATE TABLE tmp(x);",
        "PRAGMA writable_schema = ON;",
        "SELECT load_extension('unused');",
        "SELECT 1;\0",
        sql,
    ] {
        assert!(f.repair(sql, sql, fix, false).await.is_err(), "{fix}");
    }
    assert!(f.repair(sql, "naem", "name", true).await.is_err());
    let update = r#"UPDATE "it.em" SET naem='new' WHERE id>1;"#;
    let fixed = update.replace("naem", "name");
    let report = f.repair(update, update, &fixed, false).await.unwrap();
    assert_eq!((report.changed, report.total), (1, 1));
    assert!(f.repair(update, update, &fixed, true).await.is_err());
    let wrapped = format!("BEGIN; {update} ROLLBACK;");
    assert!(
        f.repair(&wrapped, update, &fixed, false)
            .await
            .unwrap()
            .rolled_back
    );
    f.sessions.begin(&f.profile, None).await.unwrap();
    assert!(f
        .repair(sql, sql, "SELECT name FROM v;", true)
        .await
        .unwrap_err()
        .message()
        .contains("手动事务"));
    f.sessions.finish(&f.profile, None, false).await.unwrap();
    assert_eq!(
        f.sql("SELECT * FROM v", true).await.unwrap().rows[0][0],
        "hello"
    );
}

#[tokio::test]
async fn repair_recognizes_query_typos_but_not_ddl_or_control_statements() {
    let f = Fixture::new().await;
    for verb in ["SELEC", "SELECCT", "SELETC", "SELXCT", "SELCT", "SEELECT"] {
        let input = format!("{verb} name FROM v;");
        let report = f
            .repair(&input, &input, "SELECT name FROM v;", true)
            .await
            .unwrap();
        assert_eq!(report.rows[0][0], "hello");
    }
    for input in [
        "DROP TABLE missing;",
        "ALTER TABLE v;",
        "PRAGMA missing;",
        "COMMIT;",
        "REPLACE INTO v;",
    ] {
        assert!(
            f.repair(input, input, "SELECT name FROM v;", false)
                .await
                .is_err(),
            "{input}"
        );
    }
}

#[tokio::test]
async fn repair_reports_only_the_target_statements_actual_work() {
    let f = Fixture::new().await;
    f.sql(
        r#"INSERT INTO "it.em"(id, name) VALUES (1, 'c'), (2, 'b'), (3, 'a')"#,
        false,
    )
    .await
    .unwrap();
    let old = r#"SELECT naem FROM "it.em";"#;
    let ordered = r#"SELECT name FROM "it.em" ORDER BY name;"#;
    let by_index = f.repair(old, old, ordered, true).await.unwrap();
    assert_eq!(by_index.sqlite_stats.sorts, Some(0));
    let scan = r#"SELECT name FROM "it.em" ORDER BY length(name);"#;
    let point = r#"SELECT name FROM "it.em" WHERE id = 2;"#;
    let sorted = f.repair(old, old, scan, true).await.unwrap();
    assert_eq!(sorted.sqlite_stats.fullscan_steps, Some(3));
    assert_eq!(sorted.sqlite_stats.sorts, Some(1));
    assert_eq!(sorted.sqlite_stats.auto_index_rows, Some(0));
    let script = format!("{scan} {old} {scan}");
    let indexed = f.repair(&script, old, point, true).await.unwrap();
    assert_eq!(indexed.number, 2);
    assert_eq!(indexed.rows[0][0], "b");
    assert_eq!(indexed.sqlite_stats.fullscan_steps, Some(0));
    assert_eq!(indexed.sqlite_stats.sorts, Some(0));
    assert!(indexed.sqlite_stats.vm_steps.unwrap() > 0);
    assert!(sorted.sqlite_stats.vm_steps > indexed.sqlite_stats.vm_steps);
}

#[tokio::test]
async fn repair_checks_deferred_constraints_bounded_samples_and_cancellation() {
    let f = Fixture::new().await;
    f.sql(
        r#"CREATE TABLE child(ref REFERENCES "it.em"(id) DEFERRABLE INITIALLY DEFERRED)"#,
        false,
    )
    .await
    .unwrap();
    let old = "INSERT INTO childd VALUES (1)";
    let error = f
        .repair(old, old, "INSERT INTO child VALUES (1)", false)
        .await
        .unwrap_err();
    assert!(error.message().contains("FOREIGN KEY"));
    let old = "SELECT x";
    let report = f.repair(old,old,"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1500) SELECT x, zeroblob(30), printf('%300s','a') FROM n",true).await.unwrap();
    assert_eq!((report.returned, report.rows.len()), (1000, 5));
    assert!(report.sqlite_stats.vm_steps.unwrap() > 1000);
    assert_eq!(report.rows[0][1], json!({"binaryBytes":30}));
    assert_eq!(report.sample.column_count, 3);
    assert!(report.sample.clipped);
    assert!(report.truncated && report.rows[0][2].as_str().unwrap().len() < 200);
    let (result, ()) = tokio::join!(
        f.repair(
            old,
            old,
            "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT sum(x) FROM n",
            true
        ),
        async {
            tokio::time::sleep(Duration::from_millis(15)).await;
            assert!(f.sessions.cancel("repair").unwrap());
        }
    );
    assert!(result.unwrap_err().message().contains("取消"));
    assert!(!f.sessions.cancel("repair").unwrap());
}
