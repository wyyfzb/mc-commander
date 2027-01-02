/**
 * 实例启动生命周期域：MCServerInstance.start() 的
 * 子阶段拆解——EULA 检查、tempban 对账、world 锁文件清理、启动命令/参数构建、
 * spawn 与进程监听器挂载，以及与接管共用的运行态初始化。挂载方式与 level-dat /
 * output-parser / stats-collector 域一致：由宿主模块 Object.assign 原型注入复用，模块函数
 * 体内 this 语义与类内定义完全一致（实例方法调用时 this 绑定实例）。
 * 域外协作方法（_getSafeLevelName、_readWeatherFromLevelDat、
 * _readWorldSpawnFromLevelDat、_parseOutput、_handlePlayerLeave、_savePlayerData、
 * _startStatsCollection、_stopStatsCollection、_rconCleanup、_isValidJavaExecutable、
 * _buildFullJvmArgs、_validateJvmArgs、_parseLegacyStartCommand）留宿主类内或既有域
 * 模块，经 this 按原型链解析。
 */

import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import config from '../../config.js';
import { StringDecoder } from 'node:string_decoder';
import { reconcileDeaths } from './game-events.js';
import { InstanceModel } from '../../db/index.js';
import { reconcileTempBans } from '../../utils/ban-reconcile.js';
import { ensureMsmpConfigured } from '../msmp.service.js';
import { logger } from '../../utils/logger.js';
import { normalizeLogText } from './output-parser.js';

// 日志单行最大长度：超长行截断并加标记，防超长输出（崩溃堆栈/异常打印）撑爆
// logBuffer 与 WebSocket 广播（单行截断）。
const LOG_LINE_MAX_LENGTH = 4096;

// 流式输出的残留上限：超过即强制吐出（对无换行的刷屏输出兜底，避免 remainder 无限增长）
const STREAM_REMAINDER_MAX_CHARS = 64 * 1024;

/// 单行日志截断：按行截断超过 LOG_LINE_MAX_LENGTH 的行，超长部分加 "…[truncated]" 标记。
function truncateLogText(text) {
  return String(text)
    .split('\n')
    .map((line) => {
      if (line.length <= LOG_LINE_MAX_LENGTH) return line;
      return line.substring(0, LOG_LINE_MAX_LENGTH) + '…[truncated]';
    })
    .join('\n');
}

/**
 * EULA 是否已同意（全仓唯一实现，routes/status.js 的启动前置检查与本域共用）。
 * 读取即判定：文件缺失（ENOENT）与内容不含 `eula=true` 都算未同意——不做
 * existsSync 预检，预检与读之间的窗口会让「文件消失」以裸 ENOENT 冒泡成 500，
 * 而语义上它就该是「未同意 EULA」。
 * 行首锚定（^…$，多行）：`#eula=true` 这类注释行不算同意——行内匹配会把注释也
 * 认下，故必须行首锚定。已知与 MC 自身解析的差异：
 * java.util.Properties 忽略行首空白（` eula=true` 对 MC 有效），本判定不认——面板
 * 写入侧（routes/status.js、routes/server-jar.js）产生的都是无缩进的干净行，该差异
 * 只在人工手改文件时可见，且路由侧一直是这个口径。
 */
