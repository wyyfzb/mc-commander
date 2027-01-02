import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import config from '../config.js';
import { BackupModel } from '../db/backup.model.js';
import { ScheduledTaskModel } from '../db/scheduled_task.model.js';
import { AppError, ErrorCodes } from '../utils/response.js';
import { ensureDir, resolveContainedPath, PathTraversalError } from '../utils/fs-utils.js';
import { logger } from '../utils/logger.js';
import { localTimestamp } from '../utils/local-date.js';
import { INSTANCE_ID_PATTERN } from '../utils/instance-id.js';

// 世界目录名白名单：与路由层 server.properties level-name 校验
// 一致（^[A-Za-z0-9_-]+$），单段字符集禁止 / \ . 等路径分隔/穿越字符。
// MC 26.x 新旧版本的 level-name 均符合此字符集。
const WORLD_NAME_REGEX = /^[A-Za-z0-9_-]+$/;

// 实例级备份排除清单：可重建/无备份价值的运行时产物（按目录名）。
// 世界（level-name 目录，含 26.1+ world/dimensions 新布局与旧版 Bukkit
// 顶层 world_nether/world_the_end）、plugins、mods、config、datapacks、
// server.properties、whitelist.json、ops.json、banned-*.json 全部纳入备份。
// libraries/versions 为加载器依赖（可重新下载）、logs/crash-reports 为日志
// （运行时持续增长）、cache 为缓存、dumps 为堆转储（约等于堆大小的二进制快照，
// 单份可达 GB 级）——全部排除。
const EXCLUDED_DIRS = new Set([
  'logs',
  'crash-reports',
  'libraries',
  'versions',
  'cache',
  'backups',
  'dumps',
]);

// 路径包含校验走 utils/fs-utils.js 的解析面 resolveContainedPath
// （四步防线：归一化 → 相等排除 + sep 边界 → 逐段 realpath → 最终目标 symlink 拒绝）。
// 本文件保留导出名与一层错误形态翻译：路由层契约是 AppError(PATH_TRAVERSAL_DETECTED)，
// 消息文本随 fs-utils 单源；baseMustExist=false——实例/世界目录的存在性由后续
// 业务步骤判定（「World directory not found」比 ENOENT 更可操作）。
export function resolveContained(baseDir, target) {
  try {
    return resolveContainedPath(baseDir, target, { baseMustExist: false });
  } catch (err) {
    if (err instanceof PathTraversalError) {
      throw new AppError(ErrorCodes.PATH_TRAVERSAL_DETECTED, err.message);
    }
    throw err;
  }
}

// 实例目录的唯一取值口径：serverPath 是建实例时写入并入库的权威值，
// 实例目录可能不在 serversDir 下（旧版目录名与实例 id 不同、或迁移过位置）。
// 校验、预估、快照源、恢复暂存目录全部经这一个函数取，避免各处各算一个值。
export function resolveInstanceDir(instance, instanceId) {
  return instance?.serverPath || resolveContained(config.serversDir, instanceId);
}

// 已登记实例未必使用生成器命名，但必须是单段标识，且不能与面板备份共用目录。
export function resolveInstanceBackupDir(backupsDir, instanceId) {
  if (
    typeof instanceId !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(instanceId) ||
    instanceId.toLowerCase() === 'panel'
  ) {
    throw new AppError(ErrorCodes.PATH_TRAVERSAL_DETECTED);
  }
  return resolveContained(backupsDir, instanceId);
}

/**
 * 世界目录名：显式传入优先，否则取实例 server.properties 的 `level-name`，再否则 `world`。
 * 不合白名单（含路径分隔符/`..`）时返回 null——调用方据此报领域错误，
 * 而不是让未校验的值流进路径拼接。
 * @returns {string|null}
 */
export function resolveWorldName(instance, explicitName) {
  const name = explicitName || instance?.properties?.['level-name'] || 'world';
  if (typeof name !== 'string' || !WORLD_NAME_REGEX.test(name)) return null;
  return name;
}

/**
 * 目录直接层的任一子目录里有 level.dat（＝该目录装着世界数据）。
 * 不看 level-name：快照与实例目录都可能用非默认世界名，靠名字认会漏。
 */
export function hasLevelData(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (fs.existsSync(path.join(dir, entry.name, 'level.dat'))) return true;
  }
  return false;
}

/**
 * 实例是否已有世界数据：实例目录下任一子目录直接层有 `level.dat`。
 *
 * 刻意**不按 level-name 定位**。世界目录名可以被用户改（`level-name` 与实际目录
 * 不一致）、也可以从别处拷进来，按名字认会把有世界的实例判成没有，进而静默跳过
 * 一次本该做的备份。而「实例目录下有没有装着世界的子目录」不依赖任何配置，
 * 少一层可漂移的判断：世界必在实例目录内（服务端就在那里启动），多扫一层目录
 * 的代价远小于一次灾备缺口。
 *
 * 「有没有世界」的**唯一判据**：备份前置校验与升级前置备份的跳过分支共用。
 * 各写一份会在「什么算有世界」上分叉——一处认目录存在、另一处认 level.dat，
 * 于是「目录在但世界没生成完」的实例一半流程放行一半拒绝。
 *
 * 收实例对象而不是实例 id：实例目录的权威值是 `serverPath`（建实例时写入并入库），
 * 从 id 重新拼一次等于绕开它另算一个值——同一个目录会有两个来源，且 id 是请求参数，
 * 直接拼路径就让每个调用点各自承担一次「拼错就出界」的责任。
 */
export function hasWorldData(instance) {
  if (!instance) return false;
  return hasLevelData(resolveInstanceDir(instance, instance.id));
}

// ── 快照工具命令构造 ──────────────────────────────────────────────
// 快照方案：备份 = 完整目录快照 + 增量传输（Linux rsync --link-dest 硬链接
// / Windows robocopy 全量镜像，rsync 不可用时自动降级）。恢复 = 目录复制
// （禁止 mv——mv 会把共享 inode 移交实例目录，服务器运行后的 in-place
// 写入会污染所有仍硬链接同一 inode 的旧快照）。

// 构造 Linux rsync 快照命令参数（实例级目录快照）：
// 源为实例目录绝对路径（尾带 / 复制目录内容，目标快照目录直接成为
// 实例目录的镜像），排除规则按目录名任意层级匹配
// （--exclude=logs/ 匹配任何层级的 logs 目录）。--link-dest 为增量基线
// （最近一次快照，绝对路径最稳妥——相对路径按【目标目录】解析，易踩坑）：
// 未变化文件以硬链接共享 inode（零拷贝），变化文件整文件复制新 inode。
// 快照模式不加 --delete（目标恒为新建空目录，--delete 无作用且源文件
// 临时消失时可能误删链中唯一引用）；--delete 仅用于恢复覆盖场景。
// 首次快照不传 --link-dest（指向不存在目录只会发误导性警告）。
export function buildRsyncArgs(
  instanceDir,
  snapshotDir,
  { linkDest = null, jarFile = null, progressInfo = false } = {},
) {
  const args = ['-a'];
  // --info=progress2 输出整体传输百分比（供进度解析）；仅 GNU rsync ≥3.1
  // 支持——macOS openrsync 不识别会直接报错，darwin 分支恒不传
  if (progressInfo) args.push('--info=progress2');
  if (linkDest) {
    args.push(`--link-dest=${linkDest}`);
  }
  for (const dir of EXCLUDED_DIRS) {
    args.push(`--exclude=${dir}/`);
  }
  if (jarFile) args.push(`--exclude=${jarFile}`);
  // hs_err_pid*.log：JVM 崩溃日志（可重建运行时产物，命名固定为
  // hs_err_pid<pid>.log，与 *.pid/*.lock 同类排除）
  args.push('--exclude=*.pid', '--exclude=*.lock', '--exclude=hs_err_pid*.log');
  args.push(`${instanceDir}/`, snapshotDir);
  return args;
}

// 构造 Windows robocopy 全量镜像命令参数（rsync 不可用时的降级路径）：
// 源/目标均为绝对路径（robocopy 无 cwd 概念）。/MIR 镜像（= /E + /PURGE，
// 删除目标中源已不存在的文件）；/MT:16 多线程；/R:2 /W:5 显式收紧重试
// （robocopy 默认 /R:1000000 /W:30，坏文件会卡数天）；/NFL /NDL /NP
// 抑制噪音输出。排除：/XD 目录名（任意层级）、/XF 文件名模式。
// 退出码为位标志累加：0-7 全部算成功（1=有文件复制、2=有多余文件被清、
// 4=存在不匹配），8+ 才算失败——Node 侧绝不能按 code===0 判定。
// robocopy 无 --link-dest 等价物（已核实：/H 是复制既有硬链接，不是创建），
// 每次为全量文件级复制；快照目录内不含硬链接，删除任意快照无断链风险。
export function buildRobocopyArgs(instanceDir, snapshotDir, { jarFile = null } = {}) {
  const args = [
    instanceDir,
    snapshotDir,
    '/E',
    '/MIR',
    '/MT:16',
    '/R:2',
    '/W:5',
    '/NFL',
    '/NDL',
    '/NP',
    '/XD',
    ...EXCLUDED_DIRS,
    '/XF',
    ...(jarFile ? [jarFile] : []),
    '*.pid',
    '*.lock',
    'hs_err_pid*.log',
  ];
  return args;
}

