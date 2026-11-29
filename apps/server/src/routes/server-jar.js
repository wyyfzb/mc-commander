import express from 'express';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { once } from 'node:events';
import crypto from 'crypto';
import { httpJson, httpStream } from '../utils/http-client.js';
import { listVanillaReleases, resolveVanillaDownload } from '../services/vanilla-manifest.js';
import {
  listFabricGameVersions,
  listPurpurVersions,
  resolveFabricDownload,
  resolveForgeInstallerDownload,
  resolvePurpurDownload,
} from '../services/loader-upstreams.js';
import config from '../config.js';
import { error, ErrorCodes, AppError } from '../utils/response.js';
import { getRecommendedJavaVersion } from '../utils/java-detector.js';
import { parseMemoryMb, formatMemoryMb } from '../utils/memory.js';
import { ensureJavaRuntime } from '../services/java-runtime.service.js';
import { readJarVersionInfo } from '../services/mc-server/jar-version.js';
import { InstanceModel } from '../db/index.js';
import { atomicWriteFile } from '../services/mc_server.js';
import { MC_VERSION_REGEX, LOADER_VERSION_REGEX } from '../services/upgrade.service.js';
import { recordAudit, AuditActions } from '../utils/audit.js';
import {
  allocateGamePort,
  probeBindable,
  rconPortFor,
  GAME_PORT_START,
  GAME_PORT_COUNT,
} from '../services/port-allocator.js';
import {
  deployRequestSchema,
  deployCancelRequestSchema,
  deployCancelResponseSchema,
  deployStatusResponseSchema,
  deployResultSchema,
  versionsResponseSchema,
} from '@mc-commander/schemas';
import { validateBody, validatedSuccess } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  JAR_DOWNLOAD_MAX_BYTES,
  assertDownloadIntegrity,
  assertSizeWithinLimit,
  checkDeployDiskSpace,
} from '../utils/jar-download-guard.js';
import { assertAllowedDownloadHost, allowedDownloadHosts } from '../utils/jar-download-guard.js';
import { logger } from '../utils/logger.js';
import { getServerVersion } from '../utils/version.js';
import { isDeployInFlight, latestInFlightDeploy } from '../utils/deploy-inflight.js';
import { generateInstanceId } from '../utils/instance-id.js';
import { killProcessTree } from '../utils/process-tree.js';
import {
  beginCancellableTask,
  cancelTask,
  TASK_KINDS,
  TaskCancelledError,
} from '../utils/cancellable-task.js';

const PAPER_API_BASE = 'https://fill.papermc.io/v3';
// 版本号单一来源：package.json（见 utils/version.js）
const PAPER_USER_AGENT = `MC_Commander/${getServerVersion()} (https://github.com/wyyfzb/mc-commander)`;

async function getPaperVersions() {
  const data = await httpJson(`${PAPER_API_BASE}/projects/paper`, {
    headers: { 'User-Agent': PAPER_USER_AGENT },
    timeoutMs: 15000,
    retryLimit: 2,
  });
  // v3 响应格式：{ project: 'paper', versions: { '1.21': ['1.21.4', '1.21.3', ...], '1.20': [...], ... } }
  // versions 是对象，键是版本组，值是该组下的具体版本号数组
  const versionsObj = data.versions;
  let flatVersions = [];
  if (versionsObj && typeof versionsObj === 'object' && !Array.isArray(versionsObj)) {
    // 展开所有版本组为扁平数组
    for (const groupVersions of Object.values(versionsObj)) {
      if (Array.isArray(groupVersions)) {
        flatVersions.push(...groupVersions);
      }
    }
  } else if (Array.isArray(versionsObj)) {
    flatVersions = versionsObj;
  }
  // 过滤掉 rc/snapshot 等预发布版本，只保留正式版本（不含 '-'）
  const releases = flatVersions.filter((v) => !v.includes('-'));
  return releases.slice(0, 30);
}

async function getPaperBuild(mcVersion) {
  const data = await httpJson(
    `${PAPER_API_BASE}/projects/paper/versions/${encodeURIComponent(mcVersion)}/builds`,
    {
      headers: { 'User-Agent': PAPER_USER_AGENT },
      timeoutMs: 15000,
      retryLimit: 2,
    },
  );
  // v3 响应直接是构建数组（非 {builds: [...]} 结构）
  const builds = Array.isArray(data) ? data : data.builds || [];
  const stable = builds.filter((b) => b.channel === 'STABLE' || b.channel === 'RECOMMENDED');
  const candidates = stable.length > 0 ? stable : builds;
  if (candidates.length === 0) return null;
  // 按 id 降序取最新（v3 用 id 字段，非 build）
  const latest = candidates.sort((a, b) => (b.id || 0) - (a.id || 0))[0];
  return latest;
}

async function getPaperDownload(mcVersion) {
  const build = await getPaperBuild(mcVersion);
  if (!build) throw new Error(`No Paper build found for ${mcVersion}`);
  const downloads = build.downloads || {};
  const downloadInfo = downloads['server:default'] || downloads.application;
  if (!downloadInfo?.url) {
    throw new Error(`No Paper build download for ${mcVersion} (build ${build.id})`);
  }
  // 摘要位置是 downloadInfo.checksums.sha256（v3 无顶层 sha256 字段）
  const digest = downloadInfo.checksums?.sha256;
  const expectedHash = digest ? { algorithm: 'sha256', digest } : null;
  return { url: downloadInfo.url, expectedHash };
}

