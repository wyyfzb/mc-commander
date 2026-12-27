/**
 * MSMP 通知面（一期）：常驻连接 + 只接两族事件。
 *
 * 与 `msmp-client.js` 的分工：那个模块做**请求/响应**（用完即断，握手成本可忽略），
 * 本模块做**推送**——推送必须常驻，因为服务端只往「已建立的连接」上广播。
 *
 * 协议事实（**全部为实机实测**，MC 26.3；不是照文档推的）：
 * - **无需订阅调用**：连上就推。实测连接后不做任何调用，服务端自身的自动保存照样
 *   推来 `server/saving` → `server/saved`。
 * - **通知是 JSON-RPC 通知的形态**：带 `method`、**没有 `id`**；零参通知的 `params`
 *   **整个键缺席**（不是 `null` 也不是 `[]`）⇒ 消费方必须 `params ?? null`，
 *   否则会像我第一次探针那样直接 `undefined.slice()` 崩掉。
 * - `minecraft:server/save` 需**一个必填布尔** `flush`（`params: [true]`），
 *   传 `[]` 会回 `Invalid params: Expected exactly one element`。
 * - **通知的参数是「位置参数数组」**，不是具名对象：实测一次真实世界升级推来
 *   `world/upgrade_started`（无 params）、`world/upgrade_progress`（**`params: [0]`**）、
 *   `world/upgrade_finished`（无 params）。这一点我最初读 `rpc.discover` 时理解错了——
 *   它的 `params: [{name:'progress', …}]` 是**位置**列表，不是对象字段表；
 *   照对象读会**永远取到 null**（进度条恒空），而且单测用自造的 `{progress: 0.5}` 还测不出来。
 * - `rpc.discover` 实测列出 89 个方法，其中通知 25 个（本模块只接其中 8 个）。
 *
 * **一期白名单＝实测确认「stdout 没有对应用户可见事件」的那些**。这个范围比原计划窄，
 * 是查了输出解析器之后收窄的（原计划写的「两族都与 stdout 零冲突」**不成立**）：
 *
 * | 通知 | stdout 是否已有对应用户可见事件 |
 * | --- | --- |
 * | `world/upgrade_*` | **无** ✓（唯一真正零冲突、且面板今天零能力的一族） |
 * | `server/stopping` | **无** ✓（解析器未接停机行） |
 * | `server/started` | **有**：解析器 `Done (…)` → `status: {event:'ready'}`（output-parser.js 的存档段） |
 * | `server/saving` / `saved` | **有**：解析器 `Saved the game` → `status: {event:'save'}` |
 *
 * ⇒ 有 stdout 对应物的三条**不进一期**：接了就是两个来源报同一件事，而「谁优先、谁在什么
 * 条件下禁用」正是二期要先定的去重策略。一期刻意只接**构造上不可能重复计数**的那些。
 *
 * ⚠️ 命名上要与面板自己的**jar 升级**区分开：`world/upgrade_*` 是 **MC 世界格式升级**，
 * 与 `INSTANCE_UPGRADE`（换服务端 jar / MC 版本）是两件事。事件名刻意不叫
 * `upgradeProgress`——那个名字已经被面板自己的升级流程占用，同名会让两个来源互相打架。
 */

import { WebSocket } from 'ws';
import { reconcileSavedDeaths } from './game-events.js';
import { logger } from '../../utils/logger.js';

/**
 * 接入的通知（一期两族 + 二期：名单族与 `started|saving|saved`）。
 *
 * 二期接入后，与 stdout 的**去重**靠三条各自成立的机制，而不是「谁先到谁赢」：
 * - 名单族 → 走 `_registerPlayerJoin` / `_handlePlayerLeave` 这两个**幂等**入口
 *   （与日志解析、名单对账同一份实现）⇒ 两个来源同报一次也只登记一次；
 * - `server/saved` → 与 stdout 的 `Saved the game` 是同一次保存，stdout 侧在推送在线时
 *   不再发 `status: save`（见 `output-parser.js`）；`saving` 没有 stdout 对应物，无需去重；
 * - `server/started` 通常**收不到**：推送面是在服务器 `Done` 之后才开始守通道的，
 *   故 stdout 的 `Done` 仍是面板「就绪」的权威来源，**不**因推送在线而禁用。
 */
