use super::*;

async fn run(svc: &Service, c: &Client, src: &Source, sql: &str, checks: Value) -> Result<Value> {
    let plan = svc
        .plan(c, src.clone(), vec!["clock_review".into()])
        .await?;
    let request = json!({
        "task":"import", "table":"clock_review", "sql":sql, "rowCount":2,
        "queryId":"time-cells", "planId":plan["planId"], "timeChecks":checks,
    });
    svc.run(c, src.clone(), from_value(request).unwrap())
        .await
        .map_err(|e| e.message)
}

pub(super) async fn verify(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    c.batch_execute(
        r#"
        CREATE TABLE clock_review(id int PRIMARY KEY, wall timestamp(3), event timestamptz(0),
            "日""期" date, local_clock time(2), remote_clock timetz, memo text);
        SET TIME ZONE 'Asia/Shanghai'; SET DateStyle='SQL, DMY';
    "#,
    )
    .await
    .map_err(error)?;
    let sql = r#"INSERT INTO "Shop 空间"."clock_review" ("id", "wall", "event", "日""期", "local_clock", "remote_clock", "memo")
VALUES
(E'1', E'2026-01-31T23:59:59.9999-03:00', E'2026-02-01 00:15:00.7', E'03/04/2026', E'14:44:22.554+06', E'12:15:00-04', E'O''Reilly; day'),
(E'2', NULL, E'2026-02-02 20:30:00Z', DEFAULT, NULL, NULL, E'2026-01-02');"#;
    let inputs = json!([
        {"row":1,"field":"wall"},{"row":1,"field":"event"},{"row":1,"field":"日\"期"},
        {"row":1,"field":"local_clock"},{"row":1,"field":"remote_clock"},{"row":2,"field":"event"},
    ]);
    let check = |report: &Value| Confirmation {
        table: "clock_review".into(),
        ..confirmation(report, sql, 2)
    };
    let report = run(svc, c, src, sql, inputs.clone()).await?;
    let review = &report["timeReview"];
    assert_eq!(review["timezone"], "Asia/Shanghai", "{report}");
    assert_eq!(review["dateStyle"], "SQL, DMY");
    let entries = &review["samples"];
    assert_eq!(entries.as_array().unwrap().len(), 6);
    assert_eq!(entries[0]["value"], "2026-02-01T00:00:00");
    assert_eq!(entries[0]["utc"], Value::Null);
    assert_eq!(entries[1]["value"], "2026-02-01T00:15:01+08:00");
    assert_eq!(entries[1]["utc"], "2026-01-31T16:15:01");
    assert_eq!(entries[2]["field"], "日\"期");
    assert_eq!(entries[2]["value"], "2026-04-03");
    assert_eq!(entries[3]["value"], "14:44:22.55");
    assert!(entries[4]["value"]
        .as_str()
        .unwrap()
        .starts_with("12:15:00-04"));
    assert_eq!(entries[5]["row"], 2);
    assert_eq!(entries[5]["value"], "2026-02-03T04:30:00+08:00");
    assert!(!review.to_string().contains("Reilly"));
    c.batch_execute("SET TIME ZONE 'UTC'")
        .await
        .map_err(error)?;
    let error_message = svc.apply(c, src.clone(), check(&report)).await.unwrap_err();
    assert!(error_message.contains("源库环境"), "{error_message}");
    c.batch_execute("SET TIME ZONE 'Asia/Shanghai'")
        .await
        .map_err(error)?;

    for invalid in [
        json!([{"row":0,"field":"wall"}]),
        json!([{"row":2,"field":"memo"}]),
        json!([{"row":2,"field":"日\"期"}]),
    ] {
        let report = run(svc, c, src, sql, invalid).await?;
        assert_eq!(report.get("timeReview"), Some(&Value::Null));
        assert_eq!(report["direct"], 2);
        svc.discard(report["ticket"].as_str().unwrap())?;
    }
    let count: i64 = c
        .query_one("SELECT count(*) FROM clock_review", &[])
        .await
        .map_err(error)?
        .get(0);
    assert_eq!(count, 0);
    let report = run(svc, c, src, sql, inputs).await?;
    svc.apply(c, src.clone(), check(&report)).await?;
    let actual = c
        .query_one(
            r#"SELECT to_json(wall)#>>'{}',to_json(event)#>>'{}',
        to_json("日""期")#>>'{}',to_json(local_clock)#>>'{}',to_json(remote_clock)#>>'{}'
        FROM clock_review WHERE id=1"#,
            &[],
        )
        .await
        .map_err(error)?;
    for i in 0..5 {
        assert_eq!(entries[i]["value"], actual.get::<_, &str>(i));
    }
    c.batch_execute("RESET TIME ZONE; RESET DateStyle; DROP TABLE clock_review")
        .await
        .map_err(error)?;
    println!("PASS timestamp and date casts, DMY, time zone rollover, stale settings and confirmed values");
    Ok(())
}
