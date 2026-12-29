# 智能导入与 SQL 修复

支持 PostgreSQL、SQLite、MySQL 和 MariaDB。导入先核对列映射，修复先比较 SQL 差异。模型默认关闭，未配置时仍可使用本地别名、拼写提示和手工编辑。

| 操作 | 会使用哪些数据 | 何时修改源库 |
| --- | --- | --- |
| 请求智能建议 | 发送前展示选中的元数据，SQL 修复还会附带脱敏语句和错误类别 | 不写入 |
| 逐行检查或整批试导入 | SQLite 复制到内存。PostgreSQL、MySQL 和 MariaDB 只读复制确认范围内的表到本机 Docker | 不写入 |
| 确认导入 | 再次核对当前表定义及计划写入的行数 | 明确确认后，执行新增记录 |
| 修复 SQL | 只在副本执行修复后的语句或原事务脚本 | 写回只修改编辑器，仍需手动运行 SQL |

## 连接模型

点击顶部「AI 模型」，开启「启用 AI 建议」。导入和修复共用一套设置。

| 服务 | 配置 |
| --- | --- |
| Docker Desktop | 选择 Docker，读取已安装的本机模型。仅使用本机 Docker Desktop 套接字，无需为模型开放 TCP 端口。 |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) 和 [LM Studio](https://lmstudio.ai/docs/developer/openai-compat/models) | 选择对应预设，读取模型列表或填写本机部署的模型 ID。 |
| 自定义 | 填写兼容 Chat Completions 的地址、模型 ID 和可选密钥。可填 `https://example.com/v1` 或完整的 `/chat/completions` 地址。 |

如果服务支持[模型列表接口](https://platform.openai.com/docs/api-reference/models/list)，可点击「选择服务端模型」。核对 GET 地址及密钥使用提示后点击「读取列表」。例如聊天地址为 `https://example.com/v1/chat/completions`，列表地址为 `https://example.com/v1/models`。读取时不发送 SQL、元数据或文件内容，也不会自动保存设置。按 Esc 可取消。

输入关键词筛选名称，按 ↑ 或 ↓ 选择，按回车填入设置。响应上限为 512 KiB，最多显示本次响应中的 512 个可选 ID。若列表不完整或服务不提供此接口，可直接填写模型 ID，再点击「测试连接」。

远程地址必须使用 HTTPS。本机 HTTP 限 `localhost`、`127.0.0.1` 或 `[::1]`。地址不接受账号、密钥、查询参数和片段，客户端拒绝重定向。更换服务地址需移除原密钥或重新填写。默认密钥只在本次会话有效，勾选后可使用 macOS 系统钥匙串。

「测试连接」仅发送固定短消息。超时可设置为 5 至 180 秒。测试成功表示接口能响应，建议质量还取决于模型理解字段和输出 JSON 的能力。保存设置不会请求模型。

## 准备预演环境

**SQLite** 使用独立内存副本，数据库上限 32 MiB。无需安装数据库服务。

**PostgreSQL、MySQL 和 MariaDB** 需要本机 Docker。数据库预演与模型服务相互独立。即使选用 Ollama 或远程模型，数据库副本也只在本机创建。仅使用本地建议时，无需启用模型服务。

1. 启动 Docker Desktop。应用使用本机 Unix 套接字 `~/.docker/run/docker.sock` 或 `/var/run/docker.sock` 和 [Docker Engine API v1.44](https://docs.docker.com/reference/api/engine/version/v1.44/)。本轮验证平台为 macOS。
2. 按照源库准备所需的可信官方镜像。PostgreSQL 14 至 19 按主版本匹配，MySQL 和 MariaDB 按主、次版本匹配。下列命令按需执行。应用只查找本地镜像，缺失时显示提示，不会自行下载。

```sh
docker pull postgres:18
docker pull mysql:8.4
docker pull mariadb:11.4
```

3. 连接业务库并结束手动事务。PostgreSQL 请选定数据库和业务 Schema。点击「Docker 试导入」或「Docker 预演」查看源库版本、镜像标签、待复制表、估算行数和会话设置。此时只检查元数据。确认后才复制行数据，可随时停止预演。
4. SQL 修复可点击「调整范围」手动勾选脚本引用的表。预演会沿外键双向补入关联表，PostgreSQL 限当前 Schema，MySQL 和 MariaDB 限当前库。**表内所有行和可复制字段都会进入本机副本**，不受当前网格的分页、筛选或 AI 发送勾选影响。请先核对处理数据的权限及范围。

三种 Docker 预演都使用一致性只读快照。每次最多 12 张表、合计 20,000 行、32 MiB，每表最多 512 列。行数估计仅供参考，超限会停止复制。副本保留索引、外键、生成列、二进制和精确数值。「范围有效期」从完成元数据核对开始倒计时 10 分钟，最后一分钟变色提示。过期后点击「重新核对范围」，此时还没有复制数据。试导入通过后会另行计算写入确认的有效期。

PostgreSQL、MySQL 和 MariaDB 在连接断开、配置保存或连接删除时会撤销这条连接的复制授权与导入确认。重新连接到同一地址也需要重新预演。
有未提交事务时，请先提交或回滚再编辑或删除连接。选择「断开并回滚」会放弃未提交的修改。切换服务器或目标库时会保留 SQL 草稿、清空旧结果并恢复只读。

MySQL 和 MariaDB 仅支持 InnoDB 基表，容量按复制值及开销估算。表名大小写规则、SQL 模式、字符集、排序规则、自增设置和当前时区偏移会参与核对。

预演锁定本机镜像的内容标识，核验 [Docker 隔离网络](https://docs.docker.com/engine/network/drivers/none/)、只读根文件系统和内存数据目录。容器没有对外端口或宿主机数据挂载。复制和验证通过 Docker 的本地通信通道进行，候选 SQL 使用仅对副本表授权的临时账号。源库口令不会传入副本。结束、失败或取消后都会尝试移除对应实例，另设容器运行超时。若提示无法确认清理，可通过 `docker ps -a --filter label=com.keybay.preview` 核对。

### PostgreSQL 的范围与权限

- 连接使用现有 PostgreSQL 驱动。已启用 TLS 的源库在复制范围窗口显示「TLS 已验证」。预演确认同时绑定当前连接的 TLS 设置和自定义 CA 路径。需要 UTF8 数据库和 `standard_conforming_strings=on`。副本使用相同的主版本、Schema、时区、日期和间隔格式。数组空值规则、二进制与浮点显示、`transform_null_equals` 等设置也会同步，可在复制范围中展开查看。按源库版本核对 libc、ICU 或内置排序规则及可用的版本信息。无法在镜像中重建时停止预演。
- 使用独立连接和 `REPEATABLE READ READ ONLY` 事务，通过 [二进制 COPY](https://www.postgresql.org/docs/18/sql-copy.html) 复制行数据。32 MiB 按二进制数据流计量。确认前不读取业务行，完成复制后释放源库事务。脚本在副本上使用独立受限账号，`current_user` 等依赖会话身份的表达式可能与源库不同。
- 需要 Schema 的 `USAGE`、所有相关表的 `SELECT` 以及所属序列的 `SELECT` 权限。副本按表和列恢复写权限。导入还需有相应字段的 `INSERT` 权限，使用序列默认值时需具备相应取号权限。只读源库仅能预演查询。
- 限普通持久化堆表。遇到跨 Schema 外键、分区或继承、视图、自定义触发器、改写规则、[行级安全策略](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)、域类型、复合类型数组、其他不受支持的类型或未验证约束时停止。扩展提供的对象和自定义函数不会随表复制。
- 同一 Schema 的[枚举](https://www.postgresql.org/docs/18/datatype-enum.html)及其[数组](https://www.postgresql.org/docs/18/catalog-pg-type.html)需要类型 `USAGE` 权限。按 [pg_enum](https://www.postgresql.org/docs/18/catalog-pg-enum.html) 的排序顺序在临时实例重建定义。一次最多 64 个类型、合计 8,192 个枚举值。复制范围显示类型名和数量，不显示标签内容。扩展提供的枚举不支持复制。
- 枚举数组在副本中保留维度、下标范围和空元素。两个实例中的类型编号可以不同。PostgreSQL 的 [array_recv](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/arrayfuncs.c#L1240-L1269) 会使用接收列的用户自定义元素类型。导入可提供 JSON 数组或原生数组文本。当 `array_nulls` 开启时，JSON 数组中的 `null` 表示空元素，字符串 `"NULL"` 表示同名标签。单值下拉修正只适用于标量枚举。
- 源库只读快照隔离的是表数据。序列取号、当前时间和随机值仍会变化。正式导入会在新事务中核对表、索引、外键、枚举定义、序列定义、权限和环境，检查实际写入行数及延迟约束。其他会话在预演后新增的数据可能导致正式导入失败。

## 试一次导入

在空的测试库中选择适用的建表语句，再将下方 CSV 保存为 UTF-8 文件。

PostgreSQL 示例使用自增主键。

```sql
CREATE TABLE products (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name varchar(48) NOT NULL UNIQUE
);
INSERT INTO products(name) VALUES ('手工笔记本');
```

MySQL 和 MariaDB 使用 InnoDB，SQLite 去掉 `ENGINE=InnoDB`。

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
4. 点击「试导入」或「Docker 试导入」，在 Docker 窗口核对范围并确认。预期显示写入 3 行，原表仍只有 1 行。若将第一个编号改成 1，可用「逐行检查」定位主键冲突。序号从第一条数据开始计算，点击序号可定位原记录。PostgreSQL 可按字段与错误类别筛选。导出的 JSON 包含当次检查的全部问题行及对应值，请妥善保管。
5. 采纳建议后须先通过完整试导入。改变映射或工作表会使旧报告失效。逐行检查只用于定位冲突，不能替代试导入。
6. SQLite 点击「确认导入」。使用 Docker 的三种引擎预演成功后点击「确认写入原库」，按钮上会显示写入行数。确认仅对当前连接、目标库表、行数和完整 SQL 有效，10 分钟内可使用一次。超时或正式写入失败后需重新试导入。正式导入使用新事务，发现表定义变化或写入冲突会停止提交，MySQL 和 MariaDB 还会检查转换警告。若连接中断导致提交结果未知，请刷新原表核对，避免重复写入。

常规手动导入仍可独立使用。在当前导入窗口选择「Docker 试导入」或「逐行检查」后，即使取消或修改映射，也需通过整批试导入才能写入。

### 逐列核对宽表

在字段映射区筛选文件列，点击列名就能查看对应单元格。横向滚动时左侧固定数据序号。选中单元格后点击「定位映射」，或按 `Alt + ↑`（macOS 为 `Option + ↑`），焦点会回到目标字段选择框。当前筛选包含该列时会保留筛选。查看字段不会更改映射或使预演失效。

在「AI 建议映射」窗口中可按原名或发送别名筛选。筛选不会取消其他页的勾选。若只想发送当前匹配的字段，在文件列和目标列两侧分别点击「仅选匹配」。发送前可在操作区展开「查看发送内容」。字段别名为空或超长时，点击「定位字段」跳至有问题的输入框。若当前筛选隐藏了该字段，会清除这一侧的筛选条件，保留已选项。每侧最多 512 列，每个发送名称最多 512 个 UTF-8 字节，整个请求中的任务内容上限为 96 KiB。

「本地建议」仅在匹配双方都唯一时推荐。若同一文件同时出现「编号」和「序号」，两者都可能对应 `id`，需手动选择。

### 在文件里核对重复主键

所有主键列都已映射时，点击「核对重复」可比较每组记录与它在本批首次出现时的值。复合主键按整组比较。含未提供的键或空键（`NULL`）的记录留给数据库检查。

- 打开「只看非主键差异」可筛选其他映射值不同的记录。未映射列可供核对，不参与筛选。长文本展示首个差异附近的片段。点击任意一侧的值，或用方向键选择后按 Enter，返回对应单元格。
- 主键的输入写法可能不同。整数会考虑符号和前导零，定点数会考虑目标精度。PostgreSQL 还会识别[不同写法的 UUID](https://www.postgresql.org/docs/18/datatype-uuid.html)、布尔值、十六进制 `bytea` 和[定长字符末尾的填充空格](https://www.postgresql.org/docs/18/datatype-character.html)。
- 这里只检查当前数据，不会挑选保留行或改动原文件。库中已有记录、其他唯一约束、字符排序规则和自动编号等仍以逐行检查或试导入为准。

### 修正本次导入的数据

1. 在数据预览中双击单元格，或用方向键选中后按 Enter 或 F2。点击「定位原值」或问题列表中的序号后，也可点击「修正单元格」。
2. 对照原值，选择「指定值」「NULL」或「使用默认值」。留空的指定值表示空字符串。导入带 SQLite 存储类型的 JSON 时，可调整 TEXT、INTEGER、REAL、BLOB 类型。点击「应用修正」或按 `⌘/Ctrl + Enter`。
3. 修改只保留在本次导入窗口，关闭后丢弃，不改源文件。可撤销或重做最近的修正，也可逐格还原原值。「核对修正」列出原值、修正值和当前映射。点击数据序号即可定位。
4. 旧的写入确认在修改、撤销或重做时失效。上次逐行检查的位置保留为「待复查」，可继续修正其他记录。重新检查后才能导出新问题。支持预演时，修正后须先通过整批试导入再确认写入。

### 分批处理与重新导入问题行

例如，106 条记录中有 105 条主键或唯一键冲突。可直接在整批数据里修正，也可以先处理其余 1 条。

1. 「逐行检查」完成后点击「分开处理」，核对总数、待修正数和本批数。此操作涵盖本次检查的全部问题记录，包括被筛选隐藏的行。没有问题或所有行都有问题时没有分批入口。
2. 点击「另存并分批」将问题记录保存到本机。取消或保存失败会保留整批。若已经导出过同一次检查的 JSON，可直接确认处理其余记录。文件包含未映射的列、当前修正值和检查原因，请妥善保管。
3. 核对本批的样例、SQL 和行数，重新试导入后确认写入。写入前可点「恢复整批」保留修正并撤销本批写入确认。跨批次的整组修正可以在恢复整批后撤销。
4. 用「导入 JSON」打开问题文件。预览第一列同时显示本次序号和原文件序号。文件中的问题原因仅供参考，需要重新核对映射和数据。修正后再次导出仍保留原始编号。**已经写入本批后，只重新导入待修正的问题文件**，避免整批重复写入。

新版问题文件可保留 NULL、空文本、DEFAULT 和 SQLite 存储类型，也可读取此前导出的 `columns` 和 `records` 文件。旧文件没有提供的类型标记无法恢复。导入文件同样受 20 MiB 限制，问题文件超过上限时，请拆分原文件后再检查。

### 核对定点数精度

对于声明了精度的 [PostgreSQL NUMERIC](https://www.postgresql.org/docs/18/datatype-numeric.html)、[MySQL DECIMAL](https://dev.mysql.com/doc/refman/8.4/en/precision-math-rounding.html) 和 [MariaDB DECIMAL](https://mariadb.com/docs/server/reference/data-types/numeric-data-types/decimal) 标量字段，映射后会在本机检查整列。`1.235` 写入 `DECIMAL(10,2)` 可能变成 `1.24`。`999.995` 写入 `DECIMAL(5,2)` 可能因进位超出范围。

1. 在风险区点击「核对数值」，分页查看当前值和预计写入值。发生舍入的数字会高亮。同时存在两类风险时，勾选「只看超出范围」可先处理溢出。此操作不会修改文件、发送数值给模型或连接数据库。
2. 点击数据序号返回单元格，按回车修正。修改、重做和撤销都会重新计算风险，并撤销之前的导入确认。
3. 如果选择保留当前值，须先勾选风险确认。预演成功仍需核对数值。若数据库在副本写入时报告转换警告，请先修正并重新预演。

估算支持普通十进制和科学计数法，保留有效数字，考虑跨位进位和 PostgreSQL 负标度。数组、浮点列、无精度限制的 `numeric` 和 SQLite 类型亲和性不参与估算。特殊输入、约束、SQL 模式等仍以实际数据库为准。

### PostgreSQL 日期和时间

将 `2026-03-31T23:59:59.9999-04:00` 映射到 `timestamp(3) without time zone`，可在「核对时间」中看到时区和秒精度提示。该类型会忽略偏移量，保留三位小数后时间可能进入第二天。

1. 导入窗口按目标类型在本机检查常见数字日期、ISO 时间和偏移量。重点核对带时区的值写入无时区字段、缺少时区、只保留日期、秒精度变化和日期顺序歧义。例如 `03/04/2026` 的月日顺序取决于 [`DateStyle`](https://www.postgresql.org/docs/18/datatype-datetime.html)。
2. Docker 试导入通过后，再点「核对时间」查看转换结果。最多核对 24 个值，优先覆盖不同字段和不同提示。界面只补充行号和目标列名，后端从已核对的 INSERT 中提取原始文本，用副本的连接设置和目标精度单独转换。对于带时区的时间戳，还会显示 UTC。
3. 取消「只看转换样例」可翻页查看其余提示。点击数据序号返回单元格。修改值或映射会清除旧样例，重新试导入再确认。源库时区或日期格式设置发生变化时，旧确认不能用于写入。

日期提示不会自动换算数据。相对时间、命名时区和非标准日期可能不会触发提示。夏令时交界处请特别核对[不存在或重复出现的本地时间](https://www.postgresql.org/docs/18/datetime-invalid-input.html)。

### PostgreSQL 导入注意事项

- 整批试导入通过后，展开「副本新增样例」查看转换后的值、生成列和默认值。副本按[创建行版本的事务](https://www.postgresql.org/docs/18/ddl-system-columns.html)筛选本批新增记录，最多展示 5 行、前 8 列。`bytea` 只显示字节数，长值保留前 160 个字符。样例无法读取时单独提示，建议核对虚拟生成列能否正常查询。调整映射、修改数据或确认过期后会清除旧样例与提示。样例不会发给模型。
- 样例顺序与文件行号没有对应关系。正式导入时取号、时间和其他默认值可能变化。原库仍执行核对过的同一条 INSERT。
- 可导入 CSV、TXT、XLSX 和 JSON。JSON 和 SQL 文本请使用 UTF-8。最多 10,000 行、512 列，文件上限 20 MiB，生成的 INSERT 上限 8 MiB。长整数和高精度小数建议在 Excel 中存为文本。
- CSV、TXT 默认按 UTF-8 读取。有字节序标记的 UTF-16LE 和 UTF-16BE 可自动识别，未带标记的 UTF-16、GB18030 和 Big5 请手动选择。表头和前几条完整数据使用同一种分隔符时会自动匹配逗号、制表符、分号或竖线。手动选择优先。建议在预览区核对生僻字、空值和列数。
- 大文件优先使用本机后台线程解析。关闭窗口或切换分隔符、工作表会取消旧任务。Excel 只读取已保存的公式结果，保留零和布尔假值。缺少缓存结果时会标出单元格位置，可切换到其他工作表继续。
- [二进制字段](https://www.postgresql.org/docs/18/datatype-binary.html) `bytea` 支持 `0x00feff` 和 `\x00feff`。空白可以出现在字节之间，例如 `0x00 fe ff`。本地校验发现错误时，点击「定位原值」即可跳到该记录并高亮对应单元格。
- 智能映射会读取 PostgreSQL 的[类型分类](https://www.postgresql.org/docs/18/catalog-pg-type.html)。枚举、数组、位串和范围按文本提示，避免将名称中包含 `int` 的枚举误判为整数。发送给模型的类型提示不包含自定义类型名和枚举值。
- 枚举字段出现非法值时，批准「逐行检查」后打开问题单元格，可搜索并选择上次副本中的合法值。候选值保留原始大小写、空格和顺序。`"NULL"` 与 `""` 都是文本，明确写入空值请选 `NULL`。只有出错字段且该枚举不超过 256 个值时提供候选，其他情况仍可手动修改。应用修正后须重新试导入。候选标签不会发给模型。
- 同一列的多条记录出现完全相同的枚举错误时，选中合法值后可勾选「同时修正」。默认只修正当前单元格。批量操作只包含上次检查中确认为该列转换错误、当前文本仍相同的记录。更换候选值需重新勾选，整组可一次撤销或重做。
- [数组](https://www.postgresql.org/docs/18/arrays.html)支持 PostgreSQL 原生文本和 JSON 数组。源库采用默认的 `array_nulls=on` 时，`[null,"NULL","a,b"]` 中的空值与字符串会分别保留。关闭该设置后，数据库会按文本解释未加引号的 `NULL`。此时预演会提示核对空值。
- 跳过编号列可让数据库自动分配编号。映射到 `GENERATED ALWAYS` 自增列时，预览 SQL 会显示 `OVERRIDING SYSTEM VALUE`。显式编号不会自动推进序列。示例导入编号 11 至 13 后，副本下一个编号仍是 2，连续取号第 10 次会碰到 11。
- 取号预警适用于拥有单列唯一索引、同类型整数列、`CACHE 1` 且不循环的所属序列。按照副本中的边界和步长推算，支持倒序和超出 JavaScript 安全整数范围的编号。若下一次取号就有风险，需先核对。可点击「查看映射」回到对应列。Keybay 不会自动调整源库序列。
- 逐行检查只定位即时约束，按文件顺序保留副本中已经通过的记录。若数据库未指出类型错误的字段，副本会用目标表类型逐项[转换输入值](https://www.postgresql.org/docs/14/functions-json.html)，仅在复现同一错误码时标出字段。每次检查最多追加 32,768 次字段转换，未定位到字段的错误仍会标出数据序号。完整试导入还会检查整批约束。正式导入时，即使事务回滚，[已分配的序列值也不会回退](https://www.postgresql.org/docs/18/functions-sequence.html)。

往下滚动时，标题栏显示文件、目标连接和表名。点击这行信息可返回文件设置。Docker 试导入通过后，标题栏会保留确认倒计时，最后一分钟变色提醒。

## 修复一条 SQL

对照窗口自动定位第一处差异。有多处修改时，可用箭头按钮或 `F7` 和 `Shift + F7` 前后切换。点击「编辑草稿」可直接选中当前修改片段。较长或变动过多的语句会切换为纯文本对照。

在查询标签运行 `SELECT naem FROM products WHERE id = 1;`，从执行摘要或错误详情点击「AI 修复」。

- 可直接查看本地拼写提示或编辑草稿。请求模型前核对脱敏语句、错误类别、选中的表结构和可选拼写候选。注释已去除，数值、字符串、二进制及带引号的名称替换为有序占位符。未加引号的标识符仍可见，敏感查询可只使用本地提示。
- 结构列表支持搜索和翻页。大列表可点「仅看已选」复核当前请求中的表和列数，点「返回列表」保留搜索内容和页码。翻页和筛选不改变已选项，最多附带 12 张表，列数超过 512 的表不在列表中。
- 点击已选表右侧的列数，可搜索并选择要附带的列。点击「按语句勾选」按脱敏 SQL 中出现的同名词和可用拼写候选改选。该匹配不解析字段来源，发送前请展开「查看发送内容」核对。取消附带字段不会删掉 SQL 里的名称，关闭选择窗口不保存未确认的更改。
- 核对左右差异后点击「副本预演」或「Docker 预演」，也可在修复窗口按 `⌘/Ctrl + Enter`。本例修复为 `name`，结果样例应显示「手工笔记本」。模型和本地建议不同时，可切换查看。
- 修复限单条查询或 INSERT、UPDATE、DELETE。写入类模型建议只允许受限的拼写更正。额外语句、改变写入目标、移除 WHERE、改变占位符顺序等建议会被拦截。模型没有执行权限。
- PostgreSQL 写入语句报列不存在（`42703`）时，模型只能更正报错位置的字段。若数据库未返回位置，需能从诊断中确定唯一的一处拼写。相同拼写出现在其他字段、别名或返回值中时，不会一并替换。
- SQLite 可预演原执行选区或整批脚本。PostgreSQL、MySQL 和 MariaDB 可预演一条失败语句，或已明确回滚的 `BEGIN` / `START TRANSACTION` 到 `COMMIT` / `ROLLBACK` 完整事务。后者会在副本中连同前后文一起验证，模型仅接收脱敏后的失败语句。普通多语句批次可能已有部分提交，因此不提供整批修复入口。
- 如果 PostgreSQL 返回[原始语句的错误位置](https://www.postgresql.org/docs/18/protocol-error-fields.html)，编辑器会标出对应字段或字符，并在摘要中显示「定位」。行号和列号按整个编辑器计算。选中部分 SQL 执行时，定位会保留选区。函数内部生成的查询没有对应的编辑器位置。
- PostgreSQL 提供缺失列的位置时，只建议改动该处。单层查询中的 `p.naem` 会按别名核对字段，保留其他表、注释和别名。单表查询列表中的同一个字段重复拼错时，可点击「同时修正」切换为多处修改，再用 `F7` 逐一核对。
- PostgreSQL 单层 `SELECT` 联表查询遇到同名列（`42702`）时，若当前位置和表结构能确认候选，点击「选择来源列」旁的表名或别名即可查看差异。仅修改报错位置，切换候选后须重新预演。大小写不匹配时也会尝试按表结构提示唯一拼写。两项都在本地完成。
- 如果 PostgreSQL 副本发现当前修复草稿还有错误，可展开「副本错误」查看详情，点击「定位草稿」跳转到该处。这里按草稿行列编号。能确定单个字段的拼写或来源时，可点击本地建议修改这一处，支持撤销。修改后需重新预演，不会自动向模型发送错误或执行原库 SQL。事务中其他语句失败只标出语句编号。
- 执行 PostgreSQL 查询时，点击「停止」或在按钮上按 Enter 可请求中断。若停止请求晚于写入，界面会保留数据库返回的成功结果或具体错误。只有显示「回滚成功」才能据此确认事务脚本已回滚。遇到「结果未知」时请先刷新并核对数据，避免重复写入。
- PostgreSQL 依据 SQLSTATE 提示错误类别。按 [PostgreSQL 字符串规则](https://www.postgresql.org/docs/18/sql-syntax-lexical.html) 处理美元引号、跨行转义、嵌套注释和带引号的名称。未绑定的参数、系统目录、序列操作、写入型 CTE 和 `SELECT INTO` 不支持修复预演。
- PostgreSQL 修复报告中的「副本执行计划」可展开各级扫描、连接和写入步骤。只在副本上采集表统计并运行 [EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)，不使用 `EXPLAIN ANALYZE`。执行计划只展示节点类型、表与索引名称、估算数字和筛选标志，省略筛选值与表达式。最多显示 80 个节点，超大计划可能省略。成本包含子步骤，不能直接换算为毫秒。没有 `RETURNING` 的写入语句通常输出 0 行，实际影响行数请看预演摘要。
- [MySQL](https://dev.mysql.com/doc/refman/8.4/en/explain-output.html) 与 [MariaDB](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/analyze-and-explain-statements/explain) 的访问计划来自副本上的 `EXPLAIN`。等整批预演结束后再读取修复语句的计划，避免影响脚本内的 `ROW_COUNT()`。最多显示 80 个访问步骤，含访问方式、表或别名、索引、单次访问预计检查行数和额外处理。额外排序可能完全在内存中完成。没有可识别的计划或规划耗时超过 3 秒时，仍保留原预演结果。
- SQLite 从同一次预演读取[语句运行统计](https://www.sqlite.org/c3ref/c_stmtstatus_counter.html)。统计仅属于修复的那条语句。扫描步数是遍历时向前移动的次数，排序次数代表额外排序操作，临时索引写入行数代表创建自动索引时写入的记录数，虚拟机步数是执行的指令数。查询结果截断时只显示已执行部分。
- PostgreSQL 写入预演中可展开「按表查看写入明细」。统计来自副本的[当前事务](https://www.postgresql.org/docs/18/monitoring-stats.html)，同一行多次修改会分别计数。若直接写入 1 行，外键又级联删除 2 行，明细会列出两张表合计 3 次行变动。脚本以 `ROLLBACK` 结束时显示回滚前的统计。
- 预演通过后，「写回编辑器」只替换失败语句，保留其余内容，支持撤销。实际运行需要另行操作。

### PostgreSQL 写入前后对照

修复 `INSERT`、`UPDATE`、`DELETE` 或包含这些操作的事务时，在「Docker 隔离预演」里勾选「对照写入前后的数据」。每次打开都默认关闭。即使 SQL 没有 `RETURNING` 也能查看样例。对照只用已确认范围内的本机副本，不额外查询原库，不把行值发给 AI。

- 展开「副本数据对照」，用左右按钮或聚焦表格后按 `←` / `→` 切换。样例覆盖整批语句，对比预演开始前和结束时的状态。脚本以 `ROLLBACK` 结束时，右侧显示回滚前的值。
- 副本中两个受限会话借助[事务隔离](https://www.postgresql.org/docs/18/transaction-iso.html)读取同一批数据。只在当前副本内用 [`ctid`](https://www.postgresql.org/docs/18/ddl-system-columns.html) 排除相同的行版本，用完整主键的二进制值配对。没有主键、键值变化、键编码超过 256 字节或只在一侧出现的记录单独展示。「未配对」与字段值为 `NULL` 含义不同。
- 样例按表轮流选取，合计最多 5 组。先看主键和靠前的列，最多检查 32 列，优先展示其中有变化的字段，每组最多 8 列。文本保留前 160 个字符，二进制只显示长度。两边看起来一样时，仍可根据副本内[完整值的摘要](https://www.postgresql.org/docs/14/functions-binarystring.html)标记「内容不同」。摘要不会传给界面或模型。
- 一条记录在事务里先新增后删除，可能只留下写入次数。反复更新同一个主键，只展示开始和结束两侧的可见值。主键被复用时，同键对照不能说明是更新还是删后重建。判断写入范围时也要看按表统计。
- 每侧最多对照 20,000 个行版本。超限、超时或生成列无法读取时，保留原来的写入统计。样例读取使用独立保存点，不改写或重跑用户 SQL，原有延迟约束仍在提交副本事务时检查。

## 使用边界与回归

- 预演显示最多 5 行、8 列样例，展开可核对显示数量和返回数量。较长的文本和列名仅保留前 160 个字符，末尾有省略号。`NULL`、文本 `"NULL"`、空字符串 `""` 分开显示。即使返回零行，也能核对列名。补丁版本、其他连接的更改、时区规则、时间和随机函数都可能影响结果。请核对执行范围与业务含义。
- MySQL 和 MariaDB 的 Docker 预演不支持系统库、视图、跨库外键、带触发器的表、空间或向量字段及部分特殊表选项。外键关系以当前账号可见的元数据为准。不要将副本用作全库备份。
- [MySQL 的触发器元数据](https://dev.mysql.com/doc/refman/8.4/en/information-schema-triggers-table.html)受 `TRIGGER` 权限限制。若无法通过账号的直接授权确认所选表的可见性，Keybay 只允许查询预演，角色或通配授权可能无法识别。[MariaDB 的触发器元数据](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-triggers-table)可隐藏定义但仍列出触发器。
- 三种 Docker 预演的修复脚本上限为 1 MiB，单条草稿上限为 256 KiB，事务正文最多 100 条。文件操作、可执行注释、手工事务控制和部分高开销函数不在预演范围内。
- 常规回归使用临时 SQLite 文件与本机模拟 HTTP 服务。安装 Playwright 与 Chromium 后执行下列命令。可通过 `DB_STUDIO_PLAYWRIGHT_MODULE` 和 `DB_STUDIO_CHROME` 指定现有模块和浏览器路径。
- 真实模型回归需在 Docker Desktop 中启用 [Model Runner](https://docs.docker.com/ai/model-runner/api-reference/)，预先下载模型。示例使用 `docker model pull ai/qwen3:0.6B-Q4_K_M`。测试数据为合成数据，断言映射 ID、修复后的实际查询结果及原库保持不变。

```sh
npm run build:frontend
node scripts/verify-sqlite-tools.mjs ai
KEYBAY_BROWSER=webkit node scripts/verify-sqlite-tools.mjs
KEYBAY_BROWSER=webkit node scripts/verify-workspace.mjs
KEYBAY_DOCKER_MODEL=ai/qwen3:0.6B-Q4_K_M node scripts/verify-sqlite-tools.mjs docker-ai
```

使用 `KEYBAY_BROWSER=webkit` 前请先安装与 Playwright 匹配的 WebKit。SQLite、工作区和 Docker 界面回归默认使用 Chromium。两种浏览器都会核对短脚本的编辑器行内容及保存后的草稿，避免换行显示差异掩盖修复或撤销错误。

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
| `ui` | Chromium、Rust、本机模拟模型接口和真库，覆盖 Excel 映射、逐行检查、取消和重新映射、确认过期、脱敏、修复选区、副本访问计划和撤销 |
| `all` | 依次运行 `native` 与 `ui` |
| `docker-ai` | 本机 Docker Model Runner 真实推理，验证映射、预演、写入与修复后的查询结果 |

如只测试一种引擎，可在命令前加 `KEYBAY_TEST_ENGINES=mysql` 或 `KEYBAY_TEST_ENGINES=mariadb`。

### PostgreSQL 真库回归

测试源库使用随机凭据和本机回环端口。预演副本不映射端口。数据放在容器内存目录。请在本机 Docker Desktop 运行，确认命令行与应用访问同一个 Docker 实例。默认依次测试 `postgres:17` 和 `postgres:18`，可用 `KEYBAY_TEST_PG_VERSIONS` 指定版本。

```sh
npm run build:frontend
sh scripts/verify-postgres-preview.sh all
KEYBAY_TEST_PG_VERSIONS=18 sh scripts/verify-postgres-tls.sh all
KEYBAY_TEST_PG_VERSIONS=18 KEYBAY_PG_MESSAGES=fr_FR sh scripts/verify-postgres-tls.sh ui
KEYBAY_TEST_PG_VERSIONS=18 sh scripts/verify-postgres-tls.sh workload
KEYBAY_TEST_PG_VERSIONS=18 KEYBAY_PG_SOAK_MINUTES=30 sh scripts/verify-postgres-tls.sh endurance
KEYBAY_TEST_PG_VERSIONS=18 KEYBAY_DOCKER_MODEL=ai/qwen3:0.6B-Q4_K_M sh scripts/verify-postgres-preview.sh docker-ai
KEYBAY_TEST_PG_VERSIONS="14 15 16 17 18 19" sh scripts/verify-postgres-preview.sh native
KEYBAY_TEST_PG_VERSIONS=16 KEYBAY_PG_LOCALE=icu sh scripts/verify-postgres-preview.sh native
KEYBAY_TEST_PG_VERSIONS=17 KEYBAY_PG_LOCALE=builtin sh scripts/verify-postgres-preview.sh native
```

| 参数 | 验证范围 |
| --- | --- |
| `native` | Rust 真库预演、外键、生成列、精度、编号、列级权限、锁等待、取消、导入及回滚 |
| `catalog` | 已有的 PostgreSQL 目录、查询、结构编辑和事务回归 |
| `ui` | 浏览器连接 Rust 测试进程与本机模拟模型，检查默认值、标识列、主键和精确数值的元数据，验证字段映射、单元格修订和撤销、问题文件读回、分批与整批恢复、编号、长 SQL 错误定位、执行计划、级联影响和副本写入前后对照 |
| `all` | 依次运行 `native`、`catalog` 和 `ui` |
| `docker-ai` | 连接本机 Model Runner，验证真实模型建议的映射、查询修复和预演 |
| `workload` | 接近 32 MiB 的 20,000 行快照、10,000 行新增、100 条冲突定位和实际写入 |
| `lifetime` | 等待计划和确认实际过期，核对审核期间无表锁，约 10 分钟 |
| `endurance` | 在同一连接反复执行修复、试导入、冲突定位、取消、过期和单次确认。另一连接持续更新两张关联表，验证快照一致性及事务释放 |

TLS 脚本也支持 `workload`、`lifetime` 和 `endurance`，从服务端核对测试连接的加密状态。`endurance` 在并发写入期间也会检查两个连接均使用 TLS。

`verify-postgres-tls.sh` 的 `native` 使用容器临时证书核对主机名、证书信任、拒绝明文回退及加密连接的取消，再执行 PostgreSQL 预演与目录回归。`all` 还会执行 UI 用例。测试私钥仅保留在测试容器内，主机上的两份临时公开 CA 证书在测试结束时删除。

给 TLS 脚本的 `ui` 模式加上 `KEYBAY_PG_MESSAGES=fr_FR`、`de_DE` 或 `zh_CN`，可在容器内切换 PostgreSQL 的报错语言。用例检查 `SHOW lc_messages` 和实际报错文本，验证按 SQLSTATE 和字符位置定位拼写错误时不依赖英文措辞。

可设置 `KEYBAY_PG_CANCEL_CYCLES=150` 让目录回归连续取消 150 次事务脚本，逐次检查回滚结果、数据和会话状态。默认 3 次，最多 500 次。目录回归也会在表锁等待期间模拟迟到的停止请求，核对已提交的写入与唯一键冲突。`ui` 模式从另一条连接观察查询进入等待，再用按钮和键盘分别中断只读查询、自动提交批次和事务脚本，并核对原库数据、服务器超时信息和后续查询。

耗时选项按版本分别计时。`endurance` 默认 12 分钟，`KEYBAY_PG_SOAK_MINUTES` 可设为 1 至 120。`KEYBAY_PG_LOCALE` 默认为 `libc`，`icu` 需要 15 及以上版本，`builtin` 需要 17 及以上版本。设置 `KEYBAY_TEST_PG_LARGE=1` 可在 `ui` 中检查第 10,000 条记录的本地纠错、重新映射、隔离试导入和最终写入。还会验证 512 列宽表的搜索定位、撤销建议、自动编号、生成列和写入结果。浏览器默认 Chromium，指定 `KEYBAY_BROWSER=webkit` 时需安装与 Playwright 匹配的 WebKit。`ui` 默认只在测试页面加快倒计时，设置 `KEYBAY_TEST_REVIEW_TIME=real` 可实际等待复制与写入两个确认窗口，约 20 分钟。

```sh
KEYBAY_TEST_PG_VERSIONS=18 sh scripts/verify-postgres-preview.sh workload
KEYBAY_TEST_PG_VERSIONS=18 KEYBAY_TEST_PG_LARGE=1 sh scripts/verify-postgres-preview.sh ui
KEYBAY_TEST_PG_VERSIONS=18 sh scripts/verify-postgres-preview.sh lifetime
KEYBAY_TEST_PG_VERSIONS=18 KEYBAY_PG_SOAK_MINUTES=60 sh scripts/verify-postgres-preview.sh endurance
KEYBAY_TEST_PG_VERSIONS=18 KEYBAY_BROWSER=webkit KEYBAY_TEST_REVIEW_TIME=real sh scripts/verify-postgres-preview.sh ui
```