export const MSMP_NOTIFICATION_ALLOWLIST = new Set([
  // 世界格式升级：面板今天完全无法呈现的能力，且 stdout 无对应物
  'minecraft:notification/world/upgrade_started',
  'minecraft:notification/world/upgrade_progress',
  'minecraft:notification/world/upgrade_finished',
  'minecraft:notification/world/upgrade_failed',
  // 停机：stdout 侧解析器没接，故也不重复
  'minecraft:notification/server/stopping',
  // 服务器状态：只更新状态，不生成通知条目
  'minecraft:notification/server/started',
  'minecraft:notification/server/saving',
  'minecraft:notification/server/saved',
  // 在线名单：立即登记加入/离开，不再等下一轮对账
  'minecraft:notification/gamerules/updated',
  'minecraft:notification/players/joined',
  'minecraft:notification/players/left',
  // 官方名单变化（白名单/管理员/封禁/IP 封禁）
  'minecraft:notification/allowlist/added',
  'minecraft:notification/allowlist/removed',
  'minecraft:notification/operators/added',
  'minecraft:notification/operators/removed',
  'minecraft:notification/bans/added',
  'minecraft:notification/bans/removed',
  'minecraft:notification/ip_bans/added',
  'minecraft:notification/ip_bans/removed',
]);

/**
 * 名单变化的解析表：方法 → `{ list, action }`。
 * 载荷形态**逐条实测**（26.3），不是照 schema 推的——`rpc.discover` 把 `ip_bans/*` 的字段
 * 也叫 `player`，实际一个是 `{ip,…}`、另一个是**裸字符串**；`bans/removed` 反倒是 player 对象。
 */
const NAME_LIST_METHODS = {
  'minecraft:notification/allowlist/added': { list: 'allowlist', action: 'added' },
  'minecraft:notification/allowlist/removed': { list: 'allowlist', action: 'removed' },
  'minecraft:notification/operators/added': { list: 'operators', action: 'added' },
  'minecraft:notification/operators/removed': { list: 'operators', action: 'removed' },
  'minecraft:notification/bans/added': { list: 'bans', action: 'added' },
  'minecraft:notification/bans/removed': { list: 'bans', action: 'removed' },
  'minecraft:notification/ip_bans/added': { list: 'ipBans', action: 'added' },
  'minecraft:notification/ip_bans/removed': { list: 'ipBans', action: 'removed' },
};

/**
 * 取一条通知里的目标名（玩家名或 IP）。
 *
 * 位置参数数组的首元素按方法分流解析：`allowlist/*` 与 `bans/removed` 是 player 对象、
 * `operators/*` 与 `bans/added` 把 player 包在 `player` 里、`ip_bans/added` 是 `{ip}`、
 * `ip_bans/removed` 是裸字符串。取不到就返回空串——**不猜**，让调用方按「目标未知」处理。
 */
export function _msmpNotificationTarget(method, params) {
  if (!Array.isArray(params)) return '';
  const first = params[0];
  if (typeof first === 'string') return first; // ip_bans/removed
  if (!first || typeof first !== 'object') return '';
  if (typeof first.ip === 'string') return first.ip; // ip_bans/added
  if (typeof first.name === 'string') return first.name; // player / allowlist / bans removed
  const player = first.player;
  if (player && typeof player.name === 'string') return player.name; // operators/*, bans/added
  if (player && typeof player.ip === 'string') return player.ip;
  return '';
}

/**
 * 取位置参数数组里的第一个数字（MSMP 的参数是位置形态，见文件头）。
 * 非数组 / 首元素不是数字 → null：宁可显示「进度未知」，也不要编一个数出来。
 */
function firstNumberParam(params) {
  if (!Array.isArray(params)) return null;
  return typeof params[0] === 'number' ? params[0] : null;
}

/** 世界格式升级的 4 个通知 → 归一化状态（消费方不必认识方法名） */
const WORLD_UPGRADE_STATES = {
  'minecraft:notification/world/upgrade_started': 'started',
  'minecraft:notification/world/upgrade_progress': 'progress',
  'minecraft:notification/world/upgrade_finished': 'finished',
  'minecraft:notification/world/upgrade_failed': 'failed',
};

/** 心跳周期：半开连接（对端消失但不发 FIN）不会触发 close，只能靠自己探测 */
const HEARTBEAT_MS = 30_000;
/** 发出 ping 后等 pong 的宽限；超时即判定半开并重连 */
const PONG_GRACE_MS = 10_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
/** 握手超时：回环链路上远快于此 */
const HANDSHAKE_TIMEOUT_MS = 5_000;
/** 端点未就绪时的重试间隔与等待窗口（见 `_msmpNotifWaitForEndpoint`） */
const MSMP_ENDPOINT_RETRY_MS = 2_000;
const MSMP_ENDPOINT_WAIT_MS = 60_000;

