/**
 * 进程输出解析域：_parseOutput 与玩家进出事件辅助
 * 挂载方式与 level-dat 域一致：由宿主模块 Object.assign
 * 原型注入复用，模块函数体内 this 语义与类内定义完全一致（实例方法调用时 this
 * 绑定实例）。域外协作方法（_loadPlayerData、
 * _savePlayerData、_todayKey、_emitPerformance）留宿主类内，
 * 经 this 按原型链解析。
 */

import { parseTickMillis } from './perf-parse.js';
import { stripVTControlCharacters } from 'node:util';
import {
  beginDeathTracking,
  markDeath,
  confirmRespawn,
  reconcileDeaths,
  reconcileSavedDeaths,
} from './game-events.js';

/**
 * 取日志行的**消息体**（剥掉 `[时间] [线程/级别]: ` 前缀）。
 *
 * 事件解析一律只认消息体、且锚定其行首。理由是**玩家能影响这一行的内容**：
 * 聊天也会落进日志，形如 `<玩家> 文本`。事件正则若在整个行内任意位置找
 * `名字 + 事件短语`，玩家在聊天框打出 `../instance joined the game` 就会被
 * 当成一次真实加入——名字随即被拼进档案路径，可覆盖服务端根目录下的
 * `instance.json` / `ops.json` / `whitelist.json` 等（实测）。
 *
 * 锚定行首后这种伪造不成立：聊天行的行首必然是 `<玩家> ` 或 `* 玩家 `（`/me`），
 * 二者都不满足「行首即事件形态」。裸行（无前缀）剥离是空操作，两种形态都兼容。
 */
function logMessageBody(line) {
  // Paper 的 ANSI 颜色跨越名字和进度；26.3 的系统公告有独立前缀。
  return stripVTControlCharacters(line)
    .replace(/^(?:\[[^\]]*\]\s*)*:\s*/, '')
    .replace(/^System chat: /, '')
    .trimEnd();
}

/**
 * 解析一行结构化日志（面板自带 log4j2 配置产出，见 structured-log-config.js）。
 *
 * 判据是「像我们的日志行」而不只是「能被 JSON 解析」：stdout 上除 log4j 行外还有 JVM 警告、
 * bundler 提示、库直接打到 stderr 的堆栈等任意内容，认错了就会把无关输出当日志渲染。
 * 故要求对象形态且 `msg`/`lvl` 均为字符串，其余字段缺失按空串补。
 */
export function parseStructuredLogLine(line) {
  const trimmed = String(line).trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.msg !== 'string' || typeof parsed.lvl !== 'string') return null;
  return {
    ts: typeof parsed.ts === 'string' ? parsed.ts : '',
    lvl: parsed.lvl,
    thr: typeof parsed.thr === 'string' ? parsed.thr : '',
    logger: typeof parsed.logger === 'string' ? parsed.logger : '',
    msg: parsed.msg,
  };
}

/**
 * 把结构化日志行还原成面板既有的人类可读形态 `[HH:mm:ss] [线程/级别]: 消息`。
 *
 * 这个形态是面板全部下游消费方的契约（噪音过滤、事件正则、`lastOutput` 呈现、日志查看面板），
 * 所以「展示层还原」必须逐字符对齐它而不是另造格式；消息里的换行照原样保留——纯文本通道下
 * 多行消息本就铺成多行，二者行为一致。缺 `ts` 时按当前时刻补，避免出现 `[]` 这种破形态。
 */
export function renderStructuredLogLine(entry) {
  const time = /(\d{2}:\d{2}:\d{2})/.exec(entry.ts || '')?.[1] ?? formatClock(new Date());
  return `[${time}] [${entry.thr}/${entry.lvl}]: ${entry.msg}`;
}

