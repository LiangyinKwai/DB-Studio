# Keybay

Keybay 是一款支持 PostgreSQL、MySQL 和 Redis 的桌面数据库客户端。你可以在同一个窗口中编写 SQL、查看和编辑表数据，也可以切换到 Redis 命令台，对比多次执行的结果。

[下载安装包](https://github.com/LiangyinKwai/DB-Studio/releases) · [Gitee 仓库](https://gitee.com/MrKwai/keybay) · [GitHub 仓库](https://github.com/LiangyinKwai/DB-Studio)

## 快速开始

目前提供适用于 Apple Silicon Mac 的 DMG 安装包。打开 DMG，将 Keybay 拖入「应用程序」文件夹后启动。

1. 新建连接，选择数据库类型，填写主机、端口和登录信息。
2. 连接 PostgreSQL 或 MySQL 后，双击左侧的表查看数据。新建查询标签，确认目标数据库，按 `⌘ Enter` 执行 SQL。选中部分 SQL 即可单独执行。
3. 连接 Redis 后，展开逻辑库浏览 Key，或右键点击逻辑库打开命令台。可以先执行 `PING` 检查连接。

## 查询与编辑表数据

- **编写 SQL**　支持语法高亮、自动补全、格式化、查询历史和草稿恢复。
- **筛选数据**　点击列头的漏斗设置条件，多列条件同时生效。刷新数据后保留筛选条件。
- **选择多行**　点击行号选择整行，按住 `⌘` 点选多行，按住 `Shift` 连选或拖动行号选择一段。点击左上角的 `#` 全选或取消全选当前筛选结果。
- **编辑与提交**　支持单元格编辑、增删行、手动提交和回滚。可在只读模式下浏览数据。
- **管理结构**　查看字段、索引、约束与 DDL，预览表结构变更 SQL。
- **导入导出**　支持 CSV、JSON、TXT、XLSX 和 SQL。结构化数据导入时可预览内容并映射字段。

### 在整张表中查找匹配记录

表格筛选只作用于当前加载的行。如果当前页没有匹配记录，可以点击筛选栏的「复制查询 SQL」，粘贴到查询标签中检查后执行。生成的 SQL 包含列筛选和搜索条件，不带当前页的分页限制。数据库的文本比较规则可能与本地筛选略有差异。

## Redis 命令台

可以按逻辑库浏览 Key，查看类型、剩余生存时间（TTL）和内容。最新执行结果置顶展开，历史结果默认折叠，可同时展开多条记录进行对比，也可复用命令或复制结果。

例如，查找以 `shopify:event:` 开头的 Key 时，可以执行以下命令读取第一批结果。

```text
SCAN 0 MATCH shopify:event:* COUNT 500
```

手动扫描时，使用返回的游标继续查询，直到游标为 `0`。即使某一批没有匹配项，也要检查游标。

输入 `KEYS shopify:event:*` 时，Keybay 会提示全库扫描可能阻塞其他请求。选择「改用 SCAN」可自动分批扫描、汇总并去重，也可以中途停止。自动扫描最多保留 10,000 个 Key 或 1 MiB 输出，达到上限时会标明结果不完整。

## 从源码运行

开发环境需要 Git、Node.js、npm、Rust 和 Cargo。macOS 还需安装 Xcode 命令行工具。

```sh
git clone https://gitee.com/MrKwai/keybay.git
cd keybay
npm ci
npm run tauri -- dev
```

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行前端单元测试 |
| `npm run build:frontend` | 构建前端资源 |
| `cargo test --manifest-path src-tauri/Cargo.toml` | 运行 Rust 测试 |
| `npm run tauri -- build --bundles app` | 构建 macOS 应用 |
| `npm run build:dmg` | 将已构建的应用打包为 DMG，需安装 `dmgbuild` |

macOS 构建产物位于 `src-tauri/target/release/bundle/`。Windows 和 Linux 的原生构建尚未完成验证。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
