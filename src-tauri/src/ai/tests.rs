mod models;
use super::*;
use std::fs;

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("keybay-ai-{}.json", uuid::Uuid::new_v4())))
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn action(json: Value) -> Action {
    serde_json::from_value(json).unwrap()
}
fn config(endpoint: &str, enabled: bool) -> Value {
    json!({"endpoint":endpoint, "model":"model/fixture:1","timeoutSecs":10,"enabled":enabled})
}
fn draft(endpoint: &str, persist: bool) -> Value {
    json!({"revision":"","config":config(endpoint,true),"credential":{"action":"replace","key":"test-only-123","persist":persist}})
}
fn settings() -> Value {
    json!({"kind":"settings"})
}
fn mapping() -> Value {
    json!({"task":"mapping","sources":[{"id":3,"name":"客户编号","kind":"identifier"}],
        "targets":[{"id":2,"name":"customer_code","kind":"text","primary":true,"required":true}]})
}
fn suggest(revision: Value) -> Value {
    json!({"kind":"suggest","id":"one","revision":revision,"input":mapping()})
}
fn view(vault: &mut Vault, path: &Temp, data: Value) -> Value {
    let Prepared::View(view) = vault.prepare(&path.0, action(data)).unwrap() else {
        panic!()
    };
    view
}

#[test]
fn saved_keys_are_bound_to_one_endpoint_and_absent_from_disk_and_renderer() {
    for persist in [false, true] {
        let path = Temp::new();
        let mut vault = Vault::default();
        let initial = view(&mut vault, &path, settings());
        assert_eq!(initial["config"]["enabled"], false);
        assert!(!path.0.exists());
        let mut input = draft("https://host.test/custom/v1/", persist);
        let saved = view(&mut vault, &path, json!({"kind":"save","draft":input}));
        let version = &saved["revision"];
        assert_eq!(saved["hasKey"], true);
        assert!(!saved.to_string().contains("test-only-123"));
        let text = fs::read_to_string(&path.0).unwrap();
        assert!(!text.contains("test-only-123"));
        let Prepared::Call { key, url, .. } = vault
            .prepare(&path.0, action(suggest(version.clone())))
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(key, "test-only-123");
        assert_eq!(url.as_str(), "https://host.test/custom/v1/chat/completions");
        assert!(vault
            .prepare(&path.0, action(suggest(json!("obsolete"))))
            .is_err());
        input["revision"] = version.clone();
        input["credential"] = json!({"action":"keep"});
        input["config"]["endpoint"] = json!("https://host.test/different");
        for kind in ["test", "save"] {
            let mut request = json!({"kind":kind,"draft":input});
            if kind == "test" {
                request["id"] = json!("test");
            }
            assert!(vault.prepare(&path.0, action(request)).is_err());
        }
        assert_eq!(fs::read_to_string(&path.0).unwrap(), text);
        if !persist {
            let mut restart = Vault::default();
            assert_eq!(view(&mut restart, &path, settings())["hasKey"], false);
            assert!(restart
                .prepare(&path.0, action(suggest(version.clone())))
                .is_err());
        }
        input["credential"] = json!({"action":"remove"});
        let cleared = view(&mut vault, &path, json!({"kind":"save","draft":input}));
        assert_eq!(cleared["hasKey"], false);
        let Prepared::Call { key, .. } = vault
            .prepare(&path.0, action(suggest(cleared["revision"].clone())))
            .unwrap()
        else {
            panic!()
        };
        assert!(key.is_empty());
    }
}

#[test]
fn settings_validate_transports_and_do_not_contact_a_disabled_model() {
    let path = Temp::new();
    let mut vault = Vault::default();
    for unsafe_url in [
        "http://remote.test",
        "http://localhost.example.org",
        "https://a:b@host.test",
        "https://example.org/v1?key=test",
        "https://host/path#fragment",
        "file:///tmp/test",
        "docker://model-runner/anything",
        "docker://model-runner",
        "https://bad host.test",
        "http://0.0.0.0",
    ] {
        let request = action(json!({"kind":"test","id":"id","draft":draft(unsafe_url,false)}));
        assert!(vault.prepare(&path.0, request).is_err(), "{unsafe_url}");
    }
    for (endpoint, expected) in [
        (
            "http://localhost:2222",
            "http://localhost:2222/v1/chat/completions",
        ),
        (
            "http://127.0.0.1:1111/v1/chat/completions/",
            "http://127.0.0.1:1111/v1/chat/completions",
        ),
        ("http://[::1]/v1", "http://[::1]/v1/chat/completions"),
        (DOCKER, DOCKER),
    ] {
        let mut d = draft(endpoint, false);
        d["credential"] = json!({"action":"remove"});
        let Prepared::Call { url, .. } = vault
            .prepare(
                &path.0,
                action(json!({"kind":"test","id":"test","draft":d})),
            )
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(url.as_str(), expected);
    }
    assert!(!path.0.exists());
    let mut d = draft("https://example.org/v1", false);
    d["config"]["enabled"] = json!(false);
    let disabled = view(&mut vault, &path, json!({"kind":"save","draft":d}));
    assert!(vault
        .prepare(&path.0, action(suggest(disabled["revision"].clone())))
        .is_err());
}

