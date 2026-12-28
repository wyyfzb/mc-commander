/**
 * 实例统计采集域：系统资源（CPU/内存）、玩家状态
 * （血量/坐标/入睡）、MSPT、世界状态（时间/天气/天数）的定时采集与调度，共 12 方法。
 * 挂载方式与 level-dat / output-parser 域一致：由宿主模块
 * Object.assign 原型注入复用，模块函数体内 this 语义与类内定义完全一致（实例方法调用时
 * this 绑定实例）。域外协作方法（_rconSend、
 * _rconEnsureConnected、_queryAttribute、_readWeatherFromLevelDat、_emitPerformance、
 * _addPlayerEvent）留宿主类内或既有域模块，经 this 按原型链解析。
 */

import { exec } from 'child_process';
import { pendingDeath, observeHealth, observePlayer, readHealth } from './game-events.js';
import { isSafePlayerName } from '../../utils/player-utils.js';
import fs from 'fs';
import { logger } from '../../utils/logger.js';
import { parseTickMillis } from './perf-parse.js';

export function _startStatsCollection() {
  this._stopStatsCollection();
  this._cpuUsage = 0;
  this._memoryUsage = 0;
  this._lastCpuTime = undefined;
  this._statsTimer = setInterval(() => this._collectStats(), 5000);
  // 定期通过 RCON 查询 MSPT（每 30 秒一次）。
  // 用递归 setTimeout 串行化：_collectMspt 是 async 且内部串行 await 多条
  // RCON 查询（tick query 失败再回退 tps），setInterval 不等待回调结束，
  // RCON 卡顿时（单轮超过 30s）会多轮采集重叠并发压向服务器。
  this._scheduleMspt();
  // 定期通过 RCON 查询在线玩家血量/坐标/入睡状态（每 5 秒一次）。
  // 用递归 setTimeout 串行化：_collectPlayerStats 是 async 且内部串行
  // await 多条 RCON 查询（RCON 卡顿时单轮可远超 5s），setInterval 不等待
  // 回调结束会多轮采集重叠并发压向服务器，改为本轮完成后再调度下一轮。
  this._schedulePlayerStats();
  // 定期采集世界状态（时间/天气），实现自然变化的实时同步（每 10 秒一次）。
  // 用递归 setTimeout 串行化：_collectWorldState 是 async 且内部串行 await
  // 多条 RCON 查询（时间三级 fallback 链 + 天数查询，单轮最多 6 条），
  // setInterval 不等待回调结束，RCON 卡顿时会多轮采集重叠并发压向服务器。
  // 首轮立即执行（避免启动后 10 秒内无数据），完成后自续链。
  const worldStateEpoch = this._worldStateEpoch;
  this._collectWorldState()
    .catch(() => {
      // 监听器抛错（如向前端 websocket 广播失败）等异常不得中断采集链：
      // 吞掉 rejection 后仍正常续链，否则链从未建立、世界时间/天气永久停止同步
      // （Node EventEmitter 会同步向上传播监听器异常使 async 采集函数 reject）
    })
    .then(() => {
      // 仅代际未变（未被 stop）才续链
      if (worldStateEpoch === this._worldStateEpoch) {
        this._scheduleWorldState();
      }
    });
  this._collectStats();
  // 在线名单对账随采集矩阵启停（roster-sync 域）：它与下面几条同属「实例运行期
  // 定时任务」，生命周期完全一致——常规启动、接管、停止、进程退出的每个现场都已
  // 各自调本方法/stop，在此挂一处即可全覆盖，无需在各生命周期现场重复接线。
  this._startRosterSync();
}

