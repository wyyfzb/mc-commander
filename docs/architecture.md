# 架构说明

MC_Commander 由两部分组成：**服务端**（Node.js，部署在 Minecraft 服务器所在机器）与
**Web 前端**（SPA，由服务端同源托管）。服主在浏览器中完成全部管理操作，
无需在 Minecraft 服务端安装任何插件。

两端的接口契约由共享包 `apps/schemas/`（zod）单一维护：前端经 vite alias 直读其 `src`，
服务端经 workspace 链接消费其构建产物 `dist`——`dist` 是构建产物、不入库，改 `src` 后重建即可。

```
┌─────────────┐  HTTPS/WSS   ┌──────────────────────┐   RCON / HTTP   ┌──────────────┐
│   浏览器     │ ───────────▶ │  apps/server  │ ──────────────▶ │ Minecraft 服务端│
│  (PWA 可装)  │ ◀─────────── │  Express + WebSocket  │ ◀────────────── │ (vanilla/纸鸢等) │
└─────────────┘   事件广播     └──────────────────────┘                 └──────────────┘
                                    │ 文件系统
                                    ▼
                        var/servers/<服务器>/  data/  backups/
```

## 服务端（apps/server/）

- **入口**：`src/index.js`（Express + ws），同源托管 `public/` 下的前端产物
- **传输层**：同一端口上按连接首字节分流明文与 TLS（`services/tls/`），证书由面板
  自签（本地 CA，100 年，`var/data/tls/`）；HTTP 通道始终保留且从不重定向，
  未导入根证书的设备照常可用（公网 CA 的验证方式都要占 80/443 或域名，续期失败
  直接让面板打不开，本地面板走不到那条路）
- **认证**：双通道 —— 管理员会话（`Authorization: Bearer`，面板默认路径）与全局 API Key
  （`X-API-Key` 头，脚本/集成），+ 双级速率限制（认证前按 IP、认证后按 API Key；
  无 Key 的会话请求回退 IP 计数；登录失败另由 credential lockout 锁定）
- **机器凭据**：全局 API Key（admin 等价：无 scope、无过期、绕过两步验证，不做端点白名单）／
  只读凭据（5 个读数端点 + 1 个身份自省，其余 403，WS 只投递读数事件）／作用域凭据（台账化、
  只读三档、可单独吊销）。后两种按作用域判定默认拒绝：不在白名单内的端点一律 403，新增端点
  自动关闭（唯一声明源是 `utils/scopes.js` 的 `SCOPE_ENDPOINTS`，只读白名单由它推导）
- **服务器管理**：`services/mc_server.js` —— 子进程生命周期（spawn/崩溃检测/自动重启）、
  RCON 双向通道（命令下发 + 响应读取）、日志/性能指标采集、旧版与 26.x 新版
  目录结构兼容（如 `world_gen_settings.dat` 拆分）
- **部署**：`routes/server-jar.js` —— 获取版本、下载 JAR、安装 Forge 并写初始配置；
  注册实例后，仅在用户同意 EULA 时通过 `MCServerInstance.start()` 启动并生成世界
- **备份**：`services/backup.service.js` —— 目录快照 + 硬链接增量
  （rsync `--link-dest`，Windows 降级 robocopy）
- **定时任务**：`services/task_scheduler.js`（croner）—— 5 类任务 + 临时封禁到期轮询
- **数据**：better-sqlite3（服务器/备份/计划任务/封禁记录），schema 迁移见 `db/database.js`
- **实时**：`websocket.js` —— 事件广播（目录与分类见契约包 `WS_EVENT_TYPES` / `WS_EVENT_KINDS`）、
  断线补齐、心跳保活、背压保护

## Web 前端（apps/web/）

- **技术栈**：React 19 + TypeScript strict + Vite + Tailwind v4（`--mcs-*` 设计 token 体系）+
  shadcn-ui + TanStack Query（服务端状态）+ zustand（客户端状态）
- **结构**：feature-based —— `src/features/<域>/`（players/instances/world/files/tasks/
  settings/dashboard/onboarding/plugins/webhooks/audit/auth），跨域复用下沉
  `src/lib/`、`src/components/mcs/`
- **通信**：REST（`src/api/`）+ WebSocket 优先、HTTP 轮询保底降级
- **测试**：vitest + @testing-library + msw（单测）；Playwright e2e（`tools/e2e/`，mock 后端 + dev server 双 webServer 自启）

## 实时事件：状态与事件的分类口径

WebSocket 事件分两类，**新加事件必须在 `@mc-commander/schemas` 的 `WS_EVENT_KINDS` 里落一格**
（自愈路径在同包的 `WS_STATE_RECOVERY`，完整性由该包测试守住）：

- **状态（`state`）**：此刻的值（进度、运行态、读数）。晚订阅者**必须能直接读到**，
  否则界面上是「这一块根本不存在」，而不是「少了一条通知」。
- **事件（`event`）**：发生过的瞬间事实（玩家进出、备份完成）。可丢、可重放，
  丢一条只是少一条记录。

状态的三种自愈路径（判据：晚订阅者在有限时间内拿到当前值）：

| 路径 | 做法 | 例 |
| --- | --- | --- |
| `snapshot` | 服务端保留当前值，订阅/登记时补发 | 运行态、性能与世界时间、天气、玩家读数、部署/升级进度、世界格式升级 |
| `poll` | 前端按 REST 轮询权威状态 | 备份/还原进度 |
| `cadence` | 通道本身按固定周期重发 | 主机读数（15s） |

实例详情提供完整基线。`statusSnapshot` 仅更新运行态、名单等随帧字段，不替换天气和时钟。
详情请求期间收到的推送按字段合入该次响应；下一次完整读取仍能校正未收到后续推送的读数。

三条配套约定：

1. **不要用补发「事件」去恢复「状态」**。补一条 `started` 会同时篡改事实（把开始时间说成现在）
   并给客户端一个只能由边沿创建的载体（界面上那一行的挂载点）。
2. **状态快照里的字段要能区分「空闲」与「未知」**：对象＝在途、`null`＝确认空闲（客户端清残留）、
   **字段缺席＝未知**（保持现状）。少了后两者的区分，「服务端没告诉我」会被读成「没有升级」，
   把正在跑的进度条抹掉。字段还要**按角色裁剪**——快照是只读连接也能收的。
3. **触发点按作用域选**：**服务器作用域**的状态在该服务器被订阅时补发（客户端看的是这个服务器）；
   **全局**状态（例如部署进度——部署向导不依赖服务器订阅）在**登记（鉴权）时**补发。
   选错触发点会让补偿在错误的时刻到达：全局状态挂在订阅上，不看服务器的页面就永远收不到。

事件的落库面是 `NOTIFICATION_EVENT_TYPES`（断线补齐用），只收 `event` 类；服务端与前端都从契约包取，
不各存一份。

## 版本兼容策略

Minecraft 新旧版本在目录结构（数据包拆分）、NBT 字段、命令行为上差异较大。
服务端在读档类逻辑（世界种子、统计数据、玩家数据）集中处理版本分支；
排查 MC 命令类问题时应优先怀疑版本差异，且不假设服务端装有 EssentialsX 等插件。