#[test]
fn mapping_accepts_only_selected_ids_and_bounded_reasons() {
    let input: Input = serde_json::from_value(mapping()).unwrap();
    input.validate().unwrap();
    let item = json!({"source":3,"target":2,"reason":"匹配客户编号"});
    let parsed = input
        .parse(&json!({"mappings":[item]}).to_string())
        .unwrap();
    assert_eq!(parsed["mappings"][0], item);
    for bad in [
        json!({"mappings":[item,item]}),
        json!({"mappings":[],"sql":"SELECT 1"}),
        json!({"mappings":[{"source":1,"target":2,"reason":"wrong"}]}),
        json!({"mappings":[{"source":3,"target":0,"reason":"wrong"}]}),
        json!({"mappings":[{"source":3,"target":2,"reason":"x".repeat(513)}]}),
        json!({"mappings":[{"source":3,"target":2,"reason":"ok","transform":"replace"}]}),
    ] {
        assert!(input.parse(&bad.to_string()).is_err());
    }
    let mut input = mapping();
    input["sources"][0]["sample"] = json!("not allowed");
    assert!(serde_json::from_value::<Input>(input).is_err());
}

#[test]
fn repair_spelling_must_be_backed_by_the_selected_metadata() {
    let mut input = json!({"task":"repair","sql":"SELECT nme FROM items","diagnostic":"no such column: nme",
        "tables":[{"name":"items","columns":[{"id":0,"name":"name","kind":"text"}]}],
        "spelling":{"before":"nme","after":"name"}});
    let valid: Input = serde_json::from_value(input.clone()).unwrap();
    valid.validate().unwrap();
    assert!(valid
        .parse(r#"{"sql":"SELECT name FROM items","reason":"ok","execute":true}"#)
        .is_err());
    input["tables"] = json!([]);
    assert!(serde_json::from_value::<Input>(input)
        .unwrap()
        .validate()
        .is_err());
}

#[tokio::test]
async fn cancellation_closes_inflight_requests_and_releases_the_request_id() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let path = Temp::new();
    let service = Service::default();
    let draft = draft(&format!("http://{}", listener.local_addr().unwrap()), false);
    let request = action(json!({"kind":"test","id":"pending","draft":draft}));
    let call = service.dispatch(path.0.clone(), request);
    let cancel = async {
        let (_stream, _) =
            tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                .await
                .unwrap()
                .unwrap();
        let other = action(json!({"kind":"test","id":"pending","draft":draft}));
        assert!(service.dispatch(path.0.clone(), other).await.is_err());
        service
            .dispatch(
                path.0.clone(),
                action(json!({"kind":"cancel","id":"pending"})),
            )
            .await
            .unwrap();
    };
    let (result, ()) = tokio::join!(call, cancel);
    assert!(result.unwrap_err().contains("停止"));
    assert!(service.active.lock().unwrap().is_empty());
    assert!(!path.0.exists());
}

#[test]
fn repair_dialects_are_allowlisted_and_sqlite_payloads_stay_compatible() {
    let original =
        json!({"task":"repair","diagnostic":"syntax error","sql":"SELECT :kb_1","tables":[]});
    let input: Input = serde_json::from_value(original.clone()).unwrap();
    assert_eq!(serde_json::to_value(input).unwrap(), original);
    for dialect in ["mysql", "mariadb", "arbitrary", "postgres", "MYsql"] {
        let mut message = original.clone();
        message["dialect"] = json!(dialect);
        let parsed = serde_json::from_value::<Input>(message.clone());
        if matches!(dialect, "mysql" | "mariadb" | "postgres") {
            let input = parsed.unwrap();
            input.validate().unwrap();
            assert_eq!(serde_json::to_value(input).unwrap(), message);
        } else {
            assert!(parsed.is_err());
        }
    }
}
