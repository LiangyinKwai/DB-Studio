# 智能导入与 SQL 修复

支持 SQLite、MySQL 和 MariaDB。导入先核对列映射，修复先比较 SQL 差异。模型默认关闭，未配置时仍可使用本地别名、拼写提示和手工编辑。

| 操作 | 会使用哪些数据 | 何时修改源库 |
| --- | --- | --- |
| 请求智能建议 | 发送前展示选中的元数据，SQL 修复还会附带脱敏语句和错误类别 | 不写入 |
| 逐行检查或整批试导入 | SQLite 复制到内存。MySQL 和 MariaDB 只读复制确认范围内的表到本机 Docker | 不写入 |
| 确认导入 | 再次核对当前表定义及计划写入的行数 | 明确确认后，执行新增记录 |
| 修复 SQL | 只在副本执行修复后的语句或原事务脚本 | 写回只修改编辑器，仍需手动运行 SQL |

## 连接模型

点击顶部「AI 模型」，开启「启用 AI 建议」。导入和修复共用一套设置。

| 服务 | 配置 |
| --- | --- |
| Docker Desktop | 选择 Docker，读取已安装的本机模型。仅使用本机 Docker Desktop 套接字，无需为模型开放 TCP 端口。 |
| Ollama、LM Studio | 选择对应预设，填写本机部署的模型 ID。 |
| 自定义 | 填写兼容 Chat Completions 的地址、模型 ID 和可选密钥。可填 `https://example.com/v1` 或完整的 `/chat/completions` 地址。 |

远程地址必须使用 HTTPS。本机 HTTP 限 `localhost`、`127.0.0.1` 或 `[::1]`。地址不接受账号、密钥、查询参数和片段，客户端拒绝重定向。更换服务地址需移除原密钥或重新填写。默认密钥只在本次会话有效，勾选后可使用 macOS 系统钥匙串。

「测试连接」仅发送固定短消息。超时可设置为 5 至 180 秒。测试成功表示接口能响应，建议质量还取决于模型理解字段和输出 JSON 的能力。保存设置不会请求模型。

## 准备预演环境

**SQLite** 使用独立内存副本，数据库上限 32 MiB。无需安装数据库服务。

**MySQL 和 MariaDB** 需要本机 Docker。数据库预演与模型服务相互独立。即使选用 Ollama 或远程模型，数据库副本也只在本机创建。仅使用本地建议时，无需启用模型服务。

