import express from 'express';
import fs from 'fs';
import path from 'path';
import { isBanExpired, parseBanExpires } from '../utils/ban-expires.js';
import { error, ErrorCodes } from '../utils/response.js';
import { BanModel } from '../db/index.js';
import {
  playerNameRejectionReason,
  playerReadings,
  playerSessionId,
  playerSnapshot,
  readShadowProfile,
} from '../utils/player-utils.js';
import { recordAudit, AuditActions } from '../utils/audit.js';
import {
  banRecordListSchema,
  banRequestBodySchema,
  banResponseBodySchema,
  nullDataSchema,
  playerDetailsResponseSchema,
  playerListSchema,
} from '@mc-commander/schemas';
import { validateBody, validatedSuccess } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';

// 玩家名判据见 utils/player-utils.js 的 isSafePlayerName：**安全性质**，不是正版名合法性
// （旧的正版名正则会把 Floodgate 前缀名/中文名等**服务端本可寻址**的名字一并挡掉）

// ban-ip 目标必须是合法 IPv4 地址
const IP_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/;

/**
 * 解析时长字符串为毫秒（自实现临时封禁用）。
 * 支持 s/m/h/d/w/mo 单位（如 '30m'、'1h'、'7d'、'1mo'），返回 null 表示无法解析。
 */
