//! Optional workload and lifetime checks against only the disposable source.
//! Run via verify-postgres-preview.sh or verify-postgres-tls.sh.
use super::*;
use crate::preview::{MAX_BYTES, MAX_ROWS};
use std::time::Instant;

async fn exercise(
    svc: &Service,
    c: &Client,
    src: &Source,
    table: &str,
    mut request: Value,
) -> Result<Value> {
    let plan = svc.plan(c, src.clone(), vec![table.into()]).await?;
    assert_eq!(plan["tlsVerified"], src.tls);
    request["queryId"] = json!("pg-workload");
    request["planId"] = plan["planId"].clone();
    svc.run(c, src.clone(), from_value(request).unwrap())
        .await
        .map_err(|error| error.message)
}

fn rows(count: usize, duplicate: bool) -> String {
    let mut sql =
        String::from("INSERT INTO \"Shop 空间\".\"items\" (\"name\", \"payload\")\nVALUES\n");
    let payload = "📦".repeat(160);
    for idx in 1..=count {
        if idx > 1 {
            sql.push_str(",\n");
        }
        let code = if duplicate && idx % 100 == 0 {
            idx - 1
        } else {
            idx
        };
        sql.push_str(&format!("(E'new-{code}', E'{payload}')"));
    }
    sql.push(';');
    sql
}