// 玩家状态采集调度（串行化）：递归 setTimeout，上一轮完成后才排下一轮。
// 代际 epoch：stop 时自增使在途回调（timer 已触发、await 挂起中）恢复后
// 不再续链，避免 stop→start 后新旧两条链并存
export function _schedulePlayerStats() {
  const epoch = this._playerStatsEpoch;
  this._playerStatsTimer = setTimeout(async () => {
    this._playerStatsTimer = null;
    try {
      await this._collectPlayerStats();
    } catch {
      // 监听器抛错（playerStatsUpdate/performanceUpdate 广播失败）等异常
      // 不得中断采集链：吞掉后仍续排下一轮
    }
    // 仅代际未变（未被 stop）才续链
    if (epoch === this._playerStatsEpoch) {
      this._schedulePlayerStats();
    }
  }, 5000);
}

// MSPT 采集调度（串行化）：递归 setTimeout，上一轮完成后才排下一轮（30s 间隔）。
// 代际 epoch 防双链：stop 时自增使在途回调恢复后不再续链（同 _schedulePlayerStats）。
export function _scheduleMspt() {
  const epoch = this._msptEpoch;
  this._msptTimer = setTimeout(async () => {
    this._msptTimer = null;
    try {
      await this._collectMspt();
    } catch {
      // 监听器抛错（performanceUpdate 广播失败）等异常
      // 不得中断采集链：吞掉后仍续排下一轮
    }
    // 仅代际未变（未被 stop）才续链
    if (epoch === this._msptEpoch) {
      this._scheduleMspt();
    }
  }, 30000);
}

// 世界状态采集调度（串行化）：递归 setTimeout，上一轮完成后才排下一轮（10s 间隔）。
// 首轮由 _startStatsCollection 立即执行、完成后经本方法续链。
// 代际 epoch 防双链：stop 时自增使在途回调恢复后不再续链（同 _schedulePlayerStats）。
export function _scheduleWorldState() {
  const epoch = this._worldStateEpoch;
  this._worldStateTimer = setTimeout(async () => {
    this._worldStateTimer = null;
    try {
      await this._collectWorldState();
    } catch {
      // 监听器抛错（performanceUpdate/weatherUpdate 广播失败）等异常
      // 不得中断采集链：吞掉后仍续排下一轮（否则 10s 定时器不再续排、采集永久停止）
    }
    // 仅代际未变（未被 stop）才续链
    if (epoch === this._worldStateEpoch) {
      this._scheduleWorldState();
    }
  }, 10000);
}

export function _stopStatsCollection() {
  if (this._statsTimer) {
    clearInterval(this._statsTimer);
    this._statsTimer = null;
  }
  if (this._msptTimer) {
    clearTimeout(this._msptTimer);
    this._msptTimer = null;
  }
  if (this._saveTimer) {
    clearInterval(this._saveTimer);
    this._saveTimer = null;
  }
  if (this._playerStatsTimer) {
    clearTimeout(this._playerStatsTimer);
    this._playerStatsTimer = null;
  }
  // 代际自增：作废在途采集回调（timer 已触发、await 挂起中）的续链
  this._playerStatsEpoch++;
  this._lastPlayerStats = null;
  this._savedWeather = null;
  this._msptEpoch++;
  this._worldStateEpoch++;
  this.tps = null;
  this._mspt = 0;
  this._stopRosterSync();
  // MSMP 通知面（一期）：停实例必须断连并**停掉重连**，否则会对着一个已停的
  // 服务端无限退避重试（并且每次重试都是一次真实连接尝试）
  this._msmpNotifStop();
  if (this._worldStateTimer) {
    clearTimeout(this._worldStateTimer);
    this._worldStateTimer = null;
  }
  // 停止即作废可达性缓存：那是上一次运行的实测值，留着会让已停的实例仍显示「已可达」
  this._reachability = null;
}