1. 启动 Docker Desktop。应用使用本机 Unix 套接字 `~/.docker/run/docker.sock` 或 `/var/run/docker.sock` 和 [Docker Engine API v1.44](https://docs.docker.com/reference/api/engine/version/v1.44/)。本轮验证平台为 macOS。
2. 按实际服务器的主、次版本准备可信的官方镜像。下面是本轮验证的两个版本，可以按需任选一个。应用只查找本地镜像，缺失时显示提示，不会自行下载。

```sh
docker pull mysql:8.4
docker pull mariadb:11.4
```

3. 连接业务库并结束手动事务。点击「Docker 试导入」或「Docker 预演」查看源库版本、镜像标签、待复制表、估算行数和会话设置。此时只检查元数据。确认后才复制行数据，可随时停止预演。
4. SQL 修复可点击「调整范围」手动勾选脚本引用的表。预演会沿同库外键双向补入关联表。**表内所有行和可复制字段都会进入本机副本**，不受当前网格的分页、筛选或 AI 发送勾选影响。请先核对处理数据的权限及范围。

源库使用一致性只读快照。复制范围最多 12 张 InnoDB 基表、合计 20,000 行、32 MiB，每表最多 512 个字段。容量按复制值及开销估算，超限会直接停止。副本按建表定义重建索引、外键和生成列，保留二进制及精确数值。表名大小写规则、SQL 模式、字符集、排序规则、自增设置和当前时区偏移会参与核对。

预演锁定本机镜像的内容标识，核验 [Docker 隔离网络](https://docs.docker.com/engine/network/drivers/none/)、只读根文件系统和内存数据目录。容器没有对外端口或宿主机数据挂载。复制和验证通过 Docker 的本地通信通道进行，候选 SQL 使用仅对副本表授权的临时账号。源库口令不会传入副本。结束、失败或取消后都会尝试移除对应实例，另设容器运行超时。若提示无法确认清理，可通过 `docker ps -a --filter label=com.keybay.preview=mysql` 核对。

## 试一次导入

在测试数据库中新建示例表。MySQL 和 MariaDB 使用 InnoDB，SQLite 去掉 `ENGINE=InnoDB`。将下方 CSV 示例保存为 UTF-8 文件。

```sql
CREATE TABLE products(id INTEGER PRIMARY KEY, name VARCHAR(48) NOT NULL) ENGINE=InnoDB;
INSERT INTO products VALUES (1, '手工笔记本');
```

```csv
商品编号,商品名称
11,陶瓷咖啡杯
12,旅行随行杯
13,彩色铅笔套装
```

1. 打开 `products` 数据页，关闭只读模式，点击导入，选择 CSV。也支持 XLSX、JSON、TXT。
2. 点击「AI 建议映射」。可取消勾选列或改用别名。展开「查看发送内容」，确认只有所选字段名、编号、类型和约束标记。行值、样例、文件路径和数据库注释保留在本机。
3. 核对「商品编号 → id」「商品名称 → name」。可逐项采纳、忽略或撤销。前导零、精度和单位等风险需要单独检查，系统不会代为换算金额。
4. 点击「试导入」或「Docker 试导入」，在 Docker 窗口核对范围并确认。预期显示写入 3 行，原表仍只有 1 行。若将第一个编号改成 1，可用「逐行检查」定位主键冲突。序号从第一条数据开始计算，导出的问题行 JSON 包含原始值，请妥善保管。
5. 采纳建议后须先通过完整试导入。改变映射或工作表会使旧报告失效。逐行检查只用于定位冲突，不能替代试导入。
6. SQLite 点击「确认导入」。MySQL 和 MariaDB 预演成功后点击「确认写入原库」，按钮上会显示写入行数。确认仅对当前连接、目标库表、行数和完整 SQL 有效，10 分钟内可使用一次。超时或正式写入失败后需重新试导入。正式导入使用新事务，表定义变化、冲突或数据转换警告会阻止提交。若连接中断导致提交结果未知，请刷新原表核对，避免重复写入。

常规手动导入仍可独立使用。在当前导入窗口选择「Docker 试导入」或「逐行检查」后，即使取消或修改映射，也需通过整批试导入才能写入。

## 修复一条 SQL

在查询标签运行 `SELECT naem FROM products WHERE id = 1;`，从执行摘要或错误详情点击「AI 修复」。

- 可直接查看本地拼写提示或编辑草稿。请求模型前核对脱敏语句、错误类别、选中的表结构和可选拼写候选。注释已去除，数值、字符串、二进制及带引号的名称替换为有序占位符。未加引号的标识符仍可见，敏感查询可只使用本地提示。
- 核对左右差异后点击「副本预演」或「Docker 预演」，也可在修复窗口按 `⌘/Ctrl + Enter`。本例修复为 `name`，结果样例应显示「手工笔记本」。模型和本地建议不同时，可切换查看。
- 修复限单条查询或 INSERT、UPDATE、DELETE。写入类模型建议只允许受限的拼写更正。额外语句、改变写入目标、移除 WHERE、改变占位符顺序等建议会被拦截。模型没有执行权限。
- SQLite 可预演原执行选区或整批脚本。MySQL 和 MariaDB 可预演一条失败语句，或已明确回滚的 `BEGIN` / `START TRANSACTION` 到 `COMMIT` / `ROLLBACK` 完整事务。后者会在副本中连同前后文一起验证，模型仅接收脱敏后的失败语句。普通多语句批次可能已有部分提交，因此不提供整批修复入口。
- 预演通过后，「写回编辑器」只替换失败语句，保留其余内容，支持撤销。实际运行需要另行操作。

## 使用边界与回归

- 预演显示最多 5 行、8 列样例。补丁版本、其他连接的更改、时区规则、时间和随机函数都可能影响结果。请核对执行范围与业务含义。
- Docker 预演不支持系统库、视图、跨库外键、带触发器的表、空间或向量字段及部分特殊表选项。外键关系以当前账号可见的元数据为准。不要将副本用作全库备份。
- [MySQL 的触发器元数据](https://dev.mysql.com/doc/refman/8.4/en/information-schema-triggers-table.html)受 `TRIGGER` 权限限制。若无法通过账号的直接授权确认所选表的可见性，Keybay 只允许查询预演，角色或通配授权可能无法识别。[MariaDB 的触发器元数据](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-triggers-table)可隐藏定义但仍列出触发器。
- MySQL 和 MariaDB 的修复脚本上限为 1 MiB，单条草稿上限为 256 KiB，事务正文最多 100 条。文件操作、可执行注释、手工事务控制和部分高开销函数不在预演范围内。
- 常规回归使用临时 SQLite 文件与本机模拟 HTTP 服务。安装 Playwright 与 Chromium 后执行下列命令。可通过 `DB_STUDIO_PLAYWRIGHT_MODULE` 和 `DB_STUDIO_CHROME` 指定现有模块和浏览器路径。
- 真实模型回归需在 Docker Desktop 中启用 [Model Runner](https://docs.docker.com/ai/model-runner/api-reference/)，预先下载模型。示例使用 `docker model pull ai/qwen3:0.6B-Q4_K_M`。测试数据为合成数据，断言映射 ID、修复后的实际查询结果及原库保持不变。

```sh
npm run build:frontend
node scripts/verify-sqlite-tools.mjs ai
KEYBAY_DOCKER_MODEL=ai/qwen3:0.6B-Q4_K_M node scripts/verify-sqlite-tools.mjs docker-ai
```

### MySQL 和 MariaDB 真库回归

脚本为每个引擎创建独立容器作为测试源库，只发布本机回环地址的随机端口。应用创建的预演容器不发布端口。脚本会使用本机 CLI，测试账号、表数据和模型配置均为临时数据。运行前请确认 Docker CLI 使用本机 Docker Desktop。

```sh
npm run build:frontend
sh scripts/verify-mysql-preview.sh all
KEYBAY_DOCKER_MODEL=ai/qwen3:0.6B-Q4_K_M sh scripts/verify-mysql-preview.sh docker-ai
```

| 参数 | 验证范围 |
| --- | --- |
| `native` | Rust 真库测试，覆盖外键、数值和二进制、触发器可见性、回滚、并发冲突、失效确认、容量限制和取消清理 |
| `ui` | Chromium、Rust、本机模拟模型接口和真库，覆盖 Excel 映射、逐行检查、取消和重新映射、确认过期、脱敏、修复选区和撤销 |
| `all` | 依次运行 `native` 与 `ui` |
| `docker-ai` | 本机 Docker Model Runner 真实推理，验证映射、预演、写入与修复后的查询结果 |

如只测试一种引擎，可在命令前加 `KEYBAY_TEST_ENGINES=mysql` 或 `KEYBAY_TEST_ENGINES=mariadb`。