// rsync 可执行文件名：RSYNC_BIN 环境变量指向 GNU rsync（macOS 上系统自带
// openrsync 的 --link-dest 去重未经验证，brew install rsync 后指过来即与
// Linux 行为一致）；缺省 'rsync'（PATH 解析）
function rsyncBin() {
  return process.env.RSYNC_BIN || 'rsync';
}

// 硬链接去重探测（macOS openrsync 兼容性验证；其余平台为诊断工具）：
// 在基线快照中逐个取普通文件，与本次快照同相对路径的文件比对 inode——
// dev+ino 相同即硬链接共享存储（去重生效）。取不到可比对文件返回 null
// （首份快照/两侧无交集，无法判定）。极端情况（快照侧全部缺失）会遍历
// 整棵基线树，仅运行在后台备份流程内
export function verifyHardlinkDedup(baselineDir, snapshotDir) {
  const stack = [baselineDir];
  const basePrefix = baselineDir.endsWith(path.sep) ? baselineDir : baselineDir + path.sep;
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = full.slice(basePrefix.length);
      const mirrored = path.join(snapshotDir, rel);
      try {
        const baseStat = fs.lstatSync(full);
        const snapStat = fs.lstatSync(mirrored);
        if (!baseStat.isFile() || !snapStat.isFile()) continue;
        // 内容未变（同大小）且同一 inode = 硬链接；不同 inode = 全量拷贝
        if (baseStat.size === snapStat.size && baseStat.mtimeMs === snapStat.mtimeMs) {
          return snapStat.ino === baseStat.ino && snapStat.dev === baseStat.dev;
        }
      } catch {
        // 基线侧文件在快照中缺失/被替换：取下一个样本继续
      }
    }
  }
  return null;
}

// 备份文件名清洗：替换 Windows 非法文件名字符（含控制字符），
// 保留中文/Unicode。控制字符按码点过滤（正则字符类含控制字符会触发
// no-control-regex lint）。路径安全由调用方 resolveContained 兜底
export function sanitizeFileName(name) {
  const replaced = String(name).replace(/[<>:"/\\|?*]/g, '_');
  let result = '';
  for (const ch of replaced) {
    result += ch.codePointAt(0) < 0x20 ? '_' : ch;
  }
  return result;
}

// 递归统计目录总大小（字节，异步不阻塞事件循环），跳过排除清单——
// 用于磁盘空间预检、快照大小统计与恢复子进程超时估算。必须异步遍历：
// readdirSync+statSync 全量遍历会让十万级文件的大世界在 HTTP 同步段阻塞
// 事件循环 1-3 秒（期间 RCON/WS/其余请求全部延迟），每次 await 让出事件循环。
// 实例运行中（save-off 后）世界文件短暂静态，
// 预检为近似值即可，不追求统计期间完全一致。
export async function estimateDirSize(dir, { jarFile = null } = {}) {
  let total = 0;
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0; // 目录不存在/无权限：按 0 处理，由后续备份/恢复路径报错
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      total += await estimateDirSize(path.join(dir, entry.name), { jarFile });
    } else if (entry.isFile()) {
      if (jarFile && entry.name === jarFile) continue;
      // JVM 崩溃日志（hs_err_pid<pid>.log）与 pid/lock 同类：可重建运行时产物
      if (entry.name.endsWith('.pid') || entry.name.endsWith('.lock')) continue;
      if (entry.name.startsWith('hs_err_pid') && entry.name.endsWith('.log')) continue;
      try {
        const st = await fs.promises.stat(path.join(dir, entry.name));
        total += st.size;
      } catch {
        // 文件在统计间隙被删除（运行中实例）：跳过，不影响预检精度
      }
    }
  }
  return total;
}

// 磁盘剩余空间预检：备份目标盘可用空间不足预估大小 1.5 倍时拒绝。
// 磁盘满时 save 写入截断是世界损坏第一大诱因（业界共识），预检提前
// 失败比快照中途失败（save-on 前中断）安全得多。
function checkDiskSpace(backupsDir, estimateBytes) {
  try {
    const statfs = fs.statfsSync(backupsDir);
    const freeBytes = statfs.bavail * statfs.bsize;
    const required = Math.round(estimateBytes * 1.5);
    if (freeBytes < required) {
      throw new AppError(
        ErrorCodes.BACKUP_FAILED,
        `磁盘剩余空间不足（需约 ${(required / 1024 / 1024).toFixed(0)} MB，实际剩余 ${(freeBytes / 1024 / 1024).toFixed(0)} MB），请清理后重试`,
      );
    }
  } catch (err) {
    // statfs 不可用（罕见平台差异）：跳过预检，不阻断备份
    if (err instanceof AppError) throw err;
  }
}

export class BackupService {
  constructor(serverManager = null) {
    this.backupsDir = config.backupsDir;
    this.serverManager = serverManager;
    this.ensureBackupsDir();
  }

  ensureBackupsDir() {
    ensureDir(this.backupsDir);
  }

  getInstanceBackupDir(instanceId) {
    const dir = resolveInstanceBackupDir(this.backupsDir, instanceId);
    ensureDir(dir);
    return dir;
  }

  async createBackup(instanceId, options = {}) {
    if (hasInProgressBackup(instanceId)) throw new AppError(ErrorCodes.BACKUP_IN_PROGRESS);
    this._assertBackupLifecycle(this.serverManager?.getInstance(instanceId));

    // 预检会异步扫描目录，必须在第一次 await 前占位，且与执行共用同一把锁。
    const operation = beginBackupOperation(instanceId, 'create', null);
    try {
      return await this._prepareBackup(instanceId, options, operation);
    } finally {
      if (operation.backupId === null) endBackupOperation(instanceId, operation);
    }
  }

  async _prepareBackup(instanceId, options, operation) {
    const { name, description, type = 'manual', createdBy, taskId } = options;
    const instance = this.serverManager?.getInstance(instanceId);
    const worldName = resolveWorldName(instance, options.worldName);

    // worldName 白名单校验——level-name 未经校验时 ../ 可指向
    // 任意目录被压缩（任意文件泄露）。显式传入的 worldName 同样校验。
    if (worldName === null) {
      const err = new AppError(
        ErrorCodes.VALIDATION_ERROR,
        `世界目录名不合法：${options.worldName ?? instance?.properties?.['level-name']}（只允许字母、数字、下划线与连字符）`,
      );
      this._failSetup(instanceId, err);
      throw err;
    }

    // 检查世界目录是否存在。
    // 同步抛错路径（此时无 backupId，未创建记录）也要发 backupFailed 事件：
    // 不能只交给定时调度器 .catch 记日志：用户对唯一灾备手段失效会完全无感知
    // （保留了存在性判定：它是「在任何花费与副作用之前给出明确领域错误」的
    // 前置校验门，判定为假时直接中止且不改动任何文件；竞态下目录被删则会由
    // 后续 rsync/robocopy 失败路径接手，两处都有明确失败出口）
    //
    // 「没有世界」在这里是**领域错误而不是故障**：给出路（先启动一次生成世界），
    // 且必须是 AppError——裸 Error 会被全局处理器降级成 500「服务器内部错误」，
    // 用户连原因都看不到。
    // 文案只断言代码能验证的事实（`level.dat` 不在），不猜原因：目录建了但
    // level.dat 没写成（首启中断）与从未启动过，在用户眼里要做的是同一件事，
    // 而「从未启动过」这个更强的原因判定代码给不出，说错会挡掉真正要抢救的人
    if (!hasWorldData(instance)) {
      const err = new AppError(
        ErrorCodes.BACKUP_WORLD_NOT_FOUND,
        '该实例还没有可备份的世界数据（世界目录里没有 level.dat）。请先启动一次服务器生成世界，或直接升级——升级不需要这份备份',
      );
      this._failSetup(instanceId, err);
      throw err;
    }

    const instanceDir = resolveInstanceDir(instance, instanceId);

    // 磁盘空间预检：预估实例目录大小（排除清单外）→ 校验备份盘剩余空间。
    // 大世界快照耗时长，磁盘满时中途失败远比提前拒绝难处理
    const estimateBytes = await estimateDirSize(instanceDir, {
      jarFile: instance?.jarFile || null,
    });
    checkDiskSpace(this.backupsDir, estimateBytes);

    // 生成快照目录名（清洗 name 防止路径遍历）。
    // 只替换 Windows 非法文件名字符，保留中文/Unicode：用
    // [^\w.-] 清洗（\w 为 ASCII）会把中文名（如定时任务"每日备份"）
    // 全部替换为下划线，目录名失去可读性。路径安全由下方
    // resolvedBackupPath 前缀校验兜底。快照 = 完整目录树，
    // 命名 <safeName>-<时间戳> 保证唯一（定时任务名可能重复触发）
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeName = name ? sanitizeFileName(path.basename(name)) : `backup_${timestamp}`;
    const snapshotName = `${safeName}-${timestamp}`;
    const backupDir = this.getInstanceBackupDir(instanceId);
    const snapshotDir = path.join(backupDir, snapshotName);

    // 二次校验：确保快照路径在备份目录内
    const resolvedBackupPath = path.resolve(snapshotDir);
    const resolvedBackupDir = path.resolve(backupDir);
    if (!resolvedBackupPath.startsWith(resolvedBackupDir + path.sep)) {
      throw new Error('Invalid backup name: path traversal detected');
    }

    // 创建备份记录
    const backupRecord = BackupModel.create({
      instanceId,
      // 用户可见名取本地时刻（与列表按本地时区渲染 createdAt 同口径，见 utils/local-date.js）；
      // 快照目录名仍用 UTC ISO——那是路径唯一性/排序用的，不面向用户
      name: name || `Backup ${localTimestamp()}`,
      description: description || '',
      type,
      status: 'creating',
      filePath: snapshotDir,
      worldName,
      createdBy,
    });

    operation.backupId = backupRecord.id;
    this.executeBackup(instanceId, instanceDir, backupRecord.id, snapshotDir, {
      estimateBytes,
      jarFile: instance?.jarFile || null,
      taskId,
      operation,
    })
      .catch((err) => {
        if (err?.code !== 'CANCELLED') logger.error('Backup failed:', err);
      })
      .finally(() => endBackupOperation(instanceId, operation));

    return backupRecord;
  }

