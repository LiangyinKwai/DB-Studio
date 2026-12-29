//! Playwright uses the production query, catalog, model and preview services
//! against only the temporary loopback database from the Docker test script.
use super::{fixture, from_value, json, ConnectionProfile, Service, Source, Value};
use crate::{ai, catalog, postgres_preview, query_context, BackendState, QueryRequest};
use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::time::Instant;

struct Session {
    profile: ConnectionProfile,
    state: BackendState,
    preview: Service,
    ai: ai::Service,
    config: std::path::PathBuf,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.config);
    }
}

impl Session {
    async fn invoke(&self, command: &str, args: &Value) -> Result<Value, Value> {
        let profile = &self.profile;
        let db = profile.database.as_str();
        let query_id = || args["queryId"].as_str().unwrap();
        let target = || from_value::<postgres_preview::Target>(args["target"].clone()).unwrap();
        let source = || {
            let source = Source::bind(profile, &target()).unwrap();
            assert_eq!(source.database, db);
            source
        };
        if let Some(id) = args["connectionId"].as_str() {
            assert_eq!(id, profile.id);
        }
        match command {
            "list_connections" => return Ok(json!([profile])),
            "ai_request" => {
                return Ok(self
                    .ai
                    .dispatch(
                        self.config.clone(),
                        from_value(args["action"].clone()).unwrap(),
                    )
                    .await?)
            }
            "postgres_preview_progress" => return Ok(self.preview.progress(query_id())?),
            "discard_postgres_preview" => {
                return Ok(json!(self.preview.discard(args["id"].as_str().unwrap())?))
            }
            "cancel_query" => {
                let id = query_id();
                return Ok(json!(
                    self.preview.cancel(id)? || self.state.cancel_postgres_query(id).await?
                ));
            }
            _ => {}
        }
        let mut client =
            crate::connect_postgres(profile, &std::env::var("POSTGRES_PASSWORD").unwrap()).await?;
        let value = match command {
            "connect_connection" => {
                let (database, version) = crate::ping(&client).await?;
                json!({"connectionId":profile.id,"connected":true,"database":database,
                       "serverVersion":version,"latencyMs":0})
            }
            "get_query_context" => json!(query_context::inspect(&client).await?),
            "list_databases" => json!(catalog::list_databases(&client).await?),
            "list_schemas" => json!(catalog::list_schemas(&client).await?),
            "get_schema_objects" => {
                json!(catalog::load_schema_objects(&client, args["schemaName"].as_str()).await?)
            }
            "get_object_details" | "get_object_ddl_details" => {
                json!(
                    catalog::load_object_details(
                        &client,
                        args["objectId"].as_str().unwrap(),
                        args["kind"].as_str()
                    )
                    .await?
                )
            }
            "postgres_repair_context" => {
                postgres_preview::repair_context(&client, &target()).await?
            }
            "postgres_preview_plan" => {
                self.preview
                    .plan(
                        &client,
                        source(),
                        from_value(args["tables"].clone()).unwrap(),
                    )
                    .await?
            }
            "preview_postgres" => self
                .preview
                .run(
                    &client,
                    source(),
                    from_value(args["request"].clone()).unwrap(),
                )
                .await
                .map_err(|e| json!(crate::MutationError::from(e)))?,
            "apply_postgres_import" => {
                self.preview
                    .apply(
                        &client,
                        source(),
                        from_value(args["confirmation"].clone()).unwrap(),
                    )
                    .await?
            }
            "execute_query" | "execute_mutation" => {
                let request: QueryRequest = from_value(args["request"].clone()).unwrap();
                assert_eq!(request.connection_id, profile.id);
                assert_eq!(request.database.as_deref(), Some(db));
                query_context::apply(&client, request.schema.as_deref()).await?;
                let id = request.query_id.as_deref().unwrap_or("ui-test");
                let response = if command == "execute_query" {
                    crate::execute_read_with_client(
                        &self.state,
                        &mut client,
                        &request.sql,
                        id,
                        request.query_edit_relation.as_deref(),
                    )
                    .await
                    .map_err(|e| json!(e))?
                } else {
                    assert!(!request.read_only);
                    crate::execute_mutation_with_client(
                        &self.state,
                        &client,
                        &request.sql,
                        id,
                        Instant::now(),
                        false,
                        request.transaction_script,
                    )
                    .await
                    .map_err(|e| json!(e))?
                };
                json!(response)
            }
            _ => return Err(json!(format!("Unexpected test command: {command}"))),
        };
        Ok(value)
    }
}

fn send(message: Value) {
    println!("KEYBAY_POSTGRES {message}");
    io::stdout().flush().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[ignore = "Playwright subprocess for scripts/verify-postgres-preview.sh"]
async fn workspace() {
    let (profile, client, _) = fixture().await;
    client
        .batch_execute("CREATE SCHEMA \"AI 商店\"")
        .await
        .unwrap();
    drop(client);
    let session = Arc::new(Session {
        profile,
        state: BackendState::default(),
        preview: Service::default(),
        ai: ai::Service::default(),
        config: std::env::temp_dir().join(format!("keybay-{}.ai.json", uuid::Uuid::new_v4())),
    });
    let mut pending = tokio::task::JoinSet::new();
    send(json!({"ready":true}));
    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let session = session.clone();
        pending.spawn(async move {
            let result = session
                .invoke(message["command"].as_str().unwrap(), &message["args"])
                .await;
            send(match result {
                Ok(value) => json!({"id":message["id"],"value":value}),
                Err(error) => json!({"id":message["id"],"error":error}),
            });
        });
    }
    while let Some(task) = pending.join_next().await {
        task.unwrap();
    }
}