/**
 * 部署进度发射 + 进行中注册表同步（单一出口）：
 * - 事件 payload 附带实例归属（instanceId/instanceName 等），前端据此在刷新后
 *   恢复「部署中」显示（部署实例未入库，订阅过滤不适用，走全局广播）
 * - 注册表（serverManager.activeDeploys）供 websocket 连接建立时补发，
 *   仅承载进行中阶段：终态（complete/error）只推送不写回——否则 WS 连接
 *   建立时会对已结束的部署重复补发历史终态，且注册表随部署次数累积残留
 * - 注册表同时是 GET /instances/deploy/status 的进度兜底数据源（WS 断线时
 *   前端仍能查询服务端真值），故每阶段快照需自包含（含字节数与写入时刻）；
 *   读取判据统一走 utils/deploy-inflight.js（含死快照时限）
 * @param {{ instanceId: string, instanceName: string, type: string, mcVersion: string }|null} meta
 */
const TERMINAL_DEPLOY_STAGES = new Set(['complete', 'error', 'cancelled']);

function trackDeployProgress(serverManager, meta, payload) {
  if (meta && !TERMINAL_DEPLOY_STAGES.has(payload.stage)) {
    serverManager.activeDeploys?.set(meta.instanceId, {
      ...meta,
      stage: payload.stage,
      percent: payload.percent,
      transferred: payload.transferred,
      total: payload.total,
      detail: payload.detail,
      updatedAt: Date.now(),
    });
  }
  serverManager.emit('deployProgress', meta ? { ...payload, ...meta } : payload);
}

/**
 * 删除下载半成品：失败不抛。清理动作不该顶掉失败回执——取消路径是在
 * `controller.abort()` 内同步执行的，抛出会穿透到取消端点变成 500；
 * 事件回调里抛出更是未捕获异常。残留半成品由部署失败路径的整目录清理兜底。
 */
function removePartialFile(target) {
  try {
    fs.unlinkSync(target);
  } catch {
    /* 不存在或仍被占用，交由整目录清理兜底 */
  }
}

async function downloadWithProgress(
  url,
  destPath,
  serverManager,
  stage = 'download',
  { expectedHash = null, maxBytes = JAR_DOWNLOAD_MAX_BYTES, deployMeta = null, signal = null } = {},
) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    const stream = httpStream(url, {
      timeoutMs: 120000,
      retryLimit: 2,
      headers: { 'User-Agent': PAPER_USER_AGENT },
      // 必须把取消信号一并交给传输层：实测仅靠下面的 stream.destroy() 在
      // 「响应头尚未到达」时无法中止 fetch，慢上游会把 socket 挂到超时
      signal,
    });

    // 取消（用户中断部署）与自身失败共用同一收尾：清理半成品 + 断流 + reject
    const detach = () => signal?.removeEventListener('abort', onCancel);
    const onCancel = () => abort(new TaskCancelledError());
    let aborted = false;

    /** 中止：清理半成品 + 断流 + reject（promise 已 settle 时 reject 为 no-op） */
    const abort = (err) => {
      if (aborted) return;
      aborted = true;
      detach();
      removePartialFile(destPath);
      stream.destroy();
      file.destroy();
      reject(err);
    };

    signal?.addEventListener('abort', onCancel, { once: true });

    // 下载进度节流：httpStream 的 downloadProgress 每个 chunk 触发（大 jar 每秒可达多次），
    // 全部广播会对所有在线客户端高频轰炸。节流：百分比变化 ≥1% 才发射
    let lastPct = -1;
    stream.on('downloadProgress', ({ percent, transferred, total }) => {
      // 体积上限断言在前：超限即刻断流清理，不等下载自然结束
      try {
        assertSizeWithinLimit(transferred, maxBytes);
      } catch (err) {
        abort(err);
        return;
      }
      // 直接采信客户端的 percent：httpStream 恒按 transferred/total 折算（total 未知时为 0）。
      // 不在此处就地重算——同一公式两处实现必然漂移
      const pct = percent;
      if (pct - lastPct < 0.01) return;
      lastPct = pct;
      trackDeployProgress(serverManager, deployMeta, {
        stage,
        percent: pct,
        transferred,
        total,
      });
    });

    stream.pipe(file);

    file.on('finish', () => {
      // close 回调确保 fd 落盘后才校验摘要（fail-closed）
      file.close(() => {
        if (aborted) return;
        assertDownloadIntegrity(destPath, expectedHash)
          .then(() => {
            // 摘要校验期间被取消：abort 已清理半成品并 reject，此处不得再报「下载完成」
            if (aborted) return;
            detach();
            trackDeployProgress(serverManager, deployMeta, {
              stage: 'download_complete',
              percent: 1.0,
              transferred: 0,
              total: 0,
            });
            resolve(destPath);
          })
          .catch((err) => {
            if (aborted) return;
            detach();
            // 校验失败：弃已下载部分（清理残留）并抛含期望/实际摘要的可读错误
            removePartialFile(destPath);
            reject(err);
          });
      });
    });

    stream.on('error', (err) => {
      if (aborted) return;
      detach();
      file.close();
      removePartialFile(destPath);
      reject(err);
    });

    file.on('error', (err) => {
      if (aborted) return;
      detach();
      stream.destroy();
      removePartialFile(destPath);
      reject(err);
    });
  });
}

