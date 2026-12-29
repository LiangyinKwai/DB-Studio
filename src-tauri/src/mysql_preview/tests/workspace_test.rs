//! Browser test transport. Use only the disposable loopback profile built by
//! verify-mysql-preview.sh and a unique, temporary model configuration.
use super::{fixture, from_value, json, ConnectionProfile, Pool, Service, Source, Value};
use crate::{ai, mysql, QueryRequest};
use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::time::Instant;

struct Session {
    profile: ConnectionProfile,
    pool: Pool,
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
        let pool = &self.pool;
        let profile = &self.profile;
        let db = profile.database.as_str();
        let query_id = || args["queryId"].as_str().unwrap();
        let source = || {
            let target = from_value(args["target"].clone()).unwrap();
            let source = Source::bind(profile, &target).unwrap();
            assert_eq!(source.database, db);
            source
        };
        if let Some(id) = args["connectionId"].as_str() {
            assert_eq!(id, profile.id);
        }
        let value = match command {
            "list_connections" => json!([profile]),
            "connect_connection" => {
                let (database, version) = mysql::ping(pool).await?;
                json!({"connectionId":profile.id,"connected":true,"database":database,
                       "serverVersion":version,"latencyMs":0})
            }
            "get_query_context" => json!({"database":db,"defaultSchema":db,"searchPath":[]}),
            "list_databases" => json!(mysql::list_databases(pool).await?),
            "list_schemas" => json!(mysql::list_schemas(pool).await?),
            "get_schema_objects" => {
                assert_eq!(args["schemaName"], db);
                json!(mysql::load_schema_objects(pool, Some(db)).await?)
            }
            "get_object_details" | "get_object_ddl_details" => {
                json!(
                    mysql::load_object_details(
                        pool,
                        args["objectId"].as_str().unwrap(),
                        args["kind"].as_str()
                    )
                    .await?
                )
            }
            "mysql_character_settings" => {
                mysql::character_settings(pool, args["database"].as_str(), args["table"].as_str())
                    .await?
            }
            "ai_request" => {
                self.ai
                    .dispatch(
                        self.config.clone(),
                        from_value(args["action"].clone()).unwrap(),
                    )
                    .await?
            }
            "mysql_repair_context" => crate::mysql_preview::repair_context(pool, &source()).await?,
            "mysql_preview_plan" => {
                self.preview
                    .plan(pool, source(), from_value(args["tables"].clone()).unwrap())
                    .await?
            }
            "preview_mysql" => {
                self.preview
                    .run(pool, source(), from_value(args["request"].clone()).unwrap())
                    .await?
            }
            "apply_mysql_import" => {
                self.preview
                    .apply(
                        pool,
                        source(),
                        from_value(args["confirmation"].clone()).unwrap(),
                    )
                    .await?
            }
            "mysql_preview_progress" => self.preview.progress(query_id())?,
            "discard_mysql_preview" => json!(self.preview.discard(args["id"].as_str().unwrap())?),
            "cancel_query" => json!(self.preview.cancel(query_id())?),
            "execute_query" | "execute_mutation" => {
                let request: QueryRequest = from_value(args["request"].clone()).unwrap();
                assert_eq!(request.connection_id, profile.id);
                assert_eq!(request.database.as_deref(), Some(db));
                let sql = &request.sql;
                let id = request.query_id.as_deref().unwrap_or("");
                let started = Instant::now();
                let response = if command == "execute_query" {
                    mysql::execute_read_only_with_source(
                        pool,
                        sql,
                        id,
                        started,
                        request.query_edit_relation.as_deref(),
                    )
                    .await?
                } else if request.transaction_script {
                    mysql::execute_transaction_script(pool, sql, id, started)
                        .await
                        .map_err(|e| json!(e))?
                } else {
                    assert!(!request.read_only);
                    mysql::execute_write_with_mode(
                        pool,
                        sql,
                        id,
                        started,
                        request.expected_mysql_no_backslash_escapes,
                        request.single_statement,
                    )
                    .await?
                };
                json!(response)
            }
            _ => return Err(json!(format!("Unexpected test command: {command}"))),
        };
        Ok(value)
    }
}

fn send(message: Value) {
    println!("KEYBAY_MYSQL {message}");
    io::stdout().flush().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[ignore = "Playwright subprocess for scripts/verify-mysql-preview.sh"]
async fn workspace() {
    let (profile, pool, _) = fixture();
    let session = Arc::new(Session {
        profile,
        pool,
        preview: Service::default(),
        ai: ai::Service::default(),
        config: std::env::temp_dir().join(format!("keybay-{}.ai.json", uuid::Uuid::new_v4())),
    });
    let mut pending = tokio::task::JoinSet::new();
    send(json!({"ready":true}));
    // Keep serving progress and cancellation while the preview is in flight.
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
    session.pool.clone().disconnect().await.unwrap();
}