export function _collectStats() {
  // 接管实例（adopted）：管道不可恢复但 pid 有效（pid 文件记录），采样照常
  if ((!this.process && !this.adopted) || !this.isRunning) return;
  const pid = this.process?.pid ?? this.adoptedPid;
  if (!pid) return;

  const child = this.process;
  const sameRun = () =>
    this.isRunning && child === this.process && pid === (this.process?.pid ?? this.adoptedPid);
  const platform = process.platform;
  if (platform === 'win32') {
    // Windows 走 PowerShell 取进程指标：WMIC 自 Win11 24H2 起不随系统提供，
    // 原 wmic 分支在现代 Windows 上静默失败——exec 报错即早退，内存指标恒为初值 0、
    // CPU 从未被采集过。
    // 一次取回 WorkingSet（字节）与累计 CPU 时间（秒，Get-Process 的 CPU 属性），后者与
    // Linux 的 utime+stime 同语义，统一交给 _applyCpuSecondsSample 做差分。
    // windowsHide：面板以 Windows 服务方式运行时，否则每轮采集闪一次控制台窗口
    const cmd = `powershell -NoProfile -NonInteractive -Command "Get-Process -Id ${pid} | Select-Object WorkingSet64,CPU | ConvertTo-Json -Compress"`;
    exec(cmd, { timeout: 8000, windowsHide: true }, (err, stdout) => {
      if (!sameRun()) return;
      if (err) {
        // 静默失败正是本平台指标长期缺失无人察觉的原因（如权限不足读不到他人进程）：
        // 只在「正常→失败」的转折处告警一次，避免每 5s 刷屏
        if (!this._win32StatsError) {
          this._win32StatsError = true;
          logger.warn(`[${this.id}] Windows 实例指标采集失败（pid ${pid}）: ${err.message}`);
        }
        return;
      }
      this._win32StatsError = false;
      // 任何异常（解析失败、监听器抛错）都不得逃逸出 exec 回调：那里无人接管，
      // 会命中进程级 uncaughtException 兜底把面板整个拉停；此处失败仅丢一次采样
      try {
        const info = JSON.parse(String(stdout).trim());
        const workingSet = Number(info?.WorkingSet64);
        if (Number.isFinite(workingSet) && workingSet > 0) {
          // 与 Linux 分支同口径保留两位小数
          this._memoryUsage = Math.round((workingSet / (1024 * 1024 * 1024)) * 100) / 100;
        }
        // CPU 可能为 null（受保护进程）：不能当成 0 建立基线——那会把下一个采样的差值放大成假高占用
        const cpuSeconds = info?.CPU == null ? null : Number(info.CPU);
        if (cpuSeconds !== null && Number.isFinite(cpuSeconds))
          this._applyCpuSecondsSample(cpuSeconds);
        this._emitPerformance();
      } catch (e) {
        // 解析失败（真实 PowerShell 输出契约漂移）与监听器抛错都不得逃逸；只留 debug
        // 而不告警——进程正常退出时的空 stdout 走同一路径，warn 会刷屏
        logger.debug(`[${this.id}] Windows 实例指标解析/广播失败: ${e.message}`);
      }
    });
  } else {
    // Linux: 从 /proc/[pid]/stat 读取 CPU 时间，计算瞬时使用率
    this._collectLinuxStats(pid);
  }
}

/**
 * 由两次采样的「累计 CPU 秒数」差分出瞬时 CPU%；单进程上限 100%
 * （多核并行也按单进程口径截断，与既有 Linux 行为一致）。
 * 口径＝占**单核**百分比，**不按核数归一**：8 核机上主线程打满即 100%，
 * 归一后只剩 12.5% 会把 MC 最关键的瓶颈信号抹掉。该值在前端唯一可见出口是
 * CPU 告警（`apps/web/src/lib/notifications.ts` 的 `cpuWarning`，文案标注
 * 「单核口径」）；Dashboard 的 CPU 卡走**整机**口径（`systemStats.cpuUsage`，
 * /proc/stat 差分），与本值不同源，勿互换。
 * @param {number} cpuSeconds 该进程的累计 CPU 秒数
 * @param {number} [sysSeconds] 整机累计 CPU 秒数（Linux 用；缺省时以「整机时钟有变化」计）
 */
