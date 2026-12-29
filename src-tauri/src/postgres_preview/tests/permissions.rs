//! Exercise real grants and lock contention rather than only superuser fixtures.
use super::*;

pub(super) async fn verify(svc: &Service, client: &Client, src: &Source) -> Result<()> {
    let (_, other, _) = fixture().await;
    let name = qualified(SCHEMA, "items");
    let pid: i32 = client
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .map_err(error)?
        .get(0);
    let plan = svc.plan(client, src.clone(), vec!["items".into()]).await?;
    other
        .batch_execute(&format!(
            "BEGIN; LOCK TABLE {name} IN ACCESS EXCLUSIVE MODE"
        ))
        .await
        .map_err(error)?;
    let mut request = repair("SELECT naem FROM items");
    request["queryId"] = json!("blocked");
    request["planId"] = plan["planId"].clone();
    let cancel = async {
        loop {
            let waiting: bool = other
                .query_one(
                    "SELECT EXISTS(SELECT FROM pg_locks WHERE pid=$1 AND NOT granted)",
                    &[&pid],
                )
                .await
                .map_err(error)?
                .get(0);
            if waiting {
                assert!(svc.cancel("blocked")?);
                return Ok::<(), String>(());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let (cancelled, result) = tokio::join!(
        timeout(Duration::from_secs(2), cancel),
        svc.run(client, src.clone(), from_value(request).unwrap())
    );
    cancelled.map_err(|_| "未进入锁等待状态")??;
    assert_eq!(result.unwrap_err().message, preview::CANCELLED);
    // Reuse this exact connection. A cancelled snapshot must have closed
    // its read-only transaction, including locks already held on groups.
    other
        .batch_execute(&format!(
            "LOCK TABLE {} IN ACCESS EXCLUSIVE MODE NOWAIT;ROLLBACK",
            qualified(SCHEMA, "groups")
        ))
        .await
        .map_err(error)?;
    let read_only: bool = client
        .query_one(
            "SELECT current_setting('transaction_read_only')::boolean",
            &[],
        )
        .await
        .map_err(error)?
        .get(0);
    assert!(!read_only);

    client
        .batch_execute(
            r#"
        CREATE ROLE kb_limited;
        GRANT USAGE ON SCHEMA "Shop 空间" TO kb_limited;
        GRANT SELECT ON items, groups TO kb_limited;
        GRANT SELECT ON ALL SEQUENCES IN SCHEMA "Shop 空间" TO kb_limited;
        GRANT INSERT(name), UPDATE(name) ON items TO kb_limited;
        SET ROLE kb_limited;
    "#,
        )
        .await
        .map_err(error)?;
    let initial = state(client).await;
    let sql = "INSERT INTO \"Shop 空间\".\"items\" (\"name\")\nVALUES\n(E'Allowed');";
    let denied = sql.replace("(\"name\")", "(\"extra\")");
    let err = preview(svc, client, src, import("import", &denied, 1))
        .await
        .unwrap_err();
    assert!(err.contains("INSERT 权限"), "{err}");
    for (old, fixed, allowed) in [
        (
            "UPDATE items SET naem='Only' WHERE id=51;",
            "UPDATE items SET name='Only' WHERE id=51;",
            true,
        ),
        (
            "UPDATE items SET exrta='Bad' WHERE id=51;",
            "UPDATE items SET extra='Bad' WHERE id=51;",
            false,
        ),
        (
            "DELETE FROM items WHERE naem='First';",
            "DELETE FROM items WHERE name='First';",
            false,
        ),
    ] {
        let mut action = repair(old);
        action["patch"]["sql"] = json!(fixed);
        action["patch"]["readOnly"] = json!(false);
        let result = preview(svc, client, src, action).await;
        if allowed {
            assert_eq!(result?["changed"], 1);
        } else {
            let err = result.unwrap_err();
            assert!(err.contains("42501"), "{err}");
        }
    }
    let plan = Plan::inspect(client, src, vec!["items".into()]).await?;
    super::catalog::begin(client, true).await?;
    plan.check(client, src, true).await?;
    let locks=client.query("SELECT c.relname::text,l.mode FROM pg_locks l JOIN pg_class c ON c.oid=l.relation WHERE pid=pg_backend_pid() AND c.relname IN ('groups','items') ORDER BY 1,2",&[]).await.map_err(error)?;
    let modes: Vec<(&str, &str)> = locks.iter().map(|r| (r.get(0), r.get(1))).collect();
    assert!(modes.contains(&("items", "RowExclusiveLock")), "{modes:?}");
    assert!(
        !modes.contains(&("groups", "RowExclusiveLock")),
        "{modes:?}"
    );
    client.batch_execute("ROLLBACK").await.map_err(error)?;
    let result = preview(svc, client, src, import("import", sql, 1)).await?;
    assert_eq!(state(client).await, initial);
    other
        .batch_execute(&format!("REVOKE UPDATE(name) ON {name} FROM kb_limited"))
        .await
        .map_err(error)?;
    let err = svc
        .apply(client, src.clone(), confirmation(&result, sql, 1))
        .await
        .unwrap_err();
    assert!(err.contains("已改变"), "{err}");
    assert_eq!(state(client).await, initial);
    let result = preview(svc, client, src, import("import", sql, 1)).await?;
    assert_eq!(
        svc.apply(client, src.clone(), confirmation(&result, sql, 1))
            .await?["row_count"],
        1
    );
    assert_eq!(state(client).await.0, initial.0 + 1);
    client.batch_execute("RESET ROLE").await.map_err(error)?;
    Ok(())
}
