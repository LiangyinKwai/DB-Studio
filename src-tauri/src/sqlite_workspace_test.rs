//! A private, stdin-only test bridge for scripts/verify-sqlite-tools.mjs.
//! No user profiles or application data directories are opened.
use super::{sqlite, ConnectionProfile, QueryRequest};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

fn send(message: Value) {
    println!("KEYBAY_SQLITE {message}");
    io::stdout().flush().unwrap();
}

fn reply(id: &Value, output: Result<Value, Value>) {
    send(match output {
        Ok(value) => json!({"id":id,"value":value}),
        Err(error) => json!({"id":id,"error":error}),
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Playwright subprocess for scripts/verify-sqlite-tools.mjs"]
async fn workspace() {
    let file = std::env::temp_dir().join(format!("keybay-test-{}.sqlite", uuid::Uuid::new_v4()));
    std::fs::File::create_new(&file).unwrap();
    struct Cleanup(std::path::PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(self.0.with_extension("ai.json"));
        }
    }
    let cleanup = Cleanup(file);
    let profile: ConnectionProfile = serde_json::from_value(json!({
        "id":"local-test","driver":"sqlite","name":"SQLite tools","database":"main",
        "host":"","port":0,"user":"","sqlitePath":cleanup.0
    }))
    .unwrap();
    let ai = std::sync::Arc::new(super::ai::Service::default());
    let mut requests = tokio::task::JoinSet::new();
    let sessions = sqlite::Sessions::default();
    sessions.connect(&profile).await.unwrap();
    send(json!({"ready":true}));
    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let command = message["command"].as_str().unwrap();
        let args = &message["args"];
        if let Some(id) = args["connectionId"].as_str() {
            assert_eq!(id, profile.id);
        }
        let output: Result<Value, Value> = match command {
            "list_connections" => Ok(json!([profile])),
            "connect_connection" => Ok(json!(sessions.connect(&profile).await.unwrap())),
            "list_databases" | "list_schemas" => Ok(json!([{"name":"main","current":true}])),
            "get_query_context" => Ok(json!(sqlite::context())),
            "get_schema_objects" => Ok(json!(sessions.objects(&profile).await.unwrap())),
            "get_object_details" | "get_object_ddl_details" => sessions
                .details(&profile, args["objectId"].as_str().unwrap().to_owned())
                .await
                .map(|v| json!(v))
                .map_err(Value::String),
            "begin_transaction" => sessions
                .begin(&profile, Some("main"))
                .await
                .map(Value::Bool)
                .map_err(Value::String),
            "commit_transaction" | "rollback_transaction" => sessions
                .finish(&profile, Some("main"), command == "commit_transaction")
                .await
                .map(Value::Bool)
                .map_err(Value::String),
            "cancel_query" => sessions
                .cancel(args["queryId"].as_str().unwrap())
                .map(Value::Bool)
                .map_err(Value::String),
            "ai_request" => {
                // A stalled model endpoint must not block its own cancel IPC.
                let ai = ai.clone();
                let path = cleanup.0.with_extension("ai.json");
                let action = serde_json::from_value(args["action"].clone()).unwrap();
                requests.spawn(async move {
                    let result = ai.dispatch(path, action).await.map_err(Value::String);
                    reply(&message["id"], result);
                });
                continue;
            }
            "preview_sqlite_repair" => {
                let request: QueryRequest =
                    serde_json::from_value(args["request"].clone()).unwrap();
                assert_eq!(request.connection_id, profile.id);
                sessions
                    .preview_repair(
                        &profile,
                        request,
                        serde_json::from_value(args["patch"].clone()).unwrap(),
                    )
                    .await
                    .map(|v| json!(v))
                    .map_err(|e| json!(e))
            }
            "preview_sqlite_import" => {
                let request: QueryRequest =
                    serde_json::from_value(args["request"].clone()).unwrap();
                assert_eq!(request.connection_id, profile.id);
                sessions
                    .preview_import(
                        &profile,
                        request,
                        serde_json::from_value(args["rows"].clone()).unwrap(),
                    )
                    .await
                    .map(|v| json!(v))
                    .map_err(|e| json!(e))
            }
            "execute_query" | "execute_mutation" => {
                let request: QueryRequest =
                    serde_json::from_value(args["request"].clone()).unwrap();
                assert_eq!(request.connection_id, profile.id);
                if command == "execute_mutation" {
                    assert!(!request.read_only);
                }
                sessions
                    .execute(&profile, request, command == "execute_query")
                    .await
                    .map(|v| json!(v))
                    .map_err(|e| json!(e))
            }
            _ => panic!("unexpected SQLite command {command}"),
        };
        reply(&message["id"], output);
    }
    while let Some(result) = requests.join_next().await {
        result.unwrap();
    }
    sessions.disconnect(&profile.id).await.unwrap();
}
