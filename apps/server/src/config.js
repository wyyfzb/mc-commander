import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 包根＝最近一个含 package.json 的祖先目录：源码在包根还是 src/ 都成立 */
function findPackageRoot(from) {
  let dir = from;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return from;
    dir = parent;
  }
}

const PACKAGE_ROOT = findPackageRoot(__dirname);
dotenv.config({ path: path.join(PACKAGE_ROOT, '.env') });

export const OFFICIAL_UPDATE_REPO = 'wyyfzb/mc-commander';

// 数值环境变量统一收口：parseInt(process.env.X || '默认') 模式兜不住「设置了
// 非法值」——env 非空即真，parseInt 的 NaN（及前缀截断 "8O"→8 / "3000ms"→3000）
// 静默进入运行时（如 BACKUP_IN_PROGRESS_TIMEOUT_MS=abc 会使卡死备份记录的重置
// 比较永假，DELETE 实例互斥防线永久 409）。统一严格整数校验：未设置或空串走
// 默认（保持 || 短路既有语义），合法整数（含正负号、首尾空白）放行，其余在
// 启动时 fail-fast 一次列出全部非法项——非法配置属部署错误，显式暴露优于静默
// 回退（回退默认会让用户设置失效且难以察觉），且与 port NaN listen 抛错的既有
// fail-fast 行为一致化
const invalidNumberEnv = [];
const invalidBooleanEnv = [];

function intFromEnv(envNames, fallback) {
  const names = Array.isArray(envNames) ? envNames : [envNames];
  for (const name of names) {
    const raw = process.env[name];
    // 未设置/空串 → 下一个候选（与 a || b || 默认 的短路语义一致）
    if (raw === undefined || raw === '') continue;
    if (!/^[+-]?\d+$/.test(raw.trim())) {
      invalidNumberEnv.push({ name, raw });
      return parseInt(fallback, 10); // 占位值：收集完成后统一 fail-fast
    }
    return parseInt(raw.trim(), 10);
  }
  return parseInt(fallback, 10);
}

/**
 * 布尔开关统一收口：只认 true/false/1/0（trim + 大小写不敏感）。
 *
 * 安全档位开关不能用「不是 false 就算 true」的写法：操作者写 FALSE / False /
 * 带首尾空格时以为已关闭、实际仍开着，且不报错（fail-open 方向）。未设置或
 * 留空走默认；**识别不了的取值一律 fail-fast**——静默取默认在两个方向上都是
 * 坑（以为关了其实开着 / 以为开了其实关了）。
 */
function boolFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  invalidBooleanEnv.push({ name, raw });
  return fallback; // 占位值：收集完成后统一 fail-fast
}

