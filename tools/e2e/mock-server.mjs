/**
 * E2E mock 服务端（Playwright webServer 依赖，端口 5198）
 * 模拟 MC Commander 服务端 API 契约（信封格式与字段对齐 routes/*）。
 * 数据为结构占位 mock，严禁真实服务器信息（项目规则 8）。
 * WS：最小握手 + subscribe 快照 + ping/pong（对齐 index.js handleProtocols
 * 与 websocket.js 消息契约；手写 RFC 6455 握手避免引入 ws 依赖——web 包
 * devDeps 无 ws，mock 端点不需要完整实现）。
 *
 * WS 连接分组（x-mock-ws-group，握手与 REST 请求头都带）：
 * mock 是**进程级共享**的单个「服务端」，而 Playwright 并行跑多个 spec 文件——
 * 一个 spec 触发的构造端点（deploy/upgrade 的进度与终态）若向全部连接广播，
 * 会打进并行 spec 的页面：实测 dashboard 的「通知抽屉空态」会被 upgrade-cancel /
 * deploy-fallback 广播的终态事件塞进一条未读通知而偶发变红。故**广播按分组投递**：
 * 只发给与触发请求同分组的连接（无分组 → 无分组）。
 * 触发构造端点的 spec 必须声明自己的分组：不声明则既收不到自己触发的事件
 * （分组不同），又会污染未声明分组的 spec。
 */
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Node.js 24 可加载契约源码；E2E 的构建任务不产出 schemas/dist。
/** @type {typeof import('../../apps/schemas/src/auth.ts')} */
const {
  authLoginRequestBodySchema,
  authSetupRequestBodySchema,
  authPasswordChangeRequestBodySchema,
} = await import(new URL('../../apps/schemas/src/auth.ts', import.meta.url).href)

const PORT = Number(process.env.MOCK_PORT) || 5198

/**
 * 前端构建版本（apps/web/package.json）。/health 与 check-update 都用它：
 * 两处与页面 hero 的版本徽章同源，避免「关于页显示 v0.14.0、更新卡说当前 v0.9.0」。
 */
const APP_VERSION = JSON.parse(
  readFileSync(new URL('../../apps/web/package.json', import.meta.url), 'utf-8'),
).version

// 崩溃历史夹具：时间固定在 2026-10 上旬，与其余 mock 数据的「现在」同一档（相对时间才显示得出
// 1 天前 / 6 天前）。文件名与消息均为虚构值。
// 单份产物夹具（与历史第一条同文件名，默认选中它时前后一致）
const CRASH_ARTIFACT = {
  available: true,
  kind: 'crash-report',
  fileName: 'crash-2026-10-07_09-14-02-server.txt',
  mtimeMs: Date.parse('2026-10-07T09:14:02Z'),
  sizeBytes: 14213,
  description: 'Ticking entity',
  minecraftVersion: '26.3',
  exception: 'java.lang.NullPointerException: Cannot invoke "Entity.getType()"',
  summary: [
    { label: '时间', value: '2026-10-07 09:14:02' },
    { label: '描述', value: 'Ticking entity' },
    { label: 'Minecraft 版本', value: '26.3' },
  ],
  diagnosis: { matched: false, entry: null, instanceVersion: '26.3', verifiedForInstance: null },
  excerpt: '# A detailed walkthrough of the error, its reason and stacktrace',
  stack: ['at net.minecraft.server.MinecraftServer.tick(MinecraftServer.java:1)'],
}

// 性能快照夹具：形状照 apps/schemas/src/perf.ts 的 perfSnapshotResponseSchema。
// 结论取 healthy 而不是 critical —— e2e 要断言「点一下能出结论」这条链路，
// 造一份故障数据会让截图与断言的意图混在一起（故障档由单测覆盖）。
const PERF_SNAPSHOT = {
  kind: 'perf',
  collectedAt: '2026-10-07T09:20:00.000Z',
  windowMs: 10013,
  verdict: {
    level: 'healthy',
    headline: '没发现瓶颈：耗时与内存都还有余量',
    detail: '单刻平均耗时 0.1 ms（预算 50 ms）；堆峰值 197 MiB，占上限 19.2%。',
    findings: [
      {
        label: '单刻平均耗时',
        value: '0.1 ms',
        hint: '20 TPS 的单刻预算是 50 ms，越接近越容易掉刻',
      },
      { label: '堆峰值占用', value: '197 / 1024 MiB（19.2%）', hint: '口径是已用堆，不是已提交' },
    ],
  },
  perf: {
    mcVersion: '26.3',
    javaVersion: '25.0.5, Amazon.com Inc.',
    cpus: 4,
    processCpuPercent: 17.55,
    tick: {
      averageMs: 0.129312,
      p99Ms: 0.2,
      maxMs: 0.25,
      samples: 100,
      tickSpan: 201,
      timeSpanMs: 10013,
      ticksPerSecond: 20.07,
    },
    heap: {
      usedPeakMiB: 197.01,
      usedStartMiB: 194.91,
      usedEndMiB: 197.01,
      maxMiB: 1024,
      usedPeakPercent: 19.24,
      samples: 201,
    },
    hotspots: [
      { name: 'unspecified', sharePercent: 93.66 },
      { name: 'scheduledPacketProcessing', sharePercent: 6.34 },
    ],
    dimensions: [
      { name: 'overworld', chunks: 12, entities: 140 },
      { name: 'the_nether', chunks: 0, entities: 0 },
    ],
  },
  jfr: null,
  archivePath: 'debug/profiling/2026-10-07_09_20_00-world-26_3.zip',
  parseWarnings: [],
}

const CRASH_HISTORY_ITEMS = [
  {
    kind: 'crash-report',
    fileName: 'crash-2026-10-07_09-14-02-server.txt',
    mtimeMs: Date.parse('2026-10-07T09:14:02Z'),
    sizeBytes: 14213,
    time: '2026-10-07 09:14:02',
    reason: 'Ticking entity',
    detail:
      'java.lang.NullPointerException: Cannot invoke "Entity.getType()" because "entity" is null',
  },
  {
    kind: 'jvm-crash',
    fileName: 'hs_err_pid2601333.log',
    mtimeMs: Date.parse('2026-10-02T21:40:11Z'),
    sizeBytes: 96214,
    time: null,
    reason: 'SIGSEGV (0xb) at pc=0x0000716d71298e4f (sent by kill), pid=2601333, tid=2601333',
    detail: 'V  [libjvm.so+0x7a1c2f]  JVM_handle_linux_signal+0x1cf',
  },
]

const now = () => new Date().toISOString()

/** 本地时区日期键（与服务端 utils/local-date.js 同口径；toISOString 是 UTC，东八区凌晨会写成昨天） */
const localDateKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** Webhook 演示数据（对齐 @mc-commander/schemas webhook 契约；模块级以支持 POST 后持久） */
const webhooks = [
  {
    id: 1,
    name: '运维群通知',
    url: 'https://example.com/webhook/ops',
    secret: null,
    events: ['instance.start', 'instance.stop', 'instance.crash'],
    instanceId: 'e2e-demo',
    isEnabled: true,
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-09-01T10:00:00.000Z',
  },
  {
    id: 2,
    name: '玩家事件流水',
    url: 'https://example.com/webhook/players',
    secret: null,
    events: ['player.join', 'player.leave'],
    instanceId: null,
    isEnabled: false,
    createdAt: '2026-08-15T10:00:00.000Z',
    updatedAt: '2026-09-02T10:00:00.000Z',
  },
]
/** 与生产 WEBHOOK_EVENT_TYPES 同集：mock 只接受桥接真正会派发的事件名 */
/** @type {typeof import('../../apps/schemas/src/game-event.ts')} */
const { GAME_EVENTS } = await import(
  new URL('../../apps/schemas/src/game-event.ts', import.meta.url).href
)
const MOCK_WEBHOOK_EVENTS = [
  ...Object.values(GAME_EVENTS).map((event) => event.webhook),
  'instance.start',
  'instance.stop',
  'instance.crash',
  'instance.ready',
  'instance.save',
]

/** 空订阅不再表示「全部」：创建/更新都必须显式给出至少一个可用事件 */
function invalidWebhookEvents(events) {
  return (
    !Array.isArray(events) ||
    events.length === 0 ||
    events.some((event) => !MOCK_WEBHOOK_EVENTS.includes(event))
  )
}

/**
 * 收件箱演示事实（虚构；模块级以支持标读后持久，对齐 @mc-commander/schemas notification 契约）
 * @type {Array<{
 *   id: number,
 *   instanceId: string | null,
 *   category: string,
 *   type: string,
 *   severity: string,
 *   title: string,
 *   body: string | null,
 *   groupKey: string,
 *   remind: boolean,
 *   anomaly: boolean,
 *   game?: {type:string,source:string,name:string,uuid:string},
 *   correlationId: string | null,
 *   actor: string,
 *   occurredAt: string,
 *   createdAt: string,
 *   readAt: string | null,
 *   readBatch?: string | null,
 *   mockGroup?: string,
 * }>}
 */
const notifications = [
  {
    id: 4,
    instanceId: null,
    category: 'ops',
    type: 'backupFailed',
    severity: 'critical',
    title: '备份失败',
    body: '磁盘空间不足，已跳过本次备份（虚构演示数据）',
    groupKey: 'e2e-demo:ops',
    remind: true,
    anomaly: true,
    correlationId: null,
    actor: 'system',
    occurredAt: '2026-11-30T12:24:00.000Z',
    createdAt: '2026-11-30T12:24:00.000Z',
    readAt: null,
  },
  {
    id: 3,
    instanceId: 'e2e-demo',
    category: 'health',
    type: 'lowTps',
    severity: 'warning',
    title: 'TPS 过低: 12.4',
    body: null,
    groupKey: 'e2e-demo:health',
    remind: true,
    anomaly: true,
    correlationId: null,
    actor: 'system',
    occurredAt: '2026-11-30T12:20:00.000Z',
    createdAt: '2026-11-30T12:20:00.000Z',
    readAt: null,
  },
  {
    id: 2,
    instanceId: 'e2e-demo',
    category: 'player',
    type: 'join',
    severity: 'info',
    title: 'Steve 加入了游戏',
    game: {
      type: 'join',
      source: 'log',
      name: 'Steve',
      uuid: '00000000-0000-4000-8000-000000000001',
    },
    body: null,
    groupKey: 'e2e-demo:player',
    remind: false,
    anomaly: false,
    correlationId: null,
    actor: 'system',
    occurredAt: '2026-11-30T12:18:00.000Z',
    createdAt: '2026-11-30T12:18:00.000Z',
    readAt: null,
  },
  {
    id: 1,
    instanceId: 'e2e-demo',
    category: 'ops',
    type: 'backupComplete',
    severity: 'info',
    title: '备份完成',
    body: null,
    groupKey: 'e2e-demo:ops',
    remind: false,
    anomaly: false,
    correlationId: null,
    actor: 'system',
    occurredAt: '2026-11-30T12:00:00.000Z',
    createdAt: '2026-11-30T12:00:00.000Z',
    readAt: null,
  },
]

/** 面板级偏好（设置页 e2e 写入后回读；进程级共享，用例按需自行覆盖） */
let panelPreferences = {}

const ok = (data, message = 'Success') =>
  JSON.stringify({ status: 'ok', code: 0, message, data, timestamp: now() })
/** @param {{ path: string, code: string, message: string }[] | null} details */
const err = (code, message, details = null) =>
  JSON.stringify({ status: 'error', code, message, details, timestamp: now() })

/**
 * @template T
 * @param {import('zod').ZodType<T>} schema
 * @param {string} body
 * @param {import('node:http').ServerResponse} res
 */
function validateAuthBody(schema, body, res) {
  let payload
  try {
    payload = JSON.parse(body || '{}')
  } catch {
    res.statusCode = 400
    res.end(err(40000, 'Invalid JSON'))
    return null
  }
  const result = schema.safeParse(payload)
  if (result.success) return result.data

  const details = result.error.issues.map(({ path, code, message }) => ({
    path: path.join('.'),
    code,
    message,
  }))
  res.statusCode = 400
  res.end(err(40000, details.map(({ message }) => message).join('; '), details))
  return null
}

