# MC_Commander Server

MC Commander 是面向服主的自托管 Minecraft Java 版管理面板。本服务与 Minecraft 服务端部署在同一台机器上，托管 Web 前端，通过 REST API 和 WebSocket 提供游戏动态、玩家与世界管理及服务器运维功能。

**版本**: 0.21.0 <!-- x-release-please-version -->

日常管理不要求服主登录游戏或安装配套插件。可用能力取决于服务端、游戏版本与连接状态：

- Minecraft Java 版 1.21.9 起，支持服务器管理协议（MSMP）的服务端可提供结构化查询和部分变更通知。
- RCON 用于执行命令、获取游戏回执和采样玩家状态。向进程标准输入投递命令不能确认游戏是否执行；需要核实时应重新查询当前值。
- 日志可能缺少播报，定期采样可能错过短暂变化，存档也可能落后于游戏。WebSocket 只能转发面板获取的数据。

## 功能特性

- **多实例管理** — 启动/停止/重启 MC 服务器
- **一键部署** — 支持 Vanilla/Paper/Fabric/Forge/Purpur，自动下载+Java 检测+首次启动配置
- **RCON 命令** — 基于 rcon-client，串行队列、持久连接、超时处理，命令失败短语解析（防前端假成功）
- **WebSocket 实时推送** — 连接鉴权、心跳保活、广播背压保护；重连时可用 `lastEventId` 请求重放已落库的通知事件
- **玩家管理** — OP/踢出/封禁/白名单 + 批量命令；**临时封禁自实现**（temp_bans 表 + 到期自动解封，不依赖插件）
- **封禁记录** — 合并临时封禁（temp_bans）与原版永久封禁（banned-players.json / banned-ips.json），去重展示
- **玩家洞察** — 物品栏/末影箱（NBT 解析）、成就/死亡/入睡事件、会话时间线、level.dat 读取（难度/出生点/天气，兼容 26.x 新旧格式）
- **日志系统** — 日志缓存、实时流推送、按级别过滤
- **server.properties 管理** — 读取配置、修改可编辑属性；支持热改的属性保存后尝试应用，需重启项以保存结果为准
- **世界信息** — 世界配置、维度概览
- **备份系统** — **目录快照 + 增量传输**（Linux rsync `--link-dest` 硬链接快照：未变化文件零拷贝、变化文件整文件复制新 inode，region 文件天然适配；Windows rsync 优先、未安装时自动降级系统自带 robocopy `/MIR` 全量镜像）、**实例级备份**（世界+配置+插件全量，自动排除日志/加载器依赖/jar/pid，兼容 26.x 新布局与旧版 Bukkit 维度目录）、在线备份原子序列（save-off→save-all flush→save-on，RCON 不可用时运行中显式拒绝）、**恢复异步化**（202 立即返回 + restore 三事件 + 自动回滚 + level.dat 完整性校验 + jar 自动还原 + 恢复前快照预检，恢复为目录复制而非移动——mv 会污染硬链接快照链）、**自动清理**（数量/天数双上限，rm -rf 任意快照安全——硬链接引用计数自动回收）、磁盘预检、快照完整性校验、卡死记录自动恢复、SQLite 持久化；**失败全程可见**（backupFailed/restoreFailed 携带中文原因，定时备份跳过发 backupSkipped 事件）
- **定时任务** — Cron 表达式（croner），支持重启/备份/命令/停止/启动
- **文件管理** — 文件浏览、在线编辑、路径遍历防护；**二进制检测拒绝**、UTF-8/GBK 编码识别与按原编码写回、BOM 保留、GBK 不可表示字符拒绝
- **列表文件同步** — 保存 banned-players/banned-ips/whitelist/ops.json 后自动对比差异并同步 MC 内存（pardon/ban/whitelist/deop/op 命令）
- **性能监控** — CPU/内存/TPS 采集，WebSocket 推送
- **实例持久化** — SQLite 存储实例元数据，支持从 JSON 自动迁移

## 快速开始

### 一键部署（推荐）

安装命令与两种部署方式的完整说明见根 README 的「快速开始」与「进阶部署」——命令只在那里维护一份，
避免两处漂移。

脚本会自动安装 Java 17/21/25 / Node.js 24+、下载代码、生成 API Key 与一次性 SETUP_TOKEN、注册 systemd 服务并启动（代码包下载带 sha256 强校验，且每处下载都有停滞中止与断点续传）。

### 手动部署

```bash
# 安装依赖
npm install

# 配置环境变量
cp .env.example .env
# HOST 默认 127.0.0.1（仅本机）：要从别的机器访问面板，必须改成 HOST=0.0.0.0
# API_KEY_HASH 留空即可：首次启动由服务端签发 32 字节 CSPRNG Key，
# 摘要自动写回 .env，明文在启动横幅里显示一次（想自己指定请见 .env.example 的生成命令）

# 构建 Web 前端并放进 public/（面板界面必需：public/index.html 不存在时
# 静态层整体不挂载，浏览器访问只有 404 JSON；目录可用 PUBLIC_DIR 覆盖）
(cd ../web && npm install && npm run build)
mkdir -p public
cp -r ../web/dist/. public/

# 启动服务
npm start
```