export function _applyCpuSecondsSample(cpuSeconds, sysSeconds) {
  const now = Date.now();
  const last = this._lastCpuTime;
  if (last === undefined) {
    this._lastCpuTime = { cpu: cpuSeconds, sys: sysSeconds ?? 0, time: now };
    this._cpuUsage = 0;
    return;
  }
  const elapsed = (now - last.time) / 1000; // 秒
  const cpuDiff = cpuSeconds - last.cpu;
  const sysDiff = sysSeconds === undefined ? 1 : sysSeconds - last.sys;
  this._lastCpuTime = { cpu: cpuSeconds, sys: sysSeconds ?? 0, time: now };
  if (elapsed <= 0 || sysDiff <= 0 || cpuDiff < 0) {
    this._cpuUsage = 0;
    return;
  }
  this._cpuUsage = Math.max(0, Math.min(100, Math.round((cpuDiff / elapsed) * 100 * 100) / 100));
}

export function _collectLinuxStats(pid) {
  const child = this.process;
  try {
    const statContent = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const parts = statContent.match(/\(.*?\)|\S+/g) || [];
    // parts[0]=pid, parts[1]=comm, parts[11]=utime, parts[12]=stime, parts[21]=starttime
    const utime = parseInt(parts[11]) || 0;
    const stime = parseInt(parts[12]) || 0;
    const totalCpu = utime + stime;

    // 从 /proc/[pid]/statm 读取 RSS（驻留内存页数），转换为 GB
    // statm[1] = resident pages，乘以页大小（通常 4KB）
    try {
      const statmContent = fs.readFileSync(`/proc/${pid}/statm`, 'utf-8').trim();
      const statmParts = statmContent.split(/\s+/);
      const rssPages = parseInt(statmParts[1]) || 0;
      const pageSize = 4096;
      const rssBytes = rssPages * pageSize;
      this._memoryUsage = Math.round((rssBytes / (1024 * 1024 * 1024)) * 100) / 100;
    } catch {
      // statm 读取失败，保留旧值
    }

    // 从 /proc/stat 读取系统总 CPU 时间用于计算
    const sysStat = fs.readFileSync('/proc/stat', 'utf-8');
    const cpuLine = sysStat.match(/^cpu\s+([\d\s]+)$/m);
    const sysTotal = cpuLine
      ? cpuLine[1]
          .trim()
          .split(/\s+/)
          .reduce((a, b) => a + parseInt(b), 0)
      : 0;

    // 使用 _lastCpuTime 做差分计算瞬时 CPU（Linux 的 utime+stime 以 clock tick 计）
    const clkTck = 100;
    this._applyCpuSecondsSample(totalCpu / clkTck, sysTotal / clkTck);
    this._emitPerformance();
  } catch {
    // 兜底: 使用 ps 命令
    exec(`ps -p ${pid} -o rss=,pcpu= 2>/dev/null || echo "0 0"`, (err, stdout) => {
      if (
        err ||
        !this.isRunning ||
        child !== this.process ||
        pid !== (this.process?.pid ?? this.adoptedPid)
      )
        return;
      try {
        const parts = stdout.trim().split(/\s+/);
        const rssKb = parseInt(parts[0]) || 0;
        this._memoryUsage = rssKb / (1024 * 1024);
        this._cpuUsage = Math.min(100, parseFloat(parts[1]) || 0);
        this._emitPerformance();
      } catch {}
    });
  }
}