/** 本 mock 签发的唯一会话令牌（登录/设密固定返回；鉴权建模见请求入口） */
const MOCK_SESSION_TOKEN = 'e2e-mock-session-token-0000000001'

/** 首访设密是否已完成（记忆态，进程级）：Referer 推断出的 fresh 在 SPA 客户端路由期间一直成立，
 *  若不落这个状态，设密后再查一次 /auth/status 会又回 hasPassword:false、把用户弹回设密向导 */
let passwordSet = false

// 只读凭据的 mock 台账（进程内，供设置面板 e2e 用）：生成后 configured 翻真。
// 开关与 capabilities 上报同源，可用 MOCK_READONLY_ENABLED=false 构造关闭态
// 归档快照台账：挂载后清空，与真实服务端的「挂载即建索引 → 清点里不再出现」同形
let mockArchivedAttached = false

let mockReadonlyConfigured = false
const mockReadonlyEnabled = !['0', 'false', 'no', 'off'].includes(
  (process.env.MOCK_READONLY_ENABLED ?? 'true').trim().toLowerCase(),
)
/** 升级在途快照：非 null 表示 mock 正在「升级中」，取消后清空 */
/** @type {{ stage: string, detail: string } | null} */
let upgradeInFlight = null
/** 无需凭据即可访问的端点（登录前必须可达，与真实服务端一致） */
const PUBLIC_PATHS = new Set(['/api/v1/auth/status', '/api/v1/auth/login', '/api/v1/auth/setup'])

/** 解析 URL query 参数（decodeURIComponent 容错） */
const parseQuery = (url) => {
  const qs = url.split('?')[1] ?? ''
  const params = {}
  for (const pair of qs.split('&')) {
    if (!pair) continue
    const [k, v] = pair.split('=')
    params[decodeURIComponent(k)] = decodeURIComponent(v ?? '')
  }
  return params
}

const instance = {
  startupState: 'ready',
  id: 'e2e-demo',
  name: 'E2E 演示服务器',
  isRunning: true,
  // 与契约同形（instanceCapabilitiesSchema）：前端按 capabilities.rcon 判断命令面可用性，
  // 缺了它 e2e 里所有用到它的页面都抛异常被错误边界接住
  // 契约里 msmpPush 是必填：少给它会让「信息是否实时」这条结果说明在 e2e/截图里失真
  capabilities: { rcon: true, msmp: false, msmpPush: false },
  autoRestart: true,
  uptime: 7200,
  // 截图/演示用：给一个可直连的公网地址，避免每张产品截图都挂着「内网地址」警示。
  // 注意 addressType 必须与 address 同源（1.2.3.4 是公网 ⇒ public），
  // 否则会出现「地址是公网、类型却标 private」的自相矛盾
  address: '1.2.3.4:25565',
  addressType: 'public',
  players: [{ name: 'Steve' }, { name: 'Alex' }, { name: 'TestBot' }],
  playerCount: 3,
  maxPlayers: 20,
  mcVersion: '1.21.4',
  modLoader: 'vanilla',
  tps: 20,
  mspt: 12,
  cpuUsage: 15,
  memoryUsage: 3.2,
  totalMemory: 16,
  worldSize: 1.2,
  seed: null,
  lastSave: new Date(Date.now() - 5 * 60_000).toISOString(),
  lastOutput: null,
  gameMode: 'survival',
  difficulty: 'normal',
  whitelisted: false,
  onlineMode: true,
  viewDistance: 10,
  spawnProtection: 16,
  worldDay: 42,
  worldTime: 6000,
  weather: 'clear',
  opCount: 1,
  todayNewPlayers: 2,
  opNames: ['Steve'],
  sleepingPlayers: 1,
  sleepingPlayerNames: ['Alex'],
  awakePlayerNames: ['Steve', 'TestBot'],
  totalUptime: 172800,
  startTime: new Date(Date.now() - 7200_000).toISOString(),
  startCommand: null,
  jvmArgs: null,
  javaPath: 'java',
  maxMemory: 4096,
  minMemory: 1024,
  jarFile: 'server.jar',
}

/**
 * 服务器运行态的**逐请求**视图（`x-mock-instance-running: true|false`）。
 * mock 是多 spec 并行共享的进程：把「已停止」这类场景态写进全局，会把别的 spec
 * 正在断言的运行态改脏（dashboard 的命令输入框可用性就依赖它，实测与升级类
 * spec 并行时被拖到超时）。故场景态按请求头覆写，全局状态恒为默认。
 */
function instanceView(req) {
  const startupState = req?.headers?.['x-mock-instance-startup-state']
  if (startupState === 'starting' || startupState === 'unknown') {
    return { ...instance, isRunning: true, startupState, tps: null, players: [], playerCount: 0 }
  }
  if (req?.headers?.['x-mock-instance-running'] === 'false') {
    return {
      ...instance,
      isRunning: false,
      startupState: 'stopped',
      tps: null,
      playerCount: 0,
      players: [],
      awakePlayerNames: [],
      sleepingPlayerNames: [],
      sleepingPlayers: 0,
    }
  }
  // 订阅快照和 HTTP 详情可以任意先到，两条通道必须使用同一组读数。
  const performance = req?.headers?.['x-mock-instance-performance']
  if (performance === 'lag') return { ...instance, reachability: 'blocked', tps: 12.7 }
  if (performance === 'mspt-only') return { ...instance, mspt: 0.4, tps: null }
  return instance
}

const overview = {
  version: '1.1.0',
  instanceCount: 1,
  runningCount: 1,
  totalPlayers: 3,
  systemCpuUsage: 12.5,
  systemMemoryUsage: 4.2,
  systemMemoryTotal: 16,
  systemMemoryPercent: 26.3,
  totalMemory: 16,
  freeMemory: 11.8,
  // maxMemory 走与详情同一个字段：部署向导据此从整机内存里扣掉已占部分
  instances: [
    {
      id: 'e2e-demo',
      name: 'E2E 演示服务器',
      isRunning: true,
      startupState: 'ready',
      playerCount: 3,
      maxMemory: '4G',
    },
  ],
}

const systemStats = {
  cpuUsage: 12.5,
  memoryUsage: 4.2,
  totalMemory: 16,
  memoryPercent: 26.3,
  cpuCores: 4,
  loadAvg: [0.1, 0.2, 0.15],
  uptime: 86400,
  diskUsage: {
    primary: { mountpoint: '/', totalGB: 39, usedGB: 5.5, percent: 14.2 },
    all: [{ mountpoint: '/', totalGB: 39, usedGB: 5.5, percent: 14.2 }],
  },
  diskAlert: { warningPercent: 85, errorPercent: 95 },
  memoryAlert: { warningPercent: 90 },
}

const logs = [
  { text: '[00:00:01] [Server thread/INFO]: Starting minecraft server', type: 'stdout' },
  { text: '[00:00:05] [Server thread/INFO]: Done (1.2s)! For help, type "help"', type: 'stdout' },
  {
    text: "[00:00:06] [Server thread/WARN]: Can't keep up! Is the server overloaded?",
    type: 'stdout',
  },
  // 超长行占位（真实场景：MC 会回显玩家执行的完整命令，长 NBT 命令回显超宽）
  {
    text: '[00:00:07] [Server thread/INFO]: Steve issued server command: /give Steve minecraft:diamond_sword{Enchantments:[{id:"minecraft:sharpness",lvl:5},{id:"minecraft:unbreaking",lvl:3},{id:"minecraft:mending",lvl:1},{id:"minecraft:looting",lvl:3},{id:"minecraft:fire_aspect",lvl:2}]} 1',
    type: 'stdout',
  },
]

// ── 世界/属性/文件 mock 数据（结构占位，虚构内容）──────────────────
const worldInfo = {
  name: 'E2E演示世界',
  type: 'minecraft:normal',
  seed: '887654321',
  sizeGB: 1.8,
  difficulty: 'normal',
  gameMode: 'survival',
  viewDistance: 10,
  simulationDistance: 10,
  onlinePlayers: 3,
  maxPlayers: 20,
  spawnProtection: 16,
  maxWorldSize: 29999984,
  allowFlight: false,
  hardcore: false,
  pvp: true,
  commandBlock: false,
  generateStructures: true,
  whiteList: false,
  onlineMode: true,
  lastSave: new Date(Date.now() - 5 * 60_000).getTime(),
  gameDays: 42,
  difficultySource: 'live',
  gameModeSource: 'save',
  dimensions: [
    { name: '主世界', icon: '🌍', playerCount: 2 },
    { name: '下界', icon: '🔥', playerCount: 1 },
    { name: '末地', icon: '🟣', playerCount: 0 },
  ],
}

/**
 * 游戏规则快照夹具（GET /instances/:id/gamerules 的 data）。
 *
 * 名字取 e2e-demo 的 mcVersion（1.21.4）上存在的规则，命名体系是 1.21.x 的 camelCase，
 * 且**刻意混两类**：`doFireTick`/`spawnChunkRadius` 在面板文案表里查不到、只由服务器
 * 自述的名单给出——按静态表渲染时这两行不存在，故它们的存在本身就是「名单来自端点」的
 * 判据；其余能在文案表里查到中文名。三态各给样本：
 * - current：布尔 true / 布尔 false / 整数，覆盖开关两态与输入框
 * - missing：本版本没有这条规则（服务器回 Incorrect argument，不是读失败）
 * - unreadable：这条读失败，其余规则照常返回（不是整份失败）
 */
const gamerulesLegacy = [
  { name: 'allowEnteringNetherUsingPortals', status: 'current', type: 'boolean', value: 'true' },
  { name: 'spawnChunkRadius', status: 'current', type: 'integer', value: '2' },
  { name: 'doDaylightCycle', status: 'current', type: 'boolean', value: 'true' },
  { name: 'doFireTick', status: 'current', type: 'boolean', value: 'false' },
  { name: 'maxEntityCramming', status: 'current', type: 'integer', value: '24' },
  { name: 'keepInventory', status: 'unreadable', type: null, value: null },
  { name: 'doVillageSieges', status: 'missing', type: null, value: null },
]

// 9 个敏感键占位符掩码 + 常用键（结构与真实 server.properties 对齐）
const properties = {
  'enable-rcon': '********',
  'rcon.password': '********',
  'rcon.port': '********',
  'enable-query': '********',
  'enable-status': '********',
  'enable-command-block': '********',
  'online-mode': '********',
  'server-port': '********',
  'server-ip': '********',
  'level-name': 'world',
  'level-type': 'minecraft:normal',
  'level-seed': '',
  motd: 'E2E 演示服务器',
  difficulty: 'normal',
  gamemode: 'survival',
  'white-list': 'false',
  'enforce-whitelist': 'false',
  'max-players': '20',
  'view-distance': '10',
  'simulation-distance': '10',
  'spawn-protection': '16',
  'max-world-size': '29999984',
  'allow-flight': 'false',
  hardcore: 'false',
  pvp: 'true',
  'generate-structures': 'true',
  'max-tick-time': '60000',
  'network-compression-threshold': '256',
}

const serverPropertiesText = `#Minecraft server properties
#E2E mock 文件内容（虚构占位，勿当真）
motd=E2E 演示服务器
difficulty=normal
gamemode=survival
white-list=false
max-players=20
view-distance=10
online-mode=true
`