export function generateServerProperties(instanceId, _mcVersion, gamePort) {
  // 生成随机 RCON 密码（16 位十六进制），确保 RCON 默认可用
  // RCON 是 MC Commander 获取玩家坐标/血量、世界时间等数据的核心通道
  const rconPassword = crypto.randomBytes(8).toString('hex');
  // 键值口径：跟随 MC 26.3 上游默认（wiki: Server.properties 的 Default content），
  // 故 white-list 取 26.3 的 true。为面板自身运行所需而刻意偏离默认的有 5 个键：
  // enable-rcon/rcon.password（RCON 是面板读写服务器数据的通道）、rcon.port/server-port
  // （多实例并存不能都占 25565/25575，按 instanceId 派生）、motd（带面板标识）。
  // generator-settings 留空与官方默认的 {} 等价（都不做自定义生成），故不写 {}。
  // 另保留若干 26.3 默认清单已不含的历史键（如 allow-nether），旧版本上它们仍生效。
  return `# Minecraft server properties
# Generated by MC_Commander
enable-jmx-monitoring=false
rcon.port=${rconPortFor(gamePort)}
level-seed=
gamemode=survival
enable-command-block=false
enable-query=false
generator-settings=
enforce-secure-profile=true
level-name=world
motd=A Minecraft Server managed by MC_Commander
query.port=${gamePort}
pvp=true
generate-structures=true
max-chained-neighbor-updates=1000000
difficulty=easy
network-compression-threshold=256
max-tick-time=60000
require-resource-pack=false
use-native-transport=true
max-players=20
online-mode=true
enable-status=true
allow-flight=false
initial-disabled-packs=
broadcast-rcon-to-ops=true
view-distance=10
server-ip=
resource-pack-prompt=
allow-nether=true
server-port=${gamePort}
enable-rcon=true
sync-chunk-writes=true
op-permission-level=4
prevent-proxy-connections=false
hide-online-players=false
resource-pack=
entity-broadcast-range-percentage=100
simulation-distance=10
rcon.password=${rconPassword}
player-idle-timeout=0
force-gamemode=false
rate-limit=0
hardcore=false
white-list=true
broadcast-console-to-ops=true
spawn-npcs=true
spawn-animals=true
function-permission-level=2
initial-enabled-packs=vanilla
texture-pack=
spawn-monsters=true
enforce-whitelist=false
spawn-protection=16
resource-pack-sha1=
max-world-size=29999984
`;
}

