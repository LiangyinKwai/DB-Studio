# Keybay 的 Tauri 与 Rust 后端

从项目根目录运行 `npm run build:frontend` 和 `cargo test --locked --manifest-path src-tauri/Cargo.toml`。开发桌面应用可直接执行 `npm run tauri -- dev`。真实数据库测试使用临时库，入口和可选参数见[回归说明](../docs/AI-CHANGE-PREVIEW.md#使用边界与回归)。

| 模块 | 负责的工作 |
| --- | --- |
| `src/main.rs`、`src/connection_activity.rs` | Tauri 命令、连接配置、钥匙串和操作互斥 |
| `src/postgres_connection.rs`、`src/catalog.rs`、`src/query.rs` | PostgreSQL 连接与 TLS、元数据、查询、取消及事务清理 |
| `src/mysql.rs`、`src/mysql_sql.rs` | MySQL 和 MariaDB 查询、事务与方言处理 |
| `src/sqlite.rs`、`src/sqlite/` | 本地文件、结构编辑、事务、数据传输和内存副本 |
| `src/redis.rs`、`src/redis_mutation.rs` | Redis 会话、命令台与数据操作 |
| `src/ai.rs`、`src/ai/` | 模型配置、请求校验、响应解析与取消 |
| `src/preview.rs`、`src/preview_docker.rs` | 预演状态、一次性确认和本机 Docker 临时实例 |
| `src/postgres_preview/`、`src/mysql_preview/` | 各引擎的快照、预演、诊断和确认写入 |
| `tauri.conf.json`、`icons/` | 桌面窗口、内嵌前端资源和应用打包 |