// ── 定时任务 mock 数据（结构占位，虚构内容）─────────────────
const mockTasks = [
  {
    id: 1,
    instanceId: 'e2e-demo',
    name: '每日自动重启',
    type: 'restart',
    cronExpression: '0 4 * * *',
    command: null,
    isEnabled: true,
    lastRunAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    nextRunAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    createdAt: new Date(Date.now() - 30 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 30 * 86400_000).toISOString(),
  },
  {
    id: 2,
    instanceId: 'e2e-demo',
    name: '每日备份',
    type: 'backup',
    cronExpression: '0 0 * * *',
    command: null,
    isEnabled: true,
    lastRunAt: null,
    nextRunAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
    createdAt: new Date(Date.now() - 10 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 10 * 86400_000).toISOString(),
  },
  {
    id: 3,
    instanceId: 'e2e-demo',
    name: '每半小时自动公告',
    type: 'command',
    cronExpression: '*/30 * * * *',
    command: 'say 服务器每半小时自动公告',
    isEnabled: false,
    lastRunAt: new Date(Date.now() - 3 * 86400_000).toISOString(),
    nextRunAt: null,
    createdAt: new Date(Date.now() - 5 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 86400_000).toISOString(),
  },
]

// ── 备份 mock 数据（M6；结构占位虚构，E2E 断言用）────────────
const mockBackups = [
  {
    id: 21,
    instanceId: 'e2e-demo',
    name: '手动备份',
    description: null,
    type: 'manual',
    size: 524_288_000,
    status: 'completed',
    worldName: 'world',
    createdAt: new Date(Date.now() - 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 86_340_000).toISOString(),
  },
  {
    id: 19,
    instanceId: 'e2e-demo',
    name: '失败的备份',
    description: null,
    type: 'manual',
    size: 0,
    status: 'failed',
    worldName: 'world',
    createdAt: new Date(Date.now() - 6 * 86400_000).toISOString(),
    updatedAt: new Date(Date.now() - 6 * 86400_000).toISOString(),
  },
]

const rootFileList = {
  path: '/',
  isDirectory: true,
  files: [
    {
      name: 'server.properties',
      path: '/server.properties',
      type: 'file',
      size: 1024,
      modifiedAt: new Date(Date.now() - 3600_000).toISOString(),
      isDirectory: false,
    },
    {
      name: 'whitelist.json',
      path: '/whitelist.json',
      type: 'file',
      size: 128,
      modifiedAt: new Date(Date.now() - 7200_000).toISOString(),
      isDirectory: false,
    },
    {
      name: 'ops.json',
      path: '/ops.json',
      type: 'file',
      size: 64,
      modifiedAt: new Date(Date.now() - 86400_000).toISOString(),
      isDirectory: false,
    },
    {
      name: 'world',
      path: '/world',
      type: 'directory',
      size: 0,
      modifiedAt: new Date(Date.now() - 86_400_000).toISOString(),
      isDirectory: true,
    },
    {
      name: 'logs',
      path: '/logs',
      type: 'directory',
      size: 0,
      modifiedAt: new Date(Date.now() - 86_400_000).toISOString(),
      isDirectory: true,
    },
  ],
}

const worldDirList = {
  path: '/world',
  isDirectory: true,
  files: [
    {
      name: 'level.dat',
      path: '/world/level.dat',
      type: 'file',
      size: 2048,
      modifiedAt: new Date(Date.now() - 3600_000).toISOString(),
      isDirectory: false,
    },
    {
      name: 'region',
      path: '/world/region',
      type: 'directory',
      size: 0,
      modifiedAt: new Date(Date.now() - 86_400_000).toISOString(),
      isDirectory: true,
    },
  ],
}

// ── 玩家 mock 数据（结构占位，虚构玩家名；E2E 断言用）────────────
const statsPlaceholder = {
  totalOnline: 86400,
  loginCount: 12,
  offlineSince: 0,
  deathCount: 3,
  achievementCount: 25,
  sleepCount: 2,
}

function mockPlayer(overrides) {
  return {
    name: 'Steve',
    uuid: '00000000-0000-4000-8000-000000000001',
    isOnline: true,
    sessionId: overrides.isOnline === false ? null : `visit-${overrides.name}`,
    statsVersion: 0,
    respawnKnown: overrides.isOnline !== false,
    ip: '',
    joinTime: Date.now() - 3600000,
    onlineTime: 3600,
    totalPlayTime: 36000,
    isOp: false,
    isWhitelisted: false,
    isBanned: false,
    banExpiresAt: null,
    isIpBanned: false,
    ipBanExpiresAt: null,
    isFakePlayer: false,
    lastSeen: new Date().toISOString(),
    health: 20,
    maxHealth: 20,
    hunger: 18,
    xpLevel: 12,
    spawnPoint: { x: 0, y: 64, z: 0 },
    respawnPoint: null,
    position: { x: 123.5, y: 64, z: -456.2 },
    gameMode: 'survival',
    dimension: 'overworld',
    armor: 15,
    xpProgress: 0.4,
    ping: 35,
    isSleeping: false,
    isAfk: false,
    isFlying: false,
    isSneaking: false,
    isSprinting: false,
    isBurning: false,
    isFrozen: false,
    potionEffects: [],
    ipHistory: [],
    inventory: null,
    events: [],
    sessions: [],
    stats: { ...statsPlaceholder },
    ...overrides,
  }
}

const players = [
  mockPlayer({ name: 'Steve', isOp: true }),
  mockPlayer({
    name: 'Alex',
    uuid: '00000000-0000-4000-8000-000000000002',
    isSleeping: true,
    gameMode: 'creative',
    potionEffects: [
      { id: 'speed', name: '迅捷', level: 2, durationSeconds: 240, isBeneficial: true },
    ],
  }),
  mockPlayer({
    name: 'Bob',
    uuid: '00000000-0000-4000-8000-000000000003',
    isOnline: false,
    isWhitelisted: true,
    totalPlayTime: 180000,
    health: null,
    maxHealth: null,
    hunger: null,
    xpLevel: null,
    armor: null,
    ping: null,
    position: null,
    joinTime: null,
    onlineTime: 0,
    lastSeen: new Date(Date.now() - 86400000).toISOString(),
  }),
  mockPlayer({
    name: 'Charlie',
    uuid: '00000000-0000-4000-8000-000000000004',
    isOnline: false,
    isBanned: true,
    banExpiresAt: Date.now() + 43200000,
    health: null,
    maxHealth: null,
    hunger: null,
    xpLevel: null,
    armor: null,
    ping: null,
    position: null,
    joinTime: null,
    onlineTime: 0,
    lastSeen: new Date(Date.now() - 172800000).toISOString(),
  }),
  mockPlayer({
    name: 'TestBot',
    uuid: '00000000-0000-4000-8000-000000000005',
    isFakePlayer: true,
    dimension: 'nether',
  }),
]

const bans = [
  {
    targetType: 'player',
    target: 'Charlie',
    reason: '作弊',
    isActive: true,
    isPermanent: false,
    expiresAt: Date.now() + 43200000,
    createdAt: new Date(Date.now() - 43200000).toISOString(),
  },
  {
    targetType: 'player',
    target: 'Ghost',
    reason: '恶意破坏',
    isActive: false,
    isPermanent: false,
    expiresAt: Date.now() - 3600000,
    createdAt: new Date(Date.now() - 86400000).toISOString(),
  },
]

/** 插件演示数据（模块级以支持 enabled 状态在 PUT 后持久） */
const plugins = [
  {
    file: 'EssentialsX-2.20.1.jar',
    name: 'EssentialsX',
    enabled: true,
    sizeBytes: 2_201_600,
    mtimeMs: Date.now() - 86_400_000,
    meta: {
      name: 'EssentialsX',
      version: '2.20.1',
      main: 'com.earth2me.essentials.Essentials',
      apiVersion: '1.13',
      description: '提供基础指令与权限管理',
      authors: ['EssentialsX Team'],
      depend: [],
      softdepend: ['Vault'],
    },
  },
  {
    file: 'Vault.jar',
    name: 'Vault',
    enabled: true,
    sizeBytes: 331_264,
    mtimeMs: Date.now() - 2 * 86_400_000,
    meta: {
      name: 'Vault',
      version: '1.7.3',
      main: 'net.milkbowl.vault.Vault',
      apiVersion: null,
      description: '经济与权限抽象层',
      authors: ['Sleaker'],
      depend: [],
      softdepend: [],
    },
  },
  {
    file: 'WorldEdit.jar',
    name: 'WorldEdit',
    enabled: false,
    sizeBytes: 8_912_896,
    mtimeMs: Date.now() - 7 * 86_400_000,
    meta: {
      name: 'WorldEdit',
      version: '7.3.0',
      main: 'com.sk89q.worldedit.bukkit.WorldEditPlugin',
      apiVersion: '1.17',
      description: '世界编辑工具',
      authors: ['EngineHub'],
      depend: [],
      softdepend: ['CommandBook'],
    },
  },
]