/**
 * 建立常驻连接（幂等）。未开启 MSMP / 缺密钥 / 端口未知时不产生任何网络开销。
 */
export function _msmpNotifStart() {
  if (this._msmpNotifActive) return;
  this._msmpNotifActive = true;
  this._msmpNotifBackoffMs = RECONNECT_BASE_MS;
  this._msmpNotifConnect();
}

/** 关闭常驻连接并停止重连（实例停止/卸载时调用） */
export function _msmpNotifStop() {
  this._msmpNotifActive = false;
  this._msmpNotifConnected = false;
  this._msmpNotifEndpointWaitedMs = 0;
  this._msmpNotifClearTimers();
  const socket = this._msmpNotifSocket;
  this._msmpNotifSocket = null;
  if (socket) {
    // 先摘监听再关，否则 close 回调会把「主动关闭」当成掉线又去重连
    try {
      socket.removeAllListeners();
      socket.close();
    } catch {
      /* 连接可能已销毁 */
    }
  }
}

/** 清掉心跳与重连定时器（stop 与重连前都要清，避免定时器堆积） */
export function _msmpNotifClearTimers() {
  if (this._msmpNotifHeartbeat) {
    clearInterval(this._msmpNotifHeartbeat);
    this._msmpNotifHeartbeat = null;
  }
  if (this._msmpNotifPongTimer) {
    clearTimeout(this._msmpNotifPongTimer);
    this._msmpNotifPongTimer = null;
  }
  if (this._msmpNotifReconnectTimer) {
    clearTimeout(this._msmpNotifReconnectTimer);
    this._msmpNotifReconnectTimer = null;
  }
}