function formatClock(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 把一段进程输出规范成面板既有的纯文本形态：结构化行还原，其余行原样（逐行处理）。
 * 「结构化行与其等价纯文本行的规范结果完全一致」有用例锁住——这是格式切换不回归的依据。
 */
export function normalizeLogText(text) {
  return String(text)
    .split('\n')
    .map((line) => {
      const structured = parseStructuredLogLine(line);
      return structured ? renderStructuredLogLine(structured) : line;
    })
    .join('\n');
}

const TIME_MARKERS = new Map([
  ['day', 1000],
  ['noon', 6000],
  ['night', 13000],
  ['midnight', 18000],
]);

// 仅配对当前进程中面板发出的命令和 Rcon 回声，不能吞掉玩家在游戏内的独立设置。
export function _beginWorldCommand(command) {
  const match = command.match(/^(?:minecraft:)?(weather|time set)\s+(\S+)/i);
  if (!match) return null;
  const field = match[1].toLowerCase() === 'weather' ? '_weatherRevision' : '_timeRevision';
  const arg = match[2].toLowerCase();
  const target =
    field === '_weatherRevision' ? arg : (TIME_MARKERS.get(arg) ?? Number(arg) % 24000);
  const request = { field, target, order: this._nextWorldOrder(), echoed: false };
  (this._worldWrites ??= new Set()).add(request);
  return request;
}

function acceptFeedback(mc, field, value, request, echo) {
  const queue = (mc._worldEchoes ??= []);
  const now = Date.now();
  while (queue.length && now - queue[0].at > 30000) queue.shift();
  let order = request?.order;
  if (echo) {
    const index = queue.findIndex((item) => item.field === field && item.value === value);
    if (index >= 0) {
      queue.splice(index, 1);
      return false;
    }
    // 日志先到时使用发送顺序，不能越过已排队的后续命令。
    for (const write of mc._worldWrites ?? []) {
      if (write.echoed || write.field !== field || write.target !== value) continue;
      write.echoed = true;
      order = write.order;
      break;
    }
  } else if (request && !request.echoed) {
    if (queue.length === 32) queue.shift();
    queue.push({ field, value, at: now });
  }
  if (order != null && order <= (mc[field] ?? 0)) return false;
  mc[field] = order ?? mc._nextWorldOrder();
  return true;
}

export function _nextWorldOrder() {
  this._worldOrder = (this._worldOrder ?? 0) + 1;
  return this._worldOrder;
}

export function _applyWorldFeedback(feedback, { request, echo } = {}) {
  const time =
    feedback.match(/^Set the time to (\d+)$/i) ??
    feedback.match(/^Set minecraft:overworld to (\d+) tick\(s\)$/i);
  const marker = feedback.match(/^Set minecraft:overworld to time marker minecraft:(\w+)$/);
  const tick = time ? Number(time[1]) % 24000 : TIME_MARKERS.get(marker?.[1]);
  if (tick != null) {
    if (acceptFeedback(this, '_timeRevision', tick, request, echo) && tick !== this._worldTime) {
      this._worldTime = tick;
      this._emitPerformance();
    }
    return;
  }

  const weather = feedback.match(
    /^(?:Changing to (clear|rainy|thundering) weather|Set the weather to (clear|rain|(?:rain (?:&|and) )?thunder))$/i,
  );
  if (!weather) return;
  const value = (weather[1] ?? weather[2]).toLowerCase();
  const next = value.includes('thunder') ? 'thunder' : value.startsWith('rain') ? 'rain' : 'clear';
  if (!acceptFeedback(this, '_weatherRevision', next, request, echo)) return;
  // 记住设置时的磁盘版本；即便尚未采到首轮，也不能把这份旧档当作新证据。
  this._savedWeather = this._readWeatherSnapshot() ?? this._savedWeather;
  this._weatherKnown = true;
  const transition = { start: null };
  this._weatherTransition = transition;
  if (this.isRconConnected) {
    const current = this._currentRunGuard();
    this._queryGameTime()
      .then((ticks) => {
        if (current() && this._weatherTransition === transition && transition.start == null)
          transition.start = ticks;
      })
      .catch(() => {});
  }
  if (next === this._weather) return;
  this._weather = next;
  this.emit('weatherUpdate', { weather: next });
}

export function _parseOutput(text) {
  const lines = text.split('\n').filter((l) => l.trim());

  for (const line of lines) {
    const body = logMessageBody(line);
    const chat = body.match(/^(?:\[Not Secure\] )?<([^\s\]<>[]+)>\s+(.+)/);
    if (chat) {
      this.emit('playerChat', { name: chat[1], message: chat[2] });
      continue;
    }
    const tpsMatch = body.match(/^(\d+\.\d+) TPS\b/);
    if (tpsMatch) this.tps = Number(tpsMatch[1]);
    if (
      /^(?:MSPT\b|(?:Average )?(?:time per tick|tick time)\b|\d+(?:\.\d+)?\s*ms per tick\b)/i.test(
        body,
      )
    ) {
      const mspt = parseTickMillis(body);
      if (mspt != null) this._mspt = mspt;
    }

    const joinMatch = body.match(/^([^\s\]<>[]+) joined the game/);
    // 推送在线时名单只由 MSMP 驱动，尾读到的旧离线行可能属于同名的前一会话。
    if (joinMatch && !this._msmpNotifConnected) {
      this._registerPlayerJoin(joinMatch[1]);
    }

    // 解析玩家 IP（登录日志行包含 IP 地址，可能在 join 前到达）
    const loginIpMatch = body.match(/^([^\s\]<>[]+)\[\/?([\d.]+):\d+\] logged in with entity id/);
    if (loginIpMatch) {
      // 如果玩家已存在，直接设 IP；否则缓存等待 join
      const existing = this.players.get(loginIpMatch[1]);
      if (existing) {
        existing.ip = loginIpMatch[2];
      } else {
        this._pendingIps.set(loginIpMatch[1], loginIpMatch[2]);
      }
    }

    const leaveMatch = body.match(/^([^\s\]<>[]+) left the game/);
    if (leaveMatch && !this._msmpNotifConnected) {
      this._handlePlayerLeave(leaveMatch[1]);
    }

    // 被动离开（踢出/封禁/IP 封禁/断开连接）：服务器日志输出 "lost connection" 或 "was kicked"，
    // 不输出 "left the game"，也应视为"离开服务器"事件。仅在玩家仍在线时处理，避免重复记录。
    const passiveLeaveMatch =
      body.match(/^([^\s\]<>[]+) lost connection: /) || body.match(/^([^\s\]<>[]+) was kicked /);
    if (passiveLeaveMatch && !this._msmpNotifConnected) {
      this._handlePlayerLeave(passiveLeaveMatch[1]);
    }

    // 死亡事件 — 使用更精确的正则避免误匹配
    // MC 26.2 日志格式: "Player was slain by Zombie" / "Player fell from a high place"
    const deathMatch = body.match(
      /^([^\s\]<>[]+) (was slain by|was killed by|was killed|was shot by|was fireballed by|was blown up by|was stung by|was pummeled by|was squashed by|was impaled on|fell from a high place|fell off|drowned|blew up|hit the ground too hard|tried to swim in lava|went up in flames|burned to death|was pricked to death|was doomed to fall|was shot off|starved to death|suffocated in a wall|withered away|froze to death|died|was lost|experienced kinetic energy|fell out of the world|fell into the void|was struck by lightning|was squished too much|was obliterated by a sonically-charged shriek)(?:\s+(.+))?$/,
    );
    if (deathMatch) {
      const playerName = deathMatch[1];
      const cause = deathMatch[2];
      const killer = deathMatch[3] || '';
      // 简中播报文案映射表
      const deathCauseZh = {
        'was slain by': '被击杀',
        'was killed by': '被杀死',
        'was shot by': '被射杀',
        'was fireballed by': '被火球击中',
        'was blown up by': '被炸死',
        'was stung by': '被蛰死',
        'was pummeled by': '被锤死',
        'was squashed by': '被砸死',
        'was impaled on': '被刺穿',
        'fell from a high place': '从高处摔落',
        'fell off': '从高处掉落',
        drowned: '溺水身亡',
        'blew up': '被炸飞',
        'hit the ground too hard': '重重地摔在地上',
        'tried to swim in lava': '试图在岩浆中游泳',
        'went up in flames': '被烧成灰烬',
        'burned to death': '被烧死',
        'was pricked to death': '被刺死',
        'was doomed to fall': '注定要摔死',
        'was shot off': '被射下',
        'starved to death': '饿死了',
        'suffocated in a wall': '在墙里窒息',
        'withered away': '凋零而死',
        'froze to death': '冻死了',
        died: '死了',
        'was lost': '迷失了',
        'was killed': '死亡',
        'fell out of the world': '掉出了世界',
        'fell into the void': '掉入虚空',
        'was struck by lightning': '被闪电击中',
        'was squished too much': '被挤死',
        'was obliterated by a sonically-charged shriek': '被音波击杀',
        'experienced kinetic energy': '经历了动能',
      };
      const causeZh = deathCauseZh[cause] || cause;
      const message = killer ? `${causeZh}（${killer}）` : causeZh;
      markDeath(this, playerName, message, / by$/.test(cause) ? killer : undefined);
    }

    const advancement = body.match(
      /^([^\s\]<>[]+) has (made the advancement|reached the goal|completed the challenge) \[(.+)\]$/,
    );
    if (advancement) {
      const [, name, action, title] = advancement;
      const challenge = action === 'completed the challenge';
      const goal = action === 'reached the goal';
      const verb = challenge ? '完成挑战' : goal ? '达成目标' : '获得进度';
      this._addPlayerEvent(name, 'achievement', `${verb}: ${title}`);
      this.emit('achievement', {
        name,
        advancement: title,
        ...(challenge ? { isChallenge: true } : goal ? { isGoal: true } : {}),
      });
    }

    const respawn = body.match(/^([^\s\]<>[]+) respawned$/);
    if (respawn) confirmRespawn(this, respawn[1]);

    const feedback = body.match(/^\[[^\]<>:[]+: (.+)\]$/)?.[1] ?? body;
    // ── 存档事件日志解析 ──
    // "Saving" 是存档开始，"Saved the game" 是存档完成，仅在完成时记录真实时刻
    if (feedback === 'Saved the game') {
      this._lastSaveTime = new Date().toISOString();
      // 存档落盘=世界体积增长点：标记 _getWorldSize 缓存失效（顶层目录 mtime 感知不到子目录写入）
      this._worldSizeDirty = true;
      // 推送面在线时这一次保存已由 `notification/server/saved` 上报（同一个事件两个来源
      // 会报两次），事实照记、事件不重发。按当时状态判断而不是禁用整条解析：推送一掉线
      // 这里立刻接回，名单与状态都不依赖它。
      if (!this._msmpNotifConnected) {
        reconcileSavedDeaths(this);
        this.emit('status', { event: 'save' });
      }
    }

    this._applyWorldFeedback(feedback, { echo: /^\[Rcon: /i.test(body) });

    if (/^Done \(\d+(?:\.\d+)?s\)! For help, type "help"(?: or "\?")?$/.test(body.trim())) {
      // 接管续读可能从轮转文件头补读，不能用文件里的 Done 证明当前进程就绪。
      if (this.process && !this.adopted) this._markStartupReady();
    }
  }
}

const rosterOnly = new WeakMap();
function broadcastJoin(mc, player, source, first) {
  if (first && source !== 'sample') {
    const key = mc._todayKey();
    if (!mc._todayNewCache || mc._todayNewCache.date !== key)
      mc._todayNewCache = { date: key, count: 0 };
    mc._todayNewCache.count++;
  }
  if (source === 'sample') rosterOnly.set(player, first);
  else {
    beginDeathTracking(mc, player);
    mc._addPlayerEvent(player.name, 'join', '进入服务器');
  }
  mc.emit('playerJoin', {
    name: player.name,
    joinTime: player.joinTime,
    totalPlayTime: player.totalPlayTime,
    source,
  });
}

/// 处理玩家加入：载入落盘历史、开新会话、登记在线表并广播。
/// 日志解析与名单对账（roster-sync）共用此唯一入口——加入语义只有一份实现，
/// 免得对账来的玩家在累计时长、会话与事件上与日志来的分叉。
///
/// 幂等：已在在线表里的玩家直接返回既有条目。两个来源都在报同一次加入
/// （名单先到、`joined the game` 行后到，或反之），不设此守卫会重复计一次
/// 今日新增、多记一条 join 事件与通知，并把先登记那次开的会话整段丢掉
/// （每次都从落盘历史重建条目）。
export function _registerPlayerJoin(playerName, source = 'log') {
  const existing = this.players.get(playerName);
  if (existing) {
    // 名单先到只能证明在线；收到同一会话的进服证据才播报一次。
    if (source !== 'sample' && rosterOnly.has(existing)) {
      const first = rosterOnly.get(existing);
      rosterOnly.delete(existing);
      broadcastJoin(this, existing, source, first);
    }
    return existing;
  }
  const playerIp = this._pendingIps.get(playerName) || '';
  this._pendingIps.delete(playerName);
  // 从持久化文件加载已有总游戏时长与会话历史
  const savedData = this._loadPlayerData(playerName) || {};
  const savedPlayTime = savedData.totalPlayTime || 0;
  const sessions = Array.isArray(savedData.sessions) ? savedData.sessions : [];
  // 若最后一个会话未结束（服务端异常退出），补一个零时长会话，保证会话完整
  const lastSession = sessions[sessions.length - 1];
  if (lastSession && lastSession.end == null) {
    lastSession.end = lastSession.start;
    lastSession.duration = 0;
  }
  // 开启新会话（会话历史用于日志 Tab 的树状时间线）
  sessions.push({ start: Date.now(), end: null, duration: 0 });
  // 限制会话历史数量（保留最近 20 段，避免无限增长）
  if (sessions.length > 20) sessions.splice(0, sessions.length - 20);
  const player = {
    name: playerName,
    joinTime: Date.now(),
    ip: playerIp,
    totalPlayTime: savedPlayTime,
    sessions,
  };
  // 今日新增计数：savedData 无任何历史（时长/会话/事件全空）= 首次加入
  const isFirstJoin =
    !savedData.totalPlayTime && !savedData.sessions?.length && !savedData.events?.length;
  this.players.set(playerName, player);
  broadcastJoin(this, player, source, isFirstJoin);
  return player;
}

/// 处理玩家离开：保存数据、累计在线时长、关闭会话、记录"离开服务器"事件、移除在线表并广播。
/// 主动离开（left the game）与被动离开（踢出/封禁/断开连接/服务器关闭）共用；
/// 玩家不在在线表时直接返回，避免重复记录。
export function _handlePlayerLeave(playerName, source = 'log') {
  const player = this.players.get(playerName);
  if (!player) return;
  reconcileDeaths(this, player);
  player.lastSeen = Date.now();
  const now = Date.now();
  const sessionSeconds = player.joinTime ? Math.floor((now - player.joinTime) / 1000) : 0;
  if (sessionSeconds > 0) {
    player.totalPlayTime = (player.totalPlayTime || 0) + sessionSeconds;
  }
  // 关闭当前会话（记录结束时间与时长）
  if (Array.isArray(player.sessions) && player.sessions.length > 0) {
    const cur = player.sessions[player.sessions.length - 1];
    if (cur && cur.end == null) {
      cur.end = now;
      cur.duration = sessionSeconds;
    }
  }
  // 必须先记 leave 事件再落盘：_savePlayerData 序列化的是内存 playerEvents，
  // 若先保存，磁盘上永远缺 leave 事件；随后该玩家被移出在线表，
  // 60s 定时保存不会再为其补写，进程退出后 leave 事件将永久丢失。
  this._addPlayerEvent(
    playerName,
    'leave',
    source === 'sample' ? '名单同步时已离线' : '离开服务器',
  );
  this._savePlayerData(playerName, player);
  // 减少入睡计数（玩家离开时自动起床）
  if (player._cachedDetails?.isSleeping && this._sleepingPlayers > 0) {
    this._sleepingPlayers = Math.max(0, this._sleepingPlayers - 1);
  }
  this.players.delete(playerName);
  this.emit('playerLeave', { name: playerName, source });
}

export function _addPlayerEvent(playerName, type, message, count) {
  if (!this.playerEvents.has(playerName)) {
    this.playerEvents.set(playerName, []);
  }
  const events = this.playerEvents.get(playerName);
  events.unshift({
    type,
    message,
    ...(Number.isSafeInteger(count) && count > 0 ? { count } : {}),
    timestamp: Date.now(),
  });
  if (events.length > 50) {
    events.pop();
  }
}