const server = createServer((req, res) => {
  const url = req.url ?? ''
  const path = url.split('?')[0]

  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Access-Control-Allow-Origin', '*')

    // 会话鉴权最小建模：带 Bearer 的请求，令牌必须是本 mock 签发的（登录/设密固定返回
    // MOCK_SESSION_TOKEN），否则回 40103。缺少这层校验时，「拿 A 面板的令牌请求 B 面板」
    // 在 e2e 里永远成功，异面板用例断言不承重。X-API-Key 不校验（mock 无 Key 台账）。
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    if (bearer && bearer !== MOCK_SESSION_TOKEN && !PUBLIC_PATHS.has(path)) {
      res.statusCode = 401
      return res.end(
        JSON.stringify({
          status: 'error',
          code: 40103,
          message: '会话已过期，请重新登录',
          details: null,
          timestamp: now(),
        }),
      )
    }

    // 面板健康检查（公开端点，无需凭据）：版本与前端构建同源，
    // 默认不触发「面板已是新版、刷新页面」横幅
    if (path === '/health') return res.end(ok({ status: 'ok', version: APP_VERSION }))

    if (path === '/api/v1/panel/update-readiness') {
      res.setHeader('Cache-Control', 'no-store')
      return res.end(ok({ current: APP_VERSION, updateBlocked: null }))
    }
    // 更新检查：mock 的版本与 package.json 同档，故恒为「已是最新」
    if (path === '/api/v1/check-update')
      return res.end(ok({ current: APP_VERSION, latest: APP_VERSION, hasUpdate: false }))
    if (path === '/api/v1/overview') return res.end(ok(overview))
    if (path === '/api/v1/system-stats') return res.end(ok(systemStats))
    // ── 面板级偏好（设置页显式保存用）：整份读、按键整份替换 ──
    if (path === '/api/v1/preferences' && req.method === 'GET') {
      return res.end(ok(panelPreferences))
    }
    if (path === '/api/v1/preferences' && req.method === 'PUT') {
      let payload = {}
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        res.statusCode = 400
        return res.end(err(40000, 'Invalid JSON'))
      }
      panelPreferences = { ...panelPreferences, ...payload }
      return res.end(ok(panelPreferences))
    }
    const matchesInboxView = (n, view) => {
      if (view === 'game-unread') return !!n.game && n.remind && !n.readAt
      if (view === 'game') return !!n.game
      return view !== 'anomaly' || n.anomaly
    }
    // ── 收件箱（admin）：一行一条事实，id 游标分页，标读只改 read_at ──
    if (path === '/api/v1/notifications' && req.method === 'GET') {
      const u = new URL(url, 'http://localhost')
      const limit = Math.min(Number.parseInt(u.searchParams.get('limit') ?? '50', 10) || 50, 200)
      const beforeId = Number.parseInt(u.searchParams.get('beforeId') ?? '', 10)
      const instanceId = u.searchParams.get('instanceId')
      const view = u.searchParams.get('view')
      // 构造端点写入的事实带分组标记：只对该分组的读者可见，避免并行 spec 互相串数据
      const group = wsGroupOf(req)
      const visible = notifications.filter((n) => !group || !n.mockGroup || n.mockGroup === group)
      const rows = visible
        .filter((n) => !Number.isFinite(beforeId) || n.id < beforeId)
        .filter((n) => !instanceId || n.instanceId === instanceId)
        .filter((n) => matchesInboxView(n, view))
        .sort((a, b) => b.id - a.id)
      // 计数与列表同一筛选口径：unreadCount 只计提醒（铃铛），unreadRecords 计全部未读
      const inView = visible
        .filter((n) => !instanceId || n.instanceId === instanceId)
        .filter((n) => matchesInboxView(n, view))
      return res.end(
        ok({
          items: rows
            .slice(0, limit)
            .map(({ mockGroup: _mockGroup, readBatch: _readBatch, ...fact }) => fact),
          unreadGame: visible.filter(
            (n) => (!instanceId || n.instanceId === instanceId) && n.game && n.remind && !n.readAt,
          ).length,
          unreadAnomaly: visible.filter(
            (n) =>
              (!instanceId || n.instanceId === instanceId) && n.anomaly && n.remind && !n.readAt,
          ).length,
          unreadCount: inView.filter((n) => n.remind && !n.readAt).length,
          unreadRecords: inView.filter((n) => !n.readAt).length,
          hasMore: rows.length > limit,
        }),
      )
    }
    if (path === '/api/v1/notifications/read' && req.method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        res.statusCode = 400
        return res.end(err(40000, 'Invalid JSON'))
      }
      const ids = Array.isArray(payload.ids) ? payload.ids : []
      let updated = 0
      for (const n of notifications) {
        if (ids.includes(n.id) && !n.readAt) {
          n.readAt = now()
          updated += 1
        }
      }
      if (updated > 0) {
        broadcastWs('notificationsChanged', { reason: 'read' }, undefined, wsGroupOf(req))
      }
      return res.end(ok({ updated }))
    }
    if (path === '/api/v1/notifications/read-all' && req.method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        res.statusCode = 400
        return res.end(err(40000, 'Invalid JSON'))
      }
      const beforeId = Number(payload.beforeId)
      // 批次令牌与真库同语义：撤销按令牌精确回滚，不靠时间戳比较
      const batch = crypto.randomUUID()
      const at = now()
      let updated = 0
      for (const n of notifications) {
        if (
          (!Number.isFinite(beforeId) || n.id <= beforeId) &&
          (!payload.instanceId || n.instanceId === payload.instanceId) &&
          matchesInboxView(n, payload.view) &&
          !n.readAt
        ) {
          n.readAt = at
          n.readBatch = batch
          updated += 1
        }
      }
      if (updated > 0) {
        broadcastWs('notificationsChanged', { reason: 'read' }, undefined, wsGroupOf(req))
      }
      return res.end(ok({ updated, batch }))
    }
    if (path === '/api/v1/notifications/read-all/undo' && req.method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        res.statusCode = 400
        return res.end(err(40000, 'Invalid JSON'))
      }
      const batch = String(payload.batch ?? '')
      let updated = 0
      for (const n of notifications) {
        if (batch && n.readBatch === batch && n.readAt) {
          n.readAt = null
          n.readBatch = null
          updated += 1
        }
      }
      if (updated > 0) {
        broadcastWs('notificationsChanged', { reason: 'read' }, undefined, wsGroupOf(req))
      }
      return res.end(ok({ updated }))
    }
    // ── 安全主线：auth 端点（登录 e2e 用；mock 固定凭据，严禁真实密码） ──
    if (path === '/api/v1/auth/status') {
      // 默认已设密（登录模式）；首访（设密向导模式）有两条构造路径：
      //   ① 接口 query `?fresh=1`（直接打 API 的用例）
      //   ② 页面 URL 带 `?fresh=1` —— 前端不读、也不透传该参数（生产代码里没有它的位置），
      //      故由 mock 从 Referer 推断；不这么做时文档里的「URL 加 ?fresh=1」其实点了没反应
      const freshByQuery = new URL(url, 'http://x').searchParams.get('fresh') === '1'
      const referer = (req.headers.referer ?? '').toString()
      const freshByReferer = /[?&]fresh=1(?:&|$)/.test(referer)
      // 设密态与其它场景态同款：允许按请求头覆写，避免「另一个 spec 走过设密向导后
      // 本 spec 的 ?fresh=1 静默失效」（该副作用是进程级的，当前无 e2e 触达，
      // 这里先把覆写通道准备好——与 x-mock-instance-running 同一范式）
      const passwordSetOverride = (() => {
        const raw = req.headers['x-mock-password-set']
        if (raw === 'true') return true
        if (raw === 'false') return false
        return null
      })()
      const fresh = (freshByQuery || freshByReferer) && !(passwordSetOverride ?? passwordSet)
      return res.end(ok({ hasPassword: !fresh }))
    }
    if (
      (path === '/api/v1/https' && req.method === 'GET') ||
      path === '/api/v1/auth/capabilities' ||
      (path === '/api/v1/auth/totp/status' && req.method === 'GET')
    ) {
      // 鉴权与真实服务端对齐：该端点不在 authMiddleware 的公开白名单内，**未认证一律 401**
      // （真实中间件无凭据分支回 40107「未提供访问凭据：请携带 X-API-Key 头或登录会话令牌」，
      // 与「凭据无效」的 40101 分开）。mock 无 Key 台账，故只要求「带了凭据」而不校验 Key 值；
      // Bearer 的值已由上方全局会话校验把关。
      const apiKeyHeader = (req.headers['x-api-key'] ?? '').toString().trim()
      if (!apiKeyHeader && !bearer) {
        res.statusCode = 401
        return res.end(
          JSON.stringify({
            status: 'error',
            code: 40107,
            message: '未提供访问凭据：请携带 X-API-Key 头或登录会话令牌',
            details: null,
            timestamp: now(),
          }),
        )
      }
      if (path === '/api/v1/https') {
        return res.end(
          ok({
            enabled: false,
            disabledReason: '本地演示使用 HTTP',
            caFingerprint: null,
            serverNames: [],
            expiresAt: null,
          }),
        )
      }
      if (path === '/api/v1/auth/totp/status') {
        return res.end(ok({ enabled: false, confirmedAt: null, recoveryCodesRemaining: 0 }))
      }
      // 部署能力探测（服务端 API_KEY_ENABLED）。默认开放——多数 spec 走 API Key 通道。
      //
      // false 态有三条构造路径，均为「按请求」判定（不是启动时一次性读），
      // 故同一轮 e2e 里真假两态可并存：
      //   ① request header `x-mock-api-key-enabled: 0`（e2e 用：page.setExtraHTTPHeaders 注入）
      //   ② query `?apiKeyEnabled=0`
      //   ③ env `MOCK_API_KEY_ENABLED=false`
      // 之所以不把开关定死在启动参数：Playwright 的 webServer 前后端共用一轮，环境变量改不了，
      // 而「通道关闭 ⇒ 入口不可见」必须真的被 e2e 跑到（夹具里结构性不可达的 false 态等于没有防线）。
      const headerFlag = (req.headers['x-mock-api-key-enabled'] ?? '').toString().trim()
      const queryFlag = new URL(url, 'http://x').searchParams.get('apiKeyEnabled') ?? ''
      const envFlag = (process.env.MOCK_API_KEY_ENABLED ?? 'true').trim()
      const raw = headerFlag || queryFlag || envFlag
      const apiKeyEnabled = !['0', 'false', 'no', 'off'].includes(raw.toLowerCase())
      // 只读凭据两字段：与真实服务端同形。configured 有两条构造路径——
      //   ① 进程内台账（rotate-readonly-key 置位，跑完「生成」用例后自然为真）
      //   ② 请求头 `x-mock-readonly-configured: 0|1`（用例显式钉死初始态，避免依赖
      //      同轮其它用例的执行顺序：webServer 一轮共享一个 mock 进程）
      const readonlyFlagHeader = (req.headers['x-mock-readonly-configured'] ?? '').toString().trim()
      const readonlyConfigured =
        readonlyFlagHeader === ''
          ? mockReadonlyConfigured
          : ['1', 'true', 'yes', 'on'].includes(readonlyFlagHeader.toLowerCase())
      // 通道关闭态同样支持按请求构造（与 apiKeyEnabled 同款理由：webServer 一轮共享进程，
      // 环境变量改不了，而「通道关闭 ⇒ 入口禁用 + 说明恢复方法」必须真被 e2e 跑到）
      const readonlyEnabledHeader = (req.headers['x-mock-readonly-enabled'] ?? '').toString().trim()
      const readonlyEnabled =
        readonlyEnabledHeader === ''
          ? mockReadonlyEnabled
          : !['0', 'false', 'no', 'off'].includes(readonlyEnabledHeader.toLowerCase())
      return res.end(
        ok({
          apiKeyEnabled,
          readonlyApiKeyEnabled: readonlyEnabled,
          readonlyApiKeyConfigured: readonlyConfigured,
        }),
      )
    }
    if (path === '/api/v1/rotate-readonly-key' && req.method === 'POST') {
      // 与真实端点同门：真实服务端该端点要求管理员凭据（只读凭据调用 403/40305）。
      // mock 无 Key 台账，故只要求「带了凭据」——否则「面板忘带凭据」在 e2e 里永远成功
      const rotateKey = (req.headers['x-api-key'] ?? '').toString().trim()
      if (!rotateKey && !bearer) {
        res.statusCode = 401
        return res.end(
          JSON.stringify({
            status: 'error',
            code: 40107,
            message: '未提供访问凭据：请携带 X-API-Key 头或登录会话令牌',
            details: null,
            timestamp: now(),
          }),
        )
      }
      // 明文只在响应里出现一次；此后能力探测回报「已配置」
      if (!mockReadonlyEnabled) {
        res.statusCode = 403
        return res.end(
          JSON.stringify({
            status: 'error',
            code: 40304,
            message: '只读 API Key 通道已关闭，无法轮换；如需只读凭据请先启用该通道',
            details: null,
            timestamp: now(),
          }),
        )
      }
      mockReadonlyConfigured = true
      return res.end(ok({ apiKey: 'mcro-mock-1234-5678-90ab-cdef-1234-5678-90ab-cdef' }))
    }
    if (path === '/api/v1/auth/login' && req.method === 'POST') {
      const payload = validateAuthBody(authLoginRequestBodySchema, body, res)
      if (payload === null) return
      if (payload.password !== 'e2e-correct-pass') {
        res.statusCode = 401
        return res.end(err(40102, '密码错误'))
      }
      return res.end(
        ok({
          token: MOCK_SESSION_TOKEN,
          sessionId: 'sess-mock-1',
          expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        }),
      )
    }
    if (path === '/api/v1/auth/setup' && req.method === 'POST') {
      if (validateAuthBody(authSetupRequestBodySchema, body, res) === null) return
      passwordSet = true
      return res.end(
        ok({
          hasPassword: true,
          token: MOCK_SESSION_TOKEN,
          sessionId: 'sess-mock-1',
          expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        }),
      )
    }
    if (path === '/api/v1/auth/sessions') {
      return res.end(
        ok({
          sessions: [
            {
              id: 1,
              userAgent: 'Playwright E2E',
              ip: '127.0.0.1',
              createdAt: new Date().toISOString(),
              lastSeenAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 6 * 86400000).toISOString(),
              current: true,
            },
          ],
        }),
      )
    }
    if (path === '/api/v1/auth/logout' && req.method === 'POST') return res.end(ok({ ok: true }))
    if (path === '/api/v1/auth/password' && req.method === 'PUT') {
      if (validateAuthBody(authPasswordChangeRequestBodySchema, body, res) === null) return
      return res.end(ok({ ok: true, kickedSessions: 1 }))
    }
    if (path === '/api/v1/rotate-key' && req.method === 'POST') {
      // API Key 轮换（mock：固定返回演示 key；生产为随机生成）
      return res.end(
        ok(
          { apiKey: 'mcck-mock-0000-0000-0000-0001' },
          'API Key 已轮换：旧 Key 立即失效，请立即保存新 Key',
        ),
      )
    }
    // ── Webhook 端点（对齐 @mc-commander/schemas webhook 契约） ──
    if (path === '/api/v1/webhooks' && req.method === 'GET') {
      const q = parseQuery(url)
      const page = Math.max(1, parseInt(q.page) || 1)
      const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize) || 20))
      // 剔除 secret（列表契约不回传密钥）
      const list = webhooks.map(({ secret: _secret, ...rest }) => rest)
      return res.end(
        JSON.stringify({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: list.slice((page - 1) * pageSize, page * pageSize),
          pagination: {
            total: list.length,
            page,
            pageSize,
            totalPages: Math.ceil(list.length / pageSize) || 1,
          },
          timestamp: now(),
        }),
      )
    }
    if (path === '/api/v1/webhooks/event-types') {
      return res.end(ok(MOCK_WEBHOOK_EVENTS))
    }
    if (path === '/api/v1/webhooks' && req.method === 'POST') {
      let payload
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        res.statusCode = 400
        return res.end(err(40000, 'Invalid JSON'))
      }
      if (invalidWebhookEvents(payload.events)) {
        res.statusCode = 400
        return res.end(err(40000, 'events 至少包含一个可用事件'))
      }
      const created = {
        id: Math.max(0, ...webhooks.map((w) => w.id)) + 1,
        name: payload.name ?? '新建 Webhook',
        url: payload.url ?? 'https://example.com/webhook/new',
        secret: payload.secret ?? null,
        events: payload.events,
        instanceId: payload.instanceId ?? null,
        isEnabled: payload.isEnabled ?? true,
        createdAt: now(),
        updatedAt: now(),
      }
      webhooks.push(created)
      return res.end(ok(created))
    }
    if (/^\/api\/v1\/webhooks\/\d+$/.test(path) && req.method === 'PUT') {
      const id = Number(path.split('/').pop())
      const target = webhooks.find((w) => w.id === id)
      if (!target) {
        res.statusCode = 404
        return res.end(err(40400, 'Webhook 不存在'))
      }
      let payload
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        res.statusCode = 400
        return res.end(err(40000, 'Invalid JSON'))
      }
      if (payload.events !== undefined && invalidWebhookEvents(payload.events)) {
        res.statusCode = 400
        return res.end(err(40000, 'events 至少包含一个可用事件'))
      }
      Object.assign(target, payload, { updatedAt: now() })
      return res.end(ok(target))
    }
    if (/^\/api\/v1\/webhooks\/\d+\/test$/.test(path) && req.method === 'POST') {
      return res.end(ok({ success: true, statusCode: 200, durationMs: 120, error: null }))
    }
    if (/^\/api\/v1\/webhooks\/\d+\/deliveries$/.test(path)) {
      const q = parseQuery(url)
      const page = Math.max(1, parseInt(q.page) || 1)
      const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize) || 20))
      // 字段对齐 webhookDeliverySchema（eventType/responseStatus/status）；payload=事件发送内容示例（虚构数据）
      const deliveries = [
        {
          id: 1,
          webhookId: 1,
          eventType: 'instance.start',
          instanceId: 'e2e-demo',
          payload: {
            event: 'instance.start',
            instance: 'E2E 演示服务器',
            timestamp: Date.now() - 3600_000,
          },
          status: 'success',
          responseStatus: 200,
          durationMs: 110,
          attempts: 1,
          createdAt: new Date(Date.now() - 3600_000).toISOString(),
          responseBody: '{"ok":true}',
        },
        {
          id: 2,
          webhookId: 1,
          eventType: 'instance.save',
          instanceId: 'e2e-demo',
          payload: { event: 'instance.save', file: 'world-backup-test.zip', size: 1024 },
          status: 'failed',
          responseStatus: 502,
          durationMs: 3000,
          attempts: 3,
          createdAt: new Date(Date.now() - 86_400_000).toISOString(),
          responseBody: 'Bad Gateway',
        },
      ]
      return res.end(
        JSON.stringify({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: deliveries.slice((page - 1) * pageSize, page * pageSize),
          pagination: {
            total: deliveries.length,
            page,
            pageSize,
            totalPages: Math.ceil(deliveries.length / pageSize) || 1,
          },
          timestamp: now(),
        }),
      )
    }
    if (/^\/api\/v1\/webhooks\/\d+$/.test(path) && req.method === 'DELETE') return res.end(ok(null))
    // ── 插件域（对齐 @mc-commander/schemas plugin 契约；数据见模块级 plugins） ──
    if (path === '/api/v1/instances/e2e-demo/plugins' && req.method === 'GET') {
      return res.end(ok({ plugins }))
    }
    if (
      /^\/api\/v1\/instances\/e2e-demo\/plugins\/[^/]+\/enabled$/.test(path) &&
      req.method === 'PUT'
    ) {
      /** @type {typeof plugins[number] | undefined | null} */
      let target = null
      try {
        const file = decodeURIComponent(path.split('/')[6])
        const { enabled } = JSON.parse(body || '{}')
        target = plugins.find((p) => p.file === file)
        if (target) target.enabled = Boolean(enabled)
      } catch {}
      return res.end(ok({ ok: Boolean(target) }))
    }
    if (/^\/api\/v1\/instances\/e2e-demo\/plugins\/[^/]+$/.test(path) && req.method === 'DELETE') {
      return res.end(ok({ ok: true }))
    }
    if (path === '/api/v1/instances/e2e-demo/plugins/check-updates' && req.method === 'POST') {
      return res.end(
        ok({
          checkedAt: new Date().toISOString(),
          skipped: { disabled: 0, overLimit: 0, noMeta: 0 },
          results: plugins.map((p) => ({
            file: p.file,
            name: p.name,
            installedVersion: p.meta?.version ?? null,
            enabled: p.enabled,
            matched: true,
            slug: p.name.toLowerCase(),
            title: p.name,
            iconUrl: null,
            latestVersion: p.meta?.version ?? '1.0.0',
            updateAvailable: false,
            hasNewer: false,
          })),
        }),
      )
    }
    if (
      /^\/api\/v1\/instances\/e2e-demo\/plugins\/market\/search$/.test(path) &&
      req.method === 'GET'
    ) {
      return res.end(ok({ hits: [], total: 0 }))
    }
    if (path === '/api/v1/instances') return res.end(ok([instanceView(req)]))
    if (path === '/api/v1/instances/e2e-demo') {
      // PUT：服务器配置更新（服务器设置弹窗的 autoRestart 用；合并白名单字段）
      if (req.method === 'PUT') {
        try {
          Object.assign(instance, JSON.parse(body || '{}'))
        } catch {}
        return res.end(ok(instance, 'Instance updated successfully'))
      }
      // DELETE：卸载（数据安全契约，与 routes/status.js 同语义）——服务器名确认由
      // 服务端强制（前端输入框只是 UX）；服务器无备份快照时还需 acknowledgeIrreversible。
      // 快照目录名用备份记录的 name 占位（mock 不建真实目录）
      if (req.method === 'DELETE') {
        let uninstallBody = {}
        try {
          uninstallBody = JSON.parse(body || '{}')
        } catch {}
        const confirmName =
          typeof uninstallBody.confirmName === 'string' ? uninstallBody.confirmName.trim() : null
        // 与服务端同口径：两侧 trim 后比对（兼容库里带首尾空白的旧服务器名）
        if (confirmName !== instance.name.trim()) {
          res.statusCode = 400
          return res.end(
            err(40016, '需在请求体提供 confirmName 且与服务器名完全一致才能卸载服务器'),
          )
        }
        const snapshots = mockBackups.filter((b) => b.instanceId === instance.id).map((b) => b.name)
        if (snapshots.length === 0 && uninstallBody.acknowledgeIrreversible !== true) {
          res.statusCode = 409
          return res.end(
            err(
              40914,
              '该服务器没有任何备份，删除后世界数据与配置不可恢复；确认后请携带 acknowledgeIrreversible=true 重试',
            ),
          )
        }
        return res.end(
          ok(
            {
              retainedBackupCount: snapshots.length,
              // 与真实契约同形：数量全量、名字只列最近 10 条
              retainedBackupNames: snapshots.slice(0, 10),
            },
            'Instance deleted',
          ),
        )
      }
      return res.end(ok(instanceView(req)))
    }
    if (path === '/api/v1/instances/e2e-demo/logs') return res.end(ok(logs))
    if (path === '/api/v1/instances/e2e-demo/command') {
      let cmd = ''
      try {
        cmd = JSON.parse(body || '{}').command ?? ''
      } catch {}
      // 带值的 gamerule 写命令走命令通道，并写回夹具的当前值：与真实服务器同语义，
      // 改完立刻反映到 /gamerules（否则「保存后重取」会把刚提交的值盖回旧值，像没生效）
      const gameruleSet = /^gamerule\s+(\S+)\s+(\S+)\s*$/i.exec(cmd)
      if (gameruleSet) {
        const entry = gamerulesLegacy.find(
          (r) => r.name === gameruleSet[1] && r.status === 'current',
        )
        if (entry) entry.value = gameruleSet[2]
        return res.end(ok('Game rule has been updated'))
      }
      // 裸 gamerule 只回一句已执行：规则的名单与当前值只从 /gamerules 交齐，
      // 命令回包不带「name = value」，前端也就不存在解析它的路径
      return res.end(ok(`已执行: ${cmd}`))
    }
    if (path === '/api/v1/instances/e2e-demo/start') return res.end(ok({ started: true }))
    if (path === '/api/v1/instances/e2e-demo/stop') return res.end(ok({ stopped: true }))
    if (path === '/api/v1/instances/e2e-demo/restart') return res.end(ok(null))
    if (path === '/api/v1/instances/e2e-demo/save') return res.end(ok(null))
    // EULA 首启闭环：部署产物服务器的同意写入 + 自动启动端点
    if (path === '/api/v1/instances/paper-a1b2c3d4/eula') return res.end(ok({ accepted: true }))
    if (path === '/api/v1/instances/paper-a1b2c3d4/start') return res.end(ok({ started: true }))

    // ── 任务域 ──
    if (path === '/api/v1/instances/e2e-demo/tasks') {
      if (req.method === 'POST') {
        const bodyObj = JSON.parse(body || '{}')
        return res.end(
          ok(
            {
              id: 99,
              instanceId: 'e2e-demo',
              name: bodyObj.name ?? '新任务',
              type: bodyObj.type ?? 'restart',
              cronExpression: bodyObj.cronExpression ?? '0 0 * * *',
              command: bodyObj.command ?? null,
              isEnabled: bodyObj.isEnabled ?? true,
              lastRunAt: null,
              nextRunAt: null,
              createdAt: now(),
              updatedAt: now(),
            },
            'Scheduled task created successfully',
          ),
        )
      }
      return res.end(ok(mockTasks))
    }
    const taskMatch = path.match(/^\/api\/v1\/tasks\/(\d+)$/)
    if (taskMatch) {
      const task = mockTasks.find((t) => t.id === Number(taskMatch[1]))
      if (req.method === 'PUT') {
        return res.end(
          ok({ ...task, ...JSON.parse(body || '{}') }, 'Scheduled task updated successfully'),
        )
      }
      if (req.method === 'DELETE') {
        return res.end(ok(null, 'Scheduled task deleted successfully'))
      }
    }
    if (path.match(/^\/api\/v1\/tasks\/(\d+)\/run$/)) {
      return res.end(ok(null, 'Task execution triggered'))
    }
    // ── 备份域（M6；虚构占位数据）──
    if (path === '/api/v1/instances/e2e-demo/backups') {
      if (req.method === 'POST') {
        return res.end(
          ok(
            {
              id: 23,
              instanceId: 'e2e-demo',
              // 与服务端默认命名同源（routes/backups.js：未传 name 时用 Backup_<本地日期>），
              // 与 createdAt 同刻生成，不再写死日期
              name: `Backup_${localDateKey()}`,
              description: null,
              type: 'manual',
              size: 0,
              status: 'creating',
              worldName: 'world',
              createdAt: now(),
              updatedAt: now(),
            },
            'Backup created successfully',
          ),
        )
      }
      return res.end(ok(mockBackups))
    }
    // 归档快照：磁盘上有、备份表里没有索引的快照目录
    if (path === '/api/v1/backups/archived' && req.method === 'GET') {
      if (mockArchivedAttached) return res.end(ok([]))
      return res.end(
        ok([
          {
            archiveId: 'paper-1a2b3c4d',
            instanceExists: false,
            snapshotCount: 3,
            usableCount: 2,
            latestMtime: '2026-09-01T00:00:00.000Z',
          },
        ]),
      )
    }
    if (/^\/api\/v1\/instances\/[^/]+\/backups\/attach$/.test(path) && req.method === 'POST') {
      // 与真实端点同门：要求管理员凭据（mock 无 Key 台账，只要求「带了凭据」）
      const attachKey = (req.headers['x-api-key'] ?? '').toString().trim()
      if (!attachKey && !bearer) {
        res.statusCode = 401
        return res.end(err(40107, '未提供访问凭据：请携带 X-API-Key 头或登录会话令牌'))
      }
      let archiveId = ''
      try {
        archiveId = String(JSON.parse(body || '{}').archiveId ?? '')
      } catch {
        archiveId = ''
      }
      if (!archiveId) {
        res.statusCode = 400
        return res.end(err(40000, 'archiveId 必填'))
      }
      mockArchivedAttached = true
      return res.end(
        ok({ attached: 2, skipped: 1 }, '已挂载 2 份归档快照（跳过 1 份：已挂载过或无法识别）'),
      )
    }
    // 取消进行中的备份/恢复（服务端 routes/backups.js POST /instances/:id/backups/cancel）
    if (/^\/api\/v1\/instances\/[^/]+\/backups\/cancel$/.test(path) && req.method === 'POST') {
      return res.end(ok({ kind: 'create', backupId: 23 }, '取消请求已发送'))
    }
    if (path.match(/^\/api\/v1\/backups\/\d+\/restore$/)) {
      // 与真实服务端同语义：恢复必须带服务器名确认（mock 的服务器名为「E2E 演示服务器」）
      let confirmName = ''
      try {
        confirmName = String(JSON.parse(body || '{}').confirmName ?? '')
      } catch {
        confirmName = ''
      }
      if (confirmName.trim() !== instance.name.trim()) {
        res.statusCode = 400
        return res.end(
          err(40017, '需在请求体提供 confirmName 且与该备份所属服务器名完全一致才能恢复'),
        )
      }
      return res.end(ok(null, 'Restore started'))
    }
    if (path.match(/^\/api\/v1\/backups\/\d+$/)) {
      if (req.method === 'DELETE') {
        return res.end(ok(null, 'Backup deleted successfully'))
      }
    }
    // ── 部署域 ──
    if (path === '/api/v1/versions') {
      const { type } = parseQuery(url)
      const verType = type || 'vanilla'
      return res.end(
        ok({
          type: verType,
          versions: ['26.2', '1.21.4', '1.21.1', '1.20.6', '1.20.4', '1.19.4'],
          ...(verType === 'fabric' ? { loaders: ['0.16.10', '0.16.9', '0.15.11'] } : {}),
        }),
      )
    }
    if (path === '/api/v1/instances/deploy' && req.method === 'POST') {
      return res.end(
        ok(
          {
            id: 'paper-a1b2c3d4',
            name: '新部署服务器',
            type: 'paper',
            mcVersion: '1.21.4',
            javaVersion: '21',
            path: '/mock/instances/paper-a1b2c3d4',
            maxMemory: '2G',
            warnings: [],
            started: true,
          },
          'Instance deployed successfully',
        ),
      )
    }
    // 部署进度兜底快照（对齐 @mc-commander/schemas deployStatusResponseSchema）：
    // 默认空态；?active=1 或 ?mockInFlight=1 返回在途快照（后者由面板按
    // localStorage 场景开关追加，供 e2e 复现「刷新/断线后服务端仍在部署」；
    // 不保存服务端状态 → 用例之间零串扰）。结构占位虚构数据。
    if (path === '/api/v1/instances/deploy/status') {
      const q = parseQuery(url)
      if (q.active === '1' || q.mockInFlight === '1') {
        return res.end(
          ok({
            deploying: true,
            instanceId: 'paper-a1b2c3d4',
            instanceName: '新部署服务器',
            type: 'paper',
            mcVersion: '1.21.4',
            stage: 'download',
            percent: 0.45,
            transferred: 52_428_800,
            total: 104_857_600,
            updatedAt: Date.now(),
          }),
        )
      }
      return res.end(ok({ deploying: false }))
    }
    // mock 专用控制端点：把「场景态」复位到默认。mock 状态是进程级共享的，制造场景态的
    // 用例必须在 finally 里调它——但**按域复位**（body `{ only: 'upgrade' | 'archive' |
    // 'readonly' }`）：全量复位会把并行 spec 正在用的场景态一起清掉（归档用例刚断言
    // 「挂载后清点收敛」，升级用例的 finally 一复位就又让归档冒出来）。不传 only 时全量复位
    if (path === '/api/v1/mock/reset' && req.method === 'POST') {
      /** @type {string | null} */
      let only = null
      try {
        const parsed = JSON.parse(body || '{}')
        // 显式传了 only 但取值不认识（含非字符串）：什么都不复位——写错域名的用例
        // 会看到「复位没生效」，而不是悄悄把并行 spec 的场景态全清掉
        if (Object.prototype.hasOwnProperty.call(parsed, 'only')) only = String(parsed.only)
      } catch {}
      const knownOnly =
        only === null ||
        ['upgrade', 'readonly', 'archive', 'notifications', 'preferences'].includes(only)
      if (!knownOnly) return res.end(ok({ only, reset: 'none' }))
      if (only === null || only === 'upgrade') upgradeInFlight = null
      if (only === null || only === 'readonly') mockReadonlyConfigured = false
      if (only === null || only === 'archive') mockArchivedAttached = false
      if (only === null || only === 'notifications') {
        for (const n of notifications) n.readAt = null
      }
      if (only === null || only === 'preferences') panelPreferences = {}
      return res.end(ok({ only, reset: only ?? 'all' }))
    }
    // 强制断开全部 WS 连接（mock 专用控制端点：e2e 复现「实时通道断开」边沿，HTTP 不动）
    if (path === '/api/v1/instances/deploy/drop-ws' && req.method === 'POST') {
      // 按请求头分组断开（两侧都不带分组头时即『断开全部无分组连接』＝旧行为）
      const group = wsGroupOf(req)
      let dropped = 0
      for (const s of wsSockets) {
        if ((s.mockWsGroup ?? '') !== group) continue
        s.destroy()
        wsSockets.delete(s)
        dropped += 1
      }
      return res.end(ok({ dropped }))
    }
    // 取消在途部署（对齐服务端 POST /instances/deploy/cancel）：受理后按真实链路
    // 补一条 cancelled 终态进度事件——前端据此从「部署中」切到「已取消」视图，
    // 只回 HTTP 而不发事件会让用例停在「正在取消…」（真实服务端不会）
    // MC 世界格式升级（真实形态是服务端经 MSMP 自己推送，没有 REST 触发点）：
    // 这里给一个**按需单发**的构造端点，让用例精确控制时间轴，不必与定时器赛跑。
    // progress 用真机量纲（0..1 的分数，见契约 wsWorldUpgradePayloadSchema）。
    if (path === '/api/v1/instances/e2e-demo/world-upgrade/emit' && req.method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        payload = {}
      }
      const state = payload.state ?? 'progress'
      const instanceId = String(payload.instanceId ?? 'e2e-demo')
      const group = wsGroupOf(req)
      broadcastWs('worldUpgrade', { state, progress: payload.progress ?? null }, instanceId, group)
      // 跃迁同步落一条收件箱事实（真实服务端由 catalog 产出），再发全局失效信号
      const upgradeFact = {
        started: {
          type: 'worldUpgradeStart',
          severity: 'warning',
          title: '服务器正在升级世界存档格式，期间可能无法连接',
        },
        finished: {
          type: 'worldUpgradeComplete',
          severity: 'info',
          title: '世界存档格式升级完成',
        },
        failed: {
          type: 'worldUpgradeFailed',
          severity: 'critical',
          title: '世界存档格式升级失败',
        },
      }[state]
      if (upgradeFact) {
        const ts = now()
        notifications.push({
          id: Math.max(0, ...notifications.map((n) => n.id)) + 1,
          instanceId,
          category: 'ops',
          body: null,
          groupKey: `${instanceId}:ops`,
          remind: true,
          anomaly: true,
          correlationId: null,
          actor: 'system',
          occurredAt: ts,
          createdAt: ts,
          readAt: null,
          mockGroup: group,
          ...upgradeFact,
        })
        broadcastWs('notificationsChanged', { reason: 'new' }, undefined, group)
      }
      return res.end(ok({ emitted: true }))
    }
    if (path === '/api/v1/instances/deploy/cancel' && req.method === 'POST') {
      let requestedId = ''
      try {
        requestedId = String(JSON.parse(body || '{}').instanceId ?? '')
      } catch {
        requestedId = ''
      }
      const instanceId = requestedId || 'paper-a1b2c3d4'
      const group = wsGroupOf(req)
      broadcastWs(
        'deployProgress',
        {
          stage: 'cancelled',
          percent: 0,
          transferred: 0,
          total: 0,
          instanceId,
          instanceName: '新部署服务器',
        },
        undefined,
        group,
      )
      broadcastWs(
        'deployCancelled',
        { stage: 'cancelled', instanceId, instanceName: '新部署服务器' },
        undefined,
        group,
      )
      return res.end(ok({ instanceId, cancelled: true }, 'Deployment cancellation requested'))
    }
    // ── 升级域──
    // 受理后按真实链路补发进度事件：前端据 WS 事件进入「升级中」视图（只回 HTTP 不发事件
    // 会让用例停在初始表单，真实服务端不会）
    if (path === '/api/v1/instances/e2e-demo/upgrade' && req.method === 'POST') {
      let target = '26.2'
      try {
        target = String(JSON.parse(body || '{}').mcVersion ?? target)
      } catch {
        target = '26.2'
      }
      upgradeInFlight = { stage: 'download', detail: '正在下载新版本服务端…' }
      const group = wsGroupOf(req)
      broadcastWs(
        'upgradeProgress',
        {
          instanceId: 'e2e-demo',
          stage: 'backup',
          percent: 0,
          detail: '正在创建备份…',
          timestamp: Date.now(),
        },
        'e2e-demo',
        group,
      )
      broadcastWs(
        'upgradeProgress',
        {
          instanceId: 'e2e-demo',
          stage: 'download',
          percent: 40,
          detail: '正在下载新版本服务端…',
          timestamp: Date.now(),
        },
        'e2e-demo',
        group,
      )
      res.statusCode = 202
      return res.end(
        ok({
          message: 'Upgrade started',
          instanceId: 'e2e-demo',
          mcVersion: target,
          type: 'vanilla',
        }),
      )
    }
    if (path === '/api/v1/instances/e2e-demo/upgrade/status') {
      if (!upgradeInFlight) return res.end(ok({ upgrading: false }))
      return res.end(
        ok({
          upgrading: true,
          instanceId: 'e2e-demo',
          percent: 40,
          timestamp: Date.now(),
          ...upgradeInFlight,
        }),
      )
    }
    if (path === '/api/v1/instances/e2e-demo/upgrade/cancel' && req.method === 'POST') {
      if (!upgradeInFlight) {
        res.statusCode = 409
        return res.end(err(40908, 'No upgrade in progress for this instance'))
      }
      const detail = '已取消，服务器保持 1.21.4'
      upgradeInFlight = null
      const group = wsGroupOf(req)
      broadcastWs(
        'upgradeProgress',
        { instanceId: 'e2e-demo', stage: 'cancelled', percent: 0, detail, timestamp: Date.now() },
        'e2e-demo',
        group,
      )
      broadcastWs(
        'upgradeCancelled',
        {
          instanceId: 'e2e-demo',
          instanceName: 'E2E 演示服务器',
          stage: 'cancelled',
          detail,
          timestamp: Date.now(),
        },
        'e2e-demo',
        group,
      )
      return res.end(
        ok({ instanceId: 'e2e-demo', cancelled: true }, 'Upgrade cancellation requested'),
      )
    }

    // 性能快照：一条端点覆盖 perf 与 jfr 两档（请求体 kind 决定返回哪份 detail）。
    // 采集在真服务端要等 10–15 秒，mock 直接返回即可——e2e 验的是入口与呈现链路，
    // 不是服务端的采集时序（时序由服务端单测用假定时器覆盖）。
    const perfMatch = /^\/api\/v1\/instances\/([^/]+)\/perf\/snapshot$/.exec(path)
    if (perfMatch && req.method === 'POST') {
      // 服务器不存在必须与真服务端同答（404）：mock 对任意 id 都回一份合法快照时，
      // 前端「把请求打到错的服务器上」这类缺陷在 e2e 里永远绿
      if (perfMatch[1] !== instance.id) {
        res.statusCode = 404
        return res.end(err(40401, '服务器不存在'))
      }
      // 复用顶层已聚合好的 body：再注册一次 req.on('data')/'end' 会永远等不到第二次 end，
      // 请求挂住直到超时（真实症状是「请求的资源不存在」，因为挂起的请求被 404 兜底接走）
      let kind = 'perf'
      try {
        kind = JSON.parse(body || '{}').kind ?? 'perf'
      } catch {
        // 非法请求体按缺省档处理：mock 不承担校验职责
      }
      if (kind === 'jfr') {
        return res.end(
          ok({
            ...PERF_SNAPSHOT,
            kind: 'jfr',
            windowMs: 15368,
            perf: null,
            jfr: {
              durationMs: 15368,
              gcCount: 2,
              gcOverheadPercent: 0.015,
              gcTotalDurationMs: 236,
              allocationRateMiBPerSecond: 0.07,
              cpuJvmAveragePercent: 0.0003,
              tickAverageMs: 0.163,
              tickMaxMs: 0.163,
            },
            verdict: {
              level: 'healthy',
              headline: '没发现垃圾回收压力：GC 开销很低',
              detail: '窗口内 GC 开销 0.02%，累计 236 ms。',
              findings: [{ label: 'GC 开销占比', value: '0%', hint: '窗口内共 2 次回收' }],
            },
            archivePath: 'debug/jfr-report-server-2026-10-07-092000.json',
          }),
        )
      }
      return res.end(ok(PERF_SNAPSHOT))
    }

    // ── 世界/属性域 ──
    if (path === '/api/v1/instances/e2e-demo/world') return res.end(ok(worldInfo))
    // 上一代存档回退：GET 报可用性，POST 走确认 + 返回安全副本名
    if (/^\/api\/v1\/instances\/[^/]+\/world-rollback$/.test(path)) {
      if (req.method === 'GET') {
        return res.end(
          ok({
            levelDat: {
              exists: true,
              sizeBytes: 4096,
              modifiedAt: '2026-12-02T08:00:00.000Z',
            },
            levelDatOld: {
              exists: true,
              sizeBytes: 4000,
              modifiedAt: '2026-12-02T07:00:00.000Z',
            },
            levelDatNew: { exists: false, sizeBytes: null, modifiedAt: null },
            restorable: !instanceView(req).isRunning,
            reason: instanceView(req).isRunning ? 'server_running' : null,
          }),
        )
      }
      if (req.method === 'POST') {
        let confirm = false
        try {
          confirm = JSON.parse(body || '{}').confirm === true
        } catch {
          // 非法请求体按未确认处理
        }
        if (instanceView(req).isRunning) {
          res.statusCode = 409
          return res.end(
            JSON.stringify({
              status: 'error',
              code: 40003,
              message: '请先停止服务器，再回退上一代存档',
              details: null,
              timestamp: now(),
            }),
          )
        }
        if (confirm) {
          return res.end(
            ok({
              restored: true,
              worldName: 'world',
              safetyFile: 'level.dat.before-rollback-2026-12-02T08-00-00-000Z',
              restoredAt: '2026-12-02T08:00:00.000Z',
            }),
          )
        }
      }
      res.statusCode = 400
      return res.end(
        JSON.stringify({ status: 'error', code: 40000, message: '需确认 confirm=true' }),
      )
    }
    // 线程转储：给一段固定的线程栈样本（不真的给 JVM 发信号）
    if (/^\/api\/v1\/instances\/[^/]+\/thread-dump$/.test(path)) {
      return res.end(
        ok({
          state: 'collected',
          pid: 4242,
          lines: [
            'Full thread dump OpenJDK 64-Bit Server VM (25.0.1+8-LTS mixed mode, sharing):',
            '',
            '"Server thread" #1 RUNNABLE',
            '  at net.minecraft.server.MinecraftServer.tickServer(MinecraftServer.java:1234)',
            'JNI global refs: 42, weak refs: 0',
          ],
          checkedAt: '2026-12-02T09:00:00.000Z',
        }),
      )
    }
    // Server List Ping：帮助页「免配置状态探测」按一次给固定样本（不真的连端口）
    if (/^\/api\/v1\/instances\/[^/]+\/log-search$/.test(path)) {
      const q = new URL(url, 'http://x').searchParams.get('q') ?? ''
      return res.end(
        ok({
          query: q,
          scannedFiles: 3,
          matches: [
            {
              file: '2026-12-01-1.log.gz',
              line: 42,
              text: `[Server thread/ERROR]: ${q} 示例错误`,
            },
          ],
          truncated: false,
        }),
      )
    }
    if (/^\/api\/v1\/instances\/[^/]+\/server-ping$/.test(path)) {
      return res.end(
        ok({
          state: 'ok',
          latencyMs: 12,
          version: { name: 'Paper 1.21.4', protocol: 769 },
          players: {
            online: 3,
            max: 20,
            sample: [
              { id: '11111111-1111-1111-1111-111111111111', name: 'Steve' },
              { id: '22222222-2222-2222-2222-222222222222', name: 'Alex' },
            ],
          },
          motd: 'E2E 演示服务器',
          checkedAt: '2026-12-02T09:00:00.000Z',
        }),
      )
    }
    // 单份产物（崩溃历史第一条的完整解析）：帮助页「完整诊断」与仪表盘崩溃指引条都读它。
    // 指定了别的文件名 ⇒ null，模拟「旧产物已被轮转清理」
    if (/^\/api\/v1\/instances\/[^/]+\/crash-report$/.test(path)) {
      const file = new URL(url, 'http://x').searchParams.get('file')
      if (file && file !== CRASH_ARTIFACT.fileName) return res.end(ok(null))
      return res.end(ok(CRASH_ARTIFACT))
    }

    // 崩溃历史：给两条（一条崩溃报告、一条 JVM 崩溃日志）——排障页的「崩溃历史」与自检项
    // 都需要它；都给空的话那两块在 e2e 与截图里永远只剩空态
    if (/^\/api\/v1\/instances\/[^/]+\/crash-reports$/.test(path)) {
      return res.end(
        ok({ items: CRASH_HISTORY_ITEMS, total: CRASH_HISTORY_ITEMS.length, hasMore: false }),
      )
    }

    // 面板自身错误日志：给两条（一条 ERROR 一条 WARN），否则「面板错误卡」在 e2e 与截图里永不出现
    if (path === '/api/v1/system-errors') {
      const limit = Number(new URL(url, 'http://x').searchParams.get('limit') ?? 20)
      const entries = [
        {
          time: '2026-10-05T07:20:11.000Z',
          level: 'ERROR',
          message:
            '升级服务器失败：jar 校验不通过\n  at verifyJar (services/upgrade.service.js:120)',
        },
        // 两条都用 ERROR：写入侧只在 level==='error' 时落盘，这个文件里不会出现 WARN 行
        {
          time: '2026-10-05T06:02:44.000Z',
          level: 'ERROR',
          message: '备份校验失败：文件摘要不匹配',
        },
      ]
      return res.end(
        ok({
          readState: 'ok',
          available: true,
          entries: entries.slice(0, limit),
          hasMore: false,
          logFile: '/srv/panel/data/logs/error.log',
        }),
      )
    }

    if (path === '/api/v1/instances/e2e-demo/properties') {
      if (req.method === 'PUT') {
        return res.end(ok({ restartRequired: [] }, 'Properties updated'))
      }
      return res.end(ok(properties))
    }

    // 游戏规则写入（PUT /instances/:id/gamerules/:name）：与真实服务端同语义，
    // 写回夹具的当前值，保存后的重取才会看到刚提交的值
    const gameruleSetMatch = path.match(/^\/api\/v1\/instances\/([^/]+)\/gamerules\/([^/]+)$/)
    if (gameruleSetMatch && req.method === 'PUT') {
      const name = decodeURIComponent(gameruleSetMatch[2])
      const value = String(JSON.parse(body || '{}').value ?? '')
      const entry = gamerulesLegacy.find((r) => r.name === name && r.status === 'current')
      if (!entry) return res.end(ok({ name, value, channel: 'msmp' }))
      entry.value = value
      return res.end(ok({ name, value, channel: 'msmp' }))
    }

    // 游戏规则快照（名单与当前值都由服务器自述，前端不解析命令回包）。
    // 默认回 RCON 逐条读值那一档，三态样本见 gamerulesLegacy。
    // 两条场景态都按请求头逐请求覆写、不落进程级开关——mock 被并行 spec 共享，
    // 服务器级开关会把别的 spec 正在断言的规则列表改脏（与 x-mock-instance-running 同一范式）
    const gamerulesMatch = path.match(/^\/api\/v1\/instances\/([^/]+)\/gamerules$/)
    if (gamerulesMatch && req.method === 'GET') {
      const sourceScenario = req.headers['x-mock-gamerules-source']
      // 两条通道都不可用：source='none' 且**不带** rosterFailed——那个字段专指
      // 「通道通、这一问没答上来」，混进来会让界面把连接问题报成「重试即可」
      if (sourceScenario === 'none') {
        return res.end(ok({ source: 'none', rules: [] }))
      }
      // 通道通、名单查询失败：source 仍是实际通道，空 rules + rosterFailed
      if (sourceScenario === 'roster-failed') {
        return res.end(ok({ source: 'rcon', rules: [], rosterFailed: true }))
      }
      return res.end(ok({ source: 'rcon', rules: gamerulesLegacy }))
    }

    // ── 文件域 ──
    if (path === '/api/v1/instances/e2e-demo/files/content') {
      const { path: filePath } = parseQuery(url)
      if (req.method === 'PUT') {
        return res.end(
          ok({ path: filePath, size: 1024, modifiedAt: now() }, 'File saved successfully'),
        )
      }
      const name = filePath.split('/').filter(Boolean).pop() || 'server.properties'
      return res.end(
        ok({
          path: filePath,
          name,
          size: 1024,
          content: serverPropertiesText,
          encoding: 'utf-8',
          modifiedAt: now(),
        }),
      )
    }
    if (path === '/api/v1/instances/e2e-demo/files') {
      if (req.method === 'DELETE') {
        return res.end(ok(null, 'File/directory deleted successfully'))
      }
      const { path: dirPath } = parseQuery(url)
      return res.end(ok(dirPath === '/world' ? worldDirList : rootFileList))
    }

    // ── 审计域（操作日志 + 命令历史：action/时间过滤 + order 排序 + 分页信封）──
    if (path === '/api/v1/audit-logs' || path === '/api/v1/command-history') {
      const q = parseQuery(url)
      // 对齐真服务端口径：SQLite CURRENT_TIMESTAMP = UTC「YYYY-MM-DD HH:MM:SS」（空格分隔，
      // 无时区标记）；ISO「T」分隔会与前端按该口径构造的 startTime/endTime 字符串比较失配
      const hoursAgo = (h) =>
        new Date(Date.now() - h * 3600000).toISOString().replace('T', ' ').slice(0, 19)
      const auditLogs = [
        {
          id: 1,
          instanceId: 'e2e-demo',
          action: 'INSTANCE_START',
          targetType: 'instance',
          targetId: 'e2e-demo',
          detail: { reason: '手动启动' },
          source: 'web',
          createdAt: hoursAgo(30),
        },
        {
          id: 2,
          instanceId: 'e2e-demo',
          action: 'PLAYER_OP',
          targetType: 'player',
          targetId: 'Steve',
          detail: { by: 'admin' },
          source: 'rcon',
          createdAt: hoursAgo(20),
        },
        {
          id: 3,
          instanceId: 'e2e-demo',
          action: 'CONFIG_CHANGE',
          targetType: 'properties',
          targetId: 'server.properties',
          detail: { key: 'view-distance', from: '10', to: '12' },
          source: 'web',
          createdAt: hoursAgo(8),
        },
        {
          id: 4,
          instanceId: 'e2e-demo',
          action: 'PLAYER_KICK',
          targetType: 'player',
          targetId: 'Alex',
          detail: { reason: '违规行为' },
          source: 'web',
          createdAt: hoursAgo(2),
        },
        {
          id: 5,
          instanceId: 'e2e-demo',
          action: 'BACKUP_CREATE',
          targetType: 'backup',
          targetId: 'backup-demo',
          detail: { sizeBytes: 1048576 },
          source: 'cron',
          createdAt: hoursAgo(1),
        },
      ]
      const commandHistory = [
        {
          id: 1,
          instanceId: 'e2e-demo',
          command: 'list',
          source: 'web',
          success: true,
          response: 'There are 3 of a max of 20 players online',
          durationMs: 42,
          createdAt: hoursAgo(3),
        },
        {
          id: 2,
          instanceId: 'e2e-demo',
          command: 'time set day',
          source: 'web',
          success: true,
          response: 'Set the time to 1000',
          durationMs: 18,
          createdAt: hoursAgo(2.5),
        },
        {
          id: 3,
          instanceId: 'e2e-demo',
          command: 'gamemode creative Steve',
          source: 'web',
          success: false,
          response: 'No player was found',
          durationMs: 21,
          createdAt: hoursAgo(2),
        },
        {
          id: 4,
          instanceId: 'e2e-demo',
          command: 'say hello',
          source: 'rcon',
          success: true,
          response: null,
          durationMs: 9,
          createdAt: hoursAgo(1),
        },
      ]
      const isAudit = path === '/api/v1/audit-logs'
      // 两个域的形状不同（审计有 action/targetType，命令历史有 command/success），
      // 共用一张表只为复用同一套分页/排序；就地标注为「任一侧的条目」避免联合类型互斥
      /** @type {Array<Record<string, any> & { createdAt: string }>} */
      let list = isAudit ? auditLogs : commandHistory
      if (isAudit && q.action) list = list.filter((l) => l.action === q.action)
      if (q.startTime) list = list.filter((l) => l.createdAt >= q.startTime)
      if (q.endTime) list = list.filter((l) => l.createdAt <= q.endTime)
      // order：asc 正序 / desc 倒序（缺省倒序，对齐 audit.model.js ORDER BY id 方向）
      if (q.order === 'asc') list = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      else list = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      const page = Math.max(1, parseInt(q.page) || 1)
      const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize) || 20))
      const total = list.length
      return res.end(
        JSON.stringify({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: list.slice((page - 1) * pageSize, page * pageSize),
          pagination: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) || 1 },
          timestamp: now(),
        }),
      )
    }

    // ── 玩家域 ──
    if (path === '/api/v1/instances/e2e-demo/players') return res.end(ok(players))
    if (path === '/api/v1/instances/e2e-demo/players/bans') return res.end(ok(bans))
    if (path === '/api/v1/instances/e2e-demo/players/bans/Charlie/pardon') return res.end(ok(null))
    const detailsMatch = path.match(/^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/details$/)
    if (detailsMatch) {
      const found = players.find((p) => p.name === detailsMatch[1])
      if (found && new URL(url, 'http://x').searchParams.get('fields') === 'respawn') {
        const { name, isOnline, sessionId, statsVersion, respawnKnown, respawnPoint, spawnPoint } =
          found
        return res.end(
          ok({ name, isOnline, sessionId, statsVersion, respawnKnown, respawnPoint, spawnPoint }),
        )
      }
      if (found) return res.end(ok(found))
      res.statusCode = 404
      return res.end(
        JSON.stringify({
          status: 'error',
          code: 40403,
          message: '玩家不存在',
          details: null,
          timestamp: now(),
        }),
      )
    }
    const opMatch = path.match(/^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/op$/)
    if (opMatch) return res.end(ok(null))
    const kickMatch = path.match(/^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/kick$/)
    if (kickMatch) return res.end(ok(null))
    const banMatch = path.match(/^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/ban$/)
    if (banMatch) return res.end(ok({ expiresAt: Date.now() + 3600000 }))
    const pardonMatch = path.match(/^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/pardon$/)
    if (pardonMatch) return res.end(ok(null))
    const whitelistAddMatch = path.match(
      /^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/whitelist\/add$/,
    )
    if (whitelistAddMatch) return res.end(ok(null))
    const whitelistRemoveMatch = path.match(
      /^\/api\/v1\/instances\/e2e-demo\/players\/([^/]+)\/whitelist$/,
    )
    if (whitelistRemoveMatch) return res.end(ok(null))

    res.statusCode = 404
    res.end(
      JSON.stringify({
        status: 'error',
        code: 40400,
        message: 'Not found',
        details: null,
        timestamp: now(),
      }),
    )
  })
})

