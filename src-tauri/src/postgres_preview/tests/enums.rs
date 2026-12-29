use super::*;

async fn run(
    svc: &Service,
    c: &Client,
    src: &Source,
    table: &str,
    mut request: Value,
) -> Result<Value> {
    let info = svc.plan(c, src.clone(), vec![table.into()]).await?;
    assert_eq!(info["enums"].as_array().unwrap().len(), 1);
    assert_eq!(info["enums"][0]["name"], "颜色 \"色\"");
    assert!(!info.to_string().contains("O'Reilly"));
    request["planId"] = info["planId"].clone();
    request["queryId"] = json!(table);
    svc.run(c, src.clone(), from_value(request).unwrap())
        .await
        .map_err(|error| error.message)
}

pub(super) async fn verify(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    // Ordering must follow enumsortorder, not alphabetical or OID ordering.
    c.batch_execute(
        r#"
        CREATE TYPE "颜色 ""色""" AS ENUM ('Z', 'O''Reilly\蓝', '', 'A');
        CREATE TABLE colors(id int PRIMARY KEY, name "颜色 ""色""" NOT NULL DEFAULT 'A',
            previous "颜色 ""色""");
        INSERT INTO colors VALUES (1,'Z','A'), (2,'A',NULL), (3,'O''Reilly\蓝','');
        ALTER TYPE "颜色 ""色""" ADD VALUE '橙色' BEFORE 'O''Reilly\蓝';
    "#,
    )
    .await
    .map_err(error)?;
    c.batch_execute("INSERT INTO colors VALUES (4,'橙色',NULL),(5,'',NULL)")
        .await
        .map_err(error)?;
    arrays(svc, c, src).await?;
    let ordered = run(
        svc,
        c,
        src,
        "colors",
        repair("SELECT naem,previous FROM colors ORDER BY name"),
    )
    .await?;
    assert_eq!(
        ordered["rows"],
        json!([
            ["Z", "A"],
            ["橙色", null],
            ["O'Reilly\\蓝", ""],
            ["", null],
            ["A", null]
        ])
    );
    let prefix = "INSERT INTO \"Shop 空间\".\"colors\" (\"id\", \"name\")\nVALUES\n";
    let request = |task: &str, values: &str| json!({"task":task,"table":"colors","rowCount":2,"sql":format!("{prefix}{values};")});
    let checked = run(
        svc,
        c,
        src,
        "colors",
        request("inspect", "(E'6', E'橙色'),\n(E'7', E'green')"),
    )
    .await?;
    assert_eq!(checked["direct"], 1);
    assert_eq!(checked["issues"][0]["row"], 2);
    assert_eq!(checked["issues"][0]["code"], "22P02");
    assert_eq!(checked["issues"][0]["columns"], json!(["name"]));
    assert_eq!(
        checked["enumChoices"],
        json!([{
            "name":"颜色 \"色\"", "columns":["name"],
            "labels":["Z","橙色","O'Reilly\\蓝","","A"]
        }])
    );
    let rows = request("import", "(E'6', E'橙色'),\n(E'7', DEFAULT)");
    let approval = |report: &Value| Confirmation {
        table: "colors".into(),
        ..confirmation(report, rows["sql"].as_str().unwrap(), 2)
    };
    let report = run(svc, c, src, "colors", rows.clone()).await?;
    assert!(report.get("enumChoices").is_none());
    c.batch_execute(r#"ALTER TYPE "颜色 ""色""" ADD VALUE 'later'"#)
        .await
        .map_err(error)?;
    let changed = svc
        .apply(c, src.clone(), approval(&report))
        .await
        .unwrap_err();
    assert!(changed.contains("已改变"), "{changed}");
    assert_eq!(
        c.query_one("SELECT count(*) FROM colors", &[])
            .await
            .map_err(error)?
            .get::<_, i64>(0),
        5
    );
    let fresh = run(svc, c, src, "colors", rows.clone()).await?;
    svc.apply(c, src.clone(), approval(&fresh)).await?;
    let values: Vec<String> = c
        .query("SELECT name::text FROM colors WHERE id>5 ORDER BY id", &[])
        .await
        .map_err(error)?
        .iter()
        .map(|r| r.get(0))
        .collect();
    assert_eq!(values, ["橙色", "A"]);

    c.batch_execute(
        r#"
        REVOKE USAGE ON TYPE "颜色 ""色""" FROM PUBLIC;
        GRANT SELECT ON colors, palettes TO kb_limited;
        SET ROLE kb_limited;
    "#,
    )
    .await
    .map_err(error)?;
    for table in ["colors", "palettes"] {
        let err = svc
            .plan(c, src.clone(), vec![table.into()])
            .await
            .unwrap_err();
        assert!(err.contains("USAGE"), "{err}");
    }
    c.batch_execute("RESET ROLE").await.map_err(error)?;
    println!("PASS enum COPY order, permission, invalid value, definition drift and default");
    Ok(())
}

// This table has no scalar enum column. The array alone must pull its
// element definition into the plan, snapshot and final confirmation check.
async fn arrays(svc: &Service, c: &Client, src: &Source) -> Result<()> {
    c.batch_execute(
        r#"
        CREATE TABLE palettes(id int PRIMARY KEY, name "颜色 ""色"""[]);
        INSERT INTO palettes VALUES
          (1, NULL), (2,'{}'),
          (3,'[-2:0]={Z,NULL,橙色}'),
          (4, ARRAY[['Z',NULL],['O''Reilly\蓝','']]::"颜色 ""色"""[]);
    "#,
    )
    .await
    .map_err(error)?;
    let query =
        repair("SELECT array_to_json(naem)::text, array_dims(name) FROM palettes ORDER BY id");
    let report = run(svc, c, src, "palettes", query).await?;
    let rows = report["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0], json!([null, null]));
    assert_eq!(rows[1], json!(["[]", null]));
    assert_eq!(rows[2], json!([r#"["Z",null,"橙色"]"#, "[-2:0]"]));
    assert_eq!(
        rows[3],
        json!([r#"[["Z",null],["O'Reilly\\蓝",""]]"#, "[1:2][1:2]"])
    );

    let prefix = "INSERT INTO \"Shop 空间\".\"palettes\" (\"id\", \"name\")\nVALUES\n";
    let request = |task: &str, array: &str| {
        json!({"task":task,"table":"palettes","rowCount":1,
        "sql":format!("{prefix}(E'5', E'{array}');")})
    };
    let checked = run(svc, c, src, "palettes", request("inspect", "{A,green}")).await?;
    assert_eq!(checked["issues"][0]["code"], "22P02");
    assert_eq!(checked["issues"][0]["columns"], json!(["name"]));
    assert_eq!(checked["enumChoices"], json!([]));
    let req = request("import", "{A,NULL,橙色}");
    let preview = run(svc, c, src, "palettes", req.clone()).await?;
    let approval = Confirmation {
        table: "palettes".into(),
        ..confirmation(&preview, req["sql"].as_str().unwrap(), 1)
    };
    svc.apply(c, src.clone(), approval).await?;
    let value: String = c
        .query_one(
            "SELECT array_to_json(name)::text FROM palettes WHERE id=5",
            &[],
        )
        .await
        .map_err(error)?
        .get(0);
    assert_eq!(value, r#"["A",null,"橙色"]"#);
    println!("PASS enum arrays, lower bounds, dimensions, empty and null elements, inspection and confirmed insert");
    Ok(())
}