/** 发出终止请求不等于进程已退出；未收到确认时保留部署目录。 */
function runDeployJava(
  javaPath,
  args,
  { cwd, signal, timeoutMs, timeoutMessage, processName, detached = false },
) {
  return new Promise((resolve, reject) => {
    const proc = spawn(javaPath, args, {
      cwd,
      ...(detached && process.platform !== 'win32' ? { detached: true } : {}),
    });

    let output = '';
    function capture(data) {
      if (output.length < 500) output = (output + data.toString()).slice(0, 500);
    }
    proc.stdout.on('data', capture);
    proc.stderr.on('data', capture);

    let settled = false;
    let stopping = false;
    let exitConfirmTimeout;
    function settle(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(exitConfirmTimeout);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted || result.unconfirmed) {
        const err = signal?.aborted ? new TaskCancelledError() : new Error(timeoutMessage);
        if (result.unconfirmed) err.unconfirmedProcess = processName;
        reject(err);
      } else {
        resolve(result);
      }
    }

    function stop() {
      if (stopping || settled) return;
      stopping = true;
      exitConfirmTimeout = setTimeout(() => settle({ unconfirmed: true }), 5000);
      killProcessTree(proc, { detached });
    }

    const timeout = setTimeout(stop, timeoutMs);
    proc.once('exit', (code, exitSignal) =>
      settle({ code, exitSignal, timedOut: stopping, output }),
    );
    proc.on('error', (spawnError) => {
      // 已创建的进程也能发出 error；这不代表它已经退出。
      if (!proc.pid) settle({ spawnError });
    });
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

async function runFirstLaunch(instancePath, javaPath, jarFile, maxMemory, { signal }) {
  if (fs.existsSync(path.join(instancePath, 'logs'))) return;
  const { code, exitSignal, timedOut, output, spawnError } = await runDeployJava(
    javaPath,
    [`-Xmx${maxMemory}`, `-Xms${maxMemory}`, '-jar', jarFile, 'nogui'],
    {
      cwd: instancePath,
      signal,
      timeoutMs: 60000,
      timeoutMessage: '首次启动超时，未确认进程退出',
      processName: '首启进程',
      // MC 引导 JAR 可能派生实际运行服务器的 JVM。
      detached: true,
    },
  );
  if (timedOut) return '首次启动超时：已终止首启进程，世界可能尚未生成';
  if (code === 0) return;
  const reason = spawnError?.message ?? (code === null ? `信号 ${exitSignal}` : `退出码 ${code}`);
  logger.warn(`First launch failed (${reason}). Output: ${output ?? ''}`);
  return `首次启动失败（${reason}）：世界可能尚未生成`;
}

export function createServerJarRoutes(serverManager) {
  const router = express.Router();

  // 上游版本源不可达属可预期失败：catch 统一降级 502（非 500），asyncHandler 作逃逸兜底
  router.get(
    '/versions',
    asyncHandler(async (req, res) => {
      const type = (req.query.type || 'vanilla').toLowerCase();
      try {
        if (type === 'paper') {
          const versions = await getPaperVersions();
          return res.json(validatedSuccess(versionsResponseSchema, { type: 'paper', versions }));
        }

        if (type === 'vanilla') {
          // 与升级共用同一实现；只认 release（快照不进部署选项）
          const releases = await listVanillaReleases();
          return res.json(
            validatedSuccess(versionsResponseSchema, { type: 'vanilla', versions: releases }),
          );
        }

        if (type === 'fabric') {
          // 与其余加载器一致：直连上游，经本仓
          const versions = await listFabricGameVersions();
          let loaders = [];
          try {
            const loaderData = await httpJson('https://meta.fabricmc.net/v2/versions/loader', {
              timeoutMs: 15000,
              retryLimit: 2,
            });
            loaders = loaderData
              .filter((v) => v.stable)
              .map((v) => v.version)
              .slice(0, 10);
          } catch {}
          return res.json(
            validatedSuccess(versionsResponseSchema, {
              type: 'fabric',
              versions: versions.slice(0, 30),
              loaders,
            }),
          );
        }

        if (type === 'forge') {
          const promotions = await httpJson(
            'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json',
            {
              timeoutMs: 15000,
              retryLimit: 2,
            },
          );
          const versions = [
            ...new Set(
              Object.keys(promotions.promos || {}).map((v) =>
                v.replace(/-(latest|recommended)$/, ''),
              ),
            ),
          ]
            // 只保留版本号形态：promotions 的键里除版本号还有 `1.20.1-recommended`
            // 这类带后缀的键与少量非版本键。按主版本前缀筛会漏掉 MC 26.x（主版本不再是 1）
            .filter((v) => /^\d+(\.\d+)*$/.test(v))
            .reverse()
            .slice(0, 30);
          return res.json(validatedSuccess(versionsResponseSchema, { type: 'forge', versions }));
        }

        if (type === 'purpur') {
          return res.json(
            validatedSuccess(versionsResponseSchema, {
              type: 'purpur',
              versions: await listPurpurVersions(),
            }),
          );
        }

        // 其余类型不再委托库：部署契约只允许 vanilla/paper/fabric/forge/purpur，
        // 走到这里就是非法入参，如实报错而不是回落到一个「什么都能答」的库
        return res
          .status(400)
          .json(
            error(ErrorCodes.VALIDATION_ERROR, `Unsupported server type for versions: ${type}`),
          );
      } catch (e) {
        logger.error(`Failed to fetch ${type} versions:`, e.message);
        return res
          .status(502)
          .json(error(ErrorCodes.SERVER_ERROR, `Failed to fetch versions: ${e.message}`));
      }
    }),
  );

  // 部署进度兜底查询（WS 断线/刷新页面时前端仍能取到服务端真值并恢复「部署中」，
  // 据此禁止重复发起部署）。无部署 / 已终态 / 快照超时一律返回空态 { deploying: false }，
  // 不用 404（调用方是恢复逻辑，空态才是正常语义）
  router.get('/instances/deploy/status', (req, res) => {
    const snapshot = latestInFlightDeploy(serverManager);
    if (!snapshot) {
      return res.json(validatedSuccess(deployStatusResponseSchema, { deploying: false }));
    }
    return res.json(
      validatedSuccess(deployStatusResponseSchema, {
        deploying: true,
        instanceId: snapshot.instanceId,
        instanceName: snapshot.instanceName,
        type: snapshot.type,
        mcVersion: snapshot.mcVersion,
        stage: snapshot.stage,
        percent: snapshot.percent,
        transferred: snapshot.transferred ?? 0,
        total: snapshot.total ?? 0,
        updatedAt: snapshot.updatedAt,
        ...(snapshot.detail ? { detail: snapshot.detail } : {}),
      }),
    );
  });

  // 部署实例（请求体 schema parse 校验：type 枚举/必填字段由 deployRequestSchema 单源定义）
  // 失败路径（下载/写盘/磁盘清理）catch 统一降级 502 并清理，asyncHandler 作逃逸兜底
  router.post(
    '/instances/deploy',
    validateBody(deployRequestSchema),
    asyncHandler(async (req, res) => {
      const { type, mcVersion, instanceName, maxMemory, loaderVersion, eula } = req.body;

      // mcVersion 会被插值进上游 URL 路径（paper 的 versions/<v>/builds、purpur 的
      // purpur/<v>/latest、forge 的 <v>-<build> 路径）：schema 只做类型与必填，
      // 形态白名单在这里，与升级路由同一正则。
      if (!MC_VERSION_REGEX.test(mcVersion)) {
        return res
          .status(400)
          .json(
            error(
              ErrorCodes.VALIDATION_ERROR,
              `Invalid mcVersion: ${mcVersion}. Expected dotted numeric version like 1.21.4`,
            ),
          );
      }

      // loaderVersion 会被插值进 fabric 上游 URL 路径并落进 instance.json
      if (loaderVersion !== undefined && !LOADER_VERSION_REGEX.test(loaderVersion)) {
        return res
          .status(400)
          .json(
            error(
              ErrorCodes.VALIDATION_ERROR,
              `Invalid loaderVersion: ${loaderVersion}. Expected loader version like 0.16.14`,
            ),
          );
      }

      // 内存串直接进 -Xms/-Xmx：非法形态会让实例创建成功却永远起不来，
      // 故在落盘前 fail-closed（缺省与空串沿用默认 2G）
      const ramSize =
        typeof maxMemory === 'string' && maxMemory.trim() !== '' ? maxMemory.trim() : '2G';
      const maxMemoryMb = parseMemoryMb(ramSize);
      if (maxMemoryMb === null) {
        return res
          .status(400)
          .json(
            error(
              ErrorCodes.VALIDATION_ERROR,
              `Invalid maxMemory: ${maxMemory}. Expected value like 2G or 1024M`,
            ),
          );
      }

      // 重复部署门控（路由层纵深防御）：页面残留的「部署中」进度、重连补发或断线期间的
      // 兜底查询都可能让客户端误判服务端空闲；此处以服务端注册表为准拒绝并发部署
      if (isDeployInFlight(serverManager)) {
        return res
          .status(409)
          .json(error(ErrorCodes.DEPLOY_IN_PROGRESS, 'A deployment is already in progress'));
      }

      // EULA 只由用户显式同意决定：面板不得代替用户表达同意（未同意同样可完成部署，仅不写 true、不自动首启）
      const eulaAgreed = eula === true;

      const instanceId = generateInstanceId(type);
      if (serverManager.getInstance(instanceId) || InstanceModel.getById(instanceId)) {
        throw new AppError(ErrorCodes.INSTANCE_ID_CONFLICT);
      }
      const instancePath = path.join(config.serversDir, instanceId);

      // 部署归属元数据：进度事件 payload 与进行中注册表共用（展示名与
      // instanceConfig.name 同一口径，含默认名规则）
      const deployMeta = {
        instanceId,
        instanceName: instanceName || `${type.charAt(0).toUpperCase() + type.slice(1)} Server`,
        type: type.toLowerCase(),
        mcVersion,
      };

      const isForge = type.toLowerCase() === 'forge';
      const downloadJarName = isForge ? 'forge-installer.jar' : 'server.jar';
      const jarPath = path.join(instancePath, downloadJarName);

      let task;
      let instanceCreatedInDb = false;
      let directoryCreated = false;
      let instanceConfig;
      let launched;
      const deployWarnings = [];

      try {
        // 磁盘余量预检：放在 mkdir 之前，此时还没有任何落盘。
        // 磁盘满时服务端不是干净报错——jar 写一半、世界生成到一半、save 被截断，
        // 而 save 截断是世界损坏的第一大诱因；当场拒绝比中途失败好排查得多。
        const disk = checkDeployDiskSpace(config.serversDir);
        if (!disk.ok) {
          throw new AppError(
            ErrorCodes.DISK_INSUFFICIENT,
            `磁盘剩余空间不足（需约 ${Math.round(disk.requiredBytes / 1024 / 1024)} MB，实际剩余 ${Math.round(disk.freeBytes / 1024 / 1024)} MB），请清理后重试`,
          );
        }
        // 独占创建才取得目录的清理权；存在同名目录时不能写入或删除它。
        try {
          fs.mkdirSync(instancePath);
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
          return res
            .status(ErrorCodes.INSTANCE_ID_CONFLICT.status)
            .json(error(ErrorCodes.INSTANCE_ID_CONFLICT));
        }
        directoryCreated = true;
        task = beginCancellableTask(TASK_KINDS.DEPLOY, instanceId);
        logger.info(`Deploying ${type} ${mcVersion} as ${instanceId}...`);
        // 部署起始即入注册表（连接补发的最早可见点：下载阶段首事件前）
        trackDeployProgress(serverManager, deployMeta, {
          stage: 'download',
          percent: 0,
          transferred: 0,
          total: 0,
        });

        // 审计「受理」语义（与 INSTANCE_DELETE 对偶，回查实例何时被谁创建）：
        // schema 校验通过 + 实例目录已建 + 部署流程正式启动即记录，不等终态。
        // 终态（成功/失败/被取消）不另记一条、也不回滚本条：它记的是「谁在何时发起过
        // 这次部署」——失败与取消的可见性由进度事件（进度面板 + 通知）承担；
        // 代价是失败/取消会留下一条指向已清理目录的受理记录，属既定契约
        // （有用例守着这条审计）
        recordAudit({
          instanceId,
          action: AuditActions.INSTANCE_CREATE,
          targetType: 'instance',
          targetId: instanceId,
          detail: { instanceName: deployMeta.instanceName, mcVersion, type: deployMeta.type },
        });

        let downloadUrl;
        let expectedHash = null; // 上游摘要：有则强校验，无则仅限流
        if (type.toLowerCase() === 'paper') {
          ({ url: downloadUrl, expectedHash } = await getPaperDownload(mcVersion));
        } else if (type.toLowerCase() === 'vanilla') {
          // 与升级共用同一实现（两处各写一份会分叉成两套夹具与两套哈希可得性）。
          // 该实现取不到版本/地址时**直接抛错**——不给多级哈希回退，也不静默跳过校验。
          ({ url: downloadUrl, expectedHash } = await resolveVanillaDownload(mcVersion));
        } else if (type.toLowerCase() === 'purpur') {
          ({ url: downloadUrl, expectedHash } = await resolvePurpurDownload(mcVersion));
        } else if (type.toLowerCase() === 'fabric') {
          // fabric 上游不提供摘要 ⇒ expectedHash 恒 null（如实表达，不拿别的字段凑）
          ({ url: downloadUrl, expectedHash } = await resolveFabricDownload(
            mcVersion,
            loaderVersion,
          ));
        } else if (type.toLowerCase() === 'forge') {
          // forge 没有构建详情接口：构建号取 promotions，下载地址按 maven 路径拼。
          // 由本仓下载而非依赖包代下：那条路的 URL 不经过面板侧，体积上限与域白名单都不生效。
          ({ url: downloadUrl, expectedHash } = await resolveForgeInstallerDownload(mcVersion));
        } else {
          // 走到这里就是非法入参（契约只允许 vanilla/paper/fabric/forge/purpur）
          throw new AppError(
            ErrorCodes.VALIDATION_ERROR,
            `Unsupported server type for deploy: ${type}`,
          );
        }

        // 版本查询是第一个 await 边界：取消落在下载开始前时这里就要拦住，
        // 否则会先下一段 jar 再发现已被取消
        task.throwIfCancelled();

        if (downloadUrl) {
          // 下载 URL 全部来自上游响应（Piston 详情、paper v3、
          // 以及本文件的 fabric/purpur 兜底），上游被污染即可指向任意主机。部署与升级
          // 走同一个入参面，两处都必须有此断言——同一个入参面不该只有一条路守。
          assertAllowedDownloadHost(downloadUrl, allowedDownloadHosts([type.toLowerCase()]));
          logger.info(`Download URL: ${downloadUrl}`);
          await downloadWithProgress(downloadUrl, jarPath, serverManager, 'download', {
            expectedHash,
            deployMeta,
            signal: task.signal,
          });
        } else {
          const downloadedFile = fs.readdirSync(instancePath).find((f) => f.endsWith('.jar'));
          if (downloadedFile && downloadedFile !== downloadJarName) {
            fs.renameSync(path.join(instancePath, downloadedFile), jarPath);
          }
        }

        // jar 内 version.json 的 java_version 是权威值（vanilla/paper 均带；Forge 安装器读不到），
        // 读不到才退回与版本列表同一套推荐表
        const jarJavaVersion = readJarVersionInfo(jarPath)?.javaVersion ?? null;
        const javaVersion =
          jarJavaVersion !== null ? String(jarJavaVersion) : getRecommendedJavaVersion(mcVersion);
        // 缺合适 Java 时由面板自己补齐（用户零操作）；补不齐会抛中文可操作错误，
        // 缺档即报中文错误：回落系统 `java` 会把失败推迟到首启，用户看不出缺哪一档
        task.throwIfCancelled();
        const javaPath = await ensureJavaRuntime(javaVersion, {
          mcVersion,
          signal: task.signal,
          onProgress: (percent) =>
            trackDeployProgress(serverManager, deployMeta, {
              stage: 'prepare_java',
              percent,
              transferred: 0,
              total: 0,
              detail: `正在准备 Java ${javaVersion}…`,
            }),
        });

        let jarFile = 'server.jar';

        if (isForge) {
          logger.info('Forge detected, extracting server files...');
          trackDeployProgress(serverManager, deployMeta, {
            stage: 'forge_install',
            percent: 0,
            transferred: 0,
            total: 0,
          });
          const timeoutMessage = 'Forge installer timed out (900s)';
          const { code, timedOut, spawnError } = await runDeployJava(
            javaPath,
            ['-Xmx512M', '-jar', downloadJarName, '--installServer'],
            {
              cwd: instancePath,
              signal: task.signal,
              // 安装器要下载 100MB+ 的 libraries；1.21.4-54.1.22 实测约 5 分钟，留 3 倍余量。
              timeoutMs: 900000,
              timeoutMessage,
              processName: 'Forge 安装器',
            },
          );
          if (spawnError) throw spawnError;
          if (timedOut) throw new Error(timeoutMessage);
          if (code !== 0) logger.warn(`Forge installer exited with code ${code}`);

          const forgeJar = fs
            .readdirSync(instancePath)
            .find((f) => f.startsWith('forge-') && f.endsWith('.jar') && !f.includes('installer'));
          if (forgeJar) {
            jarFile = forgeJar;
          } else {
            // 部分游戏版本的安装器只产出 libraries/ 与 argfile、根目录没有 jar，
            // 面板按 `-jar <入口 jar>` 启动，承载不了这种形态。不点名具体版本：
            // 已知 1.20.1 如此，更高版本是否一律恢复没有实测支撑
            throw new AppError(
              ErrorCodes.VALIDATION_ERROR,
              `${mcVersion} 的 Forge 安装器没有产出可启动的入口 jar；` +
                '该版本的安装器产物形态面板暂不支持，请改用较新的游戏版本重试',
            );
          }
          fs.unlinkSync(jarPath);
        }

        // 写盘与入库之前再判一次：Forge 安装阶段被取消时不该留下 instance.json/DB 行
        task.throwIfCancelled();

        // 端口在写盘前就定下来：properties 与 DB 必须同源，否则实例跑在 A 端口、
        // 面板显示 B 端口，用户照着面板给的地址发出去没人连得上
        const existingInstances = InstanceModel.getAll();
        const configuredPorts = new Set();
        for (const instance of serverManager.instances?.values() ?? []) {
          // 停机期间也能修改配置；缓存和磁盘分别保留运行期值与下次启动值。
          for (const props of [instance.properties, instance._loadProperties?.()]) {
            for (const key of ['server-port', 'rcon.port']) {
              const port = Number(props?.[key]);
              if (Number.isInteger(port) && port > 0) configuredPorts.add(port);
            }
          }
        }
        let gamePort = allocateGamePort(existingInstances, instanceId);
        while (gamePort !== null) {
          const rconPort = rconPortFor(gamePort);
          if (
            !configuredPorts.has(gamePort) &&
            !configuredPorts.has(rconPort) &&
            (await probeBindable(gamePort)) &&
            (await probeBindable(rconPort))
          )
            break;
          task.throwIfCancelled();
          existingInstances.push({ id: 'occupied', port: gamePort });
          gamePort = allocateGamePort(existingInstances, instanceId);
        }
        task.throwIfCancelled();
        if (gamePort === null) {
          throw new AppError(
            ErrorCodes.DEPLOY_PORTS_EXHAUSTED,
            `可用端口已用尽（${GAME_PORT_START}-${GAME_PORT_START + GAME_PORT_COUNT - 1}），请先卸载不用的实例`,
          );
        }
        instanceConfig = {
          id: instanceId,
          name: deployMeta.instanceName,
          type: deployMeta.type,
          jarFile,
          maxMemory: ramSize,
          minMemory: formatMemoryMb(
            Math.max(Math.floor(maxMemoryMb / 2), Math.min(1024, maxMemoryMb)),
          ),
          mcVersion,
          loaderVersion: loaderVersion || undefined,
          javaVersion,
          javaPath,
          port: gamePort,
        };

        fs.writeFileSync(
          path.join(instancePath, 'eula.txt'),
          eulaAgreed ? 'eula=true\n' : 'eula=false\n',
        );
        fs.writeFileSync(
          path.join(instancePath, 'server.properties'),
          generateServerProperties(instanceId, mcVersion, gamePort),
        );

        // 首启用于生成世界与校验 jar，而 MC 首启强制要求 eula=true；
        // 未同意时跳过，待用户在实例上确认 EULA 后首次启动自然完成，避免写入未获同意的 eula=true
        if (eulaAgreed) {
          trackDeployProgress(serverManager, deployMeta, {
            stage: 'first_launch',
            percent: 0,
            transferred: 0,
            total: 0,
          });
          const warning = await runFirstLaunch(instancePath, javaPath, jarFile, ramSize, {
            signal: task.signal,
          });
          if (warning) deployWarnings.push(warning);
        }

        task.throwIfCancelled();
        // 恢复记录只能在首启阶段结束后发布，避免面板重启时加载在途部署。
        atomicWriteFile(
          path.join(instancePath, 'instance.json'),
          JSON.stringify(instanceConfig, null, 2),
        );
        try {
          InstanceModel.create({ ...instanceConfig, serverPath: instancePath });
          instanceCreatedInDb = true;
          logger.info(`Instance ${instanceId} written to DB`);
        } catch (dbErr) {
          if (dbErr.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
            throw new AppError(ErrorCodes.INSTANCE_ID_CONFLICT);
          }
          logger.warn('Failed to write instance to DB:', dbErr.message);
          deployWarnings.push(`实例未能写入数据库（${dbErr.message}）：部分管理功能可能受限`);
        }
        launched = serverManager.createInstance({ ...instanceConfig, serverPath: instancePath });
      } catch (e) {
        // 取消与执行失败共用同一清理（磁盘目录 + 注册表 + DB 行），只在终态事件与
        // HTTP 回声上分叉——用户取消不是故障，报 error 会让通知中心与审计页失真
        const cancelled = e?.cancelled === true;
        // 收尾失败（Windows 上目录被进程占用——如孤儿 JVM 仍在写文件——或权限不足时
        // rmSync 抛 EPERM/EBUSY；DB 行删除同理）必须兜住：异常从 catch 逃逸会变成
        // async rejection，Express 4 不捕获 → 请求挂起 + unhandledRejection 崩溃。
        // 但也不能吞掉：取消的终态会向用户声称「已清理」，收尾没做成时必须据实回报
        const cleanupProblems = [];
        if (e?.unconfirmedProcess) {
          cleanupProblems.push(
            `未确认进程退出（${e.unconfirmedProcess}），已保留实例目录；请检查进程后再清理`,
          );
        } else if (directoryCreated) {
          try {
            fs.rmSync(instancePath, { recursive: true, force: true });
          } catch (cleanupErr) {
            cleanupProblems.push(`实例目录未能删除（${cleanupErr.message}）`);
            logger.warn('Failed to clean up instance dir after failed deploy:', cleanupErr.message);
            // 目录删不掉时至少移除恢复入口：否则下次启动会把残留的 instance.json
            // 当成有效实例迁移回来，失败部署会变成幽灵实例。
            try {
              fs.unlinkSync(path.join(instancePath, 'instance.json'));
            } catch (unlinkErr) {
              if (unlinkErr.code !== 'ENOENT') {
                cleanupProblems.push(`实例配置未能移除（${unlinkErr.message}）`);
                logger.warn(
                  'Failed to remove instance.json after failed deploy:',
                  unlinkErr.message,
                );
              }
            }
          }
        }
        // 只回滚本次部署写入的记录；主键冲突时已有记录不属于本次部署。
        if (instanceCreatedInDb) {
          try {
            InstanceModel.delete(instanceId);
          } catch (delErr) {
            cleanupProblems.push(`实例记录未能移除（${delErr.message}）`);
            logger.warn(
              `Failed to remove DB row after ${cancelled ? 'cancelled' : 'failed'} deploy:`,
              delErr.message,
            );
          }
        }
        const cleanupText = cleanupProblems.length ? cleanupProblems.join('；') : null;
        if (task) serverManager.activeDeploys?.delete(instanceId);
        if (cancelled) {
          trackDeployProgress(serverManager, deployMeta, {
            stage: 'cancelled',
            percent: 0,
            transferred: 0,
            total: 0,
            ...(cleanupText ? { error: cleanupText } : {}),
          });
          logger.info(`Instance ${instanceId} deployment cancelled by user`);
          // 收尾明细同时放进响应 details：WS 断线时前端只能靠这次回声，缺了它会
          // 把「收尾未完成」显示成「已清理」（文案谎报既成事实）
          return res
            .status(ErrorCodes.TASK_CANCELLED.status)
            .json(
              error(
                ErrorCodes.TASK_CANCELLED,
                undefined,
                cleanupText ? { cleanup: cleanupText } : null,
              ),
            );
        }
        const errorText = cleanupText ? `${e.message}；清理异常：${cleanupText}` : e.message;
        trackDeployProgress(serverManager, deployMeta, {
          stage: 'error',
          percent: 0,
          transferred: 0,
          total: 0,
          error: errorText,
        });
        logger.error(`Failed to deploy ${type} ${mcVersion}:`, e.message);
        if (e instanceof AppError && e.status === 409) {
          if (cleanupText) e.details = { ...(e.details || {}), cleanup: cleanupText };
          throw e;
        }
        return res
          .status(502)
          .json(
            error(
              ErrorCodes.SERVER_ERROR,
              `Deployment failed: ${e.message}`,
              cleanupText ? { cleanup: cleanupText } : null,
            ),
          );
      } finally {
        task?.finish();
      }

      // 注册后由实例管理器持有目录和运行对象，启动失败不回滚已部署的实例。
      let autoStarted = false;
      if (eulaAgreed) {
        trackDeployProgress(serverManager, deployMeta, {
          stage: 'starting',
          percent: 0,
          transferred: 0,
          total: 0,
        });
        try {
          launched.start();
          await once(launched.process, 'spawn');
          autoStarted = true;
          logger.info(`Instance ${instanceId} start requested after deploy`);
        } catch (e) {
          logger.warn(`Auto-start after deploy failed: ${e.message}`);
          deployWarnings.push(`服务器未能自动启动（${e.message}）：请到实例页手动启动`);
        }
        if (autoStarted && instanceCreatedInDb) {
          try {
            InstanceModel.update(instanceId, { status: 'running' });
          } catch (e) {
            logger.warn(`Failed to persist running status for ${instanceId}:`, e.message);
            deployWarnings.push('进程已启动，但运行状态未能写入数据库');
          }
        }
      }

      // 终态只广播，不参与重连补发。
      serverManager.activeDeploys?.delete(instanceId);
      trackDeployProgress(serverManager, deployMeta, {
        stage: 'complete',
        percent: 1.0,
        transferred: 0,
        total: 0,
      });
      logger.info(`Instance ${instanceId} deployed successfully`);
      res.json(
        validatedSuccess(
          deployResultSchema,
          {
            id: instanceId,
            name: instanceConfig.name,
            type: instanceConfig.type,
            mcVersion,
            javaVersion: instanceConfig.javaVersion,
            path: instancePath,
            maxMemory: instanceConfig.maxMemory,
            warnings: deployWarnings,
            started: autoStarted,
          },
          'Instance deployed successfully',
        ),
      );
    }),
  );

  /**
   * 取消在途部署（用户中断）：中断下载/Forge 安装/首启，并清理未完成的实例目录。
   * 归属校验用 body 的 instanceId：部署实例在完成前未入库，注册表是唯一可信来源，
   * 且必须**按 id 精确匹配**——若改成「取消当前在途的那一个」，一个滞后一个部署
   * 周期的取消请求会误杀随后发起的新部署。
   * 响应只表示「已受理中断」：实际收尾（清理磁盘、发 cancelled 终态事件）由部署
   * 自身的失败路径继续完成，客户端据终态事件判定结果。
   */
  router.post('/instances/deploy/cancel', validateBody(deployCancelRequestSchema), (req, res) => {
    const { instanceId } = req.body;
    if (!cancelTask(TASK_KINDS.DEPLOY, instanceId)) {
      return res
        .status(ErrorCodes.DEPLOY_NOT_IN_FLIGHT.status)
        .json(
          error(
            ErrorCodes.DEPLOY_NOT_IN_FLIGHT,
            `No deployment in progress for instance ${instanceId}`,
          ),
        );
    }
    logger.info(`Deployment ${instanceId} cancellation requested`);
    return res.json(validatedSuccess(deployCancelResponseSchema, { instanceId, cancelled: true }));
  });

  return router;
}