// 一轮只发布一对读数；仅有耗时时不能推断服务器实际完成的 tick 数。
export async function _collectMspt() {
  const epoch = this._msptEpoch;
  let tps = null;
  let mspt = 0;
  if (this.isRconConnected && this.startupState !== 'starting') {
    try {
      const response = await this._rconSend('tick query');
      if (epoch !== this._msptEpoch) return;
      const mean = parseTickMillis(response);
      if (mean != null) {
        mspt = mean;
      } else {
        const fallback = await this._rconSend('tps');
        const sample = Number(
          String(fallback).match(/TPS from last 5s, 1m, 5m:\s*\*?(\d+(?:\.\d+)?)/i)?.[1],
        );
        if (Number.isFinite(sample) && sample > 0) tps = sample;
      }
    } catch {
      // 查询失败也要发布缺测，定时器在下一轮重试。
    }
  }
  if (epoch !== this._msptEpoch || (this.tps === tps && this._mspt === mspt)) return;
  this.tps = tps;
  this._mspt = mspt;
  this._emitPerformance();
}

/// 定期采集世界状态（时间、天气），实现自然变化的实时同步。
/// 每 10 秒执行一次：
///   - 通过 RCON 查询 time query daytime（兼容旧版和 MC 26.1+ 新格式）
///   - 通过 RCON 查询 time query gametime 计算世界天数
///   - 从 level.dat 读取天气状态（自然天气变化不会产生日志，必须轮询）
/// 任何值变化时推送 performanceUpdate / weatherUpdate 事件给前端。
export async function _collectWorldState() {
  // 接管实例仅走 RCON 查询（无管道依赖），与常规实例同语义
  if ((!this.process && !this.adopted) || !this.isRunning) return;

  const epoch = this._worldStateEpoch;
  let changed = false;

  // 1. 通过 RCON 查询世界时间 (0-24000) 与世界天数，兼容新旧 MC 版本。
  //    - MC 26.2+: time query minecraft:day 返回 timeline 当前循环内 tick，
  //      time set 后能正确反映（gametime 是总 tick，不会随 time set 变化，
  //      不能用于计算当前时间）
  //    - 旧版: time query daytime 返回 0-24000
  if (this.isRconConnected) {
    try {
      const timeState = await this._queryWorldTime();
      if (epoch !== this._worldStateEpoch) return;
      if (timeState) {
        if (timeState.time != null && timeState.time !== this._worldTime) {
          this._worldTime = timeState.time;
          changed = true;
        }
        if (timeState.day != null && timeState.day !== this._worldDay) {
          this._worldDay = timeState.day;
          changed = true;
        }
      }
    } catch {}
  }

  // 2. 从 level.dat 读取天气状态（不依赖 RCON）
  //    自然天气变化不会产生控制台日志，只能通过轮询 level.dat 同步。
  //    level.dat 在服务器存档时更新，默认存档间隔 5 分钟，可接受。
  if (epoch !== this._worldStateEpoch) return;
  const newWeather = this._readWeatherFromLevelDat();
  // 存档可能比命令回执晚数分钟；相同的旧快照不能覆盖已观察到的实时变化。
  if (newWeather && newWeather !== this._savedWeather) {
    const baseline = !this._savedWeather;
    this._savedWeather = newWeather;
    if (newWeather !== this._weather) {
      this._weather = newWeather;
      this.emit('weatherUpdate', { weather: this._weather, source: 'save', baseline });
    }
  }

  // 4. 状态有变化时推送 performanceUpdate（含 worldTime/worldDay）
  if (changed) {
    this._emitPerformance();
  }
}

