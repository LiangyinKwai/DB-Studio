mod changes;
mod enums;
mod permissions;
mod temporal;
mod workload;
mod workspace_test;
use super::*;
use serde_json::from_value;

const SCHEMA: &str = "Shop 空间";
async fn fixture() -> (ConnectionProfile, Client, Source) {
    let db = std::env::var("POSTGRES_DB").unwrap();
    assert!(
        db.starts_with("kb_trial_")
            && db.len() == 25
            && db[9..].bytes().all(|b| b.is_ascii_hexdigit())
    );
    assert_eq!(std::env::var("KEYBAY_FIXTURE_ENGINE").unwrap(), "postgres");
    let port = std::env::var("KEYBAY_FIXTURE_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let ca = std::env::var("DB_STUDIO_TEST_PGCA").ok();
    let profile: ConnectionProfile = from_value(json!({
        "driver":"postgres","id":"preview-test","name":"PostgreSQL · 测试库",
        "host":if ca.is_some() { "localhost" } else { "127.0.0.1" },
        "port":port,"user":"dbstudio_test","database":db,
        "sslMode":if ca.is_some() { "verify-full" } else { "disable" }, "postgresCaCertPath":ca
    }))
    .unwrap();
    let client = crate::connect_postgres(&profile, &std::env::var("POSTGRES_PASSWORD").unwrap())
        .await
        .unwrap();
    let source = Source::bind(
        &profile,
        &Target {
            connection_id: profile.id.clone(),
            database: db,
            schema: Some(SCHEMA.into()),
        },
    )
    .unwrap();
    assert_eq!(client.verified_tls(), source.tls);
    let encrypted: bool = client
        .query_one(
            "SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(encrypted, source.tls);
    (profile, client, source)
}

fn confirmation(report: &Value, sql: &str, count: usize) -> Confirmation {
    Confirmation {
        ticket: report["ticket"].as_str().unwrap().into(),
        sql: sql.into(),
        table: "items".into(),
        row_count: count,
    }
}

async fn state(c: &Client) -> (i64, i64) {
    let r=c.query_one(r#"SELECT (SELECT count(*) FROM "Shop 空间".items),last_value FROM "Shop 空间".items_id_seq"#,&[]).await.unwrap();
    (r.get(0), r.get(1))
}

async fn preview(
    svc: &Service,
    client: &Client,
    src: &Source,
    mut request: Value,
) -> Result<Value> {
    let plan = svc.plan(client, src.clone(), vec!["items".into()]).await?;
    assert_eq!(plan["schema"], SCHEMA);
    assert_eq!(plan["tlsVerified"], src.tls);
    assert_eq!(
        plan["localeProvider"],
        std::env::var("KEYBAY_PG_LOCALE").unwrap_or("libc".into())
    );
    assert_eq!(plan["tables"][0]["name"], "groups");
    assert_eq!(plan["tables"][0]["dependency"], true);
    assert_eq!(plan["tables"][1]["sequences"], 1);
    request["queryId"] = json!("pg-preview");
    request["planId"] = plan["planId"].clone();
    svc.run(client, src.clone(), from_value(request).unwrap())
        .await
        .map_err(|err| err.message)
}
fn import(task: &str, sql: &str, count: usize) -> Value {
    json!({"task":task,"table":"items","rowCount":count,"sql":sql})
}
fn repair(sql: &str) -> Value {
    json!({"task":"repair","sql":sql,"patch":{"from":0,"to":sql.encode_utf16().count(),"number":1,
        "sql":sql.replace("naem","name"),"readOnly":true,"transactionScript":false,"sqlMode":"on"}})
}

// A repair can fix the first failure and expose a different one. Only
// failures in the replacement may carry an offset into that draft.
async fn verify_draft_positions(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    let before = state(c).await;
    let prefix = "BEGIN; INSERT INTO items(name) VALUES ('🍵待回滚'); ";
    let old = "SELECT naem FROM items;";
    let script = format!("{prefix}{old} SELECT missing_later FROM items; ROLLBACK;");
    let bad = "/* 🐘 */; SELECT '🎁',\n  missing_here FROM items;";
    let end = "SELECT name FROM items WHERE id = ";
    for (draft, number, offset) in [
        (
            bad,
            3,
            Some(
                bad[..bad.find("missing_here").unwrap()]
                    .encode_utf16()
                    .count(),
            ),
        ),
        (
            "SELECT name FROM items WHERE id = ;",
            3,
            Some(end.encode_utf16().count()),
        ),
        ("SELECT name FROM items;", 4, None),
    ] {
        let info = svc.plan(c, src.clone(), vec!["items".into()]).await?;
        let from = prefix.encode_utf16().count();
        let request = json!({
            "task":"repair", "sql":script, "queryId":"pg-draft-error", "planId":info["planId"],
            "patch":{"number":3,"from":from,"to":from+old.encode_utf16().count(),"sql":draft,
                     "transactionScript":true, "readOnly":false, "sqlMode":"on"}
        });
        let failure = svc
            .run(c, src.clone(), from_value(request).unwrap())
            .await
            .unwrap_err();
        assert!(
            failure.message.contains(&format!("第 {number} 条")),
            "{}",
            failure.message
        );
        assert_eq!(failure.sql_offset, offset, "{draft}: {}", failure.message);
        let value = json!(crate::MutationError::from(failure));
        assert_eq!(value.is_string(), offset.is_none());
        if let Some(expected) = offset {
            assert_eq!(value["sqlOffset"], expected);
        }
        assert_eq!(state(c).await, before);
        assert!(svc.store()?.pending.is_empty());
    }
    println!("PASS PostgreSQL replica target offsets, EOF and later statement attribution");
    Ok(())
}

async fn verify_insert_sample(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    let before = state(c).await;
    let header = r#"INSERT INTO "Shop 空间"."items" ("name", "amt", "tags", "bin", "props")
VALUES
"#;
    let sql = format!(
        r#"{header}(E'from sample', E'9007199254740993.345678', E'{{1,2}}', E'\\x00ff', E'"{}"'),
(E'NULL', DEFAULT, NULL, E'\\x', E'null'),
(E'three', NULL, NULL, NULL, NULL),
(E'four', NULL, NULL, NULL, NULL),
(E'five', NULL, NULL, NULL, NULL),
(E'six', NULL, NULL, NULL, NULL);"#,
        "🐘".repeat(200)
    );
    let report = preview(svc, c, src, import("import", &sql, 6)).await?;
    let sample = &report["insertSample"];
    assert_eq!(
        sample["columns"],
        json!(["id", "grp", "name", "amt", "tags", "bin", "props", "code"])
    );
    assert_eq!(
        sample["roles"],
        json!([
            "automatic",
            "omitted",
            "mapped",
            "mapped",
            "mapped",
            "mapped",
            "mapped",
            "generated"
        ])
    );
    assert_eq!(sample["columnCount"], 8);
    assert_eq!(sample["clipped"], true);
    assert_eq!(sample["rows"].as_array().unwrap().len(), 5);
    assert_eq!(
        sample["rows"][0],
        json!(["53",null,"from sample","9007199254740993.3457","{1,2}",
        {"binaryBytes":2}, format!("\"{}…","🐘".repeat(159)),"FROM SAMPLE"])
    );
    assert_eq!(
        sample["rows"][1],
        json!(["55",null,"NULL",null,null,{"binaryBytes":0},"null","NULL"])
    );
    assert_eq!(sample["rows"][4][2], "five");
    assert!(!sample.to_string().contains("First"));
    svc.discard(report["ticket"].as_str().unwrap())?;
    assert_eq!(state(c).await, before);
    println!("PASS PostgreSQL replica-only inserted rows, generated keys, exact numerics and bounded samples");
    Ok(())
}

async fn check_display_columns(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    let major = std::env::var("KEYBAY_PG_MAJOR")
        .unwrap()
        .parse::<u32>()
        .unwrap();
    // A virtual column can be unreadable even though the exact INSERT and
    // all constraints succeed. The optional sample must not change the trial.
    let generated = if major >= 18 { "VIRTUAL" } else { "STORED" };
    let ddl = format!(
        r#"CREATE TABLE preview_output (
        divisor int, "门""店" char(5) DEFAULT 'X', note text DEFAULT 'NULL',
        ratio int GENERATED ALWAYS AS (12 / divisor) {generated})"#
    );
    c.batch_execute(&ddl).await.map_err(error)?;
    for divisor in [3, 0] {
        if divisor == 0 && major < 18 {
            continue;
        }
        let info = svc
            .plan(c, src.clone(), vec!["preview_output".into()])
            .await?;
        let sql = format!(
            r#"INSERT INTO "Shop 空间"."preview_output" ("divisor")
VALUES
(E'{divisor}');"#
        );
        let request = json!({"task":"import","sql":sql,"table":"preview_output",
            "queryId":"display-columns","rowCount":1,"planId":info["planId"]});
        let result = svc
            .run(c, src.clone(), from_value(request).unwrap())
            .await
            .map_err(|failure| failure.message)?;
        assert_eq!(result["direct"], 1);
        let sample = &result["insertSample"];
        if divisor == 0 {
            assert!(sample.is_null());
        } else {
            assert_eq!(
                sample["columns"],
                json!(["divisor", "门\"店", "note", "ratio"])
            );
            assert_eq!(
                sample["roles"],
                json!(["mapped", "automatic", "automatic", "generated"])
            );
            assert_eq!(sample["rows"], json!([["3", "X    ", "NULL", "4"]]));
        }
        svc.discard(result["ticket"].as_str().unwrap())?;
        let count: i64 = c
            .query_one("SELECT count(*) FROM preview_output", &[])
            .await
            .map_err(error)?
            .get(0);
        assert_eq!(count, 0);
    }
    if major >= 18 {
        let result = changes::table(
            svc,
            c,
            src,
            "preview_output",
            "INSERT INTO preview_output(divisor) VALUES (0) RETURNING divisor AS naem",
        )
        .await?;
        assert_eq!(result["direct"], 1);
        assert_eq!(result["rows"], json!([["0"]]));
        assert_eq!(result.get("changeSample"), Some(&Value::Null));
    }
    c.batch_execute("DROP TABLE preview_output")
        .await
        .map_err(error)?;
    println!("PASS sample preserves quoted labels, padded text, defaults and {generated} generated fields");
    Ok(())
}

async fn cancel_startup(svc: &Service, c: &Client, src: &Source, query: &str) -> Result<()> {
    let stop = async {
        loop {
            let progress = svc.progress("pg-preview")?;
            if matches!(progress["stage"].as_str(), Some("start" | "restore")) {
                assert!(svc.cancel("pg-preview")?);
                return Ok::<(), String>(());
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let (stopped, result) = tokio::join!(
        timeout(Duration::from_secs(10), stop),
        preview(svc, c, src, repair(query))
    );
    assert_eq!(result.unwrap_err(), preview::CANCELLED);
    stopped.unwrap()?;
    assert!(!svc.cancel("pg-preview")?);
    Ok(())
}

#[tokio::test]
#[ignore = "only use scripts/verify-postgres-preview.sh with a disposable Docker source"]
async fn live_preview() -> Result<()> {
    let (profile, c, src) = fixture().await;
    let svc = Service::default();
    c.batch_execute(
        r#"
        CREATE SCHEMA "Shop 空间";
        SET search_path="Shop 空间";
        CREATE TABLE groups(id serial PRIMARY KEY, label text NOT NULL);
        CREATE TABLE items (
          id bigint GENERATED ALWAYS AS IDENTITY (START WITH 51 INCREMENT BY 2) PRIMARY KEY,
          grp integer REFERENCES groups(id) DEFERRABLE INITIALLY DEFERRED,
          name varchar(64) NOT NULL UNIQUE, amt numeric(24,4) CHECK (amt>=0),
          tags int[], bin bytea, props jsonb, code text GENERATED ALWAYS AS (upper(name)) STORED);
        CREATE UNIQUE INDEX lower_items ON items(lower(name)) WHERE grp=1;
        CREATE UNIQUE INDEX by_amount ON items(grp,amt) INCLUDE (name) WHERE amt=314.15;
        INSERT INTO groups(label) VALUES ('茶');
        INSERT INTO items(grp,name,amt,tags,bin,props)
            VALUES (1,'First',9007199254740993.3400,ARRAY[2,3],'\x00ff','{"ok":true}');
    "#,
    )
    .await
    .map_err(error)?;
    let target = Target {
        connection_id: profile.id.clone(),
        database: profile.database.clone(),
        schema: None,
    };
    assert_eq!(repair_context(&c, &target).await?["schema"], SCHEMA);
    assert!(Source::bind(&profile, &target).is_err());
    let query =
        "SELECT naem,code,amt,tags,encode(bin,'hex'),props->>'ok',current_user,NULL FROM items";
    let report = preview(&svc, &c, &src, repair(query)).await?;
    assert_eq!(
        report["rows"][0],
        json!([
            "First",
            "FIRST",
            "9007199254740993.3400",
            "{2,3}",
            "00ff",
            "true",
            "kb_trial",
            null
        ])
    );
    let access = &report["plan"]["nodes"][0];
    assert_eq!(access["kind"], "Seq Scan");
    assert_eq!(access["relation"], "items");
    assert_eq!(access["rows"], 1);
    assert!(access["cost"].is_number());
    assert!(!report["plan"].to_string().contains("First"));
    assert_eq!(report["replica"]["rows"], 2);
    assert_eq!(report["replica"]["sequences"], 2);
    assert!(report.get("ticket").is_none());
    c.batch_execute(
        "SET TIME ZONE 'Asia/Shanghai'; SET DateStyle='SQL, DMY';
         SET IntervalStyle='iso_8601'; SET array_nulls=off; SET bytea_output='escape';
         SET extra_float_digits=-1; SET transform_null_equals=on",
    )
    .await
    .map_err(error)?;
    let settings = "SELECT naem, bin, ('{NULL}'::text[])[1], 1.234567::real,
        '2026-01-31 18:00+00'::timestamptz, '2 days'::interval, NULL = NULL FROM items;";
    let result = preview(&svc, &c, &src, repair(settings)).await?;
    let original = c
        .simple_query(&settings.replace("naem", "name"))
        .await
        .map_err(error)?;
    let source_row = original
        .iter()
        .find_map(|msg| match msg {
            tokio_postgres::SimpleQueryMessage::Row(row) => Some(row),
            _ => None,
        })
        .unwrap();
    let expected: Vec<_> = (0..7).map(|i| source_row.get(i)).collect();
    assert_eq!(result["rows"][0], json!(expected));
    assert_eq!(result["rows"][0][2], "NULL");
    assert_eq!(result["rows"][0][6], "t");
    assert_eq!(result["sample"], json!({"columnCount":7,"clipped":false}));
    let sample = "SELECT naem, NULL, 'NULL', '', repeat('🐘',161), 6, 7, 8, 9 FROM items;";
    let result = preview(&svc, &c, &src, repair(sample)).await?;
    assert_eq!(result["sample"], json!({"columnCount":9,"clipped":true}));
    assert_eq!(result["rows"][0].as_array().unwrap().len(), 8);
    assert_eq!(result["rows"][0][1], Value::Null);
    assert_eq!(result["rows"][0][2], "NULL");
    assert_eq!(result["rows"][0][4], format!("{}…", "🐘".repeat(160)));
    c.batch_execute("RESET TIME ZONE; RESET DateStyle; RESET IntervalStyle;
        RESET array_nulls; RESET bytea_output; RESET extra_float_digits; RESET transform_null_equals")
        .await.map_err(error)?;
    let multiline = "SELECT naem, E'one' -- separator\n'\\';two', $标签$三;四$标签$ FROM items;";
    let report = preview(&svc, &c, &src, repair(multiline)).await?;
    assert_eq!(report["rows"][0], json!(["First", "one';two", "三;四"]));
    let prefix = "BEGIN; INSERT INTO items(grp,name) VALUES (1,'🧪'); ";
    let old = "UPDATE items SET naem='Trial' WHERE id=53 RETURNING id,code;";
    let sql = format!("{prefix}{old} SELECT 1; ROLLBACK;");
    let result=preview(&svc,&c,&src,json!({"task":"repair","sql":sql,"patch":{
        "from":prefix.encode_utf16().count(),"to":prefix.encode_utf16().count()+old.encode_utf16().count(),
        "number":3,"transactionScript":true,"readOnly":false,"sqlMode":"on","sql":old.replace("naem","name")
    }})).await?;
    assert_eq!(result["direct"], 2);
    assert_eq!(result["total"], 2);
    assert_eq!(
        result["effects"],
        json!([
            {"table":"items","inserted":1,"updated":1,"deleted":0}
        ])
    );
    assert_eq!(result["rolledBack"], true);
    assert_eq!(result["rows"], json!([["53", "TRIAL"]]));
    assert!(result.get("changeSample").is_none());
    changes::verify(&svc, &c, &src).await?;
    temporal::verify(&svc, &c, &src).await?;
    verify_draft_positions(&svc, &c, &src).await?;
    verify_insert_sample(&svc, &c, &src).await?;
    check_display_columns(&svc, &c, &src).await?;
    let prefix = "INSERT INTO \"Shop 空间\".\"items\" (\"name\", \"grp\", \"amt\")\nVALUES\n";
    let too_long = "书".repeat(65);
    let records = [
        "(E'first', E'1', E'2')",
        "(E'Good', E'1', NULL)",
        "(E'Good', E'1', NULL)",
        "(NULL, E'1', NULL)",
        "(E'Low', E'1', E'-1')",
        "(E'O''Reilly\\\\测试, (x)', E'bad', E'2')",
        "(E'Large', E'1', E'999999999999999999999.01')",
        &format!("(E'{too_long}', E'1', NULL)"),
        "(E'Unknown', DEFAULT, E'not a number')",
        "(E'First included', E'1', E'314.15')",
        "(E'Other included', E'1', E'314.15')",
    ];
    let bad = format!("{prefix}{};", records.join(",\n"));
    let checked = preview(&svc, &c, &src, import("inspect", &bad, records.len())).await?;
    assert_eq!(checked["direct"], 2);
    assert!(checked.get("ticket").is_none());
    let issues = checked["issues"].as_array().unwrap();
    let details = issues
        .iter()
        .map(|v| json!([v["row"], v["code"], v["columns"]]))
        .collect::<Vec<_>>();
    assert_eq!(
        json!(details),
        json!([
            [1, "23505", []],
            [3, "23505", ["name"]],
            [4, "23502", ["name"]],
            [5, "23514", ["amt"]],
            [6, "22P02", ["grp"]],
            [7, "22003", ["amt"]],
            [8, "22001", ["name"]],
            [9, "22P02", ["amt"]],
            [11, "23505", ["grp", "amt"]]
        ])
    );
    assert_eq!(state(&c).await, (1, 51));
    let fk = format!("{prefix}(E'Missing', E'99', NULL);");
    let issue = preview(&svc, &c, &src, import("import", &fk, 1))
        .await
        .unwrap_err();
    assert!(issue.contains("23503"), "{issue}");
    assert_eq!(state(&c).await, (1, 51));

    let sql = format!("{prefix}(E'O''Reilly\\\\测试', E'1', E'1'),\n(E'Good', E'1', DEFAULT);");
    verify_disconnect(&c, &src, &sql).await?;
    let result = preview(&svc, &c, &src, import("import", &sql, 2)).await?;
    assert_eq!(state(&c).await, (1, 51));
    let mut changed = src.clone();
    changed.schema = "public".into();
    assert!(svc
        .apply(&c, changed, confirmation(&result, &sql, 2))
        .await
        .is_err());
    assert_eq!(
        svc.apply(&c, src.clone(), confirmation(&result, &sql, 2))
            .await?["row_count"],
        2
    );
    assert_eq!(state(&c).await, (3, 55));
    assert!(svc
        .apply(&c, src.clone(), confirmation(&result, &sql, 2))
        .await
        .is_err());
    let sql = sql.replace("Good", "Raced").replace("Reilly", "Neil");
    let result = preview(&svc, &c, &src, import("import", &sql, 2)).await?;
    c.execute("INSERT INTO items(name) VALUES ('Raced')", &[])
        .await
        .map_err(error)?;
    let message = svc
        .apply(&c, src.clone(), confirmation(&result, &sql, 2))
        .await
        .unwrap_err();
    assert!(
        message.contains("23505") && message.contains("已回滚") && message.contains("序列"),
        "{message}"
    );
    assert_eq!(state(&c).await.0, 4);
    let sql = sql.replace("Raced", "Drift");
    let result = preview(&svc, &c, &src, import("import", &sql, 2)).await?;
    c.batch_execute("ALTER TABLE items ADD COLUMN extra text")
        .await
        .map_err(error)?;
    let message = svc
        .apply(&c, src.clone(), confirmation(&result, &sql, 2))
        .await
        .unwrap_err();
    assert!(message.contains("已改变"), "{message}");
    assert_eq!(state(&c).await.0, 4);
    // Reject a stale identity, a modified payload, an expired plan and a
    // replica cancellation without authorizing another operation.
    let result = preview(&svc, &c, &src, import("import", &sql, 2)).await?;
    let modified = sql.replace("Drift", "Lost");
    assert_eq!(
        svc.apply(&c, src.clone(), confirmation(&result, &modified, 2))
            .await
            .unwrap_err(),
        preview::EXPIRED
    );
    assert_eq!(
        svc.apply(&c, src.clone(), confirmation(&result, &sql, 2))
            .await
            .unwrap_err(),
        preview::EXPIRED
    );
    let info = svc.plan(&c, src.clone(), vec!["items".into()]).await?;
    svc.store()?.pending.last_mut().unwrap().issued -= LIFE;
    let mut request = repair(query);
    request["queryId"] = json!("expired");
    request["planId"] = info["planId"].clone();
    assert_eq!(
        svc.run(&c, src.clone(), from_value(request).unwrap())
            .await
            .unwrap_err()
            .message,
        preview::EXPIRED
    );
    cancel_startup(&svc, &c, &src, query).await?;
    assert_eq!(state(&c).await.0, 4);
    c.batch_execute(r#"
        CREATE TABLE protected (id int);
        ALTER TABLE protected ENABLE ROW LEVEL SECURITY;
        CREATE TABLE log_entries(id int);
        CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        CREATE TRIGGER tr BEFORE INSERT ON log_entries FOR EACH ROW EXECUTE FUNCTION f();
        CREATE TABLE public.other_parent (id int PRIMARY KEY);
        CREATE TABLE cross_link (id int REFERENCES public.other_parent(id));
        CREATE TABLE too_many AS SELECT generate_series(1,20001) AS id;
        CREATE TABLE too_large AS SELECT repeat('a', 1024*1024) AS payload FROM generate_series(1,33);
        CREATE TYPE color AS ENUM ('Green');
        CREATE TYPE swatch AS (shade color);
        CREATE TABLE custom_type (shade swatch[]);
        CREATE TYPE public.foreign_color AS ENUM ('X');
        CREATE TABLE other_color(shade public.foreign_color);
        CREATE TABLE other_palette(shades public.foreign_color[]);
        CREATE DOMAIN custom_status AS text NOT NULL;
        CREATE TABLE custom_domain (status custom_status);
    "#).await.map_err(error)?;
    for (table, reason) in [
        ("protected", "RLS"),
        ("log_entries", "触发器"),
        ("cross_link", "其他 Schema"),
        ("custom_type", "自定义类型"),
        ("custom_domain", "自定义类型"),
        ("other_color", "同一 Schema"),
        ("other_palette", "同一 Schema"),
        ("Items", "大小写"),
    ] {
        let err = svc
            .plan(&c, src.clone(), vec![table.into()])
            .await
            .unwrap_err();
        assert!(err.contains(reason), "{err}");
    }
    for (table, reason) in [("too_many", "20,000"), ("too_large", "32 MiB")] {
        let info = svc.plan(&c, src.clone(), vec![table.into()]).await?;
        let mut request = repair(query);
        request["queryId"] = json!("oversized");
        request["planId"] = info["planId"].clone();
        let err = svc
            .run(&c, src.clone(), from_value(request).unwrap())
            .await
            .unwrap_err()
            .message;
        assert!(err.contains(reason), "{err}");
    }
    sequence_projection(&svc, &c, &src).await?;
    permissions::verify(&svc, &c, &src).await?;
    enums::verify(&svc, &c, &src).await?;
    c.batch_execute(
        "CREATE TABLE shipments (item_id bigint REFERENCES items(id) ON DELETE CASCADE);
         INSERT INTO shipments VALUES (51),(51)",
    )
    .await
    .map_err(error)?;
    let mut delete = repair("DELETE FROM items WHERE naem='First' RETURNING id;");
    delete["patch"]["readOnly"] = json!(false);
    delete["compareRows"] = json!(true);
    let impact = preview(&svc, &c, &src, delete).await?;
    let rows = impact["changeSample"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["table"], "items");
    for row in &rows[1..] {
        assert_eq!(row["table"], "shipments");
        assert_eq!(row["keys"], json!([]));
        assert_eq!(row["before"], json!(["51"]));
        assert_eq!(row["after"], Value::Null);
    }
    assert_eq!(impact["plan"]["nodes"][0]["operation"], "Delete");
    assert!(!impact["plan"].to_string().contains("First"));
    assert_eq!(impact["direct"], 1);
    assert_eq!(impact["total"], 3);
    assert_eq!(impact["rows"], json!([["51"]]));
    assert_eq!(
        impact["effects"],
        json!([
            {"table":"items","inserted":0,"updated":0,"deleted":1},
            {"table":"shipments","inserted":0,"updated":0,"deleted":2}
        ])
    );
    assert_eq!(
        c.query_one("SELECT count(*) FROM shipments", &[])
            .await
            .map_err(error)?
            .get::<_, i64>(0),
        2
    );
    let major = std::env::var("KEYBAY_PG_MAJOR")
        .unwrap()
        .parse::<u32>()
        .unwrap();
    let disabled = c.batch_execute("SET standard_conforming_strings=off").await;
    if major >= 19 {
        assert_eq!(disabled.unwrap_err().code().unwrap().code(), "0A000");
        assert_eq!(repair_context(&c, &target).await?["sqlMode"], "on");
    } else {
        disabled.map_err(error)?;
        assert!(repair_context(&c, &target).await.is_err());
        assert!(svc
            .plan(&c, src.clone(), vec!["items".into()])
            .await
            .is_err());
    }
    drop(c);
    tokio::task::yield_now().await;
    Ok(())
}

// Test the actual application state as well as the isolated service. A
// connection edit must leave an open transaction intact. Explicit disconnect
// rolls it back and revokes both stages of a previous review.
async fn verify_disconnect(c: &Client, src: &Source, sql: &str) -> Result<()> {
    let backend = crate::BackendState::default();
    let svc = &backend.postgres_previews;
    let report = preview(svc, c, src, import("import", sql, 2)).await?;
    let plan = svc.plan(c, src.clone(), vec!["items".into()]).await?;
    let (_, writer, _) = fixture().await;
    writer
        .batch_execute(r#"BEGIN; UPDATE "Shop 空间".items SET name='Pending' WHERE id=51"#)
        .await
        .map_err(error)?;
    let key = crate::transaction_key(&src.id, Some(&src.database), "");
    let writer = std::sync::Arc::new(tokio::sync::Mutex::new(writer));
    backend
        .transactions
        .lock()
        .unwrap()
        .insert(key, writer.clone());
    assert!(backend.edit_profile(&src.id).is_err());
    assert!(backend.edit_profile("another").is_ok());
    let name: String = writer
        .lock()
        .await
        .query_one(r#"SELECT name FROM "Shop 空间".items WHERE id=51"#, &[])
        .await
        .map_err(error)?
        .get(0);
    assert_eq!(name, "Pending");
    drop(writer);
    {
        let _lock = backend.lock_profile(&src.id)?;
        crate::disconnect_clients(&backend, &src.id).await?;
    }
    assert!(backend.edit_profile(&src.id).is_ok());
    let after = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        c.query_one("SELECT name FROM items WHERE id=51 FOR UPDATE", &[]),
    )
    .await
    .expect("the disconnected session did not release the row lock")
    .map_err(error)?;
    assert_eq!(after.get::<_, String>(0), "First");
    assert!(svc
        .take(plan["planId"].as_str().unwrap(), src, false)
        .is_err());
    assert!(svc
        .apply(c, src.clone(), confirmation(&report, sql, 2))
        .await
        .is_err());
    assert_eq!(state(c).await, (1, 51));
    println!("PASS PostgreSQL profile edit protection, explicit rollback and ticket revocation");
    Ok(())
}

async fn sequence_projection(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    c.batch_execute(r#"
        CREATE TABLE counters(
            id bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 9007199254740995 INCREMENT BY 2) PRIMARY KEY,
            "rank""key" int GENERATED BY DEFAULT AS IDENTITY (START WITH -1 INCREMENT BY -3) UNIQUE,
            last_id integer GENERATED ALWAYS AS IDENTITY (START WITH 8 MAXVALUE 9) UNIQUE,
            cached integer GENERATED BY DEFAULT AS IDENTITY (CACHE 5) UNIQUE,
            looping integer GENERATED BY DEFAULT AS IDENTITY (CYCLE) UNIQUE,
            plain integer GENERATED BY DEFAULT AS IDENTITY);
    "#).await.map_err(error)?;
    let sql = r#"INSERT INTO "Shop 空间"."counters" ("id", "rank""key", "cached", "looping", "plain")
VALUES
(E'9007199254740996', E'-4', E'1', E'1', E'1'),
(E'9007199254740999', E'-1', E'2', E'2', E'2');"#;
    let plan = svc.plan(c, src.clone(), vec!["counters".into()]).await?;
    let report=svc.run(c,src.clone(),from_value(json!({
        "task":"import","table":"counters","queryId":"sequence","planId":plan["planId"],"sql":sql,"rowCount":2
    })).unwrap()).await.map_err(|err| err.message)?;
    assert_eq!(
        report["sequenceWarnings"],
        json!([
            {"column":"id","next":"9007199254740995","collision":"9007199254740999","position":"3"},
            {"column":"rank\"key","next":"-1","collision":"-1","position":"1"},
            {"column":"last_id","next":null,"collision":null,"position":null}
        ])
    );
    svc.discard(report["ticket"].as_str().unwrap())?;
    let row = c
        .query_one(
            "SELECT (SELECT count(*) FROM counters), is_called FROM counters_last_id_seq",
            &[],
        )
        .await
        .map_err(error)?;
    assert_eq!(row.get::<_, i64>(0), 0);
    assert!(!row.get::<_, bool>(1));
    Ok(())
}
