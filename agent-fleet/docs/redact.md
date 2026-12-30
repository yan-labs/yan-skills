# 配置输出脱敏

本地依赖：Python 3；`safe-grep` 还需要 `rg`。不联网、不读凭据、不修改输入文件。

```sh
export PATH="$AGENT_FLEET_DIR/bin:$PATH"
# 外部命令的两个输出通道都进入脱敏器；不要先输出原文。
配置读取命令 2>&1 | redact
safe-grep '目标变量名|目标主机名' /path/to/config-directory
redact --grep '目标变量名' /path/to/config-file
```

Fleet 启动的 Codex 在 Bash、Zsh 命令的输出出口自动调用独立的 `session-redact`，只处理知名凭据格式和明确字段中的字面值。命令的标准输出和错误输出进入同一条过滤管道，过滤完成后才结束工具调用。命令内部的管道、输入、退出码和用户的启动文件照常使用。脱敏在输出进入执行器前完成，因此后续的 Fleet 日志、模型输入和 Codex 会话记录收到的是过滤后的命令输出。每次命令只启动一个短时过滤进程。无换行的长输出按块发送。遇到无法处理的片段时先提示，再排干管道。过滤器提前退出时，命令仍可执行完，调用方会收到失败提示和非零退出码。

`redact` 从 stdin 逐行读取，在 stdout 输出，保留换行、键名和引号，以 `<redacted:类型>` 遮挡值。识别大小写不敏感的 password、passwd、pwd、secret、token、apikey/api_key、access_key、private_key、credential、auth 键的赋值（等号、JSON、常见 YAML 冒号）；短键名 `keys`、`*_keys`、`*_ks`、`ak`、`sk` 以及 privateKey、encodingKey、appKey、serperKey、boChaKey 等键的赋值；连接 URL（用户名可为空）中的密码，保留用户名、主机和端口；普通外层键内嵌的敏感赋值与 URL 查询参数中的敏感值；阿里云 LTAI、腾讯云 AKID、AWS AKIA/ASIA 访问密钥标识（包括紧接 URL 编码分隔符的标识，保留周围结构）；Kubernetes 环境变量中，敏感名称对应的标量值（YAML、kubectl JSON、单行对象和统一差异的增删行，支持缩进的多行值、引号、空行和注释）；Bearer；JWT；PEM 私钥块；Redis 口令：`requirepass`/`masterauth`/`sentinel auth-pass <主节点> <口令>`/`tls-key-file-pass` 的空格分隔写法（含 `CONFIG SET`、`redis-server --requirepass`）、`requirepass`/`REDIS_PASS` 键的等号或冒号写法、ACL 行（`user …` 或 `ACL SETUSER`）里的 `>口令`、`<旧口令` 和 64 位十六进制 `#哈希`、`AUTH [用户] 口令`（行首大写 AUTH，或 redis-cli 提示符后任意大小写，保留用户名）、同一行出现 redis-cli/benchmark/server/sentinel 时的 `-a 口令`、`--pass 口令`；至少 32 字符且混合大小写和数字的疑似随机串。普通路径、纯十六进制摘要、含扩展名的文件名、不含密码的普通 URL 保留。随机串即使出现在普通 URL 中也可能被遮挡。

数据库凭据还覆盖常见驱动 URL、libpq 带引号的口令、`.pgpass` 记录、JDBC 和 SQL Server 分号分隔的口令字段、`DB_PASS`、带引号或 shell 转义的命令行参数和常见脚本字面量。若 YAML 将口令或连接串放进缩进块，按行遮挡该值并保留相邻配置和原行号。JSON 的敏感值可以另起一行。形如 `printf '%s' 'password=…' | base64` 的命令输出会遮挡编码前的字面量。单独打印的 Git 提交号保留。敏感键下的十六进制值仍遮挡。

带行号的配置输出（如 `25:      password: …` 或 `src/config.ts:25:      password: …`）先去掉定位前缀再匹配，输出会还原前缀。JSON 日志里带换行或转义引号的字符串字段按其中的配置格式脱敏。识别 Kubernetes `kind: Secret` 的 JSON 对象、列表条目和 YAML 文档，遮挡 `data`（含 Base64）及 `stringData` 的值，保留键名、元数据和行号。

XML 元素也按名称打码，包括 `password`、`passwd`、`pwd`、`secret`、`token`、`apiKey`、`accessKey`、`privateKey`、`credential` 及 `redis-password` 一类带前缀的写法。大小写不敏感，支持命名空间、带属性的标签、多行内容和 CDATA。保留标签与换行，使用 `&lt;redacted:类型&gt;` 作为 XML 文本。

Gradle 的引号赋值、无括号参数、setter 和跨行三引号凭据沿用同一脱敏器。跨行值保留引号边界和行数。

`safe-grep PATTERN PATH [PATH ...]` 使用 rg 正则，包含隐藏及被 ignore 的文件（跳过 .git 内容），固定零上下文，不接受透传选项，保留文件名和行号；退出码 0=命中、1=无命中、2=错误。先在内存中把匹配文件完整脱敏，再只输出命中行，因此只搜到 PEM 中间行或 Kubernetes 环境变量的值时仍可脱敏。不会输出上下文。rg 原始错误会被抑制，避免错误路径或模式泄露。二进制内容和非 UTF-8 路径不属于支持范围。检查大文件时会占用相应内存。输入可能在搜索和读取间变化，查正在改写的文件时需注意。

统一差异只保留增删的 `value:` 行时，无法判断变量名，默认遮挡该值和后续缩进内容。若同侧同缩进的 `name` 明确为普通变量，保留原值。

匹配依赖字段名、上下文和已知格式。短而无标签的值、纯十六进制裸值、截断的多行内容、未知编码及新凭据格式可能漏过。敏感字段下的普通值、部分长随机文件名和行首的 `AUTH xxx` 文字可能被遮挡。按值找配置时用 `safe-grep`，它在截取匹配行之前先过滤整个文件。命令参数、环境变量本身、显式写入文件的内容，以及通过 MCP 或其他工具直接读取的值各走各自的数据通道。Claude 等其他执行器和 Fleet 外启动的 Codex 可在读取入口调用 `redact`。现有会话及日志需要按独立证据保全流程处理。

本地检查（全部使用运行时拼接的假值，不读取真实配置）：

```sh
python3 test/redact-test.py
```