const config = {
  // .env 文件路径（dotenv 加载源）：面板备份把它作快照伴生文件收进灾备
  // （API_KEY_HASH/SETUP_TOKEN 只存于 .env，丢 .env = 管理员无法重新接入）
  envFilePath: path.join(PACKAGE_ROOT, '.env'),
  // 安装根目录：面板内「彻底删除」要调用随载荷落地的清理脚本
  rootDir: PACKAGE_ROOT,
  panelUpdateStatusPath: '/usr/local/lib/mc-commander/update-status',
  apiKeyHash: process.env.API_KEY_HASH || '',
  // 只读机器凭据（与 API_KEY_HASH 同款「只存 SHA-256 摘要」）：未配置 = 该通道
  // 不存在（fail-closed，不是「不校验」）。仅可访问白名单内的只读监控端点，
  // 写操作与敏感读（文件/日志/配置/命令史/审计/备份/会话）一律拒绝；WS 可握手但
  // 只收读数类事件（白名单见 websocket.js 的 READONLY_WS_EVENTS）。
  readonlyApiKeyHash: process.env.READONLY_API_KEY_HASH || '',
  // 首访设密所有权证明（一次性 SETUP_TOKEN）：
  // 部署脚本首次部署生成写入 .env；POST /auth/setup 强制校验，通过即作废
  //（内存清空 + .env 移除，重启后同样失效）。未配置 = 未开启（本机首发兼容）
  setupToken: process.env.SETUP_TOKEN || '',
  host: process.env.HOST || '127.0.0.1',
  // 信任反向代理层数（Express trust proxy）。默认 1 兼容 nginx/CDN 反代场景，
  // 设 0 不信任代理头（req.ip = 直连 IP）；影响 req.ip 解析（不影响锁定键，
  // 锁定键始终取 socket.remoteAddress）
  trustProxy: intFromEnv('TRUST_PROXY', '1'),
  port: intFromEnv('PORT', '25566'),
  serversDir: path.resolve(PACKAGE_ROOT, process.env.SERVERS_DIR || './var/servers'),
  dataDir: path.resolve(PACKAGE_ROOT, process.env.DATA_DIR || './var/data'),
  backupsDir: path.resolve(PACKAGE_ROOT, process.env.BACKUPS_DIR || './var/backups'),
  // 面板自供的 Java 运行时落点（Mojang java-runtime，按主版本分子目录）：
  // 与其它运行期产物同处 var/，不读写系统 java 目录
  jreDir: path.resolve(PACKAGE_ROOT, process.env.JRE_DIR || './var/jre'),
  // 五项落点全部锚定「包根」而非 cwd（不能锚 __dirname：源码挪进 src/ 后会漂）：
  // 从任意工作目录启动，运行期产物都落在安装目录内，不会写进启动目录（曾误把
  // data/ servers/ backups/ 写进仓库根）。运行期产物统一进 var/，包内只剩代码与
  // 构建产物；env 传绝对路径时 path.resolve 以它为准，用户可指到任意位置
  publicDir: path.resolve(PACKAGE_ROOT, process.env.PUBLIC_DIR || './public'),
  logLevel: process.env.LOG_LEVEL || 'info',
  // 认证前 JSON body 上限：全局 10mb 过宽（认证前攻击面），收紧至
  // 1mb；文件上传走 multer multipart 独立通道不受此值影响，大型插件/文件
  // 场景不受影响
  bodyLimitJson: process.env.BODY_LIMIT_JSON || '1mb',
  // 管理员密码登录（安全主线）：Bearer 会话滑动续期；登录失败锁定为
  // 按账号/来源 IP 的内存级限制（重启即清零，配合全局速率限流足够
  // 单管理员自托管场景；TOTP 挂靠点见 admin_account.totp_secret）
  adminSession: {
    // 会话有效期（滑动）：默认 7 天，每次认证触达续期；续期上限 cap 在
    // absoluteTtlMs 边界，不能无限推迟重登
    ttlMs: intFromEnv('ADMIN_SESSION_TTL_HOURS', '168') * 3600_000,
    // 会话绝对存活期：自创建起 30 天后强制重登，限制被窃取令牌的
    // 永久有效窗口；设 0 关闭（不建议）
    absoluteTtlMs: intFromEnv('ADMIN_SESSION_ABSOLUTE_TTL_DAYS', '30') * 86400_000,
    // 每用户会话上限：新登录挤掉最旧会话（last_seen_at 最旧）
    maxSessions: intFromEnv('ADMIN_SESSION_MAX_SESSIONS', '5'),
    loginLockMaxFails: intFromEnv('AUTH_LOGIN_MAX_FAILS', '10'),
    loginLockMs: intFromEnv('AUTH_LOGIN_LOCK_MS', '300000'),
  },
  // API Key 通道开关（默认 true = 保持既有行为）。关闭后 API Key 在 HTTP 与 WS
  // 两条通道上一律被拒（fail-closed，不做任何降级放行），且轮换端点同步 403
  // （不写 .env）；面板只接受管理员会话。面向「不给自动化留常驻全权凭据」的
  // 部署形态。仅关闭鉴权入口——.env 里的 API_KEY_HASH 不删除，重新开启即恢复。
  // 取值 true/false/1/0（大小写与首尾空格不敏感），其余取值启动即报错
  apiKeyEnabled: boolFromEnv('API_KEY_ENABLED', true),
  // 只读 Key 通道开关（默认 true = 配置即生效）。哈希已配置时关闭本开关：请求侧对该
  // 凭据一律 403/READONLY_API_KEY_DISABLED，轮换端点同步 403 且不写 .env；哈希保留，
  // 重新开启即恢复。**该 403 只在哈希已配置时可达**——哈希未配置时凭据恒不匹配
  //（verifyReadonlyApiKey 先判 storedHash 存在性），请求直接落到管理员 Key 判定分支
  // 返回 401，与开关取值无关。与 API_KEY_ENABLED 相互独立：关掉管理员自动化凭据的
  // 部署形态，仍可单独保留只读监控凭据。
  readonlyApiKeyEnabled: boolFromEnv('READONLY_API_KEY_ENABLED', true),
  rateLimit: {
    windowMs: intFromEnv('RATE_LIMIT_WINDOW', '60000'),
    // 240/min：前端常态轮询 6-8 个端点 × 5s ≈ 72-96 req/min，100 会在多标签页
    // 场景触发 429 误伤正常使用；仍保留对命令执行类之外的滥用拦截空间
    max: intFromEnv('RATE_LIMIT_MAX', '240'),
  },
  // 备份保留策略（自动清理）：备份完成时清理超出上限的旧备份
  backupRetention: {
    maxBackups: intFromEnv('BACKUP_RETENTION_MAX', '10'),
    maxAgeDays: intFromEnv('BACKUP_RETENTION_DAYS', '30'),
  },
  // 面板自身数据备份（SQLite 在线快照，每日定时）：面板库与管理员账号、
  // 审计日志等同库存储，实例备份不覆盖它。保留策略默认继承实例备份配置
  // （BACKUP_RETENTION_*），可用 PANEL_BACKUP_RETENTION_* 独立覆盖
  panelBackup: {
    enabled: (process.env.PANEL_BACKUP_ENABLED || 'true') !== 'false',
    cron: process.env.PANEL_BACKUP_CRON || '0 4 * * *',
    retention: {
      maxBackups: intFromEnv(['PANEL_BACKUP_RETENTION_MAX', 'BACKUP_RETENTION_MAX'], '10'),
      maxAgeDays: intFromEnv(['PANEL_BACKUP_RETENTION_DAYS', 'BACKUP_RETENTION_DAYS'], '30'),
    },
  },
  // 备份/恢复子进程超时上限（毫秒）：大世界压缩可能远超默认 5 分钟，
  // 实际超时按预估规模动态计算（每 MB 4s，下限 5min，上限本值）
  backupSpawnTimeoutMs: intFromEnv('BACKUP_SPAWN_TIMEOUT_MS', '3600000'),
  // append-only 表保留策略（每日定时清理）：审计日志、webhook 投递记录与
  // 命令历史只增不删，长期运行表无限增长拖慢查询。调度器周期调用
  // AuditLog.prune / WebhookModel.pruneDeliveries / CommandHistoryModel.prune，
  // 服务启动时先执行一次。
  // 默认天数沿用 model 签名值（审计 90 / 投递 30 / 命令历史 90）
  retentionPrune: {
    enabled: (process.env.RETENTION_PRUNE_ENABLED || 'true') !== 'false',
    cron: process.env.RETENTION_PRUNE_CRON || '30 4 * * *',
    auditLogDays: intFromEnv('AUDIT_LOG_RETENTION_DAYS', '90'),
    webhookDeliveryDays: intFromEnv('WEBHOOK_DELIVERY_RETENTION_DAYS', '30'),
    commandHistoryDays: intFromEnv('COMMAND_HISTORY_RETENTION_DAYS', '90'),
    // 孤儿快照的保守期（backupsDir 下已无对应实例的实例级目录里的快照，按**快照目录**
    // 逐个判定；已被别的实例挂载走的不在射程内）：卸载后实例目录立即删除，其备份目录
    // 按设计保留，需一段观察期避免与「刚卸载又重建同 id」的实例抢数据；默认 30 天
    orphanBackupDays: intFromEnv('ORPHAN_BACKUP_RETENTION_DAYS', '30'),
  },
  // 进行中备份/恢复记录的卡死判定阈值：服务启动与互斥检查时，
  // 状态变更超过此阈值的 creating（→failed）/restoring（→completed）记录自动重置
  backupInProgressTimeoutMs: intFromEnv('BACKUP_IN_PROGRESS_TIMEOUT_MS', '3600000'),
  // 崩溃循环熔断：滑动窗口（ms）内连续崩溃达阈值自动禁用 autoRestart
  crashLoop: {
    windowMs: intFromEnv('CRASH_LOOP_WINDOW_MS', '300000'),
    maxCrashes: intFromEnv('CRASH_LOOP_MAX_CRASHES', '5'),
  },
  // 磁盘使用率告警阈值（百分比）
  diskAlert: {
    warningPercent: intFromEnv('DISK_WARNING_PERCENT', '85'),
    errorPercent: intFromEnv('DISK_ERROR_PERCENT', '95'),
  },
  // 整机内存使用率告警阈值（百分比）。与 diskAlert 同范式：阈值由服务端下发，
  // 前端不另写一份数字。口径是**整机**已用 ÷ 整机总量（collectSystemStats 的
  // memoryPercent，源自 os.freemem），不是 MC 进程 RSS、也不是 JVM 堆——
  // 「这台机器内存吃紧」与「这个 JVM 快 OOM」是两个问题，混用分子分母会失真。
  // 缺省 90 高于磁盘的 85：内存压力到 90% 才进入 OOM killer 的射程。
  memoryAlert: {
    warningPercent: intFromEnv('MEMORY_WARNING_PERCENT', '90'),
  },
  // 面板重启后自动恢复实例间隔（ms）
  autoStartDelayMs: intFromEnv('AUTO_START_DELAY_MS', '3000'),
  // 自定义源仅用于检查与人工下载，不能改变 root helper 的受信来源。
  repoPath: process.env.UPDATE_REPO || OFFICIAL_UPDATE_REPO,
  // 内置 HTTPS：与 PORT 同一个端口（首字节分流），故无需另配端口。
  // 默认开启——加密能力装好就在，用户不必先知道它存在；HTTP 通道始终保留
  // 且从不重定向，未装根证书的设备照常可用（否则新用户第一次访问就会撞上
  // 整页红色的证书拦截）。
  tls: {
    enabled: boolFromEnv('TLS_ENABLED', true),
  },
};

