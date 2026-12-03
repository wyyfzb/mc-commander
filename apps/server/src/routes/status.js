import express from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { AppError, error, ErrorCodes } from '../utils/response.js';
import { InstanceModel, BackupModel } from '../db/index.js';
import config from '../config.js';
import { atomicWriteFile, isEulaAccepted, syncInstanceJson } from '../services/mc_server.js';
import { recordAudit, AuditActions } from '../utils/audit.js';
import { parseMemoryMb } from '../utils/memory.js';
import {
  commandResponseSchema,
  instanceStatusListSchema,
  instanceStatusSchema,
  instanceCommandRequestBodySchema,
  instanceDeleteRequestBodySchema,
  instanceDeleteResponseSchema,
  instanceEulaRequestBodySchema,
  instancePropertiesRequestBodySchema,
  instanceSettingsRequestBodySchema,
  instanceStartRequestBodySchema,
  logEntriesSchema,
  logSearchQuerySchema,
  logSearchResponseSchema,
  crashArtifactHistoryQuerySchema,
  crashArtifactHistorySchema,
  crashArtifactQuerySchema,
  crashArtifactSchema,
  gamerulesResponseSchema,
  gameruleSetRequestBodySchema,
  gameruleSetResponseSchema,
  nullDataSchema,
  overviewDataSchema,
  panelErrorsQuerySchema,
  panelErrorsSchema,
  serverPropertiesSchema,
  systemStatsSchema,
  updatePropertiesResponseSchema,
  worldInfoSchema,
  reachabilitySchema,
  serverPingSchema,
  threadDumpSchema,
  worldRollbackInfoSchema,
  worldRollbackRequestBodySchema,
  worldRollbackResponseSchema,
} from '@mc-commander/schemas';
import { validateBody, validateQuery, validatedSuccess } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger, readErrorLog } from '../utils/logger.js';
import { getServerVersion } from '../utils/version.js';
import {
  getPropertiesView,
  applyPropertyUpdates,
} from '../services/instance-properties.service.js';
import { listInstanceSnapshotDirs } from '../services/backup-snapshot.service.js';
import { hasInProgressBackup } from '../services/backup.service.js';

// 卸载响应回报的快照目录名条数上限：清单可能很长，数量永远是全量，名字只列最近的
const RETAINED_BACKUP_REPORT_LIMIT = 10;

/**
 * 只读角色视图：从同一契约源派生（只删字段、不新增），避免与全量 schema 漂移。
 * 剔除的都是「主机配置 / 凭据可能驻留处」：jvmArgs、startCommand（自由文本，运维常把
 * 口令写进 JVM 参数）、javaPath（主机目录布局）、seed（世界种子）。监控所需字段全部保留。
 *
 * 导出这两个成员是给「敏感字段 × 裁剪清单」哨兵用例（readonly-instance-redaction.test.js）
 * 用的：契约新增字段会自动流进只读视图（黑名单裁剪），哨兵断言只读视图键集合与
 * 显式清单逐一相等，新增字段不改清单就必红——必须做一次「是否敏感」的分类。
 */
export const READONLY_REDACTED_FIELDS = ['jvmArgs', 'startCommand', 'javaPath', 'seed'];
export const readonlyInstanceStatusSchema = instanceStatusSchema.omit({
  jvmArgs: true,
  startCommand: true,
  javaPath: true,
  seed: true,
});
const readonlyInstanceStatusListSchema = z.array(readonlyInstanceStatusSchema);

/**
 * 实例状态按调用者角色出参：readonly 走裁剪视图，其余（admin/公开）原样。
 * 入参是 toStatus() 的产物——getAllInstances() 返回的已是状态对象而非实例。
 * 只在这里做一次裁剪并由两条 /instances 端点共用，不在角色门里改写响应体
 * （守卫只做裁决，改响应体会让「拒了哪些」与「给了什么」混在一处，难以复核）。
 */
function statusForRole(req, status) {
  if (req.auth?.role !== 'readonly') return status;
  const redacted = { ...status };
  for (const field of READONLY_REDACTED_FIELDS) delete redacted[field];
  return redacted;
}

function statusSchemaForRole(req, list) {
  const readonly = req.auth?.role === 'readonly';
  if (list) return readonly ? readonlyInstanceStatusListSchema : instanceStatusListSchema;
  return readonly ? readonlyInstanceStatusSchema : instanceStatusSchema;
}

// ── 磁盘使用率（运维韧性）：fs.statfsSync 零新增依赖，10s 缓存 ──
let _diskCache = { ts: 0, result: null };
function getDiskUsage() {
  const now = Date.now();
  if (_diskCache.result && now - _diskCache.ts < 10_000) return _diskCache.result;
  // 去重：serversDir / dataDir / backupsDir 所在分区
  const dirs = [config.serversDir, config.dataDir, config.backupsDir];
  const seen = new Map(); // mountpoint → DiskInfo
  for (const dir of dirs) {
    try {
      const stat = fs.statfsSync(dir);
      const total = stat.bsize * stat.blocks;
      const free = stat.bsize * stat.bfree;
      const used = total - free;
      const percent = total > 0 ? Math.round((used / total) * 1000) / 10 : 0;
      const entry = {
        mountpoint: stat.mounted || dir,
        totalGB: Math.round((total / (1024 * 1024 * 1024)) * 10) / 10,
        usedGB: Math.round((used / (1024 * 1024 * 1024)) * 10) / 10,
        percent,
      };
      if (!seen.has(entry.mountpoint) || entry.percent > seen.get(entry.mountpoint).percent) {
        seen.set(entry.mountpoint, entry);
      }
    } catch {
      // 路径不存在时静默跳过
    }
  }
  const all = Array.from(seen.values());
  // 主分区 = 使用率最高
  const primary = all.sort((a, b) => b.percent - a.percent)[0] || null;
  const result = { primary, all };
  _diskCache = { ts: now, result };
  return result;
}