export function isEulaAccepted(serverPath) {
  let eulaContent;
  try {
    eulaContent = fs.readFileSync(path.join(serverPath, 'eula.txt'), 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  return /^eula\s*=\s*true\s*$/im.test(eulaContent);
}

export function prepareLaunch() {
  if (!isEulaAccepted(this.serverPath)) {
    throw new Error('EULA_NOT_ACCEPTED');
  }
  this._reconcileTempBansSafe();
  this._cleanWorldLock();
  // 先按已知的 level-name 清理锁；从模板重建配置时，level-name 会取默认值 world。
  this._ensureServerPropertiesFile();
  this._ensureStructuredLogConfig();
  this._ensureMsmpConfiguredSafe();
  this._repairStaleJavaPath();
}

export function _reconcileTempBansSafe() {
  // 实例启动前对账 tempban 状态：停机期间用户可能直接编辑
  // banned-players.json 添加/删除封禁，导致面板 DB 与文件不一致。
  // 方向 1：文件有但 DB 无活跃记录 → 文件直接添加的封禁，补入 DB（永久）
  // 方向 2：DB 已过期但文件仍存在 → 停机期间到期未 pardon，清理文件 + 停用记录
  try {
    reconcileTempBans(this.id, this.serverPath);
  } catch (e) {
    logger.warn(`[${this.id}] tempban 对账失败（不阻塞启动）:`, e.message);
  }
}

/**
 * 启动前置：自动补齐实时推送配置（与 tempban 对账同口径——**任何异常都不挡启动**，
 * 写不进去就让 30 秒轮询兜底）。
 */
export function _ensureMsmpConfiguredSafe() {
  try {
    ensureMsmpConfigured(this);
  } catch (e) {
    logger.warn(`[${this.id}] 实时推送自动配置失败（不阻塞启动）:`, e.message);
  }
}

/**
 * 启动前清掉上次运行残留的 world 锁。
 *
 * 为什么删：`session.lock` 只声明「最后一个写入该世界的程序是谁」（自 1.16-pre1 起内容是
 * 单个 `☃`，实测本机 26.3 实例的 world/session.lock 就是 3 字节 `E2 98 83`），它本身不是
 * 排他锁；停机或崩溃留下的那一份只是「世界已被打开」的假信号，会让下次启动被拒。面板在
 * 停机/崩溃后重新拉起同一实例是常规路径，故每次启动前清掉它。
 *
 * 什么前提下危险——**世界正被某个进程写入时不得删**：删文件不会让旧进程松手（真锁绑在它的
 * inode 上），新进程却能在新 inode 上顺利“拿到”锁，于是两个 JVM 同时写同一份存档。调用侧
 * 保证了「旧进程已死」：`start()` 在 `isRunning` 时直接抛错，接管实例的重启也先等看门狗
 * 确认旧进程退出。把本函数挪到这两个守卫之外，前提即失效。
 */
export function _cleanWorldLock() {
  // 注意：不使用 pkill，避免误杀同名进程和命令注入风险
  this.process = null;
  // 使用 level-name 而非硬编码 'world'，兼容自定义世界目录名；
  // 服务层兜底校验：非法/越界 level-name 回退 'world'，
  // 保证 unlink 只作用于实例目录内的锁文件（越界拒绝并告警）
  const lockPath = path.join(this.serverPath, this._getSafeLevelName(), 'session.lock');
  try {
    fs.unlinkSync(lockPath);
  } catch {}
}

export function _resolveStartCommand(startCommand) {
  let command, args;

  // ── 启动命令/参数构建（结构化改造，移除自由字符串执行能力）──
  // 四种来源（优先级从高到低）：
  // 1. 调用方结构化参数 start({ jvmArgs: [...] })：command 固定 javaPath，
  //    jvmArgs 过白名单校验（仅 -X/-D 前缀与 -jar，-jar 路径必须位于 serverPath 内）；
  // 2. 实例配置持久化的 jvmArgs（DB jvm_args 列，实例设置弹窗写入）：
  //    与传参同规则校验，实现"结构化启动参数可持久化"闭环；
  // 3. 旧接口兼容：调用方传字符串命令 / 实例配置的旧 startCommand 字段，
  //    解析为 命令+参数 并逐项校验（java 可执行特征 + 参数白名单），
  //    不合法时拒绝启动并报清晰错误（不静默执行）。restart/自动重启/
  //    任务调度器调用 start() 不传参，仍读取实例配置的 startCommand；
  // 4. 默认：javaPath + -Xmx/-Xms + -jar jarPath + nogui。
  if (startCommand && typeof startCommand === 'object' && Array.isArray(startCommand.jvmArgs)) {
    if (!this._isValidJavaExecutable(this.javaPath)) {
      throw new Error(
        `非法 javaPath: ${this.javaPath}（仅允许 java 可执行文件，拒绝 bash/python/sh 等）`,
      );
    }
    command = this.javaPath;
    args = this._buildFullJvmArgs(startCommand.jvmArgs, this.serverPath);
  } else if (Array.isArray(this.jvmArgs) && this.jvmArgs.length > 0) {
    // 实例配置持久化的结构化参数（优先级高于遗留 startCommand）
    if (!this._isValidJavaExecutable(this.javaPath)) {
      throw new Error(
        `非法 javaPath: ${this.javaPath}（仅允许 java 可执行文件，拒绝 bash/python/sh 等）`,
      );
    }
    command = this.javaPath;
    args = this._buildFullJvmArgs(this.jvmArgs, this.serverPath);
  } else {
    const legacyCmd =
      (typeof startCommand === 'string' && startCommand.trim()) || this.startCommand;
    if (legacyCmd) {
      ({ command, args } = this._parseLegacyStartCommand(legacyCmd));
    } else {
      if (!this._isValidJavaExecutable(this.javaPath)) {
        throw new Error(
          `非法 javaPath: ${this.javaPath}（仅允许 java 可执行文件，拒绝 bash/python/sh 等）`,
        );
      }
      const jarPath = path.join(this.serverPath, this.jarFile);
      if (!fs.existsSync(jarPath)) {
        throw new Error(`Jar file not found: ${jarPath}`);
      }

      command = this.javaPath;
      // 默认参数同样过白名单校验：jarFile 若被配置为 ../ 越界路径会被拒绝
      args = this._validateJvmArgs(
        [`-Xmx${this.maxMemory}`, `-Xms${this.minMemory}`, '-jar', jarPath, 'nogui'],
        this.serverPath,
      );
    }
  }
  // 四条来源合一后注入结构化日志参数与 pidFile 参数：单点注入，避免每条分支各写一份
  return {
    command,
    args: this._withPidFileArg(this._withStructuredLogArg(this._withHeapDumpArgs(args))),
  };
}

export function _spawnServerProcess(command, args) {
  // Windows 管道下 Paper 按系统代码页写控制台，日志摄取与落盘文件统一使用 UTF-8。
  if (process.platform === 'win32' && ['paper', 'purpur'].includes(this.modLoader)) {
    args = ['-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8', ...args];
  }
  this.process = spawn(command, args, {
    cwd: this.serverPath,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Linux/macOS：以独立进程组启动服务器进程（pid 即 PGID），
    // kill() 才能按进程组（kill(-pid)）终止整个进程树——
    // MC 1.18+/26.x 官方 server.jar 为 Bundler 结构，java 主进程
    // （BundlerMain 引导器）经 ProcessBuilder 派生真正运行的服务器 JVM，
    // 仅杀主进程会遗留孤儿服务器。Windows 不设 detached（无进程组信号
    // 概念），进程树由 kill() 中的 taskkill /T 终止。
    ...(process.platform !== 'win32' ? { detached: true } : {}),
  });
}

export function _attachSpawnErrorListener() {
  // spawn 失败监听（javaPath 不存在/权限错误/目录被删等）：
  // 此时 child_process 触发 'error' 事件而非 'exit'——若无监听，
  // unhandled 'error' event 使整个服务端进程崩溃、所有实例托管失效。
  // 注意：'java' 这类 PATH 命令不能靠 existsSync 预校验（始终 false），
  // 只能通过 error 事件捕获，错误信息经日志流呈现给用户。
  const child = this.process;
  child.on('error', (err) => {
    if (this.process !== child) return;
    logger.error(`[${this.id}] Failed to spawn server process:`, err.message);
    this.isRunning = false;
    this.process = null;
    this._cancelCrashRecovery();
    this._stopStatsCollection();
    this._rconCleanup();
    this.emit('log', {
      text: `[服务器] 启动失败: ${err.message}`,
      type: 'stderr',
    });
    this.emit('status', { event: 'crash', code: null, autoRestart: false });
  });
}

export function _attachStdinErrorListener() {
  // stdin 管道 error 监听（与上面 spawn 侧 error 监听同理，缺一不可）：
  // sendCommand 的 isRunning 检查与 write 之间存在竞态窗口——kill() 同步杀
  // 进程，isRunning=false 需 exit 事件在下一轮事件循环才派发，窗口内检查
  // 必然通过、write 命中已关闭管道。Linux 上 EPIPE 经 errorOrDestroy 异步
  // emit 'error'，流上无监听 → unhandled 'error' event → 整个 node 进程
  // 崩溃（autoRestart 定时器/RCON/全部实例托管失效）；Windows 上无 error
  // 事件但 write 返回 false 静默丢命令。此处消费错误仅记录日志，命令是否
  // 投递由 _writeToStdin 返回值体现（调用方语义与修复前一致）。
  // 真实 spawn 的 stdin 为 WriteStream 必然可监听；测试 mock（普通对象）
  // 场景无 .on，防御跳过。
  if (typeof this.process.stdin.on === 'function') {
    this.process.stdin.on('error', (err) => {
      logger.warn(
        `[${this.id}] Server stdin pipe error (server exited mid-command?):`,
        err.message,
      );
    });
  }
}

export function _initializeRuntimeState(startTime = Date.now()) {
  this._startupReady = false;
  this.isRunning = true;
  this.startTime = startTime;
  // 接管时配置可能指向下次启动的世界，只有当前进程准备世界的日志才能证明目录归属。
  this._runLevelName = this.adopted
    ? (this._readAdoptedStartup()?.match(
        /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: Preparing level "([A-Za-z0-9_-]+)"\r?$/m,
      )?.[1] ?? null)
    : this.properties?.['level-name'] || 'world';
  this._worldSpawnValue = null;
  this._worldSpawnRaw = null;
  this._seedCache = undefined;
  this._worldSizeCache = null;
  this.tps = null;
  this._mspt = 0;
  this._worldTime = null;
  this._worldDay = null;
  // 接管没有新管道，且 MSMP 随机端口可能只见于构造时回填的日志。
  if (!this.adopted) {
    this.logBuffer = [];
    this._stdoutDecoder = new StringDecoder('utf8');
    this._stderrDecoder = new StringDecoder('utf8');
    this._stdoutRemainder = '';
    this._stderrRemainder = '';
  }
  this._weather = this._readWeatherFromLevelDat();
  if (this._weather) {
    logger.info(`[${this.id}] Weather initialized from save: ${this._weather}`);
  }
  this._readWorldSpawnFromLevelDat();
  this._sleepingPlayers = 0;
  // 新一轮运行重新计数采集告警：否则上一轮留下的「已告警」位会让新进程的首个失败静默
  this._win32StatsError = false;
  // 采样启动会先清理旧轮次的推送连接与档案定时器。
  this._startStatsCollection();
  this._msmpNotifStart();
  this._saveTimer = setInterval(() => {
    if (this.adopted) this._pollAdoptedLogTail();
    for (const [name, player] of this.players) {
      reconcileDeaths(this, player);
      this._savePlayerData(name, player);
    }
  }, 60000);
}

/** 日志噪音行过滤（stdout 管道与接管实例的文件续读共用）：保留 [Rcon: ...]
 *  命令执行反馈（小写 rcon），过滤线程/监听器/连接等纯系统噪音。 */
export function _filterLogNoise(text) {
  return text
    .split('\n')
    .filter((l) => {
      const trimmed = l.trim();
      if (!trimmed) return false;
      if (trimmed.startsWith('[RCON')) return false; // [RCON Listener/Client #N/INFO]
      if (trimmed.includes('Thread RCON')) return false; // Thread RCON Client ... shutting down
      if (trimmed.includes('RCON Client')) return false; // RCON Client /127... 连接噪音
      if (trimmed.includes('RCON Listener')) return false; // RCON Listener 监听噪音
      if (trimmed.includes('RCON running on')) return false; // RCON running on 0.0.0.0:25575
      if (trimmed.startsWith('WARNING:') && trimmed.includes('java.lang.System')) return false;
      if (
        trimmed.startsWith('Starting net.minecraft') &&
        trimmed.includes('BundlerClassPathCapture')
      )
        return false;
      return true;
    })
    .join('\n');
}

/** 日志文本统一摄取入口：stdout 管道、stderr 与接管实例的文件续读共用——
 *  规范化（结构化行还原为纯文本形态）→ 过滤（stdout 语义）→ 单行截断→ logBuffer 滚动 +
 *  WS 推送 + 输出解析。三条来源共用可保证接管实例的日志行为与常规实例完全一致。 */
export function _ingestLogText(text, type = 'stdout') {
  // 面板自带配置把 JSON 送上 stdout（见 structured-log-config.js），此处先还原成既有纯文本形态：
  // 噪音过滤、事件正则、lastOutput 呈现、日志查看四条下游路径因此与格式变化解耦
  const normalized = normalizeLogText(text);
  if (type === 'stdout' && !this.adopted) this._observeMsmpBinding(text);
  this.lastOutput = normalized;
  const filtered = type === 'stdout' ? this._filterLogNoise(normalized) : normalized;
  if (!filtered.trim()) return;
  const finalText = truncateLogText(filtered);
  this.logBuffer.push({ time: Date.now(), text: finalText, type });
  if (this.logBuffer.length > 1000) this.logBuffer.shift();
  this.emit('log', { text: finalText, type });
  if (type === 'stdout') this._parseOutput(finalText);
}

/**
 * 按行组装流式输出后摄取。
 *
 * chunk 边界会把一行切成两半：纯文本时代价只是显示难看，而结构化行被切开后连 JSON 解析都
 * 不成立（半截花括号会以原始形态露给用户）⇒ 未见到换行的尾巴留到下一 chunk 再拼。
 * 组装只作用于「流」这条来源；接管续读走的是按行切分的文件读取，自带 remainder 处理。
 */
export function _ingestStreamChunk(data, type) {
  const key = type === 'stderr' ? '_stderrRemainder' : '_stdoutRemainder';
  const decoder = type === 'stderr' ? '_stderrDecoder' : '_stdoutDecoder';
  this[decoder] ??= new StringDecoder('utf8');
  const raw = (this[key] || '') + (typeof data === 'string' ? data : this[decoder].write(data));
  const lastNewline = raw.lastIndexOf('\n');
  if (lastNewline < 0) {
    // 无换行的超长输出（进度条式刷屏）：按上限强制吐出，避免 remainder 无限增长
    if (raw.length > STREAM_REMAINDER_MAX_CHARS) {
      this[key] = '';
      this._ingestLogText(raw, type);
      return;
    }
    this[key] = raw;
    return;
  }
  this[key] = raw.slice(lastNewline + 1);
  const body = raw.slice(0, lastNewline + 1);
  if (body.trim()) this._ingestLogText(body, type);
}

/** 进程退出时补吐残留尾巴：末行没有换行也不会丢（今天直接摄取时它是会显示的） */
export function _flushStreamRemainders() {
  for (const [key, type] of [
    ['_stdoutRemainder', 'stdout'],
    ['_stderrRemainder', 'stderr'],
  ]) {
    const decoder = type === 'stderr' ? this._stderrDecoder : this._stdoutDecoder;
    const rest = (this[key] ?? '') + (decoder?.end() ?? '');
    this[key] = '';
    if (rest && rest.trim()) this._ingestLogText(rest, type);
  }
}

export function _attachOutputStreamListeners() {
  const child = this.process;
  child.stdout.on('data', (data) => {
    if (this.process === child) this._ingestStreamChunk(data, 'stdout');
  });

  child.stderr.on('data', (data) => {
    if (this.process === child) this._ingestStreamChunk(data, 'stderr');
  });
}

export function _attachExitListener() {
  const child = this.process;
  child.on('exit', (code) => {
    if (this.process !== child) return;
    this.isRunning = false;
    this._cancelCrashRecovery();
    // 末行往往没有换行：退出前补吐组装残留，否则最后一行会凭空消失
    this._flushStreamRemainders();
    this.process = null;
    // 关闭前的最终存档已落盘（graceful stop 保存世界）：标记大小缓存失效
    this._worldSizeDirty = true;
    this._stopStatsCollection();
    this._rconCleanup();
    // pid 文件随进程退出删除：残留文件会在下次面板启动时被 adopt 验活自然清理，
    // 此处主动删是让「进程活着但面板误判」的窗口内不留过时线索
    this._removePidFile();
    // 服务器关闭时所有在线玩家视为离开（记录"离开服务器"事件 + 保存数据）
    for (const name of [...this.players.keys()]) {
      this._handlePlayerLeave(name);
    }
    this.players.clear();
    this._runLevelName = null;
    // 持久化累计运行时长到数据库
    if (this.startTime) {
      const uptimeSeconds = Math.floor((Date.now() - this.startTime) / 1000);
      try {
        InstanceModel.addUptime(this.id, uptimeSeconds);
      } catch (e) {
        logger.warn('Failed to persist uptime:', e.message);
      }
    }

    // 区分「意外停止/崩溃」与「用户主动停止」：
    // 主动 stop/kill/restart 会设置 _manualStop=true；正常退出 code 通常为 0。
    const unexpectedExit = !this._manualStop && code !== 0;
    if (unexpectedExit) {
      // ── 崩溃循环熔断检测（运维韧性）──
      const now = Date.now();
      const { windowMs, maxCrashes } = config.crashLoop;
      // 滑动窗口：窗口外重置计数
      if (this._crashWindowStart && now - this._crashWindowStart > windowMs) {
        this._consecutiveCrashes = 0;
        this._crashWindowStart = null;
      }
      this._consecutiveCrashes++;
      if (!this._crashWindowStart) this._crashWindowStart = now;
      if (this._consecutiveCrashes >= maxCrashes && !this.circuitBreakerTripped) {
        this.circuitBreakerCrashCount = this._consecutiveCrashes;
        this.cancelRestart();
        try {
          InstanceModel.update(this.id, {
            circuitBreakerCrashCount: this.circuitBreakerCrashCount,
          });
        } catch (err) {
          logger.warn('Failed to persist crash circuit breaker:', err.message);
        }
        this._syncRecoveryConfig();
        this.emit('log', {
          text: '[服务器] 服务器反复退出，已暂停自动启动。',
          type: 'stdout',
        });
        this.emit('status', {
          event: 'circuit_breaker',
          consecutiveCrashes: this._consecutiveCrashes,
          windowMs,
        });
      }

      // 意外停止：记录到日志流（终端可见），并按开关决定是否自动重启
      const willRestart = this.autoRestart && !this.circuitBreakerTripped;
      this.emit('log', {
        text: `[服务器] 意外退出 (code ${code})${willRestart ? '，5 秒后自动重启' : ''}`,
        type: 'stdout',
      });
      this.emit('status', { event: 'crash', code, autoRestart: willRestart });
      if (willRestart) {
        // 崩溃自动重启定时器的句柄保存到 _restartTimer，
        // 使 stop/kill/卸载路径的 cancelRestart() 能取消，杜绝违背用户意图的自动拉起。
        if (this._restartTimer) clearTimeout(this._restartTimer);
        this._restartTimer = setTimeout(() => {
          this._restartTimer = null;
          if (this.isRunning || !this.autoRestart || this.circuitBreakerTripped) return;
          // 实例目录已被删除（用户卸载）→ 放弃自动重启
          if (!fs.existsSync(path.join(this.serverPath, this.jarFile))) {
            logger.info(`[${this.id}] Auto-restart cancelled: server jar no longer exists`);
            return;
          }
          try {
            this.start();
            logger.info(`[${this.id}] 意外停止后自动重启成功`);
            this.emit('log', { text: '[服务器] 已自动重启', type: 'stdout' });
          } catch (e) {
            logger.error(`[${this.id}] 自动重启失败:`, e.message);
            this.emit('log', { text: `[服务器] 自动重启失败: ${e.message}`, type: 'stderr' });
          }
        }, 5000);
      }
    } else {
      this.emit('status', { event: 'stopped', code });
    }
  });
}
