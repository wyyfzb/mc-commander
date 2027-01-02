<h1 align="center">MC_Commander</h1>
<p align="center">在浏览器里了解游戏动态，管理玩家和世界，维护 Minecraft Java 版服务器。</p>

<p align="center">
  <img src="https://img.shields.io/github/actions/workflow/status/wyyfzb/mc-commander/ci.yml?branch=main&style=flat-square&label=CI" alt="CI">
  <img src="https://img.shields.io/github/v/release/wyyfzb/mc-commander?style=flat-square&label=version&color=blue" alt="Version">
  <img src="https://img.shields.io/badge/license-AGPL--3.0-green?style=flat-square" alt="License">
</p>

今天谁来过？玩家现在在哪个维度？刚改的规则生效了吗？服务器卡顿时该从哪里查起？MC Commander 把玩家、世界和服务器的运行情况放在同一个自托管面板里。从开服、日常巡服到备份恢复，你可以在电脑或手机上查看情况、处理问题、核对结果。

<p align="center">
  <a href="#快速开始"><b>我要安装 →</b></a>　·　<a href="https://github.com/wyyfzb/mc-commander"><b>我要看代码 →</b></a>
</p>

<p align="center">
  <img src="docs/assets/screenshots/dashboard.png" width="32%" alt="仪表盘">
  <img src="docs/assets/screenshots/players.png" width="32%" alt="玩家管理">
  <img src="docs/assets/screenshots/instances.png" width="32%" alt="服务器列表">
</p>

## 它适合谁 / 不适合谁

MC Commander 是面向服主的自托管 Minecraft Java 版管理面板。日常巡服不必登录游戏，也不强制安装配套插件。

| 判断 | 说明 |
|---|---|
| **适合** | 管理自己的一台或多台服务器，想少敲命令，随时查看游戏动态、处理问题 |
| **适合** | 运行原版（Vanilla），或需要管理 Paper、Purpur 的插件及 Fabric、Forge 的模组 |
| **不适合** | 出售服务器，需要多租户分权或资源配额 |
| **不适合** | 想用面板代替权限组、经济、领地等玩法插件 |

可用功能取决于服务端、游戏版本和连接状态。调时、切换天气和部分玩家读数需要 RCON。Minecraft Java 版 1.21.9 起，支持服务器管理协议（MSMP）的服务端还可推送部分变化。日志可能缺少播报，定期采样也可能错过短暂变化。

## 快速开始

面向 Linux 服务器，Ubuntu / Debian 优先。Node.js 24+ 与 Java 17/21/25 由脚本自动安装，不用先准备。

1. **在 Bash 中运行官方安装脚本**。命令先锁定 GitHub 已公开的版本；下载不完整时不会执行 `sudo`。

<!-- mcs-install:linux -->
```bash
repo=wyyfzb/mc-commander
work=$(mktemp -d) &&
release=$(curl -fsS --connect-timeout 10 --max-time 30 -o /dev/null \
  -w '%{redirect_url}' "https://github.com/$repo/releases/latest") &&
[[ "$release" =~ ^https://github\.com/wyyfzb/mc-commander/releases/tag/v[0-9]+\.[0-9]+\.[0-9]+$ ]] &&
tag=${release##*/} && installer="$work/deploy-mc-commander.sh" &&
status=$(curl -fsS --connect-timeout 10 --max-time 60 -H 'Accept-Encoding: identity' \
  -D "$work/headers" -o "$installer" -w '%{http_code}' \
  "https://raw.githubusercontent.com/$repo/refs/tags/$tag/apps/server/scripts/deploy-mc-commander.sh") &&
bytes=$(awk '/^HTTP\// { n="" } tolower($1)=="content-length:" { n=$2; sub(/\r$/, "", n) } END { print n }' "$work/headers") &&
[[ "$status" == 200 && "$bytes" =~ ^[1-9][0-9]*$ ]] &&
[ "$(wc -c < "$installer")" -eq "$bytes" ] && bash -n "$installer" &&
sudo VERSION="$tag" bash "$installer"
```

2. **等它跑完**：脚本会装系统依赖、下载代码、注册并启动系统服务，最后打印面板地址与一次性 `SETUP_TOKEN`。
3. **打开地址**：浏览器访问面板地址，粘贴一次性 `SETUP_TOKEN`，输入并确认管理员密码。设密成功后令牌作废。