服务端默认运行在 `http://localhost:25566`

## 升级

### 一键部署：重跑脚本原地升级

在「设置 → 关于」更新，或执行根 README「快速开始」中的官方安装命令。两条路径共用面板更新事务：候选用归档锁执行 `npm ci --omit=dev --ignore-scripts`，在独立目录验证 SQLite 和前端入口，确认面板停止后才切换。`.env`、`var/data/`、`var/servers/`、`var/backups/` 均保留，不主动停止 Minecraft 实例。候选或回退只有在版本、首页和实际 JavaScript 入口通过验收后才报告成功。

> SETUP_TOKEN 仅首次设密使用（一次性，设密成功即作废，升级流程无需配置）。如需重新开启设密保护，手动向 `.env` 添加 `SETUP_TOKEN` 行后重启服务。

### 卸载

一键部署在系统上留下 4 处痕迹：安装目录（默认 `/opt/mc-commander`）、专用用户
`mc-commander`、`/etc/systemd/system/mc-commander.service` 与该服务的开机自启。
用 `--uninstall` 一次清干净：

```bash
sudo bash /tmp/deploy-mc-commander.sh --uninstall
```

默认**保留数据**（`var/servers/` 世界存档、`var/data/`、`var/backups/`），只移除面板本身并打印数据位置；
要连数据一起删用 `--uninstall --purge`（需交互确认，`--yes` 可跳过）。
端口 `25566` 的防火墙放行不会自动移除（可能被其它服务共用）。

### 中断恢复与指定版本

