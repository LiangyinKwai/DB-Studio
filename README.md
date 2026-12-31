# Keybay

Keybay 是一款支持 PostgreSQL、MySQL、MariaDB、SQLite 和 Redis 的桌面数据库客户端。你可以在同一个窗口中编写 SQL、查看和编辑表数据，也可以切换到 Redis 命令台，对比多次执行的结果。

[下载安装包](https://github.com/LiangyinKwai/DB-Studio/releases) · [Gitee 仓库](https://gitee.com/MrKwai/keybay) · [GitHub 仓库](https://github.com/LiangyinKwai/DB-Studio)

## 快速开始

目前提供适用于 Apple Silicon Mac 的 DMG 安装包。打开 DMG，将 Keybay 拖入「应用程序」文件夹后启动。

1. 新建连接，选择数据库类型。网络数据库需要填写主机、端口和登录信息，SQLite 只需选择已有数据库文件。
2. 连接 PostgreSQL、MySQL、MariaDB 或 SQLite 后，双击左侧的表查看数据。新建查询标签，确认目标数据库，按 `⌘ Enter` 执行 SQL。选中部分 SQL 即可单独执行。
3. 连接 Redis 后，展开逻辑库浏览 Key，或右键点击逻辑库打开命令台。可以先执行 `PING` 检查连接。

## 智能导入与 SQL 修复

支持 PostgreSQL、SQLite、MySQL 和 MariaDB。模型默认关闭。可以先用本地规则匹配列名、修正拼写并预演。要获取模型建议，打开顶部「AI 模型」，配置 Docker Desktop、Ollama、LM Studio 或自定义 Chat Completions 服务。可手填模型 ID，或核对地址后读取服务端列表。

| 任务 | 如何操作 | 确认前看什么 |
| --- | --- | --- |
| [导入文件](docs/AI-CHANGE-PREVIEW.md#试一次导入) | 打开可编辑的表，选择 CSV、TXT、XLSX 或 JSON，核对字段映射，再点击试导入 | 检查主键重复、前导零、单位、定点数舍入和溢出。可跳到单元格修订、撤销或重做，原文件保持不变 |
| [修复 SQL](docs/AI-CHANGE-PREVIEW.md#修复一条-sql) | 在执行摘要点击「AI 修复」，比较原语句与草稿，预演通过后可写回编辑器 | 查看差异、执行计划或扫描统计。写回可撤销，执行 SQL 需另行操作 |
| [核对发送范围](docs/AI-CHANGE-PREVIEW.md#连接模型) | 映射时可勾选列或改用别名。修复时可选择附带的表和列 | 在发送按钮旁展开「查看发送内容」。未加引号的 SQL 标识符仍可见，文件行值、样例和数据库凭据不随建议请求发送 |

**副本准备**　先结束手动事务。SQLite 使用内存副本。其余三种引擎请在本机 Docker 准备与源库主版本匹配的官方镜像。应用不会自动下载镜像，使用远程模型时仍需本地预演环境。

| 引擎 | 预演范围 | 可核对的结果 |
| --- | --- | --- |
| PostgreSQL 14 至 19 | 同一 Schema 的普通表，例如使用 `postgres:18` | 核对类型转换、默认值、生成列、自增编号、时区和 UTC。修复写入语句时可查看级联影响，按主键[对照最多 5 组数据](docs/AI-CHANGE-PREVIEW.md#postgresql-写入前后对照) |
| MySQL 8.4、MariaDB 11.4 | 同库 InnoDB 表，使用 `mysql:8.4`、`mariadb:11.4` | 与 PostgreSQL 一样，支持单条 SQL 和已确认回滚的事务脚本，可查看访问方式和索引使用情况 |
| SQLite | 当前文件的内存副本 | 查看单条语句的扫描、排序和临时索引统计 |

Docker 预演先请你确认目标表和外键关联表，再用只读快照复制到断网的临时实例。每次最多 12 张表、20,000 行、32 MiB。采纳建议后，须再次试导入并确认写入。可先在测试库按[完整示例](docs/AI-CHANGE-PREVIEW.md)体验逐行检查、分批处理和重新导入问题行。

## 连接与配置

### 分组和侧栏布局

在启动页点击「整理连接分组」，或点击连接栏顶部的文件夹按钮。可以按项目或环境新建分组、调整顺序，也可以在新建和编辑连接时选择所属分组。

- **批量整理**　在「全部连接」中搜索并勾选连接，点击「移动到分组」。全选只作用于当前结果，更改搜索会清空勾选。删除分组需要确认，组内连接会回到「未分组」。
- **快速定位**　连接栏和快速操作支持按分组名查找。拖动连接可跨组移动，按 Alt 加上、下方向键只在当前分组内排序。按住 Alt 点击分组标题可以一起展开或收起所有分组。
- **调整布局**　在顶部的侧栏布局菜单选择「自动布局」「左右并排」或「上下排列」。自动布局会在窄窗口中合并两栏。上下排列时可以拖动分隔线分配高度，双击分隔线恢复默认尺寸。

分组和布局保存在本机。移动连接不改变数据库配置、凭据或现有会话。

### SQLite

**SQLite** 随应用一起构建。选择本机已有的 SQLite 文件，或输入绝对路径，点击「测试连接」。连接不会创建新文件，也无需用户名或密码。删除连接会保留数据库文件。

- 在 `main` 下查看表和视图。双击可浏览分页数据，打开结构页可查看字段、索引及原始建表或视图 SQL。
- **开始编辑**　新标签默认只读。右键表标签关闭只读模式，双击单元格编辑，点击「保存修改」写入。也可以新增行、编辑选中行或删除多行。更新和删除需要完整且非空的主键，支持复合主键。无主键表可以新增行。生成列、视图和 SQL 查询结果只能查看。
- **手动事务**　默认逐条自动提交。要把多次修改一起提交或撤销，先点击「开始事务」，保存网格修改或执行 SQL，最后点击「提交」或「回滚」。也可单独执行 `BEGIN`、`COMMIT`、`ROLLBACK`。同一连接下的标签共享事务，只读标签也能查到尚未提交的修改。断开连接会回滚未提交事务。
- **保存与刷新**　保存多格时逐格执行。如果某格失败，后续草稿会保留，自动提交模式下已成功的修改会生效。单元格保存会核对原值，冲突时请先复制草稿，再刷新数据。回滚后请刷新受影响的表。使用 `AFTER` 触发器的表可刷新查看最终值。

### SQLite 表结构、导入导出与脚本

| 操作 | 用法 |
| --- | --- |
| 新建表 | 右键 `main` 或表分组，选择「新建表」。可设置自增、复合主键、唯一约束、外键、CHECK 和索引。 |
| 修改表 | 从表的右键菜单或结构页进入「编辑表结构」。可添加、重命名、删除字段，管理普通索引和唯一索引。确认前检查 SQL。多步修改只要有一步失败，整批撤销。 |
| 导入数据 | 关闭表标签的只读模式，点击「导入数据」，选择 CSV、TXT、JSON 或 XLSX。预览字段映射后确认导入。跳过字段可使用数据库默认值，生成列由数据库维护。 |
| 试导入 | 没有手动事务时，点击「试导入」在独立内存副本中执行，查看约束错误、写入行数和额外行变动。副本上限 32 MiB。正式导入前请核对结果，源库在此期间可能变化。 |
| 导出数据 | 在「导出与复制」中选择当前结果、选区或「导出整表」。整表导出忽略分页和筛选，最多 10,000 行或 8 MiB 查询结果。超过限制时不保存部分文件。 |
| 执行脚本 | 点击「打开」或「导入 SQL 脚本」先在编辑器查看。按 `⌘ Enter` 执行全部或选区。结果页显示最后一条业务语句的结果，摘要页显示逐条耗时与行数。出错时高亮失败语句。 |

- **结构限制**　可视化改表使用 SQLite 原生 ALTER TABLE。修改已有列的类型、默认值、可空性和约束，或编辑表达式索引等高级定义，请使用 SQL。结构编辑器要求先结束手动事务。删除字段会移除该列的数据。
- **格式与容量**　结构化导入最多 10,000 行、512 列，文件上限 20 MiB，生成的 SQL 上限 8 MiB。CSV 与 TXT 中未加引号的 `\N` 表示 NULL。BLOB 使用 `0x` 加十六进制，Excel 长整数请存为文本。保留 SQLite 混合存储类型时优先使用 JSON 或 SQL。SQL 导出生成 INSERT，建表语句可在结构页另行查看。
- **批量执行**　SQLite 负责识别语句边界，包括字符串中的分号和触发器体。每批最多 20,000 条，限时 30 秒，可中途停止。普通查询结果最多 1,000 行或 8 MiB。长语句在执行摘要中显示片段，完整 SQL 保留在编辑器。64 位整数以十进制文本传递。
- **事务边界**　默认整批执行成功后提交。在手动事务内，通常只撤销失败批次，之前成功的写入仍待提交。若 SQLite 因冲突策略或中断结束了整个事务，界面会提示回滚并使旧结果失效。独立脚本支持 `BEGIN [DEFERRED] [TRANSACTION]` 配合末尾的 `COMMIT`、`END` 或 `ROLLBACK`。不支持嵌套事务脚本、`BEGIN IMMEDIATE`、`BEGIN EXCLUSIVE`、附加数据库或跨语句临时表。

### PostgreSQL 加密连接

在「新建连接」选择 PostgreSQL，勾选「使用 TLS，验证证书和主机名」。填写与服务器证书匹配的主机名或 IP，点击「测试连接」。默认使用系统信任库。自建服务可选用 PEM 格式的 CA 证书包，应用仅保存文件路径，请保留该文件。

- 启用后按 [verify-full](https://www.postgresql.org/docs/18/libpq-ssl.html) 验证。证书不受信任、主机名不匹配或服务端不支持 TLS 时停止连接。指定了 CA 文件时仅信任文件中的根证书。
- 支持 `sslMode` 为 `verify-full` 或 `disable`。现有未开启 TLS 的配置保持不变。使用环境变量时，可设置 `PGSSLMODE=verify-full` 和可选的 `PGSSLROOTCERT` 文件路径。暂不支持客户端证书认证。
- 查询、事务、查询取消、预演读取和确认导入沿用连接设置。复制范围窗口可查看源库的 TLS 状态。使用 `sh scripts/verify-postgres-tls.sh native` 可在本机临时 Docker 实例运行真库回归。

### MySQL 和 MariaDB

在「新建连接」中选择 MySQL 或 MariaDB，默认端口为 `3306`。连接后从对象树选择数据库。可使用 TLS、对象浏览、SQL 查询与事务功能。已用 MariaDB 11.4 验证基本读写、视图及生成列。不同版本的 DDL 语法有差异，修改表结构前请检查生成的 SQL。

## 查询与编辑表数据

浏览表数据时，Keybay 按完整主键排序后分页。无主键时记录顺序可能变化。分页期间如有并发增删，页内记录仍可能移动。

- **编写 SQL**　支持语法高亮、自动补全、格式化、查询历史和草稿恢复。格式化器首次使用时在本机加载，长 SQL 优先交给后台线程。处理期间可点击「停止格式化」，修改原文或切换标签会丢弃旧结果。
- **筛选数据**　点击列头的漏斗设置条件，多列条件同时生效。刷新数据后保留筛选条件。
- **选择多行**　点击行号选择整行，按住 `⌘` 点选多行，按住 `Shift` 连选或拖动行号选择一段。点击左上角的 `#` 全选或取消全选当前筛选结果。
- **编辑与提交**　PostgreSQL、MySQL、MariaDB 和 SQLite 支持单元格编辑、增删行、手动提交和回滚。可在只读模式下浏览数据。
- **管理结构**　查看字段、索引、约束与 DDL，预览表结构变更 SQL。
- **导入导出**　PostgreSQL、MySQL、MariaDB 和 SQLite 支持 CSV、JSON、TXT、XLSX 和 SQL。结构化数据导入时可预览内容并映射字段。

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
git clone https://github.com/LiangyinKwai/DB-Studio.git
cd DB-Studio
npm ci
npm run tauri -- dev
```

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行前端单元测试 |
| `npm run build:frontend` | 构建前端资源 |
| `node scripts/verify-webkit-workers.mjs` | 构建前端资源后，在 macOS 用 Swift 和系统 WKWebView 检查 CSV、万行 XLSX、三种 SQL 格式化、任务取消及启动超时恢复 |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 运行 Rust 测试，包含临时 SQLite 文件读写、取消与回滚 |
| `sh scripts/verify-redis.sh docker` | 在 `redis:7.4-alpine` 临时容器中验证 TLS、读写、过期、断线和阻塞命令取消。`docker-ui` 还验证六种数据类型的界面操作。省略参数可用本机 Redis 服务端及命令行工具运行 TLS 用例 |
| `sh scripts/verify-mysql.sh` | 在一次性 Docker MySQL 8.4 实例运行 11 项真库测试，覆盖只读、事务、结果截断、元数据和四种 SQL 模式下的字段注释 |
| `sh scripts/verify-mariadb.sh` | 在 Docker 中启动一次性 MariaDB 11.4，使用本机随机端口，结束后自动移除容器 |
| `sh scripts/verify-postgres-preview.sh all` | 构建前端后使用 PostgreSQL 17、18 临时库核对目录、权限、隔离预演、事务、AI 交互和写入结果 |
| `KEYBAY_TEST_PG_VERSIONS=18 sh scripts/verify-postgres-preview.sh workload` | 接近容量上限的复制和万行导入。真实计时、并发长测和其他主版本见[测试选项](docs/AI-CHANGE-PREVIEW.md#postgresql-真库回归) |
| `sh scripts/verify-mysql-preview.sh native` | 在临时 MySQL 与 MariaDB 上核对快照、事务、权限、数据冲突、取消及一次性确认 |
| `sh scripts/verify-mysql-preview.sh all` | 构建前端后运行上述真库用例及浏览器回归。另可选 `docker-ai` 验证已安装的本机模型 |
| `node scripts/verify-sqlite-tools.mjs` | 构建前端后用 Playwright 连接 Rust 测试进程，使用独立的 SQLite 临时文件验证改表、导入导出、批量 SQL、智能映射和 SQL 修复 |
| `node scripts/verify-sqlite-tools.mjs ai` | 用本机模拟模型服务和真实 SQLite 验证建议、脱敏、预演及写回，另可选择 [Docker 模型回归](docs/AI-CHANGE-PREVIEW.md) |
| `node scripts/verify-sqlite-workspace.mjs` | 构建前端后用 Playwright 和 Node.js 22.19+ 的内存 SQLite 验证跨标签事务、网格编辑及切换文件 |
| `node scripts/verify-workspace.mjs` | 构建前端后使用 Playwright 和 Chromium 验证工作区交互，使用模拟的桌面接口 |
| `npm run tauri -- build --bundles app` | 构建 macOS 应用 |
| `npm run build:dmg` | 将已构建的应用打包为 DMG，需安装 `dmgbuild` |

Docker 测试使用本机随机端口和临时数据目录，退出时清理测试容器，不读取应用中保存的连接。浏览器测试默认使用 `playwright`，也可以设置 `DB_STUDIO_PLAYWRIGHT_MODULE` 指向已安装模块的入口文件，设置 `DB_STUDIO_CHROME` 指向本机 Chrome 可执行文件。

macOS 构建产物位于 `src-tauri/target/release/bundle/`。Windows 和 Linux 的原生构建尚未完成验证。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