#[tokio::test]
#[ignore = "Docker workload test, use verify-postgres-preview.sh workload"]
async fn workload() -> Result<()> {
    let (_, c, src) = fixture().await;
    let svc = Service::default();
    c.batch_execute(
        r#"
        CREATE SCHEMA "Shop 空间";
        SET search_path="Shop 空间";
        CREATE TABLE items (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            name varchar(32) UNIQUE, payload text NOT NULL,
            length_bytes int GENERATED ALWAYS AS (octet_length(payload)) STORED);
        INSERT INTO items(name,payload)
            SELECT 'original-'||i, repeat('a',1560) FROM generate_series(1,20000) AS i;
        ANALYZE items;
    "#,
    )
    .await
    .map_err(error)?;
    let started = Instant::now();
    let selective = repair("SELECT naem FROM items WHERE id=17356");
    let access = exercise(&svc, &c, &src, "items", selective).await?;
    assert_eq!(access["rows"], json!([["original-17356"]]));
    let nodes = access["plan"]["nodes"].as_array().unwrap();
    assert!(nodes
        .iter()
        .any(|n| n["index"] == "items_pkey" && n["rows"] == 1));
    assert!(!access["plan"].to_string().contains("17356"));
    println!(
        "PG_LOAD indexed lookup={} steps rows={} elapsed={:.2}s",
        nodes.len(),
        access["returned"],
        started.elapsed().as_secs_f64()
    );
    let started = Instant::now();
    // Find five sparse changes in a 20,000-row snapshot. Do not expose
    // any unchanged row, even if it happens to sort first.
    let mut changed =
        repair("UPDATE items SET naem='edited-'||id, payload=repeat('z',200) WHERE id % 4000=0");
    changed["compareRows"] = json!(true);
    changed["patch"]["readOnly"] = json!(false);
    let report = exercise(&svc, &c, &src, "items", changed).await?;
    let data = &report["changeSample"];
    assert_eq!(data["total"], 5, "{report}");
    let samples = data["rows"].as_array().unwrap();
    assert_eq!(samples.len(), 5);
    for row in samples {
        let id = row["before"][0].as_str().unwrap().parse::<usize>().unwrap();
        assert_eq!(id % 4000, 0);
        assert_eq!(row["after"][0], row["before"][0]);
        assert_eq!(row["before"][1], format!("original-{id}"));
        assert_eq!(row["after"][1], format!("edited-{id}"));
        assert_eq!(row["before"][3], "1560");
        assert_eq!(row["after"][3], "200");
        assert_eq!(row["clipped"], true);
    }
    assert!(data.to_string().len() < 4096);
    println!(
        "PG_LOAD diff={} of {MAX_ROWS}, ipc={} bytes elapsed={:.2}s",
        samples.len(),
        data.to_string().len(),
        started.elapsed().as_secs_f64()
    );

    // A comparison over budget is unavailable, preserving the original
    // rehearsal outcome and the source sequence.
    let mut extra = repair("INSERT INTO items(naem,payload) VALUES ('extra','copy only')");
    extra["compareRows"] = json!(true);
    extra["patch"]["readOnly"] = json!(false);
    let report = exercise(&svc, &c, &src, "items", extra).await?;
    assert_eq!(report["direct"], 1);
    assert_eq!(report.get("changeSample"), Some(&Value::Null));

    let goal = 10_000;
    let sql = rows(goal, false);
    let bad = rows(goal, true);
    assert!(sql.len() > 6 * 1024 * 1024 && sql.len() < 8 * 1024 * 1024);
    let started = Instant::now();
    let report = exercise(&svc, &c, &src, "items", import("import", &sql, goal)).await?;
    assert_eq!(report["direct"], goal);
    assert_eq!(report["replica"]["rows"], MAX_ROWS);
    let sample = &report["insertSample"];
    assert_eq!(sample["rows"].as_array().unwrap().len(), 5);
    assert_eq!(
        sample["roles"],
        json!(["automatic", "mapped", "mapped", "generated"])
    );
    assert_eq!(
        sample["rows"][0],
        json!(["20001", "new-1", "📦".repeat(160), "640"])
    );
    assert_eq!(sample["clipped"], false);
    assert!(sample.to_string().len() < 4096);
    let bytes = report["replica"]["bytes"].as_u64().unwrap() as usize;
    assert!(bytes > 30 * 1024 * 1024 && bytes <= MAX_BYTES);
    println!(
        "PG_LOAD snapshot={bytes} bytes sql={} bytes rows={goal} trial={:.2}s",
        sql.len(),
        started.elapsed().as_secs_f64()
    );
    assert_eq!(state(&c).await, (20_000, 20_000));
    let started = Instant::now();
    let checked = exercise(&svc, &c, &src, "items", import("inspect", &bad, goal)).await?;
    let issues = checked["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 100);
    assert_eq!(checked["direct"], goal - 100);
    for (i, row) in issues.iter().enumerate() {
        assert_eq!(row["row"], (i + 1) * 100);
        assert!(row["message"].as_str().unwrap().contains("23505"));
        assert_eq!(row["columns"], json!(["name"]));
    }
    println!(
        "PG_LOAD inspect={:.2}s conflicts={}",
        started.elapsed().as_secs_f64(),
        issues.len()
    );
    assert_eq!(state(&c).await, (20_000, 20_000));
    let started = Instant::now();
    svc.apply(&c, src, confirmation(&report, &sql, goal))
        .await?;
    assert_eq!(state(&c).await, (30_000, 30_000));
    let correct: i64 = c
        .query_one("SELECT count(*) FROM items WHERE length_bytes=640", &[])
        .await
        .map_err(error)?
        .get(0);
    assert_eq!(correct, 10_000);
    println!(
        "PG_LOAD apply={:.2}s confirmed={correct}",
        started.elapsed().as_secs_f64()
    );
    drop(c);
    tokio::task::yield_now().await;
    Ok(())
}

// Real elapsed time, including cleanup by the registry's independent timer.
// No host clock changes, database sleeps or stale source transactions.
#[tokio::test]
#[ignore = "real ten-minute ticket lifetime, use verify-postgres-preview.sh lifetime"]
async fn lifetime() -> Result<()> {
    let (_, c, src) = fixture().await;
    let svc = Service::default();
    c.batch_execute(
        r#"
        CREATE SCHEMA "Shop 空间";
        SET search_path="Shop 空间";
        CREATE TABLE items (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            name varchar(32) UNIQUE, payload text NOT NULL);
    "#,
    )
    .await
    .map_err(error)?;
    let pid: i32 = c
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .map_err(error)?
        .get(0);
    let sql = rows(1, false);
    let first = exercise(&svc, &c, &src, "items", import("import", &sql, 1)).await?;
    let fresh = svc.plan(&c, src.clone(), vec!["items".into()]).await?;
    assert_eq!(fresh["tlsVerified"], src.tls);
    assert_eq!(first["insertSample"]["rows"][0][1], "new-1");
    let (clock, latest) = {
        let store = svc.store()?;
        let entries = &store.pending;
        assert_eq!(entries.len(), 2);
        assert_eq!(first["ticket"], entries[0].id);
        assert_eq!(fresh["planId"], entries[1].id);
        for receipt in [&first, &fresh] {
            assert_eq!(receipt["validForMs"], 600_000);
            let now = std::time::SystemTime::now()
                .duration_since(std::time::SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis();
            let expires = receipt["expiresAtMs"].as_u64().unwrap() as u128;
            assert!(expires > now && expires <= now + LIFE.as_millis());
        }
        (
            tokio::time::Instant::from_std(entries[0].issued),
            tokio::time::Instant::from_std(entries[1].issued),
        )
    };
    // Check the connection can still process regular statements. Tickets
    // must not hold locks on the table while a user is reviewing the file.
    let (_, other, _) = fixture().await;
    for minute in 1..=10 {
        tokio::time::sleep_until(clock + Duration::from_secs(60 * minute - 2)).await;
        let idle: bool = other.query_one(
            "SELECT xact_start IS NULL AND state = 'idle' FROM pg_catalog.pg_stat_activity WHERE pid=$1",
            &[&pid],
        ).await.map_err(error)?.get(0);
        assert!(idle, "review must not retain a source transaction");
        other.batch_execute("BEGIN;SET LOCAL lock_timeout='1s';LOCK TABLE \"Shop 空间\".items IN ACCESS EXCLUSIVE MODE;ROLLBACK").await.map_err(error)?;
        assert_eq!(svc.store()?.pending.len(), 2);
        assert_eq!(state(&c).await, (0, 1));
        println!(
            "PG_LIFE +{}s, both tickets active, review holds no table lock",
            clock.elapsed().as_secs()
        );
    }
    tokio::time::sleep_until(latest + LIFE + Duration::from_secs(2)).await;
    assert_eq!(svc.store()?.pending.len(), 0);
    assert_eq!(
        svc.apply(&c, src.clone(), confirmation(&first, &sql, 1))
            .await
            .unwrap_err(),
        preview::EXPIRED
    );
    let mut request = import("import", &sql, 1);
    request["queryId"] = json!("stale");
    request["planId"] = fresh["planId"].clone();
    assert_eq!(
        svc.run(&c, src.clone(), from_value(request).unwrap())
            .await
            .unwrap_err()
            .message,
        preview::EXPIRED
    );
    let renewed = exercise(&svc, &c, &src, "items", import("import", &sql, 1)).await?;
    svc.apply(&c, src, confirmation(&renewed, &sql, 1)).await?;
    assert_eq!(state(&c).await, (1, 1));
    println!(
        "PG_LIFE +{}s, automatic expiry and fresh confirmation passed",
        clock.elapsed().as_secs()
    );
    drop(c);
    tokio::task::yield_now().await;
    Ok(())
}

// Long-lived workspace with a concurrent writer. Reusing the same client
// catches leaked transactions, locks and stale progress across operations.
// Run on demand, e.g. KEYBAY_PG_SOAK_MINUTES=60 ... endurance.
#[tokio::test]
#[ignore = "Docker endurance test, use verify-postgres-preview.sh endurance"]
async fn endurance() -> Result<()> {
    let minutes: u64 = std::env::var("KEYBAY_PG_SOAK_MINUTES")
        .unwrap_or_else(|_| "12".into())
        .parse()
        .ok()
        .filter(|n| (1..=120).contains(n))
        .ok_or("KEYBAY_PG_SOAK_MINUTES must be 1..120")?;
    let (_, client, src) = fixture().await;
    let (_, writer, _) = fixture().await;
    let svc = Service::default();
    client
        .batch_execute(
            r#"
        CREATE SCHEMA "Shop 空间";
        SET search_path="Shop 空间";
        CREATE TABLE groups (id int PRIMARY KEY, rev integer NOT NULL);
        CREATE TABLE items (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            grp integer REFERENCES groups(id) DEFAULT 1, rev integer DEFAULT 0,
            name text UNIQUE NOT NULL);
        INSERT INTO groups VALUES (1,0);
        INSERT INTO items(name) VALUES ('seed');
    "#,
        )
        .await
        .map_err(error)?;
    writer
        .batch_execute(r#"SET search_path="Shop 空间"; SET statement_timeout='5s'"#)
        .await
        .map_err(error)?;

    let prefix = "INSERT INTO \"Shop 空间\".\"items\" (\"name\")\nVALUES\n";
    let sql = format!("{prefix}(E'review');");
    let mut ticket = preview(&svc, &client, &src, import("import", &sql, 1)).await?;
    // The first ticket is issued before the report is delivered. Measure its
    // real lifetime and check the pending count under the same lock as the
    // clock check, so normal expiry between two awaits cannot fail the test.
    let review_issued = || -> Result<Instant> {
        let store = svc.store()?;
        assert_eq!(store.pending.len(), 1);
        Ok(store.pending[0].issued)
    };
    let mut issued = review_issued()?;
    let mut expired = 0;
    let mut confirmed = 1i64;
    let mut updates = 0;
    let mut revision = 0;
    let start = tokio::time::Instant::now();
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let background = async {
        loop {
            tick.tick().await;
            // One atomic write across both tables. A snapshot that mixes
            // different commit points would show different revisions.
            let written = writer
                .execute(
                    "WITH g AS (UPDATE groups SET rev=rev+1 WHERE id=1 RETURNING rev)
                 UPDATE items SET rev=g.rev FROM g WHERE items.id=1",
                    &[],
                )
                .await;
            match written {
                Ok(1) => updates += 1,
                Ok(n) => return Err(format!("Expected one updated row, got {n}")),
                Err(e) => return Err(error(e)),
            }
        }
    };
    let work = async {
        let query =
            "SELECT i.naem, i.rev, g.rev FROM items i JOIN groups g ON g.id=i.grp WHERE i.id=1";
        for minute in 0..minutes {
            let report = preview(&svc, &client, &src, repair(query)).await?;
            let row = &report["rows"][0];
            assert_eq!(row[0], "seed");
            assert_eq!(row[1], row[2]);
            let seen = row[1].as_str().unwrap().parse::<i32>().unwrap();
            assert!(seen > revision || minute == 0);
            revision = seen;
            assert_eq!(report["replica"]["rows"], confirmed + 1);

            tokio::time::sleep_until(start + Duration::from_secs(minute * 60 + 30)).await;
            let next = format!("{prefix}(E'entry-{minute}');");
            match minute % 4 {
                0 | 2 => {
                    let report = preview(&svc, &client, &src, import("import", &next, 1)).await?;
                    assert_eq!(
                        report["insertSample"]["rows"],
                        json!([[
                            (confirmed + 1).to_string(),
                            "1",
                            "0",
                            format!("entry-{minute}")
                        ]])
                    );
                    assert_eq!(state(&client).await, (confirmed, confirmed));
                    svc.apply(&client, src.clone(), confirmation(&report, &next, 1))
                        .await?;
                    confirmed += 1;
                    let reused = svc
                        .apply(&client, src.clone(), confirmation(&report, &next, 1))
                        .await;
                    assert_eq!(reused.unwrap_err(), preview::EXPIRED);
                }
                1 => {
                    let bad = format!("{prefix}(E'valid'),\n(E'seed');");
                    let report = preview(&svc, &client, &src, import("inspect", &bad, 2)).await?;
                    assert_eq!(report["issues"][0]["row"], 2);
                    assert_eq!(report["issues"][0]["columns"], json!(["name"]));
                    assert!(report.get("ticket").is_none());
                }
                _ => cancel_startup(&svc, &client, &src, query).await?,
            }
            let elapsed = {
                let store = svc.store()?;
                let age = issued.elapsed();
                if age < LIFE {
                    assert_eq!(store.pending.len(), 1, "lost a live ticket at {age:?}");
                    assert_eq!(store.pending[0].id, ticket["ticket"].as_str().unwrap());
                }
                age
            };
            if elapsed >= LIFE {
                let stale = svc
                    .apply(&client, src.clone(), confirmation(&ticket, &sql, 1))
                    .await;
                assert_eq!(stale.unwrap_err(), preview::EXPIRED);
                assert!(svc.store()?.pending.is_empty());
                expired += 1;
                ticket = preview(&svc, &client, &src, import("import", &sql, 1)).await?;
                issued = review_issued()?;
                println!("PG_SOAK revoked ticket after {elapsed:?}");
            }
            assert_eq!(state(&client).await, (confirmed, confirmed));
            assert!(svc.progress("pg-preview")?.is_null());
            let activity = client
                .query_one(
                    "SELECT count(*), count(*) FILTER (WHERE state LIKE 'idle in transaction%'),
                        count(*) FILTER (WHERE ssl)
                 FROM pg_stat_activity JOIN pg_stat_ssl USING (pid)
                 WHERE datname=current_database() AND backend_type='client backend'",
                    &[],
                )
                .await
                .map_err(error)?;
            assert_eq!(activity.get::<_, i64>(0), 2);
            assert_eq!(activity.get::<_, i64>(1), 0);
            assert_eq!(activity.get::<_, i64>(2), if src.tls { 2 } else { 0 });
            println!(
                "PG_SOAK minute={}/{} rev={revision} rows={confirmed} expired={expired}",
                minute + 1,
                minutes
            );
            tokio::time::sleep_until(start + Duration::from_secs((minute + 1) * 60)).await;
        }
        svc.discard(ticket["ticket"].as_str().unwrap())?;
        assert!(svc.store()?.pending.is_empty());
        Ok::<(), String>(())
    };
    tokio::select! {
        failure = background => return failure,
        result = work => result?,
    }
    assert!(updates >= minutes * 60);
    println!(
        "PG_SOAK writes={updates} inserts={} expired={expired} elapsed={}s",
        confirmed - 1,
        start.elapsed().as_secs()
    );
    Ok(())
}