// 同步实现住在 mc_server.js：升级换类型/版本时也要回写 instance.json，两边必须是同一份
const _syncInstanceJson = syncInstanceJson;

// 计算云服务器系统级 CPU 使用率（Linux: /proc/stat；其他平台回退到 os.loadavg）
// 返回 0-100 的百分比。维护上一次的采样状态以做差分。
let _lastCpuSample = null;
function getSystemCpuUsage() {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/stat', 'utf-8');
      const cpuLine = stat.match(/^cpu\s+([\d\s]+)$/m);
      if (cpuLine) {
        const parts = cpuLine[1]
          .trim()
          .split(/\s+/)
          .map((n) => parseInt(n, 10) || 0);
        // user, nice, system, idle, iowait, irq, softirq, steal, ...
        const idle = parts[3] || 0;
        const iowait = parts[4] || 0;
        const total = parts.reduce((a, b) => a + b, 0);
        const now = Date.now();
        if (_lastCpuSample) {
          const totalDiff = total - _lastCpuSample.total;
          const idleDiff = idle + iowait - (_lastCpuSample.idle + _lastCpuSample.iowait);
          if (totalDiff > 0) {
            const usage = Math.max(0, Math.min(100, ((totalDiff - idleDiff) / totalDiff) * 100));
            _lastCpuSample = { total, idle, iowait, time: now };
            return Math.round(usage * 10) / 10;
          }
        }
        _lastCpuSample = { total, idle, iowait, time: now };
        return 0;
      }
    }
    // 非 Linux：用 1 分钟 loadavg / 核心数 近似估算（粗略）
    const cores = os.cpus().length || 1;
    const load = os.loadavg()[0] || 0;
    return Math.min(100, Math.round((load / cores) * 100 * 10) / 10);
  } catch {
    return 0;
  }
}