  // 同步抛错路径（setup 阶段，无 backupId）统一发 backupFailed 事件：
  // 不能只交给定时调度器 .catch 记日志：用户对唯一灾备手段失效会完全无感知。
  // content 携带失败原因（磁盘满/世界缺失等对用户可见），三来源结构统一
  // { instanceId, backupId?, error, phase, content }
  _failSetup(instanceId, err) {
    if (this.serverManager) {
      this.serverManager.emit('instance:backupFailed', {
        instanceId,
        error: err.message,
        phase: 'setup',
        content: `备份失败: ${err.message}`,
      });
    }
  }

  // 执行备份（异步）：实例级备份——目录快照整个实例（排除运行时产物，
  // Linux rsync --link-dest 硬链接增量 / Windows robocopy 全量镜像降级）。
  // AbortController 注册进模块级取消表（key=实例 id）：取消 API 经
  // requestCancelBackup 命中后 abort → spawnProcess kill 子进程 → 下方
  // catch 以 code='CANCELLED' 区分取消与失败
  async executeBackup(
    instanceId,
    instanceDir,
    backupId,
    snapshotDir,
    { estimateBytes = 0, jarFile = null, taskId = null, operation = null } = {},
  ) {
    const startTs = Date.now();
    const activeEntry = operation ?? beginBackupOperation(instanceId, 'create', backupId);
    const { signal } = activeEntry.controller;
    let failurePhase = 'execution';
    let stagingDir;
    let published = false;
    let committed = false;
    // 进度推送（1s 节流）；robocopy/ditto 降级路径无 stdout 进度，前端保持不确定态
    const pushProgress = this.serverManager
      ? createProgressPush(this.serverManager, instanceId, backupId, 'instance:backupProgress')
      : null;
    try {
      // 触发备份开始事件
      if (this.serverManager) {
        this.serverManager.emit('instance:backupStart', {
          instanceId,
          backupId,
          content: '备份已开始',
        });
      }

      const instance = this.serverManager?.getInstance(instanceId);
      this._assertBackupLifecycle(instance);
      const isRunning = Boolean(instance?.isRunning);
      const process = instance?.process;
      const adoptedPid = instance?.adoptedPid;
      const startTime = instance?.startTime;
      const sameGeneration = () =>
        this.serverManager?.getInstance(instanceId) === instance &&
        Boolean(instance?.isRunning) === isRunning &&
        instance?.process === process &&
        instance?.adoptedPid === adoptedPid &&
        instance?.startTime === startTime;
      const assertSourceStable = () => {
        if (!sameGeneration()) throw new Error('备份期间服务器运行状态发生变化');
        this._assertBackupLifecycle(instance);
      };

      let restoreAutoSave = false;
      let captureError;
      let resumeError;
      try {
        throwIfBackupCancelled(signal);
        if (isRunning) {
          // 命令超时不代表未执行；发起暂停前就登记恢复义务。
          restoreAutoSave = true;
          await instance.setAutoSave(false);
          assertSourceStable();
          throwIfBackupCancelled(signal);
          try {
            await instance.saveWorld({ force: true });
          } catch (err) {
            throw new Error(
              `无法确认世界已强制落盘：${err.message}。请检查 RCON 连接，或停服后备份`,
              {
                cause: err,
              },
            );
          }
        }

        assertSourceStable();
        throwIfBackupCancelled(signal);
        const timeout = Math.min(
          config.backupSpawnTimeoutMs,
          Math.max(300000, Math.round((estimateBytes / 1024 / 1024) * 4000)),
        );
        // 暂存目录不进入实例归档清单；半成品即使清理失败也不能被挂载。
        this.ensureBackupsDir();
        stagingDir = fs.mkdtempSync(path.join(this.backupsDir, '.staging-'));
        assertSourceStable();
        throwIfBackupCancelled(signal);
        await this._createSnapshot(instanceId, instanceDir, stagingDir, {
          jarFile,
          timeout,
          signal,
          strict: isRunning,
          onStdout: pushProgress ? createRsyncProgressParser(pushProgress) : null,
        });
        assertSourceStable();
      } catch (err) {
        captureError = err;
      } finally {
        if (restoreAutoSave && sameGeneration()) {
          try {
            await instance.setAutoSave(true);
          } catch (err) {
            if (sameGeneration()) {
              failurePhase = 'save-on';
              const detail = `恢复自动保存失败：${err.message}。请在服务器控制台执行 save-on`;
              resumeError = new Error(
                captureError ? `${captureError.message}；${detail}` : detail,
                {
                  cause: captureError ? new AggregateError([captureError, err]) : err,
                },
              );
            }
          }
        }
      }
      if (resumeError) throw resumeError;
      if (captureError) throw captureError;
      assertSourceStable();
      throwIfBackupCancelled(signal);

      // 快照完整性校验：快照 = 实例目录镜像，必须有世界数据（level.dat 位于
      // level-name 目录直接层）且非空。rsync 退出 0/24 已保证文件完整，
      // 此处拦截"空快照/无世界"的无效备份（半成品快照目录
      // 在失败路径统一清理）
      await this._verifySnapshot(stagingDir);

      // 硬链接按单快照的逻辑大小计费，恢复仍需要容纳完整目录树。
      const size = await estimateDirSize(stagingDir, { jarFile: null });
      throwIfBackupCancelled(signal);
      activeEntry.cancellable = false;

      ensureDir(path.dirname(snapshotDir));
      fs.renameSync(stagingDir, snapshotDir);
      published = true;
      BackupModel.update(backupId, { status: 'completed', size });
      committed = true;

      // 定时备份任务的结果回写：真实成功（快照完成+校验通过）而非 createBackup
      // 触发即成功（createBackup fire-and-forget，resolve 早于快照完成）
      if (taskId != null) {
        ScheduledTaskModel.updateLastRunStatus(taskId, 'success', null, Date.now() - startTs);
      }

      logger.info(`Backup completed: ${snapshotDir}`);

      // 自动清理旧备份（备份成功路径接线：清理超出保留策略的旧备份）
      try {
        const deleted = await this.cleanupOldBackups(instanceId, config.backupRetention);
        if (deleted > 0) {
          logger.info(`[Backup] Cleaned up ${deleted} old backup(s) for instance ${instanceId}`);
        }
      } catch (cleanupErr) {
        logger.error(`[Backup] Cleanup failed for instance ${instanceId}:`, cleanupErr.message);
      }

      // 触发 WebSocket 事件（content 携带名称与大小，前端不再回退默认文案）
      if (this.serverManager) {
        const sizeMb = (size / 1024 / 1024).toFixed(1);
        const backupName = path.basename(snapshotDir);
        this.serverManager.emit('instance:backupComplete', {
          instanceId,
          backupId,
          name: backupName,
          size,
          content: `备份完成: ${backupName}（${sizeMb} MB）`,
        });
      }
    } catch (err) {
      if (committed) {
        logger.error('[Backup] 已发布快照，成功结果回报失败:', err);
        return;
      }
      const cancelled = err?.code === 'CANCELLED';
      // 用户取消不是故障：ERROR 级堆栈会误导排障（取消在日志里应一眼可辨）
      if (cancelled) {
        logger.info(`[Backup] Backup cancelled by user: ${snapshotDir}`);
      } else {
        logger.error('Backup execution failed:', err);
      }

      // 清理失败的半成品快照目录（rsync/robocopy 失败可能残留部分文件）。
      // force 容忍 ENOENT，不做存在性预检。取消与失败共用：取消留下的
      // 同样是半成品，一律不留现场。
      // 独立 try/catch：取消是刚 kill 子进程后立即删目录（Windows 上 EBUSY/
      // EPERM 概率高于既有失败路径），清理失败不得吞掉下方的取消记账
      // （记录删除 + backupCancelled 事件）——那会让用户看到「取消无反应」
      const incompleteDir = published ? snapshotDir : stagingDir;
      if (incompleteDir) {
        try {
          fs.rmSync(incompleteDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          logger.warn(`[Backup] 清理半成品快照失败 ${incompleteDir}: ${cleanupErr.message}`);
        }
      }

      if (cancelled) {
        // 用户取消：备份记录直接删除（主动取消不留 failed 记录污染列表；
        // 半成品快照已在上方清理，记录已无对应实体）。事件进通知中心
        // （backupCancelled 在落库集合内），其他标签页/断线重连后可见
        try {
          BackupModel.delete(backupId);
        } catch (e) {
          logger.error('Failed to delete cancelled backup record:', e);
        }
        // 定时备份被取消＝任务未完成，按失败回写（原因「已取消」）
        if (taskId != null) {
          ScheduledTaskModel.updateLastRunStatus(taskId, 'failed', '已取消', Date.now() - startTs);
        }
        if (this.serverManager) {
          this.serverManager.emit('instance:backupCancelled', {
            instanceId,
            backupId,
            content: '备份已取消，未产生备份',
          });
        }
        throw err;
      }

      // 触发备份失败事件（content 携带失败原因，磁盘满/压缩超时等对用户可见）
      if (this.serverManager) {
        this.serverManager.emit('instance:backupFailed', {
          instanceId,
          backupId,
          error: err.message,
          phase: failurePhase,
          content: `备份失败: ${err.message}`,
        });
      }

      // 更新备份状态为失败
      try {
        BackupModel.update(backupId, { status: 'failed' });
      } catch (e) {
        logger.error('Failed to update backup status:', e);
      }

      // 定时备份任务的结果回写：执行阶段真实失败（快照/校验/压缩）
      if (taskId != null) {
        ScheduledTaskModel.updateLastRunStatus(
          taskId,
          'failed',
          err?.message ?? String(err),
          Date.now() - startTs,
        );
      }

      throw err;
    } finally {
      endBackupOperation(instanceId, activeEntry);
    }
  }

  _assertBackupLifecycle(instance) {
    if (instance?.startupState === 'starting') throw new AppError(ErrorCodes.INSTANCE_STARTING);
    if (instance?.lifecycleInProgress || (instance?.isRunning && instance._manualStop)) {
      throw new AppError(ErrorCodes.BACKUP_FAILED, '服务器状态正在切换，请等待完成后重试备份');
    }
  }

  // 创建快照：Windows 优先 rsync（MSYS2），ENOENT 自动降级 robocopy；
  // Linux 固定 rsync；macOS 走 darwin 分支（openrsync 兼容探测 + 降级）。
  // 返回实际使用的工具名（'rsync' / 'robocopy' / 'ditto'）。
  // signal 全路径透传（取消）；onStdout 只给 win32/linux 的 rsync——robocopy/
  // ditto 无百分比输出，darwin 的 openrsync 不识别 --info=progress2（不传参数
  // 即无输出，传监听也只是空转）
  async _createSnapshot(
    instanceId,
    instanceDir,
    snapshotDir,
    { jarFile = null, timeout = 300000, signal = null, onStdout = null, strict = false } = {},
  ) {
    if (process.platform === 'win32') {
      try {
        await this._rsyncSnapshot(instanceId, instanceDir, snapshotDir, {
          jarFile,
          timeout,
          signal,
          onStdout,
          progressInfo: true,
          strict,
        });
        return 'rsync';
      } catch (err) {
        // rsync 缺失（未安装 MSYS2/不在 PATH）：降级 robocopy 全量镜像。
        // 其余错误（命令执行失败）原样上抛——降级只针对工具缺失
        if (err.code !== 'ENOENT') throw err;
        logger.warn(`[Backup] rsync 不可用，降级为 robocopy 全量快照: ${err.message}`);
        await this._robocopySnapshot(instanceDir, snapshotDir, { jarFile, timeout, signal });
        return 'robocopy';
      }
    }
    if (process.platform === 'darwin') {
      return this._darwinSnapshot(instanceId, instanceDir, snapshotDir, {
        jarFile,
        timeout,
        signal,
        strict,
      });
    }
    await this._rsyncSnapshot(instanceId, instanceDir, snapshotDir, {
      jarFile,
      timeout,
      signal,
      onStdout,
      progressInfo: true,
      strict,
    });
    return 'rsync';
  }

  // macOS 快照：系统自带 rsync 自 11.5 起为 openrsync，--link-dest 硬链接去重
  // 未经验证。三级策略：
  // ① RSYNC_BIN 指向 GNU rsync（brew install rsync）时行为与 Linux 一致，
  //    由 verifyHardlinkDedup 探测确认去重生效；
  // ② openrsync 对 --link-dest 直接报错的版本：退回无 --link-dest 的全量
  //    rsync 再试一次（快照完整、仅无增量）；
  // ③ rsync 整体缺失：ditto 全量复制（darwin 自带，无 --delete 顾虑——
  //    快照目标目录由本服务独占创建，每次为空目录）。
  // 三条路径产出都是完整可恢复快照，差别只在空间/耗时；去重未生效时
  // 记警告提示 RSYNC_BIN，不为此引入第二套复制器。
  async _darwinSnapshot(
    instanceId,
    instanceDir,
    snapshotDir,
    { jarFile = null, timeout = 300000, signal = null, strict = false } = {},
  ) {
    const instanceBackupDir = this.getInstanceBackupDir(instanceId);
    let linkDest = null;
    try {
      const snapshots = fs
        .readdirSync(instanceBackupDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => {
          try {
            return (
              fs.statSync(path.join(instanceBackupDir, a)).mtimeMs -
              fs.statSync(path.join(instanceBackupDir, b)).mtimeMs
            );
          } catch {
            return 0;
          }
        });
      if (snapshots.length > 0)
        linkDest = path.join(instanceBackupDir, snapshots[snapshots.length - 1]);
    } catch {
      // 备份目录不可读：按无历史快照处理（全量复制），不阻断备份
    }
    try {
      await this._rsyncSnapshot(instanceId, instanceDir, snapshotDir, {
        jarFile,
        timeout,
        signal,
        linkDest,
        strict,
      });
    } catch (err) {
      if (err.code === 'ENOENT') {
        // ditto 无排除清单能力（logs/libraries 等会进快照），磁盘预检按排除口径
        // 估算会偏小——仅作 rsync 完全缺失时的兜底，警告提示空间代价
        logger.warn(
          '[Backup] macOS rsync 不可用，降级为 ditto 全量快照（无排除清单，快照体积将偏大）',
        );
        await spawnProcess('ditto', [instanceDir, snapshotDir], { timeout, signal });
        return 'ditto';
      }
      if (linkDest && err.code !== 'CANCELLED') {
        // openrsync 对 --link-dest 报错的兜底：退全量 rsync（无 --link-dest）
        logger.warn(`[Backup] macOS rsync --link-dest 失败（${err.message}），退全量 rsync 重试`);
        await this._rsyncSnapshot(instanceId, instanceDir, snapshotDir, {
          jarFile,
          timeout,
          signal,
          linkDest: null,
          strict,
        });
        return 'rsync';
      }
      throw err;
    }
    if (linkDest && verifyHardlinkDedup(linkDest, snapshotDir) === false) {
      logger.warn(
        '[Backup] macOS rsync 硬链接去重未生效（openrsync --link-dest 兼容性？），' +
          '本次为全量拷贝；可设 RSYNC_BIN 指向 GNU rsync（brew install rsync）启用增量',
      );
    }
    return 'rsync';
  }

  // rsync 快照（Linux 主路径 / Windows MSYS2 主路径）：
  // --link-dest 指向该实例最近一次快照。基线选择按目录 mtime 取最新
  // （目录名前缀是用户可变的备份名，中英文混排时整串字典序≠时间序，
  // 曾导致 linkDest 指向数周前旧快照、增量失效退化为大范围全量复制）；
  // 快照创建后不被改写，mtime 即创建时间，排序可靠。未变化文件硬链接
  // 共享 inode 零拷贝。首次无历史快照不传 --link-dest（全量复制；
  // 指向不存在目录只会发误导性警告）。
  // 退出码：0=成功；24=源文件在传输中消失（容忍，记警告）；其余失败
  async _rsyncSnapshot(
    instanceId,
    instanceDir,
    snapshotDir,
    {
      jarFile = null,
      timeout = 300000,
      linkDest: linkDestOverride = undefined,
      signal = null,
      onStdout = null,
      progressInfo = false,
      strict = false,
    } = {},
  ) {
    const instanceBackupDir = this.getInstanceBackupDir(instanceId);
    let linkDest = null;
    if (linkDestOverride !== undefined) {
      linkDest = linkDestOverride; // 调用方显式指定（darwin 重试退全量时传 null）
    } else {
      try {
        const snapshots = fs
          .readdirSync(instanceBackupDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort((a, b) => {
            try {
              return (
                fs.statSync(path.join(instanceBackupDir, a)).mtimeMs -
                fs.statSync(path.join(instanceBackupDir, b)).mtimeMs
              );
            } catch {
              return 0;
            }
          });
        if (snapshots.length > 0) {
          linkDest = path.join(instanceBackupDir, snapshots[snapshots.length - 1]);
        }
      } catch {
        // 备份目录不可读：按无历史快照处理（全量复制），不阻断备份
      }
    }
    const args = buildRsyncArgs(instanceDir, snapshotDir, { linkDest, jarFile, progressInfo });
    const code = await spawnProcess(rsyncBin(), args, {
      timeout,
      // 在线快照的源应已静止，不能把传输中消失的文件当作完整备份。
      okCodes: strict ? [0] : [0, 24],
      signal,
      onStdout,
    });
    if (code === 24) {
      logger.warn('[Backup] rsync: 部分源文件在传输中消失（exit 24），快照已容忍处理');
    }
  }

  // robocopy 全量镜像快照（Windows 降级路径，rsync 缺失时）：
  // 文件级全量复制（robocopy 无硬链接增量能力），排除清单同 rsync。
  // 退出码位标志 0-7 全部为成功（1=有复制、2=清理多余、4=不匹配），
  // 8+ 才为失败——由 _spawn okCodes 承接。无进度输出（/MT:16 多线程
  // 交错 + 无字节进度行），前端保持不确定态；取消经 signal 生效
  async _robocopySnapshot(
    instanceDir,
    snapshotDir,
    { jarFile = null, timeout = 300000, signal = null } = {},
  ) {
    const args = buildRobocopyArgs(instanceDir, snapshotDir, { jarFile });
    await spawnProcess('robocopy', args, {
      timeout,
      okCodes: [0, 1, 2, 3, 4, 5, 6, 7],
      signal,
    });
  }

  // 快照完整性校验：快照 = 实例目录镜像（level-name 目录直接层有 level.dat
  // 且目录非空）。空快照/无世界快照的恢复会毁掉原世界，创建时即拦截，
  // 失败路径由调用方清理半成品。
  //
  // 设计约定：快照目录由服务进程独占生成、无外部输入入口，恢复不做 symlink
  // 条目拒绝（若未来开放"导入备份"或接入共享存储，须在此补充恢复前 symlink 扫描）。
  async _verifySnapshot(snapshotDir) {
    // 读取即判定：readdirSync 的 ENOENT 就是「快照目录不存在」，不再先 existsSync
    let entries;
    try {
      entries = fs.readdirSync(snapshotDir);
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error('Snapshot directory not found');
      throw err;
    }
    if (entries.length === 0) {
      throw new Error('Snapshot is empty');
    }
    if (!this._hasLevelData(snapshotDir)) {
      throw new Error('Snapshot has no level.dat (backup may be corrupted)');
    }
  }

  // 快照归属校验（兜底）：防 DB 记录被改成指向别处后，恢复/删除把
  // 不属于本实例的数据灌进来或删掉。两类行口径不同：
  // - 常规快照：必须位于「本行所属实例」的备份子目录内（backupsDir/<instanceId>/…）。
  //   只校验「在 backupsDir 内」不够——记录被改成指向另一个实例的合法快照时，
  //   恢复会把别的实例的世界数据灌进本实例
  // - 挂载来的归档快照（source_archive_id 非空）：它按设计住在**原归档实例**目录下
  //   （实例 id 不复用，卸载后只能被别的实例挂载），故基准放宽为 backupsDir 本身。
  //   放宽后仍被两条判据卡住：必须在 backupsDir 内（resolveContained，含 symlink 复检），
  //   且一级目录名必须等于本行声明的归档 id —— 指向 backupsDir 之外、或指向另一个
  //   未声明的实例目录依旧拒绝
  _assertSnapshotOwnership(backup, snapshotDir) {
    const archiveId = backup.source_archive_id;
    if (!archiveId) {
      // 归属基准是「本行所属实例」：实例 id 缺失的记录（异常数据）无法定基准，
      // 一律拒绝——否则 path.join 会抛裸 TypeError，看不出是记录损坏
      if (typeof backup.instance_id !== 'string' || backup.instance_id.trim() === '') {
        throw new AppError(
          ErrorCodes.PATH_TRAVERSAL_DETECTED,
          `Path traversal detected: ${snapshotDir}`,
        );
      }
      resolveContained(resolveInstanceBackupDir(this.backupsDir, backup.instance_id), snapshotDir);
      return;
    }
    const resolved = resolveContained(this.backupsDir, snapshotDir);
    const rel = path.relative(path.resolve(this.backupsDir), resolved);
    const segments = rel.split(path.sep);
    // 必须是「实例级目录 → 快照」两级：一级直接命中归档目录＝指向目录而非快照
    // （挂载不会造出这种行），与 INSTANCE_ID_PATTERN 一起把放宽后的自由度钉死在
    // 「backupsDir/<声明的归档 id>/<快照>」这一形态上
    if (
      segments.length < 2 ||
      segments[0] !== archiveId ||
      !INSTANCE_ID_PATTERN.test(segments[0])
    ) {
      throw new AppError(
        ErrorCodes.PATH_TRAVERSAL_DETECTED,
        `Path traversal detected: ${snapshotDir}`,
      );
    }
  }

  // 恢复备份（异步：同步段完成校验与互斥锁置位后立即返回，恢复实际执行放
  // 后台）。三入口（创建/恢复/删除）统一 status='restoring' 状态机互斥，
  // 路由快速 202 返回，进度经 restoreStart/restoreComplete/restoreFailed 事件推送。
  async restoreBackup(backupId) {
    // file_path 仅服务层内部使用，走专用查询获取完整行
    const backup = BackupModel.findByIdWithPath(backupId);

    if (!backup) {
      throw new AppError(ErrorCodes.BACKUP_NOT_FOUND);
    }

    if (backup.status !== 'completed') {
      throw new Error('Only completed backups can be restored');
    }

    const instanceId = backup.instance_id;

    if (hasInProgressBackup(instanceId)) throw new AppError(ErrorCodes.RESTORE_IN_PROGRESS);

    // 实例必须处于停止状态：恢复会整体替换实例目录，运行中重命名/删除
    // 被 MC 占用的文件（Windows 下 EPERM）或覆盖正在写入的世界
    const instance = this.serverManager?.getInstance(instanceId);
    if (instance?.isRunning) {
      throw new AppError(ErrorCodes.INSTANCE_RUNNING, '实例正在运行，请先停止服务器再恢复备份');
    }

    const instanceDir = resolveContained(
      config.serversDir,
      resolveInstanceDir(instance, instanceId),
    );
    // 保留存在性判定：这是同步段的前置校验门——失败要立刻回给调用方（404 语义），
    // 不能降级为后台恢复任务里的异步失败；判定为假时零副作用，竞态下目录被删则由
    // executeRestore 的 renameSync 失败路径接手
    if (!fs.existsSync(instanceDir)) {
      throw new Error(`Instance directory not found: ${instanceDir}`);
    }

    const snapshotDir = backup.file_path;
    // 记录必须带非空字符串路径：null/非字符串解析不出路径，空串则被
    // fs/path 当作 cwd，绕过下方包含校验
    if (typeof snapshotDir !== 'string' || snapshotDir.trim() === '') {
      throw new AppError(ErrorCodes.BACKUP_NOT_FOUND);
    }
    // 路径兜底 + 归属校验（见 _assertSnapshotOwnership）
    this._assertSnapshotOwnership(backup, snapshotDir);

    // 快照路径的判定只取一次 stat：ENOENT ＝ 记录指向的快照不存在（404 语义），
    // 省掉 existsSync 预检——预检与 stat 之间的窗口里快照被删会抛裸 ENOENT
    let snapshotStat;
    try {
      snapshotStat = fs.statSync(snapshotDir);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new AppError(ErrorCodes.BACKUP_NOT_FOUND, 'Snapshot directory not found');
      }
      throw err;
    }
    // 快照必须是目录（file_path 指向文件的记录为异常数据，非服务端故障）
    if (!snapshotStat.isDirectory()) {
      throw new AppError(ErrorCodes.VALIDATION_ERROR, 'Snapshot path is not a directory');
    }

    // 置 restoring 状态（互斥锁）：此后的创建/恢复/删除入口全部命中
    // 互斥检查。备份文件本身完好，恢复失败/完成后再置回 completed
    BackupModel.update(backupId, { status: 'restoring' });

    // 后台执行恢复（fire-and-forget）
    this.executeRestore(backupId, backup, instanceDir, snapshotDir, {
      jarFile: instance?.jarFile || null,
    }).catch((err) => {
      // 取消已在 executeRestore 内自行收敛（回滚 + restoreCancelled 事件 + 状态回写），
      // 此处只按非取消失败记日志；状态回写保留（对取消是幂等的 completed）
      if (err?.code !== 'CANCELLED') {
        logger.error('Restore failed:', err);
      }
      // 恢复失败：备份文件未动，重置为 completed 供重试（释放互斥锁）
      try {
        BackupModel.update(backupId, { status: 'completed' });
      } catch (e) {
        logger.error('Failed to reset backup status after failed restore:', e);
      }
    });

    return true;
  }

  // 执行恢复（后台）：整体替换实例目录——快照完整性预检（在触碰原实例
  // 目录之前，失败无需回滚）→ 整个实例目录 rename 为 pre_restore →
  // 复制快照到实例目录（rsync -a --delete / robocopy /MIR，禁止 mv——
  // mv 会移交共享 inode 污染快照链）→ 复制回 jar 文件 → level.dat 校验 →
  // 成功删 pre_restore / 失败回滚。实例级快照（含配置/插件/白名单）
  // 随之整体还原。
  async executeRestore(backupId, backup, instanceDir, snapshotDir, { jarFile = null } = {}) {
    const instanceId = backup.instance_id;
    const backupName = backup.name || `备份 #${backupId}`;
    // 本次恢复的 pre_restore 目录（try 内赋值、catch 精确回滚——若在 catch
    // 里按前缀 find 扫描 serversDir，多个残留 pre_restore 目录
    // 时可能把上次崩溃遗留的旧版本 rename 回实例目录，本次真实原数据
    // 被遗弃为孤儿目录）
    let preRestoreDir = null;
    // 回滚判据是「本次恢复是否已把实例目录换成 pre_restore」这个状态位，不是
    // 事后对 preRestoreDir 的存在性判定：后者在 catch 里再探文件系统，既可能
    // 因并发删除误判（把唯一副本丢在一边），又会在判定与 rename 之间抛错时
    // 掩盖原始失败并让实例目录永久消失
    let swappedToPreRestore = false;
    // 取消通道：注册表模块级共享（见 executeBackup 注释）；进度 1s 节流推送
    const activeEntry = beginBackupOperation(instanceId, 'restore', backupId);
    const { controller } = activeEntry;
    const pushProgress = this.serverManager
      ? createProgressPush(this.serverManager, instanceId, backupId, 'instance:restoreProgress')
      : null;
    try {
      // 触发恢复开始事件
      if (this.serverManager) {
        this.serverManager.emit('instance:restoreStart', {
          instanceId,
          backupId,
          content: `开始恢复备份 "${backupName}"`,
        });
      }

      // ① 快照完整性预检（rename 之前执行：快照损坏时直接失败，
      // 原实例目录未被触碰，无需回滚）。restoreBackup 同步段已校验存在性/
      // 目录类型，此处校验内容（level.dat + 非空），双保险防快照被外部改动
      await this._verifySnapshot(snapshotDir);

      // ①.5 后台执行期间再次确认实例未运行：restoreBackup 同步段的
      // isRunning 检查只覆盖 202 返回前，用户可能在此后启动服务器——
      // Linux 上 rename/删除被 MC 打开文件的目录会静默成功，MC 继续向
      // 已删除 inode 写入，停服时世界数据丢失；Windows 则 rename EPERM
      // 失败。运行中直接放弃本次恢复（preRestoreDir 未创建，回滚无操作）
      const running = this.serverManager?.getInstance(instanceId);
      if (running?.isRunning) {
        throw new Error('实例正在运行，请先停止服务器再恢复备份');
      }

      // ② 整个实例目录 rename 为 pre_restore（恢复成功前原数据完好保留）
      // 暂存目录必须与实例目录同父级：rename 不跨设备，实例目录不在
      // serversDir 下时按 serversDir 建暂存目录会 EXDEV 失败
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      preRestoreDir = path.join(
        path.dirname(instanceDir),
        `${path.basename(instanceDir)}_pre_restore_${timestamp}`,
      );
      fs.renameSync(instanceDir, preRestoreDir);
      swappedToPreRestore = true; // rename 成功即置位：此后失败必须回滚

      // ③ 复制快照 → 实例目录（复制而非移动；--delete 仅恢复场景使用，
      // 清理实例目录中快照已不存在的文件）。子进程超时按快照规模动态
      // 计算（快照逻辑大小，估算方法与备份一致）
      const timeout = Math.min(
        config.backupSpawnTimeoutMs,
        Math.max(300000, Math.round(((await estimateDirSize(snapshotDir)) / 1024 / 1024) * 4000)),
      );
      await this._restoreFromSnapshot(snapshotDir, instanceDir, {
        timeout,
        signal: controller.signal,
        onStdout: pushProgress ? createRsyncProgressParser(pushProgress) : null,
      });

      // ④ 复制回启动 jar：快照排除 jar（可重建），恢复后需从
      // pre_restore 取回（jarFile 配置优先，缺省扫描根目录 *.jar）
      this._copyBackJarFiles(preRestoreDir, instanceDir, jarFile);

      // ⑤ 恢复结果校验：复制后实例目录必须包含世界数据（level.dat 位于
      // level-name 目录直接层）。空快照/复制失败 exit 0 但无数据——此检查
      // 拦截后走回滚，原世界不丢
      if (!this._hasLevelData(instanceDir)) {
        throw new Error('Restored instance has no level.dat (backup may be corrupted)');
      }

      // ⑥ 成功：删除 pre_restore，状态置回 completed（快照可继续用于
      // 未来恢复），发送恢复完成事件（提示启动服务器使新世界生效）
      // force 容忍 ENOENT，不做存在性预检
      fs.rmSync(preRestoreDir, { recursive: true, force: true });
      // pre_restore 一删，「回滚能力」随之消失：此后（DB 回写、日志、事件派发）
      // 任一步失败都必须保留**已恢复成功**的实例目录，不能落进下面的回滚分支
      // 去删它——清掉状态位是这条边界的唯一判据（靠 existsSync(preRestoreDir)
      // 事后探盘恰也在这条路径上返回 false，故状态位必须显式复位）
      swappedToPreRestore = false;
      BackupModel.update(backupId, { status: 'completed' });

      logger.info(`Backup restored: ${snapshotDir}`);
      if (this.serverManager) {
        this.serverManager.emit('instance:restoreComplete', {
          instanceId,
          backupId,
          content: `备份 "${backupName}" 已恢复，请启动服务器生效`,
        });
      }
      return true;
    } catch (err) {
      const cancelled = err?.code === 'CANCELLED';
      // 用户取消不是故障（回滚会照常执行）；ERROR 级堆栈会误导排障
      if (cancelled) {
        logger.info('[Restore] Restore cancelled by user, rolling back...');
      } else {
        logger.error('Restore failed:', err);
      }

      // 失败回滚：删除半解压的新实例目录，rename 本次 pre_restore 回来。
      // 精确匹配本次目录名（preRestoreDir 局部变量）+ 本次是否真的换过目录
      // （swappedToPreRestore 状态位），不做事后存在性判定。
      // 回滚动作逐条自保：catch 块内再抛错会替换掉原始失败（用户看到的是回滚的
      // 错误而非恢复失败原因），并在 rename 失败时留下「实例目录已删、原数据还
      // 在 pre_restore」的最坏状态却无人知晓——故每步独立 try/catch 并记日志。
      // 用户取消走同一条回滚路径（abort 只触发本 catch，不并行改状态）
      let rollbackFailed = false;
      if (swappedToPreRestore) {
        try {
          fs.rmSync(instanceDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          logger.error(
            `[Restore] 回滚时删除半成品实例目录失败 ${instanceDir}:`,
            cleanupErr.message,
          );
        }
        try {
          fs.renameSync(preRestoreDir, instanceDir);
        } catch (rollbackErr) {
          rollbackFailed = true;
          // 措辞据实：ENOENT 说明 pre_restore 已不在（能走到这里只能是它被删/被移走），
          // 此时没有「原数据仍在」可指，唯一出路是按快照重试恢复
          const hint =
            rollbackErr.code === 'ENOENT'
              ? `回滚失败：${preRestoreDir} 已不存在，实例目录需用快照重新恢复`
              : `回滚失败：原数据仍在 ${preRestoreDir}，需人工恢复`;
          logger.error(`[Restore] ${hint}:`, rollbackErr.message);
        }
      }
      // 状态置回 completed（备份文件完好，可重试恢复），发送失败事件
      try {
        BackupModel.update(backupId, { status: 'completed' });
      } catch (e) {
        logger.error('Failed to reset backup status after failed restore:', e);
      }
      if (this.serverManager) {
        if (cancelled) {
          // 用户取消：回滚已执行完，文案按回滚实际结局措辞（回滚失败时不谎报已还原）
          this.serverManager.emit('instance:restoreCancelled', {
            instanceId,
            backupId,
            rollbackFailed,
            content: rollbackFailed
              ? '恢复已取消，但原数据回滚失败，请检查实例目录或残留的 pre_restore 目录'
              : '恢复已取消，原实例数据已还原',
          });
        } else {
          this.serverManager.emit('instance:restoreFailed', {
            instanceId,
            backupId,
            error: err.message,
            content: `恢复失败: ${err.message}`,
          });
        }
      }
      throw err;
    } finally {
      endBackupOperation(instanceId, activeEntry);
    }
  }

  // 从快照复制到实例目录（恢复核心：复制而非移动）：
  // mv 会把共享 inode 移交实例目录——服务器运行后的 in-place 写入会污染
  // 所有仍硬链接同一 inode 的旧快照（快照链不可逆损坏）；复制则实例目录
  // 获得全新 inode，与快照链彻底解耦。rsync -a 保留 mtime，恢复后下次
  // 备份仍可与链尾快照继续硬链接增量。
  // Linux 主路径 / Windows MSYS2 主路径：rsync -a --delete <快照>/ <实例目录>/
  // （源尾 / 复制目录内容；--delete 清理实例目录中快照已不存在的文件——
  // 仅恢复场景使用，快照创建场景严禁 --delete）
  // Windows 降级：robocopy /MIR（镜像语义，等价 --delete）
  // Windows 降级：robocopy /MIR（镜像语义，等价 --delete）。
  // signal/onStdout：rsync 路径透传（取消 + --info=progress2 进度）；
  // robocopy/ditto 路径无进度输出但取消仍生效（signal 透传）
  async _restoreFromSnapshot(
    snapshotDir,
    instanceDir,
    { timeout = 300000, signal = null, onStdout = null } = {},
  ) {
    // 参数按平台分支而非 onStdout 单条件门控：darwin 的 rsync（15+ 为 openrsync、
    // ≤14 为 rsync 2.6.9）不识别 --info=progress2，传了直接 exit 1——而
    // executeRestore 在生产路径恒传进度解析器，若共用一份含 --info 的参数，
    // macOS 上恢复会整体失败（回滚保住数据但功能全废）
    const baseArgs = ['-a', '--delete', `${snapshotDir}/`, `${instanceDir}/`];
    const progressArgs = onStdout
      ? ['-a', '--delete', '--info=progress2', `${snapshotDir}/`, `${instanceDir}/`]
      : baseArgs;
    if (process.platform === 'win32') {
      try {
        await spawnProcess(rsyncBin(), progressArgs, {
          timeout,
          okCodes: [0, 24],
          signal,
          onStdout,
        });
        return;
      } catch (err) {
        // rsync 缺失（未安装 MSYS2/不在 PATH）：降级 robocopy；其余错误上抛
        if (err.code !== 'ENOENT') throw err;
        logger.warn(`[Backup] rsync 不可用，恢复降级为 robocopy: ${err.message}`);
      }
    } else if (process.platform === 'darwin') {
      // macOS：恢复目标目录经 pre_restore 换出后为空目录，无需镜像删除语义，
      // ditto 全量拷贝即等价（rsync 缺失时；有 rsync 仍走 -a --delete）。
      // 恒用 baseArgs 且不传 onStdout（无 --info 即无进度输出，与
      // _darwinSnapshot 同口径）
      try {
        await spawnProcess(rsyncBin(), baseArgs, { timeout, okCodes: [0, 24], signal });
        return;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        logger.warn('[Backup] macOS rsync 不可用，恢复降级为 ditto 全量拷贝');
        await spawnProcess('ditto', [snapshotDir, instanceDir], { timeout, signal });
        return;
      }
    } else {
      await spawnProcess(rsyncBin(), progressArgs, { timeout, okCodes: [0, 24], signal, onStdout });
      return;
    }
    // Windows robocopy 降级：/MIR 镜像快照到实例目录
    await spawnProcess(
      'robocopy',
      [snapshotDir, instanceDir, '/E', '/MIR', '/MT:16', '/R:2', '/W:5', '/NFL', '/NDL', '/NP'],
      {
        timeout,
        okCodes: [0, 1, 2, 3, 4, 5, 6, 7],
        signal,
      },
    );
  }

  // 从 pre_restore 目录复制回启动 jar（备份排除 jar，恢复后需还原）：
  // 优先按实例配置的 jarFile，缺省扫描根目录所有 *.jar
  _copyBackJarFiles(preRestoreDir, newInstanceDir, preferredJarFile) {
    const jarNames = new Set();
    if (preferredJarFile) jarNames.add(preferredJarFile);
    try {
      for (const entry of fs.readdirSync(preRestoreDir)) {
        if (entry.toLowerCase().endsWith('.jar')) jarNames.add(entry);
      }
    } catch {
      // pre_restore 不可读（不应发生）：按配置的 jarFile 尝试
    }
    for (const name of jarNames) {
      // 不做存在性预检：copyFileSync 的 ENOENT 就是「该 jar 不在 pre_restore 里」，
      // 与预检失败同属可跳过情形（唯一副本可能被并发清理），且预检与复制之间的
      // 窗口同样会抛 ENOENT
      try {
        fs.copyFileSync(path.join(preRestoreDir, name), path.join(newInstanceDir, name));
      } catch (e) {
        logger.warn(`[Backup] Failed to copy back jar ${name}:`, e.message);
      }
    }
  }

  // 恢复结果校验：实例目录直接层（level-name 目录）内存在 level.dat。
  // 兼容自定义 level-name 与 26.1 新布局（level.dat 均在 world 直接层）
  _hasLevelData(instanceDir) {
    return hasLevelData(instanceDir);
  }

  // 删除备份（异步：rm 大目录不阻塞事件循环）。快照为目录树：递归删除
  // （rm -rf 语义）。硬链接引用计数保证删除任意
  // 快照（含中间快照）不影响其他快照——只有某文件在所有快照中最后一次
  // 出现（引用计数归零）才真正释放磁盘
  async deleteBackup(backupId) {
    // file_path 仅服务层内部使用，走专用查询获取完整行
    const backup = BackupModel.findByIdWithPath(backupId);

    if (!backup) {
      throw new AppError(ErrorCodes.BACKUP_NOT_FOUND);
    }

    // 恢复中的备份不可删除（restoring 状态机互斥：删除会与恢复并发
    // 竞争快照目录，恢复可能已开始读取）
    if (backup.status === 'restoring' || backup.status === 'creating') {
      throw new AppError(ErrorCodes.BACKUP_IN_PROGRESS);
    }

    // 路径兜底 + 归属校验：与恢复同一口径（见 _assertSnapshotOwnership）——
    // 常规行必须落在本实例的备份子目录内，挂载行落在它声明的归档目录内。
    // 只校验「在 backupsDir 内」不够：记录被改成指向别的实例的合法快照时，
    // 删除会 rm -rf 掉别人的（可能是唯一）副本
    if (backup.file_path) {
      this._assertSnapshotOwnership(backup, backup.file_path);
    }
    // 删除快照目录（force 容忍 ENOENT，不做存在性预检）
    if (backup.file_path) {
      await fs.promises.rm(backup.file_path, { recursive: true, force: true });
    }

    // 删除数据库记录
    return BackupModel.delete(backupId);
  }

  // 自动清理旧备份（createBackup 成功路径接线）：保留策略 = 数量上限 +
  // 时间上限（默认 10 个 / 30 天，config.backupRetention 可配置）。
  // deleteBackup 为异步，逐条 await 保证删除计数与实际删除一致
  async cleanupOldBackups(instanceId, options = {}) {
    const { maxBackups = 10, maxAgeDays = 30 } = options;

    const result = BackupModel.findAll({
      instanceId,
      status: 'completed',
      pageSize: 1000,
    });

    const backups = result.backups;

    // 按时间排序，旧的在前
    backups.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    let deletedCount = 0;

    // 删除超过数量限制的备份
    if (backups.length > maxBackups) {
      const toDelete = backups.slice(0, backups.length - maxBackups);
      for (const backup of toDelete) {
        try {
          await this.deleteBackup(backup.id);
          deletedCount++;
        } catch (e) {
          logger.error('Failed to delete old backup:', e);
        }
      }
    }

    // 删除超过时间限制的备份
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - maxAgeDays);

    const remainingBackups = backups.slice(backups.length - maxBackups);
    for (const backup of remainingBackups) {
      if (new Date(backup.createdAt) < cutoffDate) {
        try {
          await this.deleteBackup(backup.id);
          deletedCount++;
        } catch (e) {
          logger.error('Failed to delete old backup:', e);
        }
      }
    }

    return deletedCount;
  }

  // 启动检测：扫描 serversDir 与各实例目录所在父级下残留的 pre_restore
  // 目录（进程崩溃在恢复中段时遗留），告警提示人工确认——不自动处理
  // （无法判断用户意图）。暂存目录跟着实例目录走，故父级不止 serversDir
  detectOrphanedPreRestoreDirs() {
    const parents = new Set([config.serversDir]);
    for (const instance of this.serverManager?.instances?.values() ?? []) {
      if (instance.serverPath) parents.add(path.dirname(instance.serverPath));
    }
    const found = [];
    for (const parent of parents) {
      try {
        found.push(
          ...fs
            .readdirSync(parent)
            .filter(
              (name) => /_pre_restore_\d{4}-\d{2}-\d{2}T/.test(name) && !EXCLUDED_DIRS.has(name),
            )
            .map((name) => path.join(parent, name)),
        );
      } catch {
        // 父级不可读：跳过（实例目录可能已被外部删除）
      }
    }
    for (const dir of found) {
      logger.warn(
        `[Backup] 检测到残留的恢复暂存目录（进程可能在上次恢复中崩溃）: ${dir}。` +
          `请人工确认后处理（数据恢复完成可删除；如需回滚请用其中内容覆盖实例目录）`,
      );
    }
    return found.length;
  }
}

// 安全的 spawn 封装：支持 cwd、
// 动态超时（大世界备份按预估规模放大，固定 300s 会误杀）、okCodes
// （退出码白名单——rsync 24=源文件消失需容忍；robocopy 位标志 0-7 全为
// 成功，绝不能按 code===0 判定）、AbortSignal（取消进行中操作：abort 即
// kill 子进程，close 后以 code='CANCELLED' 上抛供调用方区分取消与失败）
// 与 onStdout（rsync --info=progress2 进度解析需要读子进程 stdout；
// 无监听时保持 ignore，零管道开销）。
export function spawnProcess(cmd, args, options = {}) {
  const { cwd, timeout = 300000, okCodes = [0], signal = null, onStdout = null } = options;
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      stdio: onStdout ? ['ignore', 'pipe', 'ignore'] : 'ignore',
      timeout,
      cwd,
    });
    // 取消判据是本 promise 闭包内的标记而非事后检查 signal.aborted：
    // close 可能与 abort 几乎同时（取消那一刻进程恰好自然退出），此时
    // 按取消上报会让用户看到「已取消」而实际快照已完成——以 kill 是否
    // 发生为准。已知边界：kill 与自然退出同帧竞态时取消语义优先，半成品
    // 清理与状态回滚路径对两种结局都收敛
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      // abort 早于进程创建完成时 kill() 返回 false（无从杀起）——挂到
      // spawn 事件补杀，否则取消会在「取消请求先到、进程刚要起」的窗口里失效
      if (!proc.kill()) {
        proc.once('spawn', () => proc.kill());
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (onStdout && proc.stdout) {
      proc.stdout.on('data', (chunk) => onStdout(String(chunk)));
    }
    const removeAbortListener = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    proc.on('close', (code) => {
      removeAbortListener();
      if (cancelled) {
        reject(Object.assign(new Error('操作已被取消'), { code: 'CANCELLED' }));
      } else if (okCodes.includes(code)) {
        resolve(code);
      } else {
        reject(new Error(`Exit code ${code}`));
      }
    });
    proc.on('error', (err) => {
      removeAbortListener();
      // 命令缺失时给出明确错误并保留 code='ENOENT'（Windows 分支据此
      // 降级 robocopy）：'spawn rsync ENOENT' 无法让用户理解，转译为
      // 可操作提示
      reject(
        err && err.code === 'ENOENT'
          ? Object.assign(
              new Error(`Command not found: ${cmd}（请安装 ${cmd}，如 apt-get install -y ${cmd}）`),
              { code: 'ENOENT' },
            )
          : err,
      );
    });
  });
}