/// 查询世界时间（0-24000 tick）与世界天数，兼容新旧 MC 版本。
///
/// 时间来源（会随 time set 变化，是正确的时间来源）：
/// 1. MC 26.2+：`time query minecraft:day`（返回 timeline 当前循环内 tick）
/// 2. 旧版：`time query daytime`（返回 0-24000）
/// 3. 兜底：`time query gametime` 总 tick % 24000（gametime 不随 time set 变化）
///
/// 天数统一用 `time query gametime` / 24000 计算（gametime 是总 tick，反映真实世界年龄；
/// MC 26.2 的 `minecraft:day repetition` 不表示真实天数，不能采用）。
///
/// 返回 { time, day }，失败返回 null。
export async function _queryWorldTime() {
  // 1. MC 26.2+：timeline 查询
  //    输出: "Timeline minecraft:day is at 13000 tick(s)"
  try {
    const dayResult = await this._rconSend('time query minecraft:day');
    const dayMatch = dayResult.match(/is at\s+(\d+)\s+tick/i);
    if (dayMatch) {
      const time = parseInt(dayMatch[1], 10);
      const day = await this._queryWorldDay();
      return { time, day };
    }
  } catch {}

  // 2. 旧版：time query daytime（0-24000）
  //    输出: "The time is 13000"
  try {
    const daytimeResult = await this._rconSend('time query daytime');
    const daytimeMatch = daytimeResult.match(/The time is\s+(\d+)/i);
    if (daytimeMatch) {
      const time = parseInt(daytimeMatch[1], 10);
      const day = await this._queryWorldDay();
      return { time, day };
    }
  } catch {}

  // 3. 兜底：time query gametime % 24000
  try {
    const gametimeResult = await this._rconSend('time query gametime');
    const gameMatch = gametimeResult.match(/(\d+)/);
    if (gameMatch) {
      const totalTicks = parseInt(gameMatch[1], 10);
      return { time: totalTicks % 24000, day: Math.floor(totalTicks / 24000) };
    }
  } catch {}
  return null;
}

/// 通过 gametime 计算世界天数（总 tick / 24000）。
/// gametime 是自世界创建以来的累计 tick，不随 time set 变化，反映真实世界年龄。
export async function _queryWorldDay() {
  try {
    const gametimeResult = await this._rconSend('time query gametime');
    const gameMatch = gametimeResult.match(/(\d+)/);
    if (gameMatch) return Math.floor(parseInt(gameMatch[1], 10) / 24000);
  } catch {}
  return null;
}