// ── 最小 WS 端点（对齐真实服务端契约）──────────────────────────────
// 与真实端一致支持两条鉴权通道——①subprotocol 携带凭据（向后兼容）；
// ②首帧消息 auth（客户端主线）：无凭据握手放行，第一条消息必须是
// {type:'auth', ...}，回执 {type:'auth', ok:true} 后才接受订阅
// （e2e 专用令牌恒放行——mock 不做凭据校验）
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const authProtocol = (protocols) =>
  protocols.find(
    (p) => p.startsWith('mc-commander-apikey.') || p.startsWith('mc-commander-session.'),
  ) ?? null

/** 帧解码：客户端→服务端仅小载荷文本帧（subscribe/ping），掩码必处理 */
function decodeFrame(buf) {
  if (buf.length < 2) return null
  const opcode = buf[0] & 0x0f
  let len = buf[1] & 0x7f
  let off = 2
  if (len === 126) {
    if (buf.length < 4) return null
    len = buf.readUInt16BE(2)
    off = 4
  } else if (len === 127) {
    if (buf.length < 10) return null
    len = Number(buf.readBigUInt64BE(2))
    off = 10
  }
  const masked = (buf[1] & 0x80) !== 0
  let mask = null
  if (masked) {
    mask = buf.subarray(off, off + 4)
    off += 4
  }
  const payload = buf.subarray(off, off + len)
  if (masked) {
    const unmasked = Buffer.from(payload)
    const maskBytes = /** @type {Buffer} */ (/** @type {unknown} */ (mask))
    for (let i = 0; i < unmasked.length; i++) unmasked[i] ^= maskBytes[i & 3]
    return { opcode, text: unmasked.toString('utf8') }
  }
  return { opcode, text: payload.toString('utf8') }
}