export function parseDuration(duration) {
  if (duration == null) return null;
  const str = String(duration).trim().toLowerCase();
  const match = str.match(/^(\d+)(s|m|h|d|w|mo)$/);
  if (!match) return null;
  const value = parseInt(match[1], 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  const multipliers = {
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
    mo: 2_592_000_000,
  };
  return value * multipliers[match[2]];
}

// 校验玩家名参数中间件
function validatePlayerName(req, res, next) {
  const playerName = req.params.player;
  const reason = playerNameRejectionReason(playerName);
  if (reason) {
    // 带上具体原因：这些名字里有一部分是**服务端命令根本寻址不到**的（含空格/方括号），
    // 只说「非法名字」会让用户以为是自己写错了
    return res
      .status(400)
      .json(error(ErrorCodes.VALIDATION_ERROR, `Invalid player name: ${playerName}（${reason}）`));
  }
  next();
}

// 清理 reason 字符串，防止命令注入（移除换行符等特殊字符）
function sanitizeReason(reason) {
  if (!reason) return '';
  return String(reason)
    .replace(/[\r\n;|&]/g, ' ')
    .trim()
    .substring(0, 200);
}

// RCON 命令守卫：实例未运行返回 400 INSTANCE_NOT_RUNNING（替代 sendCommand 抛裸 Error → 500）
function requireRunning(instance, res) {
  if (instance.startupState === 'starting') {
    res.status(ErrorCodes.INSTANCE_STARTING.status).json(error(ErrorCodes.INSTANCE_STARTING));
    return false;
  }
  if (!instance.isRunning) {
    res.status(400).json(error(ErrorCodes.INSTANCE_NOT_RUNNING));
    return false;
  }
  return true;
}

const respawnResponseSchema = playerDetailsResponseSchema.pick({
  name: true,
  isOnline: true,
  sessionId: true,
  statsVersion: true,
  spawnPoint: true,
  respawnPoint: true,
  respawnKnown: true,
});

export function createPlayerRoutes(serverManager) {
  const router = express.Router();

  // 同一批名单只读一次世界和权限数据；单人详情也按相同规则补全权限。
  function createPlayerView(instance, instanceId) {
    const knownPlayers = instance.getAllKnownPlayers();
    const bypassOps = loadBypassOps(instance.serverPath);
    const playerBans = new Map();
    const ipBans = new Map();
    for (const ban of BanModel.findActiveByInstance(instanceId)) {
      const map = ban.targetType === 'ip' ? ipBans : playerBans;
      map.set(ban.target, ban.expiresAt);
    }
    const bannedIps = new Set();
    const bannedIpsPath = path.join(instance.serverPath, 'banned-ips.json');
    if (fs.existsSync(bannedIpsPath)) {
      try {
        for (const entry of JSON.parse(fs.readFileSync(bannedIpsPath, 'utf-8'))) {
          if (entry.ip) bannedIps.add(entry.ip);
        }
      } catch {}
    }
    const worldSpawn = instance._worldSpawn;
    function entry(name) {
      const known = knownPlayers.get(name);
      const uuid = known?.uuid || '';
      const saved = readShadowProfile({ serverPath: instance.serverPath, playerName: name, uuid });
      const snapshot = playerSnapshot(instance, name, uuid, saved, worldSpawn);
      return {
        ...snapshot,
        lastSeen: snapshot.lastSeen ?? known?.lastSeen ?? null,
        isOp: known?.isOp ?? false,
        bypassesPlayerLimit: bypassOps.has(name),
        isWhitelisted: known?.isWhitelisted ?? false,
        isBanned: known?.isBanned ?? false,
        banExpiresAt: playerBans.get(name) ?? null,
        isIpBanned: Boolean(snapshot.ip && bannedIps.has(snapshot.ip)),
        ipBanExpiresAt: ipBans.get(snapshot.ip) ?? null,
        isFakePlayer: name.startsWith('[Bot]') || name.startsWith('bot_'),
      };
    }
    return { knownPlayers, entry };
  }

  // GET /api/instances/:id/players - 所有玩家列表（在线 + 离线）
  router.get(
    '/instances/:id/players',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const { knownPlayers, entry } = createPlayerView(instance, req.params.id);
      const names = new Set([...instance.players.keys(), ...knownPlayers.keys()]);
      res.json(validatedSuccess(playerListSchema, Array.from(names, entry)));
    }),
  );

  // GET /api/instances/:id/players/bans - 封禁记录（生效中 + 历史）
  // 合并：自实现临时封禁记录（temp_bans，含已解封/到期历史）+
  //      原版永久封禁文件（banned-players.json / banned-ips.json）
  router.get(
    '/instances/:id/players/bans',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const bans = [];

      // 生效中的临时封禁目标：其原版 ban/ban-ip 条目是临时封禁的实现载体，
      // 与 temp_bans 记录重复，跳过以免同一封禁在记录中显示两条。
      const activeTempKeys = new Set(
        BanModel.findActiveByInstance(req.params.id).map((b) => `${b.targetType}:${b.target}`),
      );

      // 先读原版封禁文件：一是 `source`（「谁封的」）要先收进映射——生效中的临时封禁在下面
      // 按 temp_bans 记录展示（原版条目被跳过），但该条目的 source 仍应跟着那条记录走；
      // 二是读一次就够了，两条展示路径共用同一批条目。
      const bannedFiles = [
        {
          path: path.join(instance.serverPath, 'banned-players.json'),
          targetType: 'player',
          key: 'name',
        },
        { path: path.join(instance.serverPath, 'banned-ips.json'), targetType: 'ip', key: 'ip' },
      ];
      const vanillaBans = [];
      const sourceByTarget = new Map();
      for (const file of bannedFiles) {
        if (!fs.existsSync(file.path)) continue;
        try {
          for (const entry of JSON.parse(fs.readFileSync(file.path, 'utf-8'))) {
            const target = entry[file.key] || '';
            // 旧版/手工编辑的封禁文件可能没有 source（或写成非字符串）
            const source = typeof entry.source === 'string' && entry.source ? entry.source : null;
            vanillaBans.push({ targetType: file.targetType, target, source, entry });
            if (source) sourceByTarget.set(`${file.targetType}:${target}`, source);
          }
        } catch {}
      }

      // 1. 自实现临时封禁记录（含历史）
      for (const b of BanModel.findAllByInstance(req.params.id)) {
        bans.push({
          targetType: b.targetType,
          target: b.target,
          reason: b.reason || '',
          isActive: b.isActive,
          isPermanent: false,
          expiresAt: b.expiresAt,
          // 面板自己的临时封禁记录不记结束原因：提前解封与到期都只落 is_active=false
          expired: false,
          createdAt: b.createdAt,
          source: sourceByTarget.get(`${b.targetType}:${b.target}`) ?? null,
        });
      }

      // 2. 原版永久封禁条目（当前生效）
      for (const { targetType, target, source, entry } of vanillaBans) {
        if (activeTempKeys.has(`${targetType}:${target}`)) continue;
        // 官条目也带 expires：临时封禁在此显示到期时间，过期的归入历史
        const { isPermanent, expiresAt } = parseBanExpires(entry.expires);
        const expired = isBanExpired(entry.expires);
        bans.push({
          targetType,
          target,
          reason: entry.reason || '',
          isActive: !expired,
          isPermanent,
          expiresAt,
          expired,
          createdAt: entry.created || null,
          source,
        });
      }

      // 生效中在前：临时到期时间升序 → 永久；历史按创建时间倒序
      bans.sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        if (a.isActive) {
          if (a.isPermanent !== b.isPermanent) return a.isPermanent ? 1 : -1;
          return (a.expiresAt || 0) - (b.expiresAt || 0);
        }
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });

      res.json(validatedSuccess(banRecordListSchema, bans));
    }),
  );

  router.get(
    '/instances/:id/players/:player/details',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }

      const name = req.params.player;
      const player = instance.players.get(name);
      const stale = () =>
        instance.players.get(name) !== player ||
        serverManager.getInstance(req.params.id) !== instance;
      const conflict = () => res.status(409).json(error(ErrorCodes.PLAYER_SESSION_CHANGED));
      if (req.query.fields === 'respawn') {
        const result = await instance.getPlayerRespawn(name);
        if (!result || stale()) return conflict();
        return res.json(
          validatedSuccess(respawnResponseSchema, {
            name,
            isOnline: Boolean(player),
            sessionId: player ? playerSessionId(player) : null,
            statsVersion: player?.statsVersion ?? 0,
            spawnPoint: instance._worldSpawn ?? null,
            ...result,
          }),
        );
      }

      const base = createPlayerView(instance, req.params.id).entry(name);
      let details;
      try {
        details = await instance.getPlayerDetails(name, base.uuid, base);
      } catch (e) {
        if (stale()) return conflict();
        logger.error(`读取玩家 ${name} 详情失败：`, e);
        details = { inventoryIssue: 'failed' };
      }
      if (stale() || !details) return conflict();
      const response = { ...base, ...details };
      if (player && (player.statsVersion ?? 0) > response.statsVersion) {
        Object.assign(response, playerReadings(player._cachedDetails), {
          statsVersion: player.statsVersion,
        });
      }
      res.json(validatedSuccess(playerDetailsResponseSchema, response));
    }),
  );

  /**
   * ops.json 里显式打开 `bypassesPlayerLimit` 的玩家名集合（满员时免排队）。
   * 官方 `/op` 固定给权限级 4、**不**设这个开关，它只能来自 ops.json 编辑或被显式传参的
   * MSMP `minecraft:operators/add`，因此面板只读呈现该状态，不提供开关。
   */
  const loadBypassOps = (serverPath) => {
    const names = new Set();
    const opsPath = path.join(serverPath, 'ops.json');
    if (!fs.existsSync(opsPath)) return names;
    try {
      for (const entry of JSON.parse(fs.readFileSync(opsPath, 'utf-8'))) {
        if (entry.name && entry.bypassesPlayerLimit === true) names.add(entry.name);
      }
    } catch {}
    return names;
  };

  // POST /api/instances/:id/players/:player/op
  router.post(
    '/instances/:id/players/:player/op',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      await instance.opPlayer(req.params.player);
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_OP,
        targetType: 'player',
        targetId: req.params.player,
      });
      res.json(validatedSuccess(nullDataSchema, null, `Opped ${req.params.player}`));
    }),
  );

  // DELETE /api/instances/:id/players/:player/op
  router.delete(
    '/instances/:id/players/:player/op',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      await instance.deopPlayer(req.params.player);
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_DEOP,
        targetType: 'player',
        targetId: req.params.player,
      });
      res.json(validatedSuccess(nullDataSchema, null, `Deopped ${req.params.player}`));
    }),
  );

  // POST /api/instances/:id/players/:player/kick
  router.post(
    '/instances/:id/players/:player/kick',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      // express 5：无 JSON body 的请求 req.body 为 undefined（v4 是 {}）
      const reason = sanitizeReason(req.body?.reason) || 'Kicked by operator';
      await instance.kickPlayer(req.params.player, reason);
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_KICK,
        targetType: 'player',
        targetId: req.params.player,
        detail: { reason },
      });
      res.json(validatedSuccess(nullDataSchema, null, `Kicked ${req.params.player}`));
    }),
  );

  // POST /api/instances/:id/players/:player/ban
  // schema 校验请求结构，后续业务逻辑（IP 正则、时长解析、原子写入）不变
  router.post(
    '/instances/:id/players/:player/ban',
    validatePlayerName,
    validateBody(banRequestBodySchema),
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      const reason = sanitizeReason(req.body.reason) || 'Banned by operator';
      const duration = req.body.duration;
      const ip = typeof req.body.ip === 'string' ? req.body.ip.trim() : null;

      if (ip) {
        if (!IP_REGEX.test(ip)) {
          return res.status(400).json(error(ErrorCodes.VALIDATION_ERROR, 'Invalid IP address'));
        }
      }

      let expiresAt = null;
      const expiresMs = parseDuration(duration);
      let tempBan = null;
      if (expiresMs) {
        expiresAt = Date.now() + expiresMs;
        // 先写记录：写入失败（同步抛错）时命令尚未执行，
        // 不会出现「原版封禁已生效但记录缺失」的中间态
        tempBan = BanModel.create({
          instanceId: req.params.id,
          targetType: ip ? 'ip' : 'player',
          target: ip || req.params.player,
          reason,
          expiresAt,
        });
      }

      try {
        // 带时长交给方法面：结构化通道把 expires 写进官方条目（时长由官方数据承载），
        // 回退到命令通道时官方条目是永久的，时长仍由 temp_bans 记录承载——两条路都对得上
        const banOptions = expiresAt ? { expiresAt } : {};
        if (ip) {
          await instance.banIp(ip, reason, banOptions);
        } else {
          await instance.banPlayer(req.params.player, reason, banOptions);
        }
      } catch (err) {
        // 命令执行失败：回滚已写入的临时记录，保持「记录 ⇔ 封禁」一致，
        // 避免残留「已封禁」记录误导前端展示/到期轮询
        if (tempBan && tempBan.id != null) {
          try {
            BanModel.deactivate(tempBan.id);
          } catch (rollbackErr) {
            logger.error(`Failed to rollback temp ban record ${tempBan.id}:`, rollbackErr);
          }
        }
        throw err;
      }

      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_BAN,
        targetType: ip ? 'ip' : 'player',
        targetId: ip || req.params.player,
        detail: { reason, duration: duration || null },
      });
      res.json(
        validatedSuccess(banResponseBodySchema, { expiresAt }, `Banned ${req.params.player}`),
      );
    }),
  );

  // POST /api/instances/:id/players/:player/pardon
  // 手动解封：先清理 temp_bans 记录、再执行原版 pardon（与 ban 接口
  // 「先写记录、命令失败回滚」对称），维持「记录存在 ⇔ 原版封禁生效」不变量：
  //   - 记录清理失败（SQLITE_BUSY/磁盘满，同步抛错）→ 命令不执行，无中间态
  //     （避免「原版已解封但记录残留」导致前端误判解封失败 + 到期重复 pardon）；
  //   - 命令执行失败 → 用 create 恢复已清理的记录作补偿，避免「原版未解封但
  //     记录缺失」→ 到期轮询失去记录 → 临时封禁退化为永久封禁。
  router.post(
    '/instances/:id/players/:player/pardon',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      // 备份该玩家的生效记录，供命令失败时补偿恢复
      const tempBans = BanModel.findActiveByInstance(req.params.id).filter(
        (b) => b.targetType === 'player' && b.target === req.params.player,
      );
      // 先清理记录：清理失败（同步抛错）时命令尚未执行，无中间态
      BanModel.deactivateByPlayer(req.params.id, req.params.player);
      try {
        await instance.pardonPlayer(req.params.player);
      } catch (err) {
        // 命令执行失败：恢复已清理的记录，保持「记录 ⇔ 封禁」一致
        for (const b of tempBans) {
          try {
            BanModel.create({
              instanceId: b.instanceId,
              targetType: b.targetType,
              target: b.target,
              reason: b.reason,
              expiresAt: b.expiresAt,
            });
          } catch (restoreErr) {
            logger.error(`Failed to restore temp ban record for ${b.target}:`, restoreErr);
          }
        }
        throw err;
      }
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_PARDON,
        targetType: 'player',
        targetId: req.params.player,
      });
      res.json(validatedSuccess(nullDataSchema, null, `Pardoned ${req.params.player}`));
    }),
  );

  // POST /api/instances/:id/players/bans/pardon - 通用手动解封（玩家或 IP）
  // body: { targetType: 'player'|'ip', target: 'xxx' }
  // 按 targetType 执行原版 pardon/pardon-ip，并同步清理 temp_bans 对应记录。
  // 修复：手动解封 IP 时若仅执行 pardon-ip 而不清记录，temp_bans 会残留生效 IP
  // 记录，导致前端玩家列表/封禁记录错误显示（ipBanExpiresAt）。
  // 顺序与 ban 接口对称：先清理记录（失败则命令不执行，无中间态），命令失败时
  // 用 create 恢复记录作补偿，维持「记录存在 ⇔ 原版封禁生效」不变量。
  router.post(
    '/instances/:id/players/bans/:target/pardon',
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      const targetType = req.body?.targetType;
      const target = req.params.target;
      if (targetType !== 'player' && targetType !== 'ip') {
        return res
          .status(400)
          .json(error(ErrorCodes.VALIDATION_ERROR, 'targetType 仅支持 player/ip'));
      }
      if (!target) {
        return res.status(400).json(error(ErrorCodes.VALIDATION_ERROR, 'target 必填'));
      }
      if (targetType === 'ip' && !IP_REGEX.test(target)) {
        return res.status(400).json(error(ErrorCodes.VALIDATION_ERROR, 'Invalid IP address'));
      }

      // 备份该目标的生效记录，供命令失败时补偿恢复
      const tempBans = BanModel.findActiveByInstance(req.params.id).filter(
        (b) => b.targetType === targetType && b.target === target,
      );
      // 先清理记录：清理失败（同步抛错）时命令尚未执行，无中间态
      if (targetType === 'ip') {
        BanModel.deactivateByIp(req.params.id, target);
      } else {
        BanModel.deactivateByPlayer(req.params.id, target);
      }
      try {
        if (targetType === 'ip') {
          await instance.pardonIp(target);
        } else {
          await instance.pardonPlayer(target);
        }
      } catch (err) {
        // 命令执行失败：恢复已清理的记录，保持「记录 ⇔ 封禁」一致
        for (const b of tempBans) {
          try {
            BanModel.create({
              instanceId: b.instanceId,
              targetType: b.targetType,
              target: b.target,
              reason: b.reason,
              expiresAt: b.expiresAt,
            });
          } catch (restoreErr) {
            logger.error(`Failed to restore temp ban record for ${b.target}:`, restoreErr);
          }
        }
        throw err;
      }
      // 审计复用 PLAYER_PARDON（与玩家名 pardon 端点同一「解封」语义）：操作过滤下拉由该
      // 枚举覆盖全部解封操作，拆新枚举会让同一动作出现两个标签；targetType 对齐 PLAYER_BAN
      // 的 ip/player 双型；detail.entry 标注来自封禁记录端点，与玩家卡解封行可区分。
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_PARDON,
        targetType,
        targetId: target,
        detail: { entry: 'ban-record' },
      });
      res.json(validatedSuccess(nullDataSchema, null, `Pardoned ${targetType}: ${target}`));
    }),
  );

  // POST /api/instances/:id/players/:player/whitelist/add
  router.post(
    '/instances/:id/players/:player/whitelist/add',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      await instance.whitelistAdd(req.params.player);
      // detail.op 与 remove 端点成对标注：add/remove 共用 PLAYER_WHITELIST，靠 detail 区分方向
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_WHITELIST,
        targetType: 'player',
        targetId: req.params.player,
        detail: { op: 'add' },
      });
      res.json(validatedSuccess(nullDataSchema, null, `Added ${req.params.player} to whitelist`));
    }),
  );

  // DELETE /api/instances/:id/players/:player/whitelist
  router.delete(
    '/instances/:id/players/:player/whitelist',
    validatePlayerName,
    asyncHandler(async (req, res) => {
      const instance = serverManager.getInstance(req.params.id);
      if (!instance) {
        return res.status(404).json(error(ErrorCodes.INSTANCE_NOT_FOUND));
      }
      if (!requireRunning(instance, res)) return;
      await instance.whitelistRemove(req.params.player);
      // 审计复用 PLAYER_WHITELIST：前端映射「白名单操作」本就方向中性（add/remove 共用），
      // 拆新枚举会让过滤下拉出现两个半语义项；detail.op 区分加入/移除，与 add 端点成对标注。
      recordAudit({
        instanceId: req.params.id,
        action: AuditActions.PLAYER_WHITELIST,
        targetType: 'player',
        targetId: req.params.player,
        detail: { op: 'remove' },
      });
      res.json(
        validatedSuccess(nullDataSchema, null, `Removed ${req.params.player} from whitelist`),
      );
    }),
  );

  return router;
}