/// 通过 RCON 定期采集在线玩家的血量、坐标、入睡状态
/// 每 5 秒执行一次（_schedulePlayerStats 递归 setTimeout 串行化），通过 playerStatsUpdate 事件推送给前端
/// 同时更新 _sleepingPlayers 计数，变化时推送 performanceUpdate
export async function _collectPlayerStats() {
  const epoch = this._playerStatsEpoch;
  // 无在线玩家时清零入睡计数
  if (this.players.size === 0) {
    if (this._sleepingPlayers !== 0) {
      this._sleepingPlayers = 0;
      this._emitPerformance();
    }
    return;
  }

  // 检查 RCON 配置（不检查实际连接状态，_rconSend 会自动建立连接）。
  // 复用 isRconConnected getter：它每次重读磁盘 server.properties 并顺带刷新
  // 内存缓存（files 路由编辑/游戏内命令会写回文件）。旧代码
  // `this.properties || this._loadProperties()` 兜底重读分支恒不生效——
  // 构造时缓存的对象恒为 truthy（{} 也是对象），文件编辑启用 enable-rcon 或
  // 修改 rcon.password 后采集仍按陈旧快照跳过或使用旧密码。
  if (!this.isRconConnected) {
    return;
  }

  // 确保 RCON 连接已建立，失败则跳过本次采集
  try {
    await this._rconEnsureConnected();
  } catch (e) {
    logger.warn(`[${this.id}] RCON connect failed in _collectPlayerStats: ${e.message}`);
    return;
  }

  const stats = new WeakMap();
  for (const [name, session] of [...this.players]) {
    if (epoch !== this._playerStatsEpoch) return;
    if (!isSafePlayerName(name) || this.players.get(name) !== session) continue;
    const pending = pendingDeath(session);
    try {
      // 串行查询，避免 RCON 并发导致响应错乱
      const healthResult = await this._rconSend(`data get entity ${name} Health`).catch((e) => {
        logger.warn(`[${this.id}] RCON Health query failed for ${name}: ${e.message}`);
        return null;
      });
      const posResult = await this._rconSend(`data get entity ${name} Pos`).catch((e) => {
        logger.warn(`[${this.id}] RCON Pos query failed for ${name}: ${e.message}`);
        return null;
      });
      const sleepResult = await this._rconSend(`data get entity ${name} SleepTimer`).catch((e) => {
        logger.warn(`[${this.id}] RCON SleepTimer query failed for ${name}: ${e.message}`);
        return null;
      });
      // 护甲：使用 /attribute 按属性名查询最终值（含装备加成）
      // 旧代码用 Attributes[4].base 硬编码索引，插件改变属性顺序时会读到错误值
      const armorVal = await this._queryAttribute(
        (cmd) => this._rconSend(cmd),
        name,
        'minecraft:generic.armor',
        'minecraft:armor',
      );

      if (epoch !== this._playerStatsEpoch || this.players.get(name) !== session) continue;
      const dimension = await this._rconSend(`data get entity ${name} Dimension`).catch(() => null);
      const health = readHealth(healthResult, name);
      await observeHealth(this, session, epoch, pending, health);
      if (epoch !== this._playerStatsEpoch || this.players.get(name) !== session) continue;
      let armor = null;
      let position = null;
      if (armorVal != null) {
        armor = armorVal;
      }
      if (posResult) {
        // 返回格式: "Steve has the following entity data: [1.0d, 64.0d, 2.0d]"
        const m = posResult.match(/\[(-?[\d.]+)[dD]?, (-?[\d.]+)[dD]?, (-?[\d.]+)[dD]?\]/);
        if (m) position = { x: parseFloat(m[1]), y: parseFloat(m[2]), z: parseFloat(m[3]) };
      }
      const sleep = sleepResult?.match(/^(\S+) has the following entity data:\s*(-?\d+)[sS]?\s*$/);
      const isSleeping = sleep && sleep[1] === name ? Number(sleep[2]) > 0 : null;
      const details = (session._cachedDetails ??= {});
      if (health != null) details.health = health;
      if (armor != null) details.armor = armor;
      if (position != null) details.position = position;
      if (isSleeping != null) details.isSleeping = isSleeping;
      observePlayer(this, session, dimension, isSleeping);
      stats.set(session, { name, health, armor, position, isSleeping });
    } catch (e) {
      // 单个玩家查询失败，跳过
      logger.warn(`[${this.id}] Player stats query failed for ${name}: ${e.message}`);
    }
  }

  if (epoch !== this._playerStatsEpoch) return;
  const sleepingCount = this._getSleepingPlayerNames().length;
  // 留一份最近读数供「订阅即补」用（stats-collector 之外没有别处持有它）
  this._lastPlayerStats = stats;
  const snapshot = this._playerStatsSnapshot();
  if (snapshot.players.length > 0) this.emit('playerStatsUpdate', snapshot);

  // 入睡计数变化时推送 performanceUpdate（前端 MC 时钟卡片依赖此字段）
  if (sleepingCount !== this._sleepingPlayers) {
    this._sleepingPlayers = sleepingCount;
    this._emitPerformance();
  }
}

/**
 * 当前在线玩家的最近一次读数（供订阅补发用）。
 *
 * 两点是刻意的：**没采过 ⇒ 返回 null**（未知，不是「没有玩家」——客户端据此保持现状）；
 * **按当前在线名单过滤**，离场玩家的旧读数不复活（否则界面上会留着一条已经下线的人的读数）。
 */
export function _playerStatsSnapshot() {
  if (!this._lastPlayerStats) return null;
  // 采集后续玩家期间，已采样的玩家也可能下线并以同名重连。
  const players = [];
  for (const session of this.players.values()) {
    const reading = this._lastPlayerStats.get(session);
    if (reading) players.push(reading);
  }
  return { players };
}
