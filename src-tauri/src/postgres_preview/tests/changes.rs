use super::*;

fn compare(sql: &str) -> Value {
    let mut request = repair(sql);
    request["compareRows"] = json!(true);
    request["patch"]["readOnly"] = json!(false);
    request
}

pub(super) async fn table(
    svc: &Service,
    c: &Client,
    src: &Source,
    name: &str,
    sql: &str,
) -> Result<Value> {
    let plan = svc.plan(c, src.clone(), vec![name.into()]).await?;
    let mut request = compare(sql);
    request["planId"] = plan["planId"].clone();
    request["queryId"] = json!("pg-compare");
    svc.run(c, src.clone(), from_value(request).unwrap())
        .await
        .map_err(|error| error.message)
}

pub(super) async fn verify(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    let before = state(c).await;
    let update = "UPDATE items SET naem='新商品',tags=NULL,amt=9007199254740993.3401 WHERE id=51";
    let report = preview(svc, c, src, compare(update)).await?;
    assert_eq!(report["direct"], 1);
    assert_eq!(report["rows"], json!([]));
    let sample = &report["changeSample"];
    assert_eq!(sample["total"], 1, "{report}");
    let row = &sample["rows"][0];
    assert_eq!(row["table"], "items");
    assert_eq!(row["keys"], json!(["id"]));
    assert_eq!(
        row["columns"],
        json!(["id", "name", "amt", "tags", "code", "grp", "bin", "props"])
    );
    assert_eq!(
        row["before"],
        json!(["51","First","9007199254740993.3400","{2,3}","FIRST","1",{"binaryBytes":2},"{\"ok\": true}"])
    );
    assert_eq!(
        row["after"],
        json!(["51","新商品","9007199254740993.3401",null,"新商品","1",{"binaryBytes":2},"{\"ok\": true}"])
    );
    assert_eq!(row["clipped"], false);
    assert_eq!(row["changed"], json!(["name", "amt", "tags", "code"]));

    // The optional savepoint must not interfere with a deferred FK failure.
    let invalid = "UPDATE items SET grp=9999 WHERE naem='First'";
    let failure = preview(svc, c, src, compare(invalid)).await.unwrap_err();
    assert!(failure.contains("23503"), "{failure}");
    assert_eq!(state(c).await, before);
    let name: String = c
        .query_one("SELECT name FROM items WHERE id=51", &[])
        .await
        .map_err(error)?
        .get(0);
    assert_eq!(name, "First");

    c.batch_execute(
        r#"
        CREATE TABLE compared (
            shop int, "货""号" int, name text, a int, b int, c int, d int,
            e int, f int, g int, notes text, PRIMARY KEY (shop,"货""号") INCLUDE (name)
        );
        INSERT INTO compared(shop,"货""号",name)
            SELECT i % 2, i, 'old' FROM generate_series(1,12) AS i;
    "#,
    )
    .await
    .map_err(error)?;
    let many = table(
        svc,
        c,
        src,
        "compared",
        "UPDATE compared SET naem='NULL',notes=repeat('🫖',170) WHERE shop=0",
    )
    .await?;
    let changes = &many["changeSample"];
    assert_eq!(changes["total"], 6, "{many}");
    assert_eq!(changes["rows"].as_array().unwrap().len(), 5);
    for row in changes["rows"].as_array().unwrap() {
        assert_eq!(row["keys"], json!(["shop", "货\"号"]));
        assert_eq!(
            row["columns"],
            json!(["shop", "货\"号", "name", "notes", "a", "b", "c", "d"])
        );
        assert_eq!(row["before"][1], row["after"][1]);
        assert_eq!(row["before"][2], "old");
        assert_eq!(row["after"][2], "NULL");
        assert_eq!(row["before"][3], Value::Null);
        assert_eq!(row["after"][3], format!("{}…", "🫖".repeat(160)));
        assert_eq!(row["clipped"], true);
        assert_eq!(row["columnCount"], 11);
    }

    let moved = table(
        svc,
        c,
        src,
        "compared",
        r#"UPDATE compared SET shop=7 WHERE naem='old' AND "货""号"=1"#,
    )
    .await?;
    let sides = &moved["changeSample"]["rows"];
    assert_eq!(sides.as_array().unwrap().len(), 2);
    assert_eq!(sides[0]["before"][0], "1");
    assert_eq!(sides[0]["after"], Value::Null);
    assert_eq!(sides[1]["before"], Value::Null);
    assert_eq!(sides[1]["after"][0], "7");
    c.batch_execute(
        "ALTER TABLE compared ADD COLUMN data bytea;
         UPDATE compared SET notes=repeat('葡',160)||'原值', data=decode('00ff','hex')",
    )
    .await
    .map_err(error)?;
    let hidden = table(
        svc,
        c,
        src,
        "compared",
        r#"UPDATE compared SET notes=repeat('葡',160)||'新值', data=decode('ab0f','hex')
             WHERE naem='old' AND "货""号"=1"#,
    )
    .await?;
    let example = &hidden["changeSample"]["rows"][0];
    assert_eq!(example["before"], example["after"]);
    assert_eq!(example["before"][3], json!({"binaryBytes":2}));
    assert_eq!(example["changed"], json!(["notes", "data"]));
    assert_eq!(example["clipped"], true);
    assert!(!example.to_string().contains("fingerprint"));
    assert!(!example.to_string().contains("新值"));
    c.batch_execute("DROP TABLE compared")
        .await
        .map_err(error)?;
    println!("PASS opt-in replica changes: exact values, composite keys, key changes, wide rows, deferred FK");
    Ok(())
}