// 路由、调度器与升级服务各自实例化 BackupService，同一实例共用一个操作租约。
const activeOperations = new Map();

export function isBackupInProgress(instanceId) {
  return activeOperations.has(instanceId);
}

export function hasInProgressBackup(instanceId) {
  // 运行中的操作不受数据库陈旧记录回收影响。
  if (isBackupInProgress(instanceId)) return true;
  BackupModel.resetStaleInProgress({ maxAgeMs: config.backupInProgressTimeoutMs, instanceId });
  return (
    BackupModel.findAll({ instanceId, status: 'creating' }).total +
      BackupModel.findAll({ instanceId, status: 'restoring' }).total >
    0
  );
}

function beginBackupOperation(instanceId, kind, backupId) {
  if (isBackupInProgress(instanceId)) {
    throw new AppError(
      kind === 'restore' ? ErrorCodes.RESTORE_IN_PROGRESS : ErrorCodes.BACKUP_IN_PROGRESS,
    );
  }
  const entry = { kind, backupId, controller: new AbortController(), cancellable: true };
  activeOperations.set(instanceId, entry);
  return entry;
}

function endBackupOperation(instanceId, entry) {
  if (activeOperations.get(instanceId) === entry) activeOperations.delete(instanceId);
}

function throwIfBackupCancelled(signal) {
  if (signal.aborted) throw Object.assign(new Error('操作已被取消'), { code: 'CANCELLED' });
}