// fail-fast：全部配置项求值后统一裁决，错误信息逐项给出变量名与实际读到的值，
// 一次修完所有笔误；未设置或留空不受影响（走默认值）。数值与布尔两类分开列出，
// 便于直接看出该填什么（整数 vs true/false/1/0）
if (invalidNumberEnv.length > 0 || invalidBooleanEnv.length > 0) {
  const lines = [
    ...invalidNumberEnv.map((v) => `  - ${v.name}="${v.raw}"（应为整数）`),
    ...invalidBooleanEnv.map((v) => `  - ${v.name}="${v.raw}"（应为 true/false/1/0）`),
  ].join('\n');
  const total = invalidNumberEnv.length + invalidBooleanEnv.length;
  throw new Error(
    `启动中止：${total} 个环境变量的值非法：\n${lines}\n` +
      '请修正环境变量或 .env 后重启；未设置或留空将使用默认值。',
  );
}

// fail-fast：磁盘两档阈值必须严格递增。容错（不报错）会让「error 档」永远触达不到，
// 或把 warning 档的读数误标成「严重不足」——配置错了却只在告警文案上显形，很难回溯。
if (config.diskAlert.errorPercent <= config.diskAlert.warningPercent) {
  throw new Error(
    '启动中止：磁盘告警阈值必须严格递增（DISK_ERROR_PERCENT > DISK_WARNING_PERCENT），' +
      `当前读到 warning=${config.diskAlert.warningPercent}、error=${config.diskAlert.errorPercent}。`,
  );
}

// fail-fast：内存告警阈值必须落在 (0, 100]。越界的后果是**告警永不触发**或**恒触发**——
// 前者会让机器悄悄吃满内存直到 OOM killer 介入，后者会把正常水位一直报成告警，
// 两种都只在告警文案上显形，很难回溯到配置。
if (
  !Number.isFinite(config.memoryAlert.warningPercent) ||
  config.memoryAlert.warningPercent <= 0 ||
  config.memoryAlert.warningPercent > 100
) {
  throw new Error(
    '启动中止：内存告警阈值必须落在 (0, 100] 区间（MEMORY_WARNING_PERCENT），' +
      `当前读到 ${config.memoryAlert.warningPercent}。`,
  );
}

export default config;