export function createStatusRoutes(serverManager) {
  const router = express.Router();

  // 校验 javaPath 是否为已存在的 java/javaw 可执行文件。
  // 启动器路径会被 start() spawn 执行，若允许指向 bash/python/sh 等任意
  // 可执行文件即远程代码执行入口。null/'' 视为清除配置（回退服务端默认 java）。
  function isValidJavaExecutable(javaPath) {
    if (javaPath === null || javaPath === '') return true;
    if (typeof javaPath !== 'string') return false;
    const resolved = path.resolve(javaPath);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return false; // 路径不存在
    }
    if (!stat.isFile()) return false;
    // 文件名特征：java/javaw（含 Windows .exe 后缀），其余一律拒绝
    const base = path
      .basename(resolved)
      .toLowerCase()
      .replace(/\.exe$/, '');
    return base === 'java' || base === 'javaw';
  }

  // GET /api/overview - 面板概览（含云服务器系统级 CPU/内存，无需 MC 实例运行）
  router.get('/overview', (req, res) => {
    const instances = serverManager.getAllInstances();
    const totalPlayers = instances.reduce((sum, i) => sum + i.playerCount, 0);

    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const usedMemBytes = totalMemBytes - freeMemBytes;
    const totalMemGB = Math.round((totalMemBytes / (1024 * 1024 * 1024)) * 10) / 10;
    const usedMemGB = Math.round((usedMemBytes / (1024 * 1024 * 1024)) * 10) / 10;
    const memUsagePercent =
      totalMemBytes > 0 ? Math.round((usedMemBytes / totalMemBytes) * 1000) / 10 : 0;
    const cpuUsagePercent = getSystemCpuUsage();

    res.json(
      validatedSuccess(overviewDataSchema, {
        version: getServerVersion(),
        instanceCount: instances.length,
        runningCount: instances.filter((i) => i.isRunning).length,
        totalPlayers,
        // 云服务器系统级资源占用（无需 MC 实例运行即可获取）
        systemCpuUsage: cpuUsagePercent,
        systemMemoryUsage: usedMemGB,
        systemMemoryTotal: totalMemGB,
        systemMemoryPercent: memUsagePercent,
        // 兼容旧字段
        totalMemory: totalMemGB,
        freeMemory: Math.round((freeMemBytes / (1024 * 1024 * 1024)) * 10) / 10,
        // 磁盘使用率
        diskUsage: getDiskUsage(),
        instances: instances.map((i) => ({
          id: i.id,
          name: i.name,
          isRunning: i.isRunning,
          startupState: i.startupState,
          playerCount: i.playerCount,
          // 与部署向导同源：面板靠它扣减其他实例的已分配量，不看运行状态
          maxMemory: i.maxMemory,
        })),
      }),
    );
  });

  // GET /api/system-stats - 云服务器系统级资源占用（独立端点，供仪表盘轮询）
  router.get('/system-stats', (req, res) => {
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const usedMemBytes = totalMemBytes - freeMemBytes;
    const totalMemGB = Math.round((totalMemBytes / (1024 * 1024 * 1024)) * 10) / 10;
    const usedMemGB = Math.round((usedMemBytes / (1024 * 1024 * 1024)) * 10) / 10;
    const memUsagePercent =
      totalMemBytes > 0 ? Math.round((usedMemBytes / totalMemBytes) * 1000) / 10 : 0;
    const cpuUsagePercent = getSystemCpuUsage();

    res.json(
      validatedSuccess(systemStatsSchema, {
        cpuUsage: cpuUsagePercent,
        memoryUsage: usedMemGB,
        totalMemory: totalMemGB,
        memoryPercent: memUsagePercent,
        // CPU 核心数与负载均值（供参考）
        cpuCores: os.cpus().length,
        loadAvg: os.loadavg(),
        uptime: os.uptime(),
        // 磁盘使用率与告警阈值（阈值唯一来源是 config.diskAlert）
        diskUsage: getDiskUsage(),
        diskAlert: config.diskAlert,
        // 整机内存告警阈值（唯一来源是 config.memoryAlert；口径见该配置项注释）
        memoryAlert: config.memoryAlert,
      }),
    );
  });

  // GET /api/system-errors - 面板自身错误日志（error.log 及轮转档）最近若干条
  //
  // 为什么要有它：面板自己出的错（升级失败、契约不一致等）落在 data/logs/error.log，
  // 若不给读取入口，用户遇到「升级失败」只能得到一句界面提示，看不到原因。
  // 只读暴露，不做检索/过滤：错误量级本就低频，先用「能看到」补齐，检索等有真实诉求再加。
  router.get('/system-errors', validateQuery(panelErrorsQuerySchema), (req, res) => {
    res.json(validatedSuccess(panelErrorsSchema, readErrorLog({ limit: req.query.limit })));
  });

  // GET /api/instances - 实例列表（只读凭据按角色裁剪，见 statusForRole）
  router.get('/instances', (req, res) => {
    const instances = serverManager.getAllInstances();
    res.json(
      validatedSuccess(
        statusSchemaForRole(req, true),
        instances.map((status) => statusForRole(req, status)),
      ),
    );
  });

  // GET /api/instances/:id - 单个实例详情（与列表同一套裁剪）
  router.get('/instances/:id', (req, res) => {
    const instance = serverManager.getInstance(req.params.id);
    if (!instance) {
      return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
    }
    res.json(
      validatedSuccess(statusSchemaForRole(req, false), statusForRole(req, instance.toStatus())),
    );
  });

  // POST /api/v1/instances/:id/reachability - 实测玩家能不能连进来
  // 面板放行不了云平台安全组，只能测出来并指路；用户点「检测」时现测，不等缓存
  router.post(
    '/instances/:id/reachability',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      const state = await instance.refreshReachability();
      res.json(validatedSuccess(reachabilitySchema, { state }, 'Reachability checked'));
    }),
  );

  // POST /api/instances/:id/server-ping - 用 Server List Ping 读一次服务器自述
  //
  // 这是 RCON / MSMP 之外的官方降级探测：不要配置、不执行命令，只要游戏端口在监听。
  // 只连实例自己的地址（见 probeServerList），路由不接受 host/port 参数——避免把
  // 面板变成任意地址的端口探测入口。探测失败按可区分的 state 返回 200，不是 500：
  // 「端口没开」是排障结论，不是服务端故障。
  router.post(
    '/instances/:id/server-ping',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      res.json(validatedSuccess(serverPingSchema, await instance.probeServerList()));
    }),
  );

  // POST /api/instances/:id/thread-dump - 让 JVM 把全部线程栈打到 stdout
  //
  // 这是服务器卡住时的排障入口：不需要 RCON/MSMP（服务端应用线程卡死时命令通道也救不了），
  // 只要 JVM 还活着就能收 SIGQUIT/SIGBREAK。转储从日志链取回，前端直接展示。
  router.post(
    '/instances/:id/thread-dump',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      res.json(validatedSuccess(threadDumpSchema, await instance.requestThreadDump()));
    }),
  );

  // PUT /api/instances/:id - 更新实例配置（启动命令/JVM 参数等）
  // 同步更新数据库持久化记录与内存中运行实例的字段，下次 start() 生效
  // 输入侧契约：形状/类型 schema 前置，业务语义（javaPath 可执行性等）仍由下方路由层持有
  router.put(
    '/instances/:id',
    validateBody(instanceSettingsRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const body = req.body || {};
      const updates = {};
      // startCommand 自由字符串会经 start() 拼接 spawn 执行，属
      // 远程代码执行入口，已从可写字段中移除（结构化启动参数由实例级 jvmArgs
      // 承载，见下）。客户端仍提交该字段时：显式传入 null 视为清除遗留旧命令
      //（旧实例迁移到结构化参数的途径），其他值一律 400 拒绝，避免"以为已
      // 修改"的误导。旧实例 instance.json 中的 startCommand 字段仍兼容读取
      //（服务层负责），此处仅封堵 API 写入侧。
      if ('startCommand' in body) {
        if (body.startCommand === null) {
          // 允许清除：仅当实例当前确实有遗留 startCommand 时才需要更新
          if (instance.startCommand) {
            updates.startCommand = null;
          }
        } else {
          return res
            .status(400)
            .json(
              error(
                ErrorCodes.VALIDATION_ERROR,
                'startCommand 已不再支持通过 API 更新（如需清除旧配置请传 null）',
              ),
            );
        }
      }
      // javaPath 必须是已存在的 java/javaw 可执行文件路径，
      // 拒绝 bash/python/sh 等任意可执行文件（RCE 入口）
      if (body.javaPath !== undefined && !isValidJavaExecutable(body.javaPath)) {
        return res
          .status(400)
          .json(
            error(ErrorCodes.VALIDATION_ERROR, 'javaPath 必须是已存在的 java/javaw 可执行文件路径'),
          );
      }
      // jvmArgs 结构化启动参数——仅允许字符串数组，每项为
      // -X/-D 前缀参数、-jar 或 nogui；-jar 后路径必须位于实例目录内。
      // 与服务层 _validateJvmArgs 同规则（路由层先做类型/形态校验，
      // 服务层 start() 兜底终检），任一非法整体 400 拒绝（原子性不落盘）
      if (body.jvmArgs !== undefined) {
        const jvmArgs = body.jvmArgs;
        if (!Array.isArray(jvmArgs) || jvmArgs.some((a) => typeof a !== 'string')) {
          return res
            .status(400)
            .json(
              error(
                ErrorCodes.VALIDATION_ERROR,
                'jvmArgs 必须是字符串数组（每行一个参数，如 -Xmx4G）',
              ),
            );
        }
        const serverRoot = path.resolve(instance.serverPath);
        for (let i = 0; i < jvmArgs.length; i++) {
          const arg = jvmArgs[i];
          const validShape = arg.startsWith('-X') || arg.startsWith('-D') || arg === 'nogui';
          if (arg === '-jar') {
            const jarArg = jvmArgs[i + 1];
            if (typeof jarArg !== 'string') {
              return res
                .status(400)
                .json(error(ErrorCodes.VALIDATION_ERROR, 'jvmArgs 中 -jar 后必须跟 JAR 路径'));
            }
            const jarResolved = path.resolve(serverRoot, jarArg);
            if (jarResolved !== serverRoot && !jarResolved.startsWith(serverRoot + path.sep)) {
              return res
                .status(400)
                .json(error(ErrorCodes.VALIDATION_ERROR, 'jvmArgs 中 -jar 路径必须位于实例目录内'));
            }
            i++; // 消费路径参数
          } else if (!validShape) {
            return res
              .status(400)
              .json(
                error(
                  ErrorCodes.VALIDATION_ERROR,
                  `不支持的启动参数: ${arg}（仅允许 -X/-D 前缀、-jar 与 nogui）`,
                ),
              );
          }
        }
        updates.jvmArgs = jvmArgs;
      }
      // 内存串直接进 -Xms/-Xmx：非法形态或 min > max 会让实例下次启动才失败，
      // 故在落盘前 fail-closed
      for (const key of ['maxMemory', 'minMemory']) {
        if (body[key] !== undefined && parseMemoryMb(body[key]) === null) {
          return res
            .status(400)
            .json(
              error(ErrorCodes.VALIDATION_ERROR, `${key} 必须是带单位的内存值（如 2G、1024M）`),
            );
        }
      }
      if (body.maxMemory !== undefined || body.minMemory !== undefined) {
        const maxMb = parseMemoryMb(body.maxMemory ?? instance.maxMemory);
        const minMb = parseMemoryMb(body.minMemory ?? instance.minMemory);
        if (maxMb !== null && minMb !== null && minMb > maxMb) {
          return res
            .status(400)
            .json(error(ErrorCodes.VALIDATION_ERROR, 'minMemory 不能大于 maxMemory'));
        }
      }
      // 允许更新的字段（驼峰命名，与 InstanceModel.FIELD_TO_COLUMN 对应）
      const allowedFields = [
        'javaPath',
        'maxMemory',
        'minMemory',
        'name',
        'description',
        'jarFile',
        'autoRestart',
        'autoStart',
      ];
      for (const key of allowedFields) {
        if (body[key] !== undefined) {
          updates[key] = body[key];
        }
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json(error(ErrorCodes.VALIDATION_ERROR, '没有可更新的字段'));
      }

      InstanceModel.update(instance.id, updates);

      if (updates.startCommand !== undefined) instance.startCommand = updates.startCommand;
      if (updates.javaPath !== undefined) instance.javaPath = updates.javaPath;
      if (updates.maxMemory !== undefined) instance.maxMemory = updates.maxMemory;
      if (updates.minMemory !== undefined) instance.minMemory = updates.minMemory;
      if (updates.name !== undefined) instance.name = updates.name;
      if (updates.description !== undefined) instance.description = updates.description;
      if (updates.jarFile !== undefined) instance.jarFile = updates.jarFile;
      if (updates.autoRestart !== undefined) instance.autoRestart = Boolean(updates.autoRestart);
      if (updates.autoStart !== undefined) instance.autoStart = Boolean(updates.autoStart);
      if (updates.jvmArgs !== undefined) instance.jvmArgs = updates.jvmArgs;
      _syncInstanceJson(instance);

      // 审计新增 INSTANCE_UPDATE 枚举（命名对齐 INSTANCE_* 生命周期组）：本端点是实例核心
      // 配置（内存/JVM/javaPath/自启自恢复开关）的唯一写入口，与 properties 外围属性更新
      //（CONFIG_CHANGE）分属不同资源层级，复用会让同一动作跨语义；detail.fields 记录本次
      // 实际生效的字段集合（含 startCommand 显式清除），供回查「谁改了内存/谁关了自恢复」。
      // 400 路径（无可更新字段/校验拒绝）不记审计——审计语义 = 实际生效的变更。
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_UPDATE,
        targetType: 'instance',
        targetId: req.params.id,
        detail: { fields: Object.keys(updates) },
      });
      res.json(validatedSuccess(instanceStatusSchema, instance.toStatus(), 'Instance updated'));
    }),
  );

  // POST /api/instances/:id/start
  // 输入侧契约：startCommand 禁用键 schema 前置 400；
  // 下方路由层原判断保留作纵深防御（中间件被移除时仍封堵 RCE）
  router.post(
    '/instances/:id/start',
    validateBody(instanceStartRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      // 拒绝通过请求体传入任意启动命令字符串（远程代码执行入口）。
      // 启动方式仅由实例配置的 javaPath/jarFile/jvmArgs（服务层）控制。
      if (req.body && typeof req.body === 'object' && 'startCommand' in req.body) {
        return res
          .status(400)
          .json(error(ErrorCodes.VALIDATION_ERROR, 'startCommand 已不再支持通过 API 传入'));
      }

      // EULA 检查：首次启动需要用户同意 EULA 协议（判定实现与服务层启动前置共用
      // isEulaAccepted：两侧口径分叉过——路由用严格行首匹配、服务层用行内匹配）
      if (!isEulaAccepted(instance.serverPath)) {
        return res.status(403).json(error(ErrorCodes.VALIDATION_ERROR, 'EULA_NOT_ACCEPTED'));
      }

      instance.start();
      try {
        InstanceModel.update(req.params.id, { status: 'running' });
      } catch (e) {
        logger.warn('Failed to sync instance status to DB:', e.message);
      }
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_START,
        targetType: 'instance',
        targetId: req.params.id,
      });
      res.json(validatedSuccess(nullDataSchema, null, 'Server starting'));
    }),
  );

  // POST /api/instances/:id/stop
  router.post(
    '/instances/:id/stop',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      await instance.stop();
      try {
        InstanceModel.update(req.params.id, { status: 'stopped' });
      } catch (e) {
        logger.warn('Failed to sync instance status to DB:', e.message);
      }
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_STOP,
        targetType: 'instance',
        targetId: req.params.id,
      });
      res.json(validatedSuccess(nullDataSchema, null, 'Server stopped'));
    }),
  );

  // POST /api/instances/:id/restart
  router.post(
    '/instances/:id/restart',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      await instance.restart();
      try {
        InstanceModel.update(req.params.id, { status: 'running' });
      } catch (e) {
        logger.warn('Failed to sync instance status to DB:', e.message);
      }
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_RESTART,
        targetType: 'instance',
        targetId: req.params.id,
      });
      res.json(validatedSuccess(nullDataSchema, null, 'Server restarting'));
    }),
  );

  // POST /api/instances/:id/command
  // 输入侧契约：非空字符串 + 长度上限 schema 前置
  // source 为白名单枚举，用于把「审计页的行内重发」与普通下发区分开（见契约注释）
  router.post(
    '/instances/:id/command',
    validateBody(instanceCommandRequestBodySchema),
    asyncHandler(async (req, res) => {
      const { command, source, requireResponse } = req.body;
      if (!command) {
        return res.status(400).json(error(ErrorCodes.VALIDATION_ERROR, 'Command is required'));
      }

      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      // 实例未运行：sendCommand 抛裸 Error 会变 500，此处显式返回语义化错误
      if (!instance.isRunning) {
        return res.status(400).json(error(ErrorCodes.INSTANCE_NOT_RUNNING));
      }

      const response = await instance.sendCommand(command, {
        source,
        ...(requireResponse === undefined ? {} : { requireResponse }),
      });
      res.json(
        validatedSuccess(
          commandResponseSchema,
          response,
          response === null ? 'Command sent without game confirmation' : 'Minecraft responded',
        ),
      );
    }),
  );

  router.post(
    '/instances/:id/save',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) throw new AppError(ErrorCodes.INSTANCE_NOT_FOUND);
      if (!instance.isRunning) throw new AppError(ErrorCodes.INSTANCE_NOT_RUNNING);
      if (instance.startupState === 'starting') throw new AppError(ErrorCodes.INSTANCE_STARTING);
      if (hasInProgressBackup(instance.id)) throw new AppError(ErrorCodes.BACKUP_IN_PROGRESS);
      try {
        await instance.saveWorld();
        res.json(validatedSuccess(nullDataSchema, null, 'World saved'));
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(ErrorCodes.COMMAND_UNCONFIRMED, '未确认世界已保存，请检查实例日志');
      }
    }),
  );

  // GET /api/instances/:id/logs
  router.get('/instances/:id/logs', (req, res) => {
    const instance = serverManager.getInstance(req.params.id);
    if (!instance) {
      return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
    }

    let lines = parseInt(req.query.lines, 10) || 100;
    lines = Math.max(1, Math.min(lines, 1000));
    res.json(validatedSuccess(logEntriesSchema, instance.getLogs(lines)));
  });

  // GET /api/instances/:id/log-search?q=...&limit=...
  //
  // 在归档日志（logs/*.log.gz）里找历史行；当前运行日志仍走上面的 /logs。
  // 搜索只在本机解压与匹配，不上传任何内容；结果截断时 truncated=true。
  router.get(
    '/instances/:id/log-search',
    validateQuery(logSearchQuerySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      res.json(
        validatedSuccess(
          logSearchResponseSchema,
          instance.searchLogArchives(req.query.q, { limit: req.query.limit }),
        ),
      );
    }),
  );

  // GET /api/instances/:id/crash-report[?file=<产物文件名>]
  // 一份崩溃诊断产物（MC 崩溃报告或 JVM 崩溃日志）的解析结果；缺省取最新一份。
  // 从未崩溃过、或指定文件已不在（轮转清理）时返回 null —— 那是正常空态，不是错误
  // （与 available:false 的读取失败区分）。
  router.get('/instances/:id/crash-report', validateQuery(crashArtifactQuerySchema), (req, res) => {
    const instance = serverManager.getInstance(req.params.id);
    if (!instance) {
      return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
    }
    const artifact = instance.getCrashArtifact({ fileName: req.query.file });
    res.json(validatedSuccess(crashArtifactSchema.nullable(), artifact));
  });

  // GET /api/instances/:id/crash-reports - 崩溃产物历史（最新的在前）
  //
  // 与上一条的分工：这一条只给「什么时候崩过几次、每次为什么」（时间/原因/顶层异常），
  // 点开单份的完整解析仍走 /crash-report。产物文件本身跨面板重启留存，故不需要新存储。
  router.get(
    '/instances/:id/crash-reports',
    validateQuery(crashArtifactHistoryQuerySchema),
    (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      const history = instance.getCrashArtifactHistory({ limit: req.query.limit });
      res.json(validatedSuccess(crashArtifactHistorySchema, history));
    },
  );

  // GET /api/instances/:id/properties - 获取 server.properties
  // 展示视图（重读文件 → 运行状态型属性覆盖 → 敏感键掩码）见
  // services/instance-properties.service.js getPropertiesView（分层治理）。
  router.get(
    '/instances/:id/properties',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      const props = await getPropertiesView(instance);
      res.json(validatedSuccess(serverPropertiesSchema, props));
    }),
  );

  // PUT /api/instances/:id/properties - 更新 server.properties
  // 输入侧契约：对象形状 schema 前置（passthrough 保留全部属性键，
  // 数组/标量/null 在 schema 层拒绝），下游属性值语义校验不变。
  // 键白名单/敏感键占位符短路/单键值校验/写盘与重启联动编排见
  // services/instance-properties.service.js（分层治理），路由层降为
  // 薄编排：参数解析 → service 调用 → 响应包装。
  router.put(
    '/instances/:id/properties',
    validateBody(instancePropertiesRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        logger.warn(`[PUT properties] Instance not found: ${req.params.id}`);
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const newProps = req.body;
      logger.info(
        `[PUT properties] Instance=${req.params.id}, keys=${Object.keys(newProps || {}).length}, body type=${typeof newProps}`,
      );

      if (!newProps || typeof newProps !== 'object' || Array.isArray(newProps)) {
        logger.error(
          `[PUT properties] Invalid body: type=${typeof newProps}, isArray=${Array.isArray(newProps)}`,
        );
        return res.status(400).json(error(ErrorCodes.SERVER_ERROR, '请求体必须是 JSON 对象'));
      }

      if (typeof instance.saveProperties !== 'function') {
        logger.error(
          `[PUT properties] instance.saveProperties is not a function! Available methods: ${Object.getOwnPropertyNames(
            Object.getPrototypeOf(instance),
          )
            .filter((n) => typeof instance[n] === 'function')
            .join(', ')}`,
        );
        return res
          .status(500)
          .json(error(ErrorCodes.SERVER_ERROR, '服务端版本过旧，请重启服务端以加载最新代码'));
      }

      const outcome = await applyPropertyUpdates(instance, newProps);
      if (!outcome.ok) {
        return res
          .status(400)
          .json(
            error(
              ErrorCodes.VALIDATION_ERROR,
              `存在不允许写入或校验失败的属性: ${outcome.rejectedKeys.join(', ')}`,
            ),
          );
      }
      // 全部为占位符/空提交：无实际变更，直接返回
      if (!outcome.applied) {
        return res.json(
          validatedSuccess(
            updatePropertiesResponseSchema,
            { restartRequired: [] },
            'Properties updated',
          ),
        );
      }

      logger.info(
        `[PUT properties] Saved successfully, instance.properties now has ${Object.keys(instance.properties).length} keys`,
      );
      recordAudit({
        instanceId: req.params.id,
        action: 'CONFIG_CHANGE',
        targetType: 'instance',
        targetId: req.params.id,
        detail: { field: 'properties' },
      });
      res.json(
        validatedSuccess(
          updatePropertiesResponseSchema,
          { restartRequired: outcome.restartRequired },
          outcome.restartRequired.length > 0
            ? `Properties updated, ${outcome.restartRequired.length} 项需重启服务器生效`
            : 'Properties updated',
        ),
      );
    }),
  );

  // DELETE /api/instances/:id - 卸载（删除）实例
  router.delete(
    '/instances/:id',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      // 0. 破坏性前置校验：确认与备份清单校验全部在停机与首个 rmSync 之前完成，
      //    拒绝路径零副作用（不停机、不删文件、不改 DB）。确认值取自请求体并由
      //    服务端比对实例名——前端输入框只存在于客户端，直连 API 的调用方不受它
      //    约束，故确认必须由服务端裁决。两侧 trim 后全等：写入侧已归一化新数据，但库里
      //    可能存着带首尾空白的旧值乃至空名旧值，按原样或按「非空」比对都会让
      //    这类实例永远卸载不掉。缺失/类型不对/不匹配归同一错误码，文案不回显实例名。
      const parsedBody = instanceDeleteRequestBodySchema.safeParse(req.body ?? {});
      const trimmedInstanceName = (instance.name ?? '').trim();
      const confirmNameMatches =
        parsedBody.success && parsedBody.data.confirmName.trim() === trimmedInstanceName;
      if (!confirmNameMatches) {
        return res.status(400).json(error(ErrorCodes.INSTANCE_DELETE_CONFIRM_REQUIRED));
      }
      const acknowledgeIrreversible = parsedBody.data.acknowledgeIrreversible === true;
      // 空名实例的「输入实例名」闸门是空转的（空串天然匹配），不构成任何确认：
      // 这类实例必须显式声明已接受不可恢复
      if (trimmedInstanceName === '' && !acknowledgeIrreversible) {
        return res
          .status(ErrorCodes.INSTANCE_DELETE_UNNAMED.status)
          .json(error(ErrorCodes.INSTANCE_DELETE_UNNAMED));
      }

      // 0.1 前置备份清单校验：实例备份目录按设计保留（见第 5 步），清单为空即这份
      //     数据没有任何灾备副本，仅凭实例名确认不足以放行，需调用方显式声明接受
      //     不可恢复。清单在此读一次供放行判定与意图审计；实际保留内容由删除后再
      //     读一次回报（两次差异只可能来自停机期间新增的快照）。
      const snapshotsBeforeDelete = listInstanceSnapshotDirs(req.params.id);
      if (snapshotsBeforeDelete.length === 0 && !acknowledgeIrreversible) {
        return res.status(409).json(error(ErrorCodes.INSTANCE_DELETE_NO_BACKUP));
      }

      const backupBusy = () => hasInProgressBackup(req.params.id);
      const backupBusyResponse = () =>
        res
          .status(409)
          .json(error(ErrorCodes.BACKUP_IN_PROGRESS, '备份进行中，请等待完成后再删除实例'));
      if (backupBusy()) return backupBusyResponse();

      // 1. 无条件取消崩溃重启/延迟重启定时器：已崩溃实例（isRunning=false）
      //    不满足下方 stopGracefully 分支（其内部才调用 cancelRestart），卸载时
      //    定时器不取消会保持存活；若 rmSync 因 Windows 文件占用句柄抛 EPERM
      //    导致目录与 server.jar 残留，5s 定时器回调的 jar 存在性检查通过，
      //    会对已从 manager 移除的实例 start() → 孤儿服务器进程自动启动
      //    （实例已 404，无人能再停止）。运行中实例此处先取消无副作用
      //    （cancelRestart 幂等），stopGracefully 内重复取消同样安全。
      instance.cancelRestart();

      // 2. 停止运行中的实例：用 stopGracefully 等待 MC 正常退出后再删除目录
      //    （await stop 命令 → 等 exit 事件 → 超时强杀兜底），避免与仍存活的
      //    MC 进程竞争（Windows EPERM 半删除 / Linux 向已删 inode 写数据）
      if (instance.isRunning) {
        try {
          await instance.stopGracefully();
        } catch {}
        // stopGracefully 超时强杀后进程退出是异步的，rmSync 前再等进程真正退出，
        // 避免 Windows 上 TerminateProcess 与句柄释放之间的竞态导致仍 EPERM
        const proc = instance.process;
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 3000);
            proc.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }

      // 停机等待会让出事件循环；删目录前同步复查备份占用和进程退出。
      if (backupBusy()) return backupBusyResponse();
      if (instance.isRunning) {
        throw new AppError(ErrorCodes.INSTANCE_STOP_UNCONFIRMED, '服务器尚未确认停止，未删除实例');
      }

      const instancePath = instance.serverPath;

      // 3. 审计先于文件操作：rmSync 不可逆，先落一条「意图」记录，删除完成后再落
      //    「结果」记录——崩溃落在两者之间时审计里留有未闭环的意图，可与磁盘现状
      //    对照。detail 只含清理范围与保留计数，不含任何凭据。
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_DELETE,
        targetType: 'instance',
        targetId: req.params.id,
        detail: {
          phase: 'intent',
          retainedBackupCount: snapshotsBeforeDelete.length,
          acknowledgeIrreversible,
        },
      });

      // 4. 删除实例文件夹（含 instance.json）。文件删除必须前置：若先删内存/DB
      //    再 rmSync，Windows 句柄占用（杀软扫描 server.jar、资源管理器打开目录、
      //    日志文件被编辑器占用等）导致 rmSync 抛 EPERM（force:true 只吞 ENOENT
      //    不吞 EPERM）时删除已不可逆完成一半——实例已 404 客户端无法重试补偿，
      //    实例目录残留，重启时实例恢复逻辑（mc_server.js）还会从残留的
      //    instance.json 迁移"复活"已卸载实例。文件删除失败直接抛错经 asyncHandler
      //    进入全局 errorHandler，此时内存与 DB 记录均未动 → 实例保留可重试。
      // 不做事前存在性判定：rmSync 的 force 已容忍 ENOENT，而「预检 + 删除」之间的
      // 窗口里目录被重建时会把新目录删掉。删除失败（EPERM 等）照旧上抛
      if (instancePath) {
        fs.rmSync(instancePath, { recursive: true, force: true });
      }

      // 5. 清理该实例的 backups 表记录（InstanceModel.delete 只删 instances 表，
      //    记录否则成孤儿）。快照目录 backupsDir/<instanceId> 本身**不删**：它是
      //    实例数据的事实副本，卸载后仍需随磁盘留存供人工取回，磁盘回收由保留期
      //    孤儿清扫承接（services/backup-snapshot.service.js）；备份目录与实例
      //    目录分离，删不删它都不影响实例是否被实例恢复逻辑复活。
      BackupModel.deleteByInstance(req.params.id);

      // 6. 文件与备份记录全部清理成功后才从内存中移除
      serverManager.instances.delete(req.params.id);

      // 7. 最后从数据库删除记录。DB 删除失败仅警告不阻塞（实例目录已删、
      //    实例已 404，重试不可行；DB 记录残留重启会尝试加载该实例——
      //    属 SQLite 本地写失败的极端情况，且实例目录已删 createInstance 会
      //    重建空目录，风险远小于本路由历史 bug 的不可补偿半删除）
      try {
        InstanceModel.delete(req.params.id);
      } catch (e) {
        logger.warn('Failed to delete instance from DB:', e.message);
      }

      // 8. 结果审计 + 回报实际保留内容：删除后再读一次快照清单取磁盘现状
      //    （第 0.1 步那次只用于放行判定）
      const retainedBackups = listInstanceSnapshotDirs(req.params.id);
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_DELETE,
        targetType: 'instance',
        targetId: req.params.id,
        detail: { phase: 'completed', retainedBackupCount: retainedBackups.length },
      });
      res.json(
        validatedSuccess(
          instanceDeleteResponseSchema,
          {
            retainedBackupCount: retainedBackups.length,
            retainedBackupNames: retainedBackups.slice(0, RETAINED_BACKUP_REPORT_LIMIT),
          },
          'Instance deleted',
        ),
      );
    }),
  );

  // POST /api/instances/:id/eula - 写入 EULA 协议确认
  router.post(
    '/instances/:id/eula',
    validateBody(instanceEulaRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const { agreed } = req.body;
      if (typeof agreed !== 'boolean') {
        return res.status(400).json(error(ErrorCodes.VALIDATION_ERROR, 'agreed must be a boolean'));
      }

      const eulaPath = path.join(instance.serverPath, 'eula.txt');
      const content = agreed
        ? '#By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).\neula=true\n'
        : '#By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).\neula=false\n';
      // 原子写：MC 启动前会读该文件，半截内容会被解析成「未同意」并让服务器退出
      atomicWriteFile(eulaPath, content);

      res.json(validatedSuccess(nullDataSchema, null, agreed ? 'EULA accepted' : 'EULA declined'));
    }),
  );

  // GET /api/instances/:id/world - 获取世界信息
  router.get(
    '/instances/:id/world',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const props = instance.properties;

      // 通过 RCON 查询游戏天数（time query gametime 返回总 tick，24000 tick = 1 天）
      // 查询失败时返回 null 而非静默 0，前端可据此展示「不可用」而非误导数据
      let gameDays = null;
      if (instance.isRunning && instance.isRconConnected) {
        try {
          const result = await instance.sendCommandWithResponse('time query gametime', {
            timeout: 3000,
          });
          // 兼容多种 MC 版本的输出格式：
          // - MC 26.x: "The game time is 324576 tick(s)"
          // - MC 26.1 早期: "Timeline minecraft:gametime is at 123456 tick(s)"
          // - 旧版: "The time is 123456"
          const gameMatch = result.match(/game time is\s+(\d+)/i);
          const timelineMatch = result.match(/at\s+(\d+)\s+tick/);
          const oldMatch = result.match(/is\s+(\d+)/);
          const match = gameMatch || timelineMatch || oldMatch;
          if (match) {
            gameDays = Math.floor(parseInt(match[1], 10) / 24000);
          }
        } catch {
          // RCON 查询失败（超时/断连/解析失败）：保持 null，不回退 0
        }
      }

      // 统计各维度在线玩家数（从缓存的玩家详情中读取维度）
      const dimCounts = { overworld: 0, nether: 0, end: 0 };
      for (const [name] of instance.players) {
        const cached = name && instance.players.get(name)?._cachedDetails;
        const dim = cached?.dimension || 'overworld';
        if (dim === 'nether') dimCounts.nether++;
        else if (dim === 'end') dimCounts.end++;
        else dimCounts.overworld++;
      }

      // 运行时难度优先；readDifficulty 意外异常时保留文件值/默认值，不影响
      // world 信息主体响应（与 properties 路由同一兜底策略）。
      let difficulty = props['difficulty'] || 'easy'; // 与 vanilla server.properties 的默认难度一致
      try {
        difficulty = (await instance.readDifficulty()) || difficulty;
      } catch {}

      const worldInfo = {
        name: props['level-name'] || 'world',
        type: props['level-type'] || 'minecraft:normal',
        // server.properties 的 level-seed 在世界创建后通常为空，
        // 从 level.dat NBT 读取真实种子（兼容 1.16+ 与旧版结构）
        seed: instance._readSeedFromLevelDat() ?? props['level-seed'] ?? '',
        sizeGB: instance._getWorldSize(),
        difficulty,
        gameMode: instance._readGameTypeFromLevelDat() || props['gamemode'] || 'survival',
        viewDistance: parseInt(props['view-distance'] || '10', 10),
        simulationDistance: parseInt(props['simulation-distance'] || '10', 10),
        onlinePlayers: instance.players.size,
        maxPlayers: parseInt(props['max-players'] || '20', 10),
        spawnProtection: parseInt(props['spawn-protection'] || '16', 10),
        maxWorldSize: parseInt(props['max-world-size'] || '29999984', 10),
        allowFlight: props['allow-flight'] === 'true',
        hardcore: props['hardcore'] === 'true',
        pvp: props['pvp'] !== 'false',
        commandBlock: props['enable-command-block'] === 'true',
        generateStructures: props['generate-structures'] !== 'false',
        whiteList: props['white-list'] === 'true',
        onlineMode: props['online-mode'] !== 'false',
        lastSave: instance._getLastSaveTime(),
        gameDays,
        dimensions: [
          { name: '主世界', icon: '🌍', playerCount: dimCounts.overworld },
          // 「下界」为 MC 官方中文译名（“地狱”系旧俗称，服务端展示文案对齐）
          { name: '下界', icon: '🔥', playerCount: dimCounts.nether },
          { name: '末地', icon: '🟣', playerCount: dimCounts.end },
        ],
      };

      res.json(validatedSuccess(worldInfoSchema, worldInfo));
    }),
  );

  // GET /api/instances/:id/world-rollback - 上一代存档（level.dat_old）回退可用性
  // POST /api/instances/:id/world-rollback - 用 level.dat_old 覆盖 level.dat
  //
  // 只回退 level.dat 元数据（种子/难度/出生点等），不回退区块数据——界面上必须说清，
  // 否则用户会把它当成「整包恢复」。回退只允许停机执行；请求体要求 confirm:true，
  // 防止误调 API 直接覆盖。
  router.get(
    '/instances/:id/world-rollback',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      res.json(validatedSuccess(worldRollbackInfoSchema, instance.getWorldRollbackInfo()));
    }),
  );

  router.post(
    '/instances/:id/world-rollback',
    validateBody(worldRollbackRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      const result = instance.restoreWorldLevelDatOld();
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.INSTANCE_WORLD_ROLLBACK,
        targetType: 'instance',
        targetId: req.params.id,
        detail: { safetyFile: result.safetyFile },
      });
      res.json(validatedSuccess(worldRollbackResponseSchema, result));
    }),
  );

  // GET /api/instances/:id/gamerules - 游戏规则当前值（名单与取值均由服务器自述）
  //
  // 独立端点而不并进 /world：世界信息是 30s 轮询的属性域，这里一次要串行读几十条游戏规则，
  // 跟着轮询跑会把只读查询变成常态负载。实例未运行时返回 source:'none' 而不是错误——
  // 「服务器没开」与「读不到规则」在界面上是同一种呈现（未读取），不是故障。
  // 通道通、但名单没答上来时是 source:'rcon' + rosterFailed：空 rules 与 none 都是空表，
  // 但前者该提示重试、后者该提示连不上，混成一个会让用户跑去查网络。
  router.get(
    '/instances/:id/gamerules',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      res.json(validatedSuccess(gamerulesResponseSchema, await instance._readGamerules()));
    }),
  );

  // PUT /api/instances/:id/gamerules/:name - 写一条游戏规则
  //
  // 走服务端的类型化写入：MSMP `gamerules/update` 优先，取不到退回命令通道。
  // 路由只收「规则名 + 字符串值」，不接收客户端传来的类型——类型必须来自服务器
  // 自述的 `minecraft:gamerules`，否则 boolean 值会被当字符串发出去。
  router.put(
    '/instances/:id/gamerules/:name',
    validateBody(gameruleSetRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!/^[A-Za-z0-9_]+$/.test(req.params.name)) {
        throw new AppError(ErrorCodes.VALIDATION_ERROR, '规则名只能包含字母、数字与下划线');
      }
      const result = await instance.setGamerule(req.params.name, req.body.value);
      res.json(validatedSuccess(gameruleSetResponseSchema, result));
    }),
  );

  return router;
}