/**
 * 正在进行中的备份/恢复操作快照（实例 id → 类型）。
 *
 * 停机要据此判断「现在退出会不会把一个已经 save-off 的世界留在危险状态」：
 * 备份发出 save-off 后、save-on 之前被打断，服务端会永久停止自动保存，
 * 而那一刻没有任何界面能再把它打开。
 */
export function inFlightBackupOps() {
  return [...activeOperations.entries()].map(([instanceId, entry]) => ({
    instanceId,
    kind: entry.kind,
  }));
}

/** 请求取消该实例进行中的备份/恢复；无进行中操作返回 null */
export function requestCancelBackup(instanceId) {
  const entry = activeOperations.get(instanceId);
  if (!entry || entry.backupId === null || !entry.cancellable) return null;
  entry.controller.abort();
  return { kind: entry.kind, backupId: entry.backupId };
}

// 进度推送（1s 节流）：rsync --info=progress2 每秒刷新约 10 次，
// 不过节流会让 WS 每连接每秒承受 10 条无意义消息
function createProgressPush(serverManager, instanceId, backupId, eventName) {
  let lastEmit = 0;
  return (percent) => {
    const now = Date.now();
    if (now - lastEmit < 1000) return;
    lastEmit = now;
    serverManager.emit(eventName, {
      instanceId,
      backupId,
      percent: Math.min(100, Math.max(0, Math.round(percent))),
    });
  };
}

// rsync stdout → 百分比解析器（有状态：progress2 在同一行内用 \r 刷新，
// chunk 边界可能截断百分比数字，残余部分留待下一个 chunk 拼接）。
// 无进度输出（robocopy/ditto 降级路径或 --info 不受支持）时恒为 no-op
export function createRsyncProgressParser(onPercent) {
  let pending = '';
  return (chunk) => {
    pending += chunk;
    const parts = pending.split(/[\r\n]/);
    pending = parts.pop() ?? '';
    const matches = parts.join('\n').match(/(\d+(?:\.\d+)?)%/g);
    if (matches && matches.length > 0) {
      onPercent(Number.parseFloat(matches[matches.length - 1]));
    }
  };
}

// 单例
let instance = null;
export function getBackupService() {
  if (!instance) {
    instance = new BackupService();
  }
  return instance;
}

export default BackupService;
