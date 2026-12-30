# 配置输出脱敏

本地依赖：Python 3；`safe-grep` 还需要 `rg`。不联网、不读凭据、不修改输入文件。

```sh
export PATH="$AGENT_FLEET_DIR/bin:$PATH"
# 外部命令的两个输出通道都进入脱敏器；不要先输出原文。
配置读取命令 2>&1 | redact
safe-grep '目标变量名|目标主机名' /path/to/config-directory
redact --grep '目标变量名' /path/to/config-file
```

PATH 设置只影响当前终端；本任务不写白名单外的 `~/.local/bin` 或 shell 启动文件。派单模板也带了同一设置方法。

`redact` 从 stdin 逐行读取，在 stdout 输出，保留换行、键名和引号，以 `<redacted:类型>` 遮挡值。识别大小写不敏感的 password、passwd、pwd、secret、token、apikey/api_key、access_key、private_key、credential、auth 键的赋值（等号、JSON、常见 YAML 冒号）；短键名 `keys`、`*_keys`、`*_ks`、`ak`、`sk` 以及 privateKey、encodingKey、appKey、serperKey、boChaKey 等键的赋值；连接 URL（用户名可为空）中的密码，保留用户名、主机和端口；普通外层键内嵌的敏感赋值与 URL 查询参数中的敏感值；阿里云 LTAI、腾讯云 AKID、AWS AKIA/ASIA 访问密钥标识（包括紧接 URL 编码分隔符的标识，保留周围结构）；Kubernetes 环境变量中，敏感名称对应的标量值（YAML、kubectl JSON、单行对象和统一差异的增删行，支持缩进的多行值、引号、空行和注释）；Bearer；JWT；PEM 私钥块；Redis 口令：`requirepass`/`masterauth`/`sentinel auth-pass <主节点> <口令>`/`tls-key-file-pass` 的空格分隔写法（含 `CONFIG SET`、`redis-server --requirepass`）、`requirepass`/`REDIS_PASS` 键的等号或冒号写法、ACL 行（`user …` 或 `ACL SETUSER`）里的 `>口令`、`<旧口令` 和 64 位十六进制 `#哈希`、`AUTH [用户] 口令`（行首大写 AUTH，或 redis-cli 提示符后任意大小写，保留用户名）、同一行出现 redis-cli/benchmark/server/sentinel 时的 `-a 口令`、`--pass 口令`；至少 32 字符且混合大小写和数字的疑似随机串。普通路径、纯十六进制摘要、含扩展名的文件名、不含密码的普通 URL 保留。随机串即使出现在普通 URL 中也可能被遮挡。

数据库凭据还覆盖常见驱动 URL、libpq 带引号的口令、`.pgpass` 记录、JDBC 和 SQL Server 分号分隔的口令字段、`DB_PASS`、带引号或 shell 转义的命令行参数和常见脚本字面量。若 YAML 将口令或连接串放进缩进块，按行遮挡该值并保留相邻配置和原行号。JSON 的敏感值可以另起一行。形如 `printf '%s' 'password=…' | base64` 的命令输出会遮挡编码前的字面量。单独打印的 Git 提交号保留。敏感键下的十六进制值仍遮挡。

带行号的配置输出（如 `25:      password: …` 或 `src/config.ts:25:      password: …`）先去掉定位前缀再匹配，输出会还原前缀。JSON 日志里带换行或转义引号的字符串字段按其中的配置格式脱敏。识别 Kubernetes `kind: Secret` 的 JSON 对象、列表条目和 YAML 文档，遮挡 `data`（含 Base64）及 `stringData` 的值，保留键名、元数据和行号。

XML 元素也按名称打码，包括 `password`、`passwd`、`pwd`、`secret`、`token`、`apiKey`、`accessKey`、`privateKey`、`credential` 及 `redis-password` 一类带前缀的写法。大小写不敏感，支持命名空间、带属性的标签、多行内容和 CDATA。保留标签与换行，使用 `&lt;redacted:类型&gt;` 作为 XML 文本。

Gradle 的引号赋值、无括号参数、setter 和跨行三引号凭据沿用同一脱敏器。跨行匹配识别语句起始处的字段，并保留引号边界和行数。

`safe-grep PATTERN PATH [PATH ...]` 使用 rg 正则，包含隐藏及被 ignore 的文件（跳过 .git 内容），固定零上下文，不接受透传选项，保留文件名和行号；退出码 0=命中、1=无命中、2=错误。先在内存中把匹配文件完整脱敏，再只输出命中行，因此只搜到 PEM 中间行或 Kubernetes 环境变量的值时仍可脱敏。不会输出上下文。rg 原始错误会被抑制，避免错误路径或模式泄露。二进制内容和非 UTF-8 路径不属于支持范围。检查大文件时会占用相应内存。输入可能在搜索和读取间变化，查正在改写的文件时需注意。

统一差异只保留增删的 `value:` 行时，无法判断变量名，默认遮挡该值和后续缩进内容。若同侧同缩进的 `name` 明确为普通变量，保留原值。

限制：这只是模式识别，降低概率，不保证。未知键下的短秘密、全小写或纯数字长秘密、缺少键名的纯十六进制秘密、已编码或拆成任意表达式的秘密、加密或多层转义序列化字段、新令牌格式、单独截出的 PEM 正文、缺少 name 的普通 YAML 片段或单独截出的多行值正文等可能漏检；敏感键下的普通值和长随机文件名可能误遮；行首单独的 `AUTH xxx` 一类文字（如 "AUTH required"）也会被当成 Redis 命令遮挡。普通读取应在源头直接管道给 `redact`。工具不能拦截执行者绕开它直接读配置，环境变量、命令行参数和工具调用本身也不在过滤范围内。不要把真实凭据写进命令参数。读到未遮挡凭据立即停止该读取，只在报告「偏差」记录位置和类别。

本地检查（全部使用运行时拼接的假值，不读取真实配置）：

```sh
python3 test/redact-test.py
```