/** 帧编码：服务端→客户端文本帧不掩码 */
function encodeTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

/** 触发请求所属的 WS 连接分组（REST 与握手同源取头；无头即无分组） */
function wsGroupOf(req) {
  return String(req.headers['x-mock-ws-group'] ?? '')
}

/** 向**同分组**的在线连接推送一条事件（mock 侧模拟服务端广播；构造端点在请求处理期调用）。
 * 分组取触发请求的 x-mock-ws-group——并行 spec 各连各的，广播不跨 spec 串场
 * （详见文件头「WS 连接分组」） */
function broadcastWs(type, data, instanceId, group = '') {
  const frame = encodeTextFrame(
    JSON.stringify({ type, ...(instanceId ? { instanceId } : {}), data, timestamp: Date.now() }),
  )
  for (const s of wsSockets) {
    if ((s.mockWsGroup ?? '') !== group) continue
    try {
      s.write(frame)
    } catch {
      wsSockets.delete(s)
    }
  }
}

const wsSockets = new Set()

/**
 * WS 握手后挂到 socket 上的逐连接场景态：分组名与运行态覆写随握手请求头携带，
 * 只在 mock 内部使用（Node 的 Duplex 类型没有这两个字段）。
 * @typedef {import('node:net').Socket & { mockWsGroup?: string, mockInstance?: ReturnType<typeof instanceView> }} MockWsSocket
 */