> **云服务器还需在控制台安全组放行 25566/TCP**——脚本只处理系统防火墙，云平台那一层它碰不到。打不开时按[常见问题](#常见问题)第一条排查。

安装需要 `sudo`、支持 systemd 的 Linux、空闲的 25566 端口，以及到 GitHub 和 npm 公共 registry 的网络连接。面板由专用低权限用户 `mc-commander` 在 `/opt/mc-commander` 运行，使用 `systemctl status mc-commander.service` 查看状态。

官方版本号和 SHA-256 摘要取自 GitHub；代码包优先从 Gitee 下载，无法下载或摘要不符时从 GitHub 重取同一版本。指定版本可用 `sudo VERSION=vX.Y.Z bash "$installer"`。

一键脚本只面向 Linux；Windows / macOS 走[手动部署](#手动部署)。

装完下一步：[第一次使用](#第一次使用)——创建服务器、启动，把地址发给玩家。

## 第一次使用

1. **进面板**：浏览器打开部署输出里的地址（形如 `http://<公网 IP>:25566`）。打不开先按[常见问题](#常见问题)第一条排查。
2. **设密**：按提示粘贴部署输出中的 `SETUP_TOKEN`，输入并确认管理员密码。设密成功后令牌立即作废，以后用密码登录；如已开启两步验证，还需验证码或恢复码。
3. **创建服务器**：侧栏「服务器」→ 右上「部署新服务器」，选服务端类型（Vanilla / Paper / Fabric / Forge / Purpur）、MC 版本、服务器名称与内存，最后一步勾选 EULA 同意。
4. **启动**：勾了 EULA，面板会自动启动服务器；没勾就回服务器列表点「启动」，按提示同意后开服。首次启动要生成世界，等卡片显示「已就绪」再连服。
5. **连服**：面板顶栏会显示这台服务器的「地址:端口」，把它发给玩家在游戏里添加即可。端口在 25567–25666 之间由面板按服务器分配，和面板自己的 25566 不是一回事。

> 玩家连不上时，先确认服务器卡片显示「已就绪」，并检查云安全组是否放行了游戏端口（默认从 25567 起）。

> 下载或安装期间可点「取消部署」，面板会中断任务并清理未完成的服务器目录。服务器注册后，由服务器卡片负责启停；是否已就绪也以卡片状态为准。

**改服务器配置**：服务器卡片 → 操作菜单 →「服务器设置」，可改内存、Java 路径、JVM 参数；这些改动都要重启服务器才生效。 指定 Java 路径时，请选择面板能检测到的安装；留空则使用系统默认的 Java。

**先做一次备份**：进侧栏「备份」点「立即备份」，之后改配置、升级版本或动存档前都多一个还原点。备份默认保留最近 10 份、30 天，可在服务端用环境变量调整。

**换个设备继续用**：手机或另一台电脑打开同一个面板地址，用同一管理员密码登录即可。忘了地址就进「设置 → 连接与外观」，最下方「从其他设备访问」会显示当前地址，可一键复制。

**要给自动化工具用**：浏览器日常管理推荐用管理员登录。选择 API Key 直连时，只记住面板地址，刷新后需重新输入 Key。确实要接脚本时，在「设置 → 连接与外观」里生成，明文只显示一次。要接的是**别人写的 AI/脚本**、只想给它读数权限时，用「只读监控凭据」（5 个读数端点白名单 + 1 个身份自省）或服务端的作用域化机器凭据（`system:read` / `instance:read` / `player:read` 三档，可单独吊销）——见 [apps/server/README.md](apps/server/README.md) 的「认证」节。这三类都是长期凭据：**全局 API Key 泄露等同管理员密码泄露**；只读与作用域凭据按最小权限发放、可单独吊销，但仍属敏感凭据。

## 日常操作速查

| 想做什么 | 去哪里 |
|---|---|
| **游戏动态** | 顶栏铃铛 →「游戏动态」：按服务器查看玩家进出、公开聊天等记录 |
| **玩家** | 侧栏「玩家」：查看玩家详情，给物品、传送、封禁、管理白名单和 OP |
| **世界** | 侧栏「世界」：刷新游戏规则核对当前值；修改服务器属性后，按保存结果确认哪些项需重启 |
| **备份** | 侧栏「备份」：立即备份、一键恢复、下载到本机做离机副本 |
| **文件** | 侧栏「文件」：浏览、编辑、上传、下载，编辑器里 Ctrl/⌘+S 保存 |
| **任务** | 侧栏「定时任务」：重启 / 备份 / 执行命令 / 停止 / 启动，cron 可视化编辑 |
| **通知** | 顶栏铃铛 →「异常」：查看备份失败、资源告警等问题 |

更细的操作步骤与逐页截图见[用户指南](docs/user-guide.md)。

## 界面一览

| 世界页：查看维度概览、修改服务器属性和游戏规则 | 文件页：浏览、上传、下载，内置编辑器改配置 |
|---|---|
| ![世界](docs/assets/screenshots/world.png) | ![文件](docs/assets/screenshots/files.png) |

| 备份页：存档点列表、一键恢复、自动备份现状，卸载后的归档快照也在这里 | 任务页：五类任务用 cron 可视化编辑器编排 |
|---|---|
| ![备份](docs/assets/screenshots/backup.png) | ![任务](docs/assets/screenshots/tasks.png) |

| 插件页：启停与上传，Modrinth 市场一键安装 | Webhook 页：飞书 / 钉钉 / 企微 / Server酱 / PushPlus |
|---|---|
| ![插件](docs/assets/screenshots/plugins.png) | ![Webhook](docs/assets/screenshots/webhooks.png) |

| 审计页：审计日志与命令历史双 Tab，可导出 Excel | 设置页：连接与外观、登录与密码、通知、数据与卸载、关于 |
|---|---|
| ![审计日志](docs/assets/screenshots/audit.png) | ![设置](docs/assets/screenshots/settings.png) |

截图为示例环境（虚构数据），实际面板显示你的服务器真实状态。

## 升级 / 卸载 / 忘记密码

**升级**：进入「设置 → 关于」检查并安装更新，或重新下载并运行[官方安装脚本](#快速开始)。脚本先验包、安装候选依赖并验证 SQLite，然后才重启面板。`.env`、存档、数据库和备份不替换，面板重启不主动停止 Minecraft 实例。

**升级前**：面板自身数据每天自动快照到 `var/backups/panel/`；需要新的服务器还原点时，在侧栏「备份」点「立即备份」。

**升级后**：「设置 → 关于」可查看本次结果；验收通过后，同源页面会自动加载新界面。只查到镜像时，面板不会把镜像版本当作最新版。

**升级失败**：候选校验失败不会切换在线程序；切换后验收失败会尝试恢复原代码、依赖锁和依赖，并验证旧版健康及首页入口。若恢复未完成，先用 `journalctl -u mc-commander-update.service -n 80` 查看日志，再执行 `sudo /usr/local/lib/mc-commander/panel-update.sh --recover`。不要手工覆盖安装目录；代码回退不回退数据库或存档。

**更新组件**：已有 systemd 安装可用 `sudo VERSION="$tag" bash "$installer" --bootstrap-update` 配置或刷新 root 更新组件，不替换在线面板。`$tag` 必须是支持事务更新的官方已发布版本。

**本地归档**：先从受信渠道独立核对归档的 SHA-256。已有安装用 `sudo /usr/local/lib/mc-commander/panel-update.sh --apply-archive <归档绝对路径> <SHA-256> vX.Y.Z`；首次安装用 `sudo VERSION="$tag" bash "$installer" --install-archive <归档绝对路径> <SHA-256> vX.Y.Z`，其中 `$tag` 指定提供 root 更新组件的官方版本，`vX.Y.Z` 是归档本身的版本。

**卸载**：`sudo bash "$installer" --uninstall` 移除面板但保留 `var/` 下的数据；连数据一起删用 `--uninstall --purge`（需二次确认）。没有脚本时先按快速开始下载。

卸载不会移除 25566 的防火墙放行规则（可能被其它服务共用），如不再需要请自行清理。

**忘记密码**：密码只存哈希、无法反解。清空管理员账号与会话后重启，面板即回到首访设密流程：

```bash
sudo systemctl stop mc-commander
sudo sqlite3 /opt/mc-commander/var/data/mc_commander.db "DELETE FROM admin_account; DELETE FROM admin_sessions;"
sudo systemctl start mc-commander
```

> 路径按默认安装目录 `/opt/mc-commander` 给出，装到别处请换成实际路径。只删这两张表，服务器、备份、定时任务与审计记录都不受影响；会话必须一并清空——直接改库不经过改密接口，留着旧令牌仍能登录。机器上没有 `sqlite3` 时，用任意 SQLite 客户端执行同样两条语句即可。

## 常见问题

**面板地址打不开**
按顺序查三处：① 云服务器控制台 → 安全组，放行 `25566/TCP`；② 系统防火墙，`sudo ufw status` 看是否放行，没有就 `sudo ufw allow 25566/tcp`；③ 服务是否在跑，`systemctl status mc-commander`，日志用 `journalctl -u mc-commander -n 50`。

**服务器一直起不来**
先看服务器卡片与仪表盘上的崩溃提示、日志尾部；再确认 Java 版本（MC 26.x 需要 Java 25，旧版本用 17/21）、内存是否给够、端口是否被别的程序占用。

**面板提示需要开启 RCON**
`enable-rcon` 与 `rcon.password` 属安全敏感项，面板属性页只读。到服务器上编辑该服务器的 `server.properties`，写入 `enable-rcon=true` 和自定义的 `rcon.password`，然后重启服务器。

**备份失败**
先看通知与备份列表里的失败原因；再查磁盘剩余空间、Linux 是否装了 `rsync`、备份目录与服务器目录是否在同一个文件系统上。

**数据不是实时刷新**
面板启动 Minecraft Java 版 1.21.9 及以上的服务器前，会核对 MSMP 配置，缺失或失效时自动补齐并写入 `server.properties`。面板没有关闭入口；若手动关闭，下次由面板启动时会重新启用。版本较旧或推送未连通时，面板每 30 秒尝试刷新服务器状态。可到「帮助 → 排障」检查 RCON 配置和 MSMP 连接。

**面板数据丢了 / 换机器**
面板自身每天快照到 `var/backups/panel/`：停服务 → 把目标快照复制为 `var/data/mc_commander.db`、同名 `.env` 副本复制回 `apps/server/.env` → 删掉 `-wal` / `-shm` 残留 → 启动。快照含 `.env` 伴生副本（认证凭据），请按敏感数据处置；服务器世界数据用服务器备份恢复，两者相互独立。

## 进阶部署

### 加密访问（HTTPS）

面板在**同一个端口**上同时接受 HTTP 与 HTTPS，装好即可用，不需要额外端口、域名或反向代理。
证书由面板首次启动时自签（本地 CA，有效期 100 年），服务器换 IP 会自动重签而 CA 不变。

**在每台设备上导入一次根证书**，之后该设备访问面板就是全绿的 https（含手机装到主屏）：

1. 用 HTTP 打开面板并登录 → 「设置 → 登录与密码 → 传输加密」
2. 点「下载根证书」，按页面给出的分平台步骤安装
3. 回到该页点「检测」，确认显示已信任，再点「切换到 https」

浏览器不允许网页自行安装根证书，这一步必须由人操作一次。**根证书首次下载走 HTTP，可能与页面显示的 SHA-256 指纹核对**——指纹不一致就不要安装。

没导入根证书的设备继续走 HTTP，功能不受影响（面板从不把 HTTP 强制跳到 HTTPS：未受信时跳过去只会得到整页红色的证书警告）。

浏览器只在安全上下文（HTTPS 或 localhost）开放部分能力。用内网 / 公网 IP 走 HTTP 打开时实测：

| 能力 | HTTP 下 | 影响 |
| --- | --- | --- |
| 复制按钮 | 可用（降级 `execCommand`） | 无 |
| 装到手机主屏（PWA） | **不可用**（非安全上下文下浏览器不暴露 `navigator.serviceWorker`） | 手机端只能当普通网页用 |
| 登录密码与数据 | **明文过网** | 同网段可被嗅探 |

### 前置反向代理

已有域名与证书时，也可以照旧在前面终止 TLS。**`/ws` 必须单独声明 upgrade 头**，否则实时通道握手失败。

```nginx
server {
    listen 443 ssl;
    server_name mc.example.com;
    # ssl_certificate / ssl_certificate_key 指向你的证书
    location /ws {
        proxy_pass http://127.0.0.1:25566;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
    location / {
        proxy_pass http://127.0.0.1:25566;
        proxy_set_header Host $host;
    }
}
```

Caddy 两行就够：`mc.example.com { reverse_proxy 127.0.0.1:25566 }`（自动申请证书，WebSocket 开箱可用）。反代后按层数调 `TRUST_PROXY`。

### 手动部署

```bash
git clone https://github.com/wyyfzb/mc-commander.git && cd mc-commander
npm ci --ignore-scripts
node -e "new (require('better-sqlite3'))(':memory:').close()"   # 验原生模块可加载
npm run build -w apps/schemas && npm run build -w apps/web
mkdir -p apps/server/public && cp -r apps/web/dist/. apps/server/public/
cd apps/server && cp .env.example .env
# HOST 默认 127.0.0.1：远程浏览器打不开，必须在 .env 里改成 HOST=0.0.0.0
npm start
```

`API_KEY_HASH` 留空即可：首次启动会自己签发一把并写回 `.env`，明文只在启动横幅显示一次。云服务器同样要在控制台安全组放行 25566/TCP。

### Windows / macOS

Windows 与 macOS 为实验性支持，需自行构建，没有服务托管。Windows 可在支持 systemd 的 WSL2 里按「快速开始」安装，也可安装 Node.js 24+ 和 PowerShell 7，下载并解压仓库源码，在**仓库根目录**打开 PowerShell 7，运行以下命令：

<!-- mcs-install:windows -->
```powershell
npm ci --ignore-scripts &&
node -e "new (require('better-sqlite3'))(':memory:').close()" &&
npm run build -w apps/schemas &&
npm run build -w apps/web &&
New-Item -ItemType Directory -Force apps/server/public -ErrorAction Stop | Out-Null &&
Copy-Item apps/web/dist/* apps/server/public/ -Recurse -Force -ErrorAction Stop &&
npm start -w apps/server
```

启动后在本机打开 `http://localhost:25566`。默认配置只监听本机，首次启动会在 `apps/server/` 下生成 `.env`。需要自定义配置时，请在首次启动前将 `apps/server/.env.example` 复制为 `apps/server/.env` 并按说明编辑，勿覆盖已有配置。

macOS 按「手动部署」操作。系统自带的 rsync 是 openrsync，硬链接去重未验证；`brew install rsync` 后用 `RSYNC_BIN` 指向 GNU rsync 可恢复增量快照。

### 环境变量

完整清单见 [`apps/server/.env.example`](apps/server/.env.example)。最常用的 5 个（默认值）：`HOST`=`127.0.0.1`（公网部署必须改 `0.0.0.0`）· `PORT`=`25566` · `SERVERS_DIR`=`./var/servers` · `DATA_DIR`=`./var/data` · `BACKUPS_DIR`=`./var/backups`（后三者相对路径锚定服务端安装目录）。

---

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | React 19 + TypeScript strict + Vite + Tailwind v4 + shadcn/ui |
| 状态 | TanStack Query + zustand |
| 服务端 | Node.js 24+ · Express · ws |
| 数据 | SQLite（better-sqlite3）+ zod 契约包 |
| 测试 | Vitest + Testing Library · Playwright e2e |
| 工程 | npm workspaces · Biome（格式化）· oxlint（lint） |

### 项目结构

```
mc-commander/
├── apps/web/       # 前端：React 19 + Vite
├── apps/server/    # 服务端：Express + ws + SQLite，同源托管前端产物
├── apps/schemas/   # 共享契约包（zod）：src/ + tests/；dist/ 是构建产物、不入库
├── docs/           # 用户指南、架构文档、截图
└── tools/          # 维护者工具：gates/ · e2e/ · ci/ · dev/ · ops/ · deploy/
```

### 从源码构建与测试

```bash
npm ci --ignore-scripts         # 仓库根一次装齐三个包；跳过无需编译的 install 脚本
npm run build -w apps/schemas  # 服务端消费契约包产物，先构建
npm test -w apps/server        # 服务端用例
npm run dev -w apps/web        # 前端开发服务器（5173，代理到 25566）
npm run test -w apps/web       # 前端单测
npm run test:e2e                         # 用 mock 后端和 Vite dev 跑 Playwright E2E
bash tools/ci/local-check.sh             # 一键本地检查（格式 + lint + 类型 + 全量测试）
```

- 本地检查脚本支持 `--skip-frontend` 与 `--skip-schemas`，只改一个包时能省掉无关步骤；它覆盖格式、lint、类型、单测与依赖审计，e2e、构建、体积与覆盖率仍在 CI 跑。
- CI 与本机检查脚本从仓库根执行 `node tools/ci/audit-production.mjs`（可追加 `<cwd>` 指定审计目录）。退出码 `0` 表示通过，`1` 表示发现 high 或 critical，`2` 表示无法判定；后两者都阻断检查。

测试与文档中一律使用虚构数据（`1.2.3.4`、TEST-NET 网段、Steve/Alex），禁止出现真实服务器 IP、API Key 与玩家数据。

架构与设计决策见 [docs/architecture.md](docs/architecture.md)，API 与事件清单见 [apps/server/README.md](apps/server/README.md)。

## License

[AGPL-3.0](LICENSE)（GNU Affero General Public License v3.0）。修改版通过网络提供服务时，同样需要以 AGPL-3.0 开源你的修改。
