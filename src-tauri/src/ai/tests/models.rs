use super::*;

fn list(endpoint: &str, url: &str, revision: &str, credential: Value) -> Action {
    action(json!({"kind":"listModels", "id":"listing", "request":{
        "revision":revision, "endpoint":endpoint, "reviewedUrl":url, "timeoutSecs":12,
        "credential":credential
    }}))
}

#[test]
fn list_uses_only_the_reviewed_sibling_of_the_validated_chat_endpoint() {
    let path = Temp::new();
    let mut vault = Vault::default();
    let remove = || json!({"action":"remove"});
    for (base, expected) in [
        ("http://127.0.0.1:11434", "http://127.0.0.1:11434/v1/models"),
        (
            "http://[::1]:1234/chat/completions",
            "http://[::1]:1234/models",
        ),
        (
            "https://model.test/private/v1/",
            "https://model.test/private/v1/models",
        ),
        (
            "https://model.test/a%20b/v1/chat/completions/",
            "https://model.test/a%20b/v1/models",
        ),
    ] {
        let Prepared::Models { url, key, timeout } = vault
            .prepare(&path.0, list(base, expected, "", remove()))
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(url.as_str(), expected);
        assert!(key.is_empty());
        assert_eq!(timeout, 12);
    }
    for base in [
        DOCKER,
        "https://model.test/tenant",
        "http://model.test",
        "https://model.test/v1?x=1",
        "https://model.test/v1#top",
        "https://token@model.test/v1",
    ] {
        assert!(vault
            .prepare(
                &path.0,
                list(base, "https://model.test/v1/models", "", remove())
            )
            .is_err());
    }
    assert!(!path.0.exists());
}

#[test]
fn list_never_saves_a_draft_and_cannot_reuse_another_endpoints_key() {
    let base = "https://model.test/tenant/v1";
    let expected = "https://model.test/tenant/v1/models";
    let keep = || json!({"action":"keep"});
    for persist in [false, true] {
        let path = Temp::new();
        let mut vault = Vault::default();
        let saved = view(
            &mut vault,
            &path,
            json!({"kind":"save","draft":draft(base,persist)}),
        );
        let revision = saved["revision"].as_str().unwrap();
        let contents = fs::read(&path.0).unwrap();
        let Prepared::Models { key, .. } = vault
            .prepare(&path.0, list(base, expected, revision, keep()))
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(key, "test-only-123");
        assert!(vault
            .prepare(&path.0, list(base, expected, "old", keep()))
            .is_err());
        assert!(vault
            .prepare(
                &path.0,
                list(
                    "https://model.test/v1",
                    "https://model.test/v1/models",
                    revision,
                    keep()
                )
            )
            .is_err());
        let preview = json!({"action":"replace","key":"temporary-unpersisted","persist":true});
        let Prepared::Models { key, .. } = vault
            .prepare(&path.0, list(base, expected, revision, preview))
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(key, "temporary-unpersisted");
        let Prepared::Models { key, .. } = vault
            .prepare(&path.0, list(base, expected, revision, keep()))
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(key, "test-only-123");
        assert_eq!(fs::read(&path.0).unwrap(), contents);
    }
}

#[test]
fn model_picker_keeps_only_bounded_unique_ids_in_service_order() {
    let body = json!({"data":[
        {"id":"local/小模型","name":"not returned"}, {"id":"a:model"}, {"id":"local/小模型"},
        {"id":"bad\nid"}, {"id":"\u{202e}hidden"}, {"id":" "}, {"id":" trailing "}, {"id":1},
        {"id":"token-abc123"}, {"id":"prefix-token-abc123"}, {"id":"问".repeat(86)}, null
    ]});
    assert_eq!(
        protocol::model_ids(&body, "token-abc123").unwrap(),
        json!({"names":["local/小模型","a:model"],"truncated":false})
    );
    assert!(protocol::model_ids(&json!({"choices":[]}), "").is_err());
    let many = (0..520)
        .map(|i| json!({"id":format!("model-{i}")}))
        .collect::<Vec<_>>();
    let result = protocol::model_ids(&json!({"data":many}), "").unwrap();
    assert_eq!(result["names"].as_array().unwrap().len(), 512);
    assert_eq!(result["truncated"], true);
    assert_eq!(
        protocol::model_ids(&json!({"data":[],"has_more":true}), "").unwrap()["truncated"],
        true
    );
}

#[tokio::test]
async fn stopping_a_list_request_releases_the_slot_and_writes_nothing() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let path = Temp::new();
    let service = Service::default();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let request = list(
        &base,
        &format!("{base}/v1/models"),
        "",
        json!({"action":"remove"}),
    );
    let call = service.dispatch(path.0.clone(), request);
    let cancel = async {
        let (_stream, _) =
            tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                .await
                .unwrap()
                .unwrap();
        service
            .dispatch(
                path.0.clone(),
                action(json!({"kind":"cancel","id":"listing"})),
            )
            .await
            .unwrap();
    };
    let (outcome, ()) = tokio::join!(call, cancel);
    assert!(outcome.unwrap_err().contains("停止"));
    assert!(service.active.lock().unwrap().is_empty());
    assert!(!path.0.exists());
}