未提交的切换阻止面板启动。用 root helper 的 `--recover` 完成恢复，不直接覆盖在线文件。指定发行版、本地归档和更新组件 bootstrap 的命令见[根 README 的升级说明](../../README.md#升级--卸载--忘记密码)。恢复只处理代码、依赖锁和依赖，不改变 `.env`、数据库、存档或备份。

### sha256 校验文件使用顺序

代码包下载后强制 sha256 校验，与预期值不一致立即中止并删除临时文件：

1. **默认 Release 产物**：脚本按同一 Release 的 `SHA256SUMS.txt` 取预期值比对，无需额外配置。
   该摘要在发布时即被 GitHub Immutable Releases 锁定（发布后资产不可增删改、tag 不可删移），
   故摘要与代码包不可能被单方面替换
2. **自定义 `PACKAGE_URL`**：必须同时用 `SHA256SUMS_URL` 指定对应摘要文件地址，
   脚本从中按代码包文件名取出预期值（不提供则中止，绝不跳过校验）

## 环境变量

参见根目录 README。新增只读机器凭据相关的两个变量（`.env.example` 有同款注释）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `READONLY_API_KEY_HASH` | 空 | 只读凭据的 SHA-256 摘要。**留空 = 该通道不存在**（fail-closed）。生成入口：设置页「登录与密码 → 只读监控凭据」，或管理员调 `POST /api/v1/rotate-readonly-key`；**不要手写本行** |
| `READONLY_API_KEY_ENABLED` | `true` | 只读通道开关（`true`/`false`/`1`/`0`）。关闭后该凭据一律 403、轮换端点同样 403 且不写 `.env`；哈希保留，设回 `true` 即恢复。与 `API_KEY_ENABLED` 相互独立 |

## 日志

服务端日志经 `utils/logger.js` 统一收口，四级级别过滤：

| 级别 | 流向 | 说明 |
|------|------|------|
| `debug` | stdout | 开发排障细节 |
| `info` | stdout | 常规运行信息 |
| `warn` | stderr | 可恢复告警 |
| `error` | stderr + `var/data/logs/error.log` | 错误（独立分流落盘） |

- **级别控制**：`.env` 设置 `LOG_LEVEL`（`debug` / `info` / `warn` / `error`，默认 `info`），低于设定级别的日志不输出。
- **error 分流与轮转**：error 级别独立写入 `var/data/logs/error.log`；单文件 20MB，满后整体后移轮转为 `error.log.1` ~ `error.log.5`（最旧删除，磁盘占用上限约 100MB）。
- **启动横幅白名单**：版本/端口/目录等启动信息与 exit 前引导告警走 stderr 白名单，不受 `LOG_LEVEL` 过滤，任何级别下均可见。
- **每行格式**：`[ISO-8601 时间戳] [LEVEL] 消息`，占位符与多参数行为与 `console.*` 一致。

### systemd / journalctl 场景

服务由 systemd 托管时，stdout/stderr 自动进入 journal：

```bash
# 全部日志（stdout + stderr 合流，含启动横幅）
journalctl -u mc-commander -f

# 仅看告警与错误（warn/error 走 stderr，按优先级过滤）
journalctl -u mc-commander -p warning -f

# 本次启动的日志
journalctl -u mc-commander -b --no-pager
```

提示：error 除 journal 外仍落盘 `var/data/logs/error.log`（即 `DATA_DIR/logs/error.log`），便于 journal 轮转后回溯历史错误；`LOG_LEVEL` 默认 `info` 已含全部常规运行信息，无需另行配置日志文件。

## 忘记管理员密码

密码只以哈希落库、无法反解，也没有环境变量式重置开关（避免把重置能力留在 `.env` 里
长期暴露）。恢复方式是把管理员账号与会话清空，让面板回到首访设密流程：

```bash
# 1) 停止服务（systemd: systemctl stop mc-commander；否则先 Ctrl-C）

# 2) 清空管理员账号与会话（库文件默认 var/data/mc_commander.db，DATA_DIR 可改目录）
sqlite3 var/data/mc_commander.db "DELETE FROM admin_account; DELETE FROM admin_sessions;"

# 3) 重启服务，访问面板按首访向导重设密码
```

- 只删这两张表：实例、备份、定时任务、审计记录都不受影响。
- **会话必须一并清空**：直接改库不经过改密接口，已有令牌不会自动失效；留着等于旧令牌
  仍能登录。
- 配置了 `SETUP_TOKEN` 的部署（公网建议配置），重设密码时须先输入该令牌（`Authorization:
  SetupToken <token>`）。**未配置 = 不校验**，仅适用于本机/可信网络首发场景。
- 若机器上没有 `sqlite3`，用任意 SQLite 客户端打开同一文件执行同样两条语句即可。

## API 文档

### 认证

HTTP 提供两条通道，**管理员会话（Bearer）是面板的安全主线**：

```http
# 通道一：API Key（脚本 / 外部集成）
X-API-Key: your-api-key

# 通道二：管理员会话令牌（面板登录后自动携带；不再把明文 Key 存进浏览器）
Authorization: Bearer <session-token>
```

- **API Key**：按 `API_KEY_HASH` 校验（见上文部署口径），`POST /api/v1/rotate-key` 可轮换。
  设 `API_KEY_ENABLED=false` 可整体关闭该通道（HTTP 与 WebSocket 一律 403 并提示改用会话
  登录，`rotate-key` 同样 403 且**不写 `.env`**；`.env` 中的哈希保留不动，设回 `true` 即恢复。
  取值 `true`/`false`/`1`/`0`，大小写与首尾空格不敏感，其它取值启动即报错）。
  该开关只关这把 `.env` 全权 Key；只读通道与台账凭据由各自开关/启停控制。
  该 Key 是**单例全局凭据：无 scope、无过期、权限等同于管理员，且无条件绕过两步验证**
  （`middleware/auth.js` 的 API Key 分支直接放行，不要求 `totpCode`——刻意保住无人值守的
  自动化）。**泄露等同管理员密码泄露**，处置只有立即轮换（旧 Key 立刻失效）或
  `API_KEY_ENABLED=false` 关闭通道；完全不需要自动化凭据的部署应当直接关闭。
- **部署能力探测**：`GET /api/v1/auth/capabilities` 返回 `{ apiKeyEnabled }`（认证域内，
  未认证 401）。面板据此隐藏 `rotate-key` 入口；该开关是部署配置，未认证可达的
  `/auth/status` 不回传任何配置面。设置页以**面板地址**为键探测：地址停止输入后落定
  （约 300ms 防抖）才发请求，且表单未指明地址时（空串 = 同源默认值）**不发**——空地址探测会把
  同源 origin 误当成会话签发面板。响应不可判读、请求失败或 40103 一律按「未知」处理：入口保持
  可见（只有服务端明确返回 `apiKeyEnabled: false` 才隐藏），且探测**不改变本机登录态**。
- **管理员会话**：`POST /api/v1/auth/setup` 首次设置管理员密码，`POST /api/v1/auth/login`
  换取令牌，`PUT /api/v1/auth/password` 改密；令牌仅以 SHA-256 落库，滑动有效期默认 7 天
  （`ADMIN_SESSION_TTL_HOURS`），自创建起 30 天强制重登（`ADMIN_SESSION_ABSOLUTE_TTL_DAYS`）。
- **只读机器凭据**（`READONLY_API_KEY_HASH`，监控/仪表盘用）：同样走 `X-API-Key` 头，但角色为
  `readonly`，**只**能访问 5 个只读监控端点——`GET /api/v1/overview`、`/system-stats`、
  `/instances`、`/instances/:id`、`/instances/:id/players`；其余端点（含全部写操作与文件 /
  日志 / 配置 / 世界 / 玩家存档 / 备份 / 命令史 / 审计 / 会话 / 任务 / Webhook）一律
  403 `AUTH_INSUFFICIENT_ROLE`(40305)。WebSocket **可握手**，但事件按白名单投递：只收读数类
  （`statusSnapshot`/`statusEvent`/`performanceUpdate`/`weatherUpdate`/`playerStatsUpdate`/玩家进出死亡复活与睡眠/
  `achievement`；崩溃与熔断随 `statusEvent` 放行；TPS 随 `performanceUpdate` 推送，
  `systemStatsUpdate` 由服务端每 15 秒推送），日志与命令原文、玩家聊天、备份/恢复、任务、Webhook、部署/升级一律不下发
  （过滤覆盖实例广播、全局与跨订阅投递、连接/订阅直发补发、断线补齐重放四条路径）。`GET /instances` 与
  `GET /instances/:id` 对只读**按角色裁剪**：响应不含 `jvmArgs`/`startCommand`
  （运维常把 JMX/DB 口令写进 JVM 参数）、`javaPath`、`seed`，监控所需字段照常返回；
  管理员响应不裁剪。

  面板内置生成入口：**设置 → 登录与密码 → 只读监控凭据**（显示「尚未创建 / 已配置 /
  通道已关闭」三态，一键生成或轮换，明文一次性展示且服务端只存摘要）。命令行等价操作：

  ```bash
  # 生成 / 轮换（用管理员会话或全局 API Key 调用；明文只在响应里出现一次）
  curl -X POST http://127.0.0.1:25566/api/v1/rotate-readonly-key \
       -H "X-API-Key: <管理员 Key>"
  # → {"status":"ok", ..., "data":{"apiKey":"mcro-<32 字节随机 hex，8 位一组共 8 组>"}}

  # 只读调用
  curl http://127.0.0.1:25566/api/v1/overview -H "X-API-Key: mcro-..."
  ```

  轮换后旧只读 Key 立即失效；只读凭据调用轮换端点会 403（不能自我提权）。服务端把新摘要写进
  `.env` 的 `READONLY_API_KEY_HASH` 行（明文不落盘），其余键不动。**未配置 `READONLY_API_KEY_HASH`
  时该通道不存在**（携带任意值都按无效凭据 401）；`READONLY_API_KEY_ENABLED=false` 时请求侧
  403 `READONLY_API_KEY_DISABLED`(40304)、轮换端点同样 403 且不写 `.env`（哈希保留，设回 `true`
  即恢复）。该开关与 `API_KEY_ENABLED` 相互独立——只关全权 Key 的部署仍可单独保留只读监控凭据。
  **彻底关闭**：删除 `.env` 的 `READONLY_API_KEY_HASH` 行并重启。**需要敏感读时请改用
  管理员凭据**——白名单是刻意收窄的，只读凭据仍含实例地址与玩家名单，按「内部监控账号」
  而非「公开只读」对待。
- 两条通道都不可用时返回 401，错误信息同时提示两种凭据形态。

#### 作用域化机器凭据（给用户自己的 AI / 脚本）

`.env` 那两把是部署方自填的固定通道（一把一角色、改值即覆写）。要让外部脚本以**最小权限**
接入，用台账凭据：每把有名字、作用域、启停位、吊销位，明文前缀 `mcs-`，只存 SHA-256 摘要，
**明文只在创建那一次响应里出现**。

| 方法 | 端点 | 说明 |
|---|---|---|
| GET | `/api/v1/machine-credentials` | 列出凭据（不含明文与摘要） |
| POST | `/api/v1/machine-credentials` | 新建（明文仅此一次返回） |
| PUT | `/api/v1/machine-credentials/:id/enabled` | 启停（可逆，保留摘要） |
| DELETE | `/api/v1/machine-credentials/:id` | 吊销（不可逆，保留台账行用于追溯） |
| GET | `/api/v1/machine-credentials/self` | **免作用域**身份自省：只回显调用方自己的名字与作用域，不读任何服务端资源 |

- **一期只发放只读三档**：`system:read`、`instance:read`、`player:read`。作用域是并列关系而非
  包含（持 `instance:read` 打不开玩家端点），且方法参与判定（`GET` 的作用域不能用于同路径 `POST`）。
  `GRANTABLE_SCOPES` 与 `SCOPES` 刻意分开——将来加写作用域时必须显式决定是否可发放。
- **默认拒绝**：不在 `SCOPE_ENDPOINTS` 内的端点没有任何作用域可满足，一律 403。新增路由无需登记
  即自动对机器凭据关闭，漏登记只会更严、不会更松。
- **不能自我提权**：凭据管理端点本身不在 `SCOPE_ENDPOINTS` 内，持全部只读作用域也调不动它们。
- **不能握手 WebSocket**：WS 只按 `role` 两档过滤、没有作用域维度，放行会绕过逐档隔离。
- **数量与命名**：单部署上限 50 把（软上限：并发创建可能略超），**未吊销项内**名字唯一
  （名字是辨认「吊销哪一把」的唯一线索；吊销后可重建同名）。
  轮换＝新建 + 吊销旧的，审计里留下两条可追溯记录。

### 两步验证（TOTP）

可在设置中为管理员账号挂靠基于时间的一次性口令（RFC 6238：SHA-1 / 6 位 / 30 秒，
兼容 Google Authenticator、Authy、1Password 等）。挂靠与登录链路：

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/auth/totp/status` | 状态：`{ enabled, confirmedAt, recoveryCodesRemaining }`（永不返回密钥与恢复码） |
| `POST` | `/api/v1/auth/totp/enroll` | 生成候选密钥与二维码（`secret` / `otpauthUrl` / `qrDataUrl`）；此时**尚未启用** |
| `POST` | `/api/v1/auth/totp/confirm` | 提交一次动态口令完成挂靠，返回 10 个一次性恢复码（**仅此一次**） |
| `POST` | `/api/v1/auth/totp/disable` | 关闭两步验证：须同时提交当前密码与第二因子（动态口令或一枚未用恢复码） |

- 启用后 `POST /api/v1/auth/login` 必须在 `password` 之外携带 `totpCode`（6 位动态口令或
  一枚恢复码）：未带时返回 `40105`（客户端据此显示输入框），校验失败返回 `40106` 并计入
  登录失败封禁（与密码失败共用计数）；任一步失败都不签发会话。
- 动态口令接受 ±1 个步长（±30s）的时钟漂移，且**同一个码不会被接受两次**（已接受的
  步长会被记录，任何不大于它的码一律拒绝）。
- 恢复码只以 SHA-256 摘要落库、用后即废，登录与关闭两步验证时均可使用；用尽或需要重新
  签发时，先关闭再重新挂靠即可。
- **挂靠成功（confirm）与关闭（disable）都会立即吊销其它会话**，只保留发起本次操作的会话：
  两步验证只拦新的登录，不吊销变更前创建的会话会让被窃会话绕过新因子。失败路径
  （动态口令错 / 密码错）不吊销任何会话。
- 密钥（`totp_secret`）与密码哈希同库明文存储：能读到库文件的攻击者本就能改管理员密码，
  本仓不为它单独引入加密密钥管理（取舍说明见 `routes/auth.js` 头部注释）。

WebSocket 经 Subprotocol 鉴权，与 HTTP 同源：`mc-commander-apikey.<key>`（API Key）
或 `mc-commander-session.<token>`（会话令牌）；代理会剥离 `Sec-WebSocket-Protocol` 的
环境走首帧 `{"type":"auth","apiKey"|"sessionToken"}` 通道（两者语义一致）。
只读凭据可握手，但只收读数类事件（白名单见上「只读机器凭据」段）。

### 基础路径

所有 API 端点以 `/api/v1/` 为前缀。

### 响应格式

```json
// 成功
{ "status": "ok", "code": 0, "message": "Success", "data": {...}, "timestamp": "..." }

// 错误
{ "status": "error", "code": 50000, "message": "...", "details": null, "timestamp": "..." }
```

### 实例管理

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/overview` | 面板概览（含系统总内存） |
| `GET` | `/api/v1/instances` | 实例列表 |
| `GET` | `/api/v1/instances/:id` | 实例详情 |
| `POST` | `/api/v1/instances/:id/start` | 启动实例 |
| `POST` | `/api/v1/instances/:id/stop` | 停止实例 |
| `POST` | `/api/v1/instances/:id/restart` | 重启实例 |
| `POST` | `/api/v1/instances/:id/command` | 发送命令 |
| `GET` | `/api/v1/instances/:id/logs` | 获取日志 |
| `GET` | `/api/v1/instances/:id/properties` | 获取 server.properties |
| `PUT` | `/api/v1/instances/:id/properties` | 更新 server.properties |
| `GET` | `/api/v1/instances/:id/world` | 世界信息 |

### 服务端部署

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/versions?type=` | 获取版本列表（type: vanilla/paper/fabric/forge/purpur） |
| `POST` | `/api/v1/instances/deploy` | 下载、配置并注册实例；显式同意 EULA 时自动启动 |

**部署请求体**:
```json
{
  "type": "paper",
  "mcVersion": "1.21.4",
  "instanceName": "My Server",
  "maxMemory": "4G",
  "loaderVersion": "0.16.10"
}
```

**部署进度事件**（WebSocket `deployProgress` 事件）:
```json
{
  "stage": "download",
  "percent": 0.65,
  "transferred": 2048000,
  "total": 3150000
}
```

stage 取值：`download` / `download_complete` / `prepare_java` / `forge_install` / `starting` / `complete` / `error` / `cancelled`。
请求体可传 `"eula": true`，同意 EULA 并请求自动启动。回执 `started: true` 表示进程已创建，游戏是否就绪请看实例的 `startupState`。

### 玩家管理

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/instances/:id/players` | 玩家列表（在线会话读数、离线快照、统计和封禁状态，不查全员物品栏） |
| `GET` | `/api/v1/instances/:id/players/:name/details` | 读取指定玩家详情及物品栏；`?fields=respawn` 只取传送所需的身份与出生点信息 |
| `GET` | `/api/v1/instances/:id/players/bans` | 封禁记录（临时封禁 + 原版永久封禁合并去重） |
| `POST` | `/api/v1/instances/:id/players/:name/op` | OP 玩家 |
| `DELETE` | `/api/v1/instances/:id/players/:name/op` | 取消 OP |
| `POST` | `/api/v1/instances/:id/players/:name/kick` | 踢出玩家 |
| `POST` | `/api/v1/instances/:id/players/:name/ban` | 封禁玩家（body: reason/duration/ip，duration 支持 1h/12h/1d/7d/30d 临时封禁） |
| `POST` | `/api/v1/instances/:id/players/:name/pardon` | 解封玩家 |
| `POST` | `/api/v1/instances/:id/players/bans/:target/pardon` | 通用解封（body: targetType=player/ip） |
| `POST` | `/api/v1/instances/:id/players/:name/whitelist/add` | 添加白名单 |
| `DELETE` | `/api/v1/instances/:id/players/:name/whitelist` | 移除白名单 |

### 备份管理

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/instances/:id/backups` | 备份列表（camelCase 契约：instanceId/worldName/createdAt） |
| `POST` | `/api/v1/instances/:id/backups` | 创建备份（异步执行，目录快照 + rsync/robocopy 增量；完成/失败经 WS 事件推送） |
| `POST` | `/api/v1/backups/:id/restore` | 恢复备份（**202 立即返回**，后台执行；互斥状态机：恢复中拒绝创建/删除/再次恢复）。**body: `{ confirmName }`** ——确认目标＝该备份所属实例名（实例无名称时退为备份名/id），不符回 400/40017 |
| `DELETE` | `/api/v1/backups/:id` | 删除备份（异步，恢复中/备份中拒绝） |
| `GET` | `/api/v1/backups/archived` | 归档快照清点：磁盘上有、备份表里没有索引的实例级快照目录（卸载实例后按设计保留的那部分；只回目录名与计数，不下发磁盘路径） |
| `POST` | `/api/v1/instances/:id/backups/attach` | 把归档快照挂载到实例。**body: `{ archiveId }`**：只登记索引，不复制、不移动磁盘内容；幂等（已索引/无法识别的份数计 skipped；`file_path` 唯一索引兜底并发重复登记，索引不可读回 503/50303） |

> 备份 = `var/backups/<instanceId>/<名称>-<时间戳>/` 目录快照：Linux 用 `rsync -a --link-dest=<上一快照>` 硬链接增量（需安装 rsync，`apt-get install -y rsync`；实例目录与备份目录须同文件系统），Windows 优先 MSYS2 rsync、未安装时自动降级 robocopy `/MIR` 全量镜像。`size` 为快照逻辑大小（恢复所需容量）。

> 归档快照（`var/backups/<原实例 id>/…`）：卸载实例会删掉备份表记录、保留快照目录。挂载把这些快照登记到目标实例的备份表（**跨实例**：快照仍住在原归档目录里，`source_archive_id` 标记该行；恢复/下载走常规路径，恢复与删除的归属校验对这类行放宽为「在 `backupsDir` 内且一级目录 = 声明的归档 id」）。挂载后该快照不再被孤儿清扫删除，但作为目标实例的普通备份条目**计入其备份配额**，超出保留策略（默认 10 份/30 天，按 `created_at` 最旧优先）时会被自动清理；删除条目会连带删除磁盘上的原归档快照。软链/联结点目录的清点与挂载两侧一致地按「不存在」处理。

**面板自身数据**（`var/data/mc_commander.db`）每日自动快照至 `var/backups/panel/`，保留策略与实例备份一致。
每个快照带一份同名 `.env` 伴生副本（含 `API_KEY_HASH` / `SETUP_TOKEN` 等认证凭据；`.env` 不存在时跳过），
恢复点是 db + `.env` 一对。备份产物可经 API 下载，请按敏感数据处置。

面板库快照还原步骤：

1. 停止面板进程（运行中覆盖会导致 WAL 半写，还原后数据损坏）
2. 留存现场：把 `var/data/mc_commander.db` 及 `-wal` / `-shm` 残留移出 `var/data/`，现有 `.env` 一并备份（勿覆盖旧快照目录）
3. 将 `var/backups/panel/` 中目标快照复制为 `var/data/mc_commander.db`，同名 `.env` 副本复制回 `apps/server/.env`
4. 确认 `var/data/` 下无 `-wal` / `-shm` 残留（有则删除——旧 WAL 与还原库不匹配）
5. 启动面板，验证登录与实例列表完整性
6. 确认无误后清理第 2 步留存的现场文件

> 快照还原的是**面板配置**；实例世界数据请用实例备份还原，两者相互独立。

### 定时任务

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/tasks` | 所有定时任务 |
| `GET` | `/api/v1/instances/:id/tasks` | 实例的任务列表 |
| `POST` | `/api/v1/instances/:id/tasks` | 创建任务 |
| `PUT` | `/api/v1/tasks/:id` | 更新任务 |
| `DELETE` | `/api/v1/tasks/:id` | 删除任务 |
| `POST` | `/api/v1/tasks/:id/run` | 立即执行 |

### 文件管理

| 方法 | 端点 | 说明 |
|------|------|------|
| `GET` | `/api/v1/instances/:id/files` | 列出文件/目录 |
| `GET` | `/api/v1/instances/:id/files/content` | 读取文件内容 |
| `PUT` | `/api/v1/instances/:id/files/content` | 写入文件内容 |
| `DELETE` | `/api/v1/instances/:id/files` | 删除文件/目录 |

### WebSocket

**连接**: `ws://host:25566/ws`，通过 Subprotocol 鉴权：`mc-commander-apikey.YOUR_API_KEY`
（只读凭据 `mcro-…` 同样可连，但按事件白名单投递：只收状态/性能/天气/玩家在线类事件）

**订阅**（可携带 `lastEventId` 断线补齐，服务端重放其后遗漏的通知事件）:
```json
{"type": "subscribe", "instanceId": "your-instance-id"}
{"type": "subscribe", "instanceId": "your-instance-id", "lastEventId": 42}
```

**事件**（共 32 种）:

> 通知类事件（玩家/备份/任务）在广播前**落库**（`notification_events` 表）并携带自增 `id` 字段；客户端记录最后收到的 `id`，重连时通过 `lastEventId` 补齐断线期间事件。高频事件（log/status 快照/performance/weather）不落库。

| 事件 | 说明 | 触发条件 |
|------|------|----------|
| `log` | 服务器日志 | stdout/stderr 输出 |
| `statusSnapshot` / `statusEvent` | 当前快照 / 状态跃迁 | 订阅与状态变化；断线补发的历史事件带 `replayed: true` |
| `performanceUpdate` | 性能数据、世界时钟 | CPU、内存、TPS 与独立读取的昼夜时刻和世界天数 |
| `weatherUpdate` | 主世界天气 | 设置回执、约每 10 秒一次的 RCON 条件采样或新存档校正 |
| `gameruleChanged` | 游戏规则变化 | MSMP 推送原始 `key` 与布尔或整数 `value`，订阅该实例的管理员可见 |
| `playerStatsUpdate` | 在线会话读数 | 约每 5 秒串行采样血量、护甲、坐标、入睡、维度和游戏模式；以 `sessionId` 与 `statsVersion` 判定归属及先后 |
| `playerJoin` | 玩家加入 | 玩家登录 |
| `playerLeave` | 玩家离开 | 玩家退出（含被动离开/被踢） |
| `playerDeath` | 玩家死亡 | 公告带 `name` 和可用的死因；在线核验或存档补录仅带 `name`、`source`（`sample` 或 `save`）和 `count` |
| `playerRespawn` | 玩家重生 | 日志确认，或死亡公告后采到恢复的生命值 |
| `playerSleep` | 玩家入睡/起床 | RCON 状态变化 |
| `playerChat` | 玩家聊天 | 聊天消息 |
| `achievement` | 获得成就/完成挑战 | 检测日志 |
| `backupStart` | 备份开始 | 手动/定时备份 |
| `backupComplete` | 备份完成 | 备份成功（content 含名称+大小） |
| `backupFailed` | 备份失败 | 备份错误（content 含原因；setup/execution/save-on/scheduled 四来源统一结构） |
| `backupSkipped` | 定时备份跳过 | 触发时上一备份/恢复仍在进行（互斥命中） |
| `restoreStart` | 恢复开始 | 恢复异步化：后台执行开始 |
| `restoreComplete` | 恢复完成 | 恢复成功（提示启动服务器生效） |
| `restoreFailed` | 恢复失败 | 恢复失败（含原因；自动回滚已执行） |
| `taskExecute` | 定时任务执行 | Cron 触发（**不落库**：前端零消费，避免挤占断线补齐配额） |
| `taskFailed` | 定时任务失败 | 任务执行失败（command 异步失败/同步 throw/未知类型；**落库**：与 backupFailed 同语义，断线补齐可见） |
| `deployProgress` | 部署进度 | 阶段变化立即广播；同一阶段的重复进度按 15 秒节流 |
| `error` | 错误事件 | 异常情况 |

## 项目结构

```
apps/server/
├── src/                  # 交付源码
│   ├── index.js              # 入口 (Express + WebSocketServer)
│   ├── config.js             # 配置加载 (.env)
│   ├── websocket.js          # WebSocket 事件广播（通知落库/断线补齐/心跳/背压保护）
│   ├── routes/               # API 路由（统一挂 /api/v1）
│   │   ├── index.js          # v1 路由装配
│   │   ├── status.js         # 实例状态/属性/世界/日志
│   │   ├── server-jar.js     # MC 服务端部署（各加载器上游直取 + 下载域白名单）
│   │   ├── players.js        # 玩家管理 + 封禁（临时封禁自实现 + 封禁记录合并）
│   │   ├── plugins.js        # 插件管理 + Modrinth 市场（搜索/版本/一键安装/更新检测）
│   │   ├── backups.js        # 备份管理
│   │   ├── tasks.js          # 定时任务
│   │   ├── files.js          # 文件管理（二进制/编码防护 + 列表文件同步）
│   │   ├── webhooks.js       # Webhook CRUD + 事件类型
│   │   ├── audit.js          # 审计日志查询
│   │   ├── auth.js           # 管理员 setup/login/改密/会话状态（安全主线）
│   │   ├── keys.js           # API Key 轮换
│   │   └── upgrade.js        # 实例版本升级
│   ├── services/             # 业务逻辑
│   │   ├── mc_server.js      # MC 实例管理 + RCON（rcon-client，从 SQLite 加载）
│   │   ├── mc-server/        # 启动生命周期 / 输出解析 / 日志尾随 / 状态采集 / 世界数据
│   │   ├── backup.service.js # 备份操作（目录快照 + rsync/robocopy 增量）
│   │   ├── panel-backup.service.js # 面板自身数据备份（SQLite 在线快照）
│   │   ├── plugin.service.js # 插件扫描 / 启停 / 市场安装
│   │   ├── market.service.js # Modrinth 市场客户端
│   │   ├── instance-properties.service.js # server.properties 读写
│   │   ├── upgrade.service.js # 实例版本升级
│   │   ├── webhook.service.js # Webhook 投递（重试 + 投递日志）
│   │   └── task_scheduler.js # Cron 调度（croner）+ 临时封禁到期自动解封
│   ├── middleware/           # 中间件
│   │   ├── auth.js           # 双通道认证（API Key / Bearer 会话）+ WS 子协议
│   │   ├── validate.js       # zod 请求校验（@mc-commander/schemas）
│   │   ├── static_serve.js   # 前端 dist 同源托管（含 SPA 深链接兜底）
│   │   ├── cors.js           # CORS
│   │   ├── error_handler.js  # 错误处理 + 404
│   │   └── rate_limit.js     # 频率限制
│   ├── db/                   # 数据库
│   │   ├── database.js       # SQLite 初始化（含 notification_events 通知事件表）
│   │   ├── index.js          # 模型统一导出
│   │   ├── instance.model.js # 实例模型（CRUD + JSON 迁移）
│   │   ├── admin.model.js    # 管理员账号 + 会话模型（安全主线）
│   │   ├── backup.model.js   # 备份模型
│   │   ├── scheduled_task.model.js # 任务模型
│   │   ├── task_run_history.model.js # 任务执行历史（append-only）
│   │   ├── ban.model.js      # 临时封禁模型（temp_bans 表）
│   │   ├── audit.model.js    # 审计日志 + 命令历史模型（含保留清理）
│   │   └── webhook.model.js  # Webhook 模型（CRUD + 投递日志）
│   └── utils/                # 工具（全仓公共单一实现，勿另起副本）
│       ├── response.js       # 统一响应格式 + 错误码
│       ├── db-time.js        # SQLite 时间归一化（naive UTC 串 ↔ ISO / epoch）
│       ├── java-detector.js  # Java 版本检测（版本矩阵 + 回退）
│       ├── player-utils.js   # 玩家工具（离线 UUID 的唯一实现）
│       ├── password.js       # 管理员密码哈希 / 定时安全比较
│       ├── setup-token.js    # 首启一次性授权令牌（SETUP_TOKEN）
│       ├── url-guard.js      # URL SSRF 防护
│       ├── fs-utils.js       # 原子写文件（tmp + rename）
│       ├── jar-download-guard.js # JAR 下载完整性校验
│       ├── command-mask.js   # 命令历史敏感参数脱敏
│       ├── ban-reconcile.js  # 实例启动前 tempban 对账（banned-players.json ↔ DB）
│       ├── audit.js          # 审计写入入口（AuditActions 词表）
│       ├── pagination.js     # 分页参数解析（前端路由统一口径）
│       ├── asyncHandler.js   # async 路由包装（统一错误捕获）
│       ├── logger.js         # console 封装 + 文件日志 + 轮转
│       └── version.js        # 版本号单一来源（package.json）
├── tests/                # 用例（vitest；含 helpers/ 与 fixtures/）
├── scripts/              # 一键部署脚本（用户经 raw/镜像 curl 获取；**不进发布包**，见下）
├── var/                  # 运行期数据（servers/ 实例 · data/ 库与日志 · backups/ 快照）
├── public/               # 前端产物（release 打包注入，同源托管）
├── start.sh / start.bat  # 一键启动（.env 引导 + node src/index.js）
├── vitest.config.js      # 测试环境与覆盖率口径
└── .env.example          # 配置模板（.env 由其复制而来）
```

## 测试

```bash
npm test        # vitest 全量用例
npm run lint    # oxlint
```

## 开发

```bash
npm run dev     # --watch 热重载
npm test        # vitest
```

## License

AGPL-3.0-or-later（见仓库根 [LICENSE](../LICENSE)）