/** 建一条连接。失败一律走 `_msmpNotifScheduleReconnect`，不向外抛。 */
export function _msmpNotifConnect() {
  if (!this._msmpNotifActive) return;
  const { endpoint, reason } = this._msmpResolveEndpointResult();
  if (!endpoint) {
    // 未开启只可能来自面板外的手改：本次运行收手，不空转重连；下次启动前会改回开启
    if (reason === 'disabled') {
      this._msmpNotifActive = false;
      return;
    }
    // 密钥/端口还没就绪：端口默认 0 时真正的端口只出现在服务端的播报行里，
    // 而这行可能还没进日志 ⇒ 在有界窗口内等它出现，超窗才收手
    return this._msmpNotifWaitForEndpoint(reason);
  }
  this._msmpNotifEndpointWaitedMs = 0;

  const scheme = endpoint.tls ? 'wss' : 'ws';
  let socket;
  try {
    socket = new WebSocket(`${scheme}://${endpoint.host}:${endpoint.port}`, [], {
      headers: { Authorization: `Bearer ${endpoint.secret}` },
      // 与 msmp-client.js 同一口径：目标是本机回环上的自家 MC 进程，证书多为自签，
      // 严格校验必然失败。放开校验只在这条回环链路上成立（host 默认 localhost）。
      rejectUnauthorized: false,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
  } catch {
    return this._msmpNotifScheduleReconnect();
  }
  this._msmpNotifSocket = socket;

  socket.on('open', () => {
    this._msmpNotifBackoffMs = RECONNECT_BASE_MS;
    this._msmpNotifAlive = true;
    this._msmpNotifConnected = true;
    this._msmpNotifHeartbeat = setInterval(() => this._msmpNotifPing(), HEARTBEAT_MS);
    this._msmpNotifHeartbeat.unref?.();
    this._emitPushChannelState();
  });
  socket.on('message', (data) => {
    if (this._msmpNotifSocket === socket) this._msmpNotifHandleMessage(data);
  });
  socket.on('pong', () => {
    this._msmpNotifAlive = true;
    if (this._msmpNotifPongTimer) {
      clearTimeout(this._msmpNotifPongTimer);
      this._msmpNotifPongTimer = null;
    }
  });
  // error 与 close 常成对到达 ⇒ 只在真的从「连上」翻到「断开」时广播一次，
  // 避免前端为同一次断开重复写缓存
  //
  // 日志档位：同一次掉线里 ws 会先 error 再 close（本模块只在 error 里记，close 记就是
  // 成对重复），而连不上时每一轮重试都会再来一次 error ⇒ 只在**本轮第一次**失败记 warn
  // （判据是本轮退避还没翻倍：连上即归位，故重启一轮必然从 warn 重新开始），后续重试降
  // debug——MSMP 长时间连不上时若每轮都 warn，真故障会被同一条错误刷掉。
  socket.on('error', (err) => {
    // ws 只在 socket 级失败（ECONNREFUSED 一类）给 error.code；握手被拒没有 code，状态码写在
    // message 里（`Unexpected server response: 401`）⇒ 有 code 就前置，两种失败都留得下线索
    const detail = err?.code ? `${err.code} ${err.message}` : (err?.message ?? '(无消息)');
    const line = `[${this.id}] MSMP 通知面连接失败：${detail}`;
    if ((this._msmpNotifBackoffMs ?? RECONNECT_BASE_MS) <= RECONNECT_BASE_MS) logger.warn(line);
    else logger.debug(line);
    const wasConnected = this._msmpNotifConnected;
    this._msmpNotifConnected = false;
    if (wasConnected) this._emitPushChannelState();
    this._msmpNotifScheduleReconnect();
  });
  socket.on('close', () => {
    const wasConnected = this._msmpNotifConnected;
    this._msmpNotifConnected = false;
    if (wasConnected) this._emitPushChannelState();
    this._msmpNotifScheduleReconnect();
  });
}

/**
 * 推送面连通状态变化时，立刻广播一份状态快照（带 `msmpPush`）。
 *
 * 为什么必须主动广播：REST 详情是**轮询**取的，而断连不会让前端失效那份详情 ⇒ 界面最多滞后
 * 一个轮询周期才把「实时」翻成「轮询」，期间它在说一件已经不再成立的事。快照是推送的，
 * 连上/断开各广播一次即可即时对齐。载荷与订阅时那份快照同形（无 `event` ⇒ 走快照分支）。
 */
export function buildStatusSnapshot(instance) {
  return {
    status: instance.isRunning ? 'running' : 'stopped',
    isRunning: Boolean(instance.isRunning),
    startupState: instance.startupState,
    players: Array.from(instance.players?.values?.() ?? []),
    tps: instance.tps ?? null,
    msmpPush: Boolean(instance.isRunning && instance._msmpNotifConnected),
  };
}

export function _emitPushChannelState() {
  this.emit('status', buildStatusSnapshot(this));
}

/**
 * 端点在窗口内还没解析出来时的有界等待。
 *
 * 为什么不能直接放弃：`management-server-port` 默认 0（启动时随机分配），真正的端口
 * 只出现在服务端自己的播报行里；实例启动到那行进日志之间有一段真实空档，而通知面是在
 * 「进程起来了」那一刻开始守通道的。窗口收在 `MSMP_ENDPOINT_WAIT_MS`（远大于该空档，
 * 又短到不会让人觉得面板在空转），超窗即收手——真没开 MSMP 的实例由 `disabled`
 * 分支直接收手，两条路都不会长期空转。
 *
 * 每次重试都重新解析（不缓存端点）：端口与密钥都以当时的事实为准。
 */
export function _msmpNotifWaitForEndpoint(reason) {
  const waited = (this._msmpNotifEndpointWaitedMs ?? 0) + MSMP_ENDPOINT_RETRY_MS;
  if (waited > MSMP_ENDPOINT_WAIT_MS) {
    this._msmpNotifActive = false;
    logger.warn(`[${this.id}] MSMP 通知面等待端点超时（${reason}），放弃本轮`);
    return;
  }
  this._msmpNotifEndpointWaitedMs = waited;
  this._msmpNotifReconnectTimer = setTimeout(
    () => this._msmpNotifConnect(),
    MSMP_ENDPOINT_RETRY_MS,
  );
  this._msmpNotifReconnectTimer.unref?.();
}

/**
 * 心跳：ping 出去后在宽限期内没等到 pong，就判定**半开**（对端静默消失、`close`
 * 永不触发），主动 terminate 让 `close` 走正常重连路径。
 *
 * 这里刻意**不在下一次心跳上再判一次**「上轮没 pong」：宽限期（10s）远短于心跳周期
 * （30s），所以每次 ping 的宽限定时器都先于下一次心跳到期，那条分支永远走不到
 * （变异探针证实：把它删掉测试全绿）。留两套判据只会让读者以为存在两条路径。
 */
export function _msmpNotifPing() {
  const socket = this._msmpNotifSocket;
  if (!socket) return;
  this._msmpNotifAlive = false;
  try {
    socket.ping();
  } catch {
    /* 发送失败交由 close/error 路径处理 */
  }
  if (this._msmpNotifPongTimer) clearTimeout(this._msmpNotifPongTimer);
  this._msmpNotifPongTimer = setTimeout(() => {
    // 到点即判定半开：真的收到 pong 会在 pong 处理里把这个定时器清掉，
    // 所以「到这里还活着」这种情形不存在，不必再判一次 alive
    // （变异探针证实：加上那个判断删掉它测试都全绿）。
    try {
      this._msmpNotifSocket?.terminate();
    } catch {
      /* 可能已销毁 */
    }
  }, PONG_GRACE_MS);
  this._msmpNotifPongTimer.unref?.();
}

/** 指数退避重连（上限 RECONNECT_MAX_MS）。stop 之后不再排新的一次。 */
export function _msmpNotifScheduleReconnect() {
  if (!this._msmpNotifActive) return;
  this._msmpNotifClearTimers();
  const socket = this._msmpNotifSocket;
  this._msmpNotifSocket = null;
  if (socket) {
    try {
      socket.removeAllListeners();
      socket.terminate();
    } catch {
      /* 可能已销毁 */
    }
  }
  const delay = this._msmpNotifBackoffMs ?? RECONNECT_BASE_MS;
  this._msmpNotifBackoffMs = Math.min(delay * 2, RECONNECT_MAX_MS);
  this._msmpNotifReconnectTimer = setTimeout(() => this._msmpNotifConnect(), delay);
  this._msmpNotifReconnectTimer.unref?.();
}

/**
 * 处理一条入站消息。
 *
 * 只认「带 `method` 的通知」；带 `id` 的响应不属于本模块（本模块不发请求）直接忽略。
 * 非白名单的通知也忽略——一期刻意只接两族，接多了就要先解决与 stdout 的去重。
 */
export function _msmpNotifHandleMessage(data) {
  let message;
  try {
    message = JSON.parse(data.toString());
  } catch {
    return; // 非 JSON 一律丢弃：协议会演进，解析失败不该影响连接
  }
  const method = message?.method;
  if (typeof method !== 'string') return;
  if (!MSMP_NOTIFICATION_ALLOWLIST.has(method)) return;

  // 零参通知的 params **整个键缺席**（实测），故统一成 null 再交给消费方
  const params = message.params ?? null;

  // 世界格式升级归一化成一条事件：消费方不该去认识 4 个方法名，
  // 更不该知道「只有 progress 带进度」这种协议细节
  const state = WORLD_UPGRADE_STATES[method];
  if (state) {
    this.emit('worldUpgrade', {
      state,
      // 实测只有 world/upgrade_progress 带 { progress: 0..1 }；其余三者的 params 形态
      // 未实测，故按「是 number 就取、否则 null」处理，不假设字段名
      // 实测形态是**位置参数数组**：`world/upgrade_progress` 的 params 为 `[0]`。
      // 不写成 `params.progress`——那样恒取到 undefined（探针在真机上就是这么翻车的）
      progress: firstNumberParam(params),
    });
  }

  // ── 二期：服务器状态（只更新状态，不生成通知条目）──
  if (method === 'minecraft:notification/server/saved') {
    this._lastSaveTime = new Date().toISOString();
    // 存档落盘=世界体积增长点：标记缓存失效（与 stdout 侧同一处理）
    this._worldSizeDirty = true;
    reconcileSavedDeaths(this);
    this.emit('status', { event: 'save' });
  } else if (method === 'minecraft:notification/server/started') {
    this._markStartupReady();
  }
  // `server/saving` 刻意不做事：面板与存档相关的用户可见状态只有「上次保存时刻」，
  // 那是完成时刻；它也没有 stdout 对应物，没有要去重的东西。

  if (method === 'minecraft:notification/gamerules/updated') {
    const rule = Array.isArray(params) ? params[0] : null;
    if (
      typeof rule?.key === 'string' &&
      /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(rule.key) &&
      (typeof rule.value === 'boolean' || Number.isSafeInteger(rule.value))
    ) {
      this.emit('gameruleChanged', { key: rule.key, value: rule.value });
    }
  }

  if (method === 'minecraft:notification/players/joined') {
    const name = _msmpNotificationTarget(method, params);
    if (name) this._registerPlayerJoin(name, 'msmp');
  } else if (method === 'minecraft:notification/players/left') {
    const name = _msmpNotificationTarget(method, params);
    if (name) this._handlePlayerLeave(name, 'msmp');
  }

  // ── 二期：官方名单变化（面板外的 /op、/whitelist、/ban 也要让界面能跟上）──
  const listSpec = NAME_LIST_METHODS[method];
  if (listSpec) {
    const target = _msmpNotificationTarget(method, params);
    this.emit('nameListChanged', { ...listSpec, target });
  }

  this.emit('msmpNotification', { method, params });
}