server.on(
  'upgrade',
  (/** @type {import('node:http').IncomingMessage} */ req, /** @type {MockWsSocket} */ socket) => {
    const url = req.url ?? ''
    if (!url.startsWith('/ws')) return socket.destroy()
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const chosen = authProtocol(protocols)
    const firstFrameAuth = !chosen // 无凭据握手 → 走首帧鉴权通道（客户端主线）
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n` +
        `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        (chosen ? `Sec-WebSocket-Protocol: ${chosen}\r\n` : '') +
        `\r\n`,
    )
    socket.setNoDelay(true)
    // WS 连接分组：drop-ws 这类「断开实时通道」的场景只该断自己那一组，不能把同轮
    // 其它 spec 正常断言的连接一起掐掉（实测它确实打到过别的 spec）。分组随握手请求头
    // 携带（Playwright 的 extraHTTPHeaders 会带到 WS 握手，已实测）
    socket.mockWsGroup = String(req.headers['x-mock-ws-group'] ?? '')
    // 逐连接场景态：握手请求头携带的覆写在 status 快照里沿用（与 REST 同源）
    socket.mockInstance = instanceView(req)
    // 首帧鉴权状态（对齐真实端：鉴权前收到非 auth 消息即断连）
    let authed = !firstFrameAuth
    wsSockets.add(socket)
    socket.on('data', (buf) => {
      // 一个 TCP 段可能含多帧（客户端限速下实际只有单帧，够用）
      let frame
      try {
        frame = decodeFrame(buf)
      } catch {
        return
      }
      if (!frame || frame.opcode !== 0x1) return
      let msg
      try {
        msg = JSON.parse(frame.text)
      } catch {
        return
      }
      if (msg.type === 'auth') {
        // 首帧鉴权回执（mock 恒放行）：与真实端一致——收到 auth 才回执 ok
        if (authed) return
        authed = true
        socket.write(
          encodeTextFrame(JSON.stringify({ type: 'auth', ok: true, timestamp: Date.now() })),
        )
        return
      }
      // 鉴权前收到非 auth 消息：与真实端一致断连（暴露鉴权前发消息的客户端回归）
      if (!authed) return socket.destroy()
      if (msg.type === 'ping') {
        socket.write(encodeTextFrame(JSON.stringify({ type: 'pong', timestamp: Date.now() })))
        return
      }
      if (msg.type === 'subscribe' && msg.instanceId) {
        // 订阅即回 status 快照（对齐 websocket.js subscribe 分支）
        socket.write(
          encodeTextFrame(
            JSON.stringify({
              type: 'statusSnapshot',
              instanceId: msg.instanceId,
              data: {
                status: socket.mockInstance?.isRunning ? 'running' : 'stopped',
                isRunning: socket.mockInstance?.isRunning ?? false,
                startupState: socket.mockInstance?.startupState ?? 'stopped',
                players: socket.mockInstance?.players ?? [],
                tps: socket.mockInstance?.tps ?? null,
              },
              timestamp: Date.now(),
            }),
          ),
        )
      }
    })
    socket.on('close', () => wsSockets.delete(socket))
    socket.on('error', () => wsSockets.delete(socket))
  },
)

server.listen(PORT, () => {
  console.log(`[mock-server] listening on http://localhost:${PORT}`)
})
