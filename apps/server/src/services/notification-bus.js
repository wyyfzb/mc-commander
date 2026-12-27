import { NotificationModel } from '../db/notification.model.js';
import { GAME_SOURCES, alertFacts, buildFact, factsFromEvent } from './notification-catalog.js';
import { logger } from '../utils/logger.js';

/**
 * 通知总线 —— 把归一化事件落成收件箱事实，并发出「有变化」信号。
 *
 * 只管记录与提醒：不推进 WS 实例游标、不写审计、不改 Webhook 派发。写入是同步的
 * （better-sqlite3），所以信号必须在提交之后发；同一 tick 内多次写入合并为一次。
 *
 * 告警状态机按实例/主机分别维护：同一档位只在跃迁时出一条事实，恢复也出事实但
 * 不点铃铛。进程重启后状态清空，下一次采样重新建立基线（与「此刻是否告警」一致）。
 */

/** 需要翻译成事实的事件；高频进度事件（*Progress）不在列 */
const EVENT_NAMES = [
  ...Object.keys(GAME_SOURCES),
  'instance:status',
  'instance:worldUpgrade',
  'instance:performanceUpdate',
  'instance:taskFailed',
  'instance:webhookDeliveryFailed',
  'instance:backupStart',
  'instance:backupComplete',
  'instance:backupFailed',
  'instance:backupSkipped',
  'instance:backupCancelled',
  'instance:restoreStart',
  'instance:restoreComplete',
  'instance:restoreFailed',
  'instance:restoreCancelled',
  'instance:upgradeProgress',
  'deployProgress',
];

/** 运维事件去重窗口：同一次保存或状态变化可能经多个来源上报。 */
export const DEDUPE_WINDOW_MS = 5_000;

/** 收件箱保留期（天） */
export const RETENTION_DAYS = 30;

/**
 * 偏好策略：只改「是否点铃铛」，不改记录与 anomaly 口径。
 * 顺序有意义——只记录 > 实例范围 > 游戏订阅 > 仅故障。
 */
export function applyPreferencePolicy(row, prefs) {
  const p = prefs?.notificationPreferences;
  if (!p) return row;
  if (p.level === 'record-only') return { ...row, remind: false };
  if (p.scope && row.instanceId && row.instanceId !== p.scope) {
    return { ...row, remind: false };
  }
  if (row.game && p.gameEvents?.includes(row.type)) {
    return { ...row, remind: true };
  }
  if (p.level === 'faults-only' && row.severity !== 'critical') {
    return { ...row, remind: false };
  }
  return row;
}

export function setupNotificationBus({ serverManager, onChanged = () => {}, getPreferences }) {
  const instanceAlerts = new Map();
  let hostAlerts = new Set();
  let changedScheduled = false;
  /** 合并窗口内是否出现过新事实；只有读状态变化时置 'read' */
  let pendingReason = null;
  const recent = new Map();

  function scheduleChanged(reason) {
    pendingReason = reason === 'read' ? 'read' : (pendingReason ?? 'new');
    if (changedScheduled) return;
    changedScheduled = true;
    setImmediate(() => {
      changedScheduled = false;
      const at = pendingReason;
      pendingReason = null;
      try {
        onChanged(at);
      } catch (err) {
        logger.warn('[NotificationBus] 失效信号发送失败:', err.message);
      }
    });
  }

  function isDuplicate(fact) {
    // 游戏动作按来源识别：同文聊天、短时重连和连续死亡都是独立事实。
    if (fact.game) return false;
    const now = Date.now();
    for (const [key, ts] of recent) {
      if (now - ts > DEDUPE_WINDOW_MS) recent.delete(key);
    }
    const key = `${fact.instanceId ?? 'host'}|${fact.type}|${fact.title}`;
    if (recent.has(key)) return true;
    recent.set(key, now);
    return false;
  }

  /**
   * 范围偏好引用已被删除的服务器时按「所有服务器」处理：删服务器不会改偏好台账，
   * 不归一化会让存续服务器的提醒被一个不存在的 id 永久抑制。
   */
  function resolvePreferenceScope(prefs) {
    const p = prefs?.notificationPreferences;
    if (!p?.scope) return prefs;
    if (serverManager.getInstance?.(p.scope)) return prefs;
    return { ...prefs, notificationPreferences: { ...p, scope: null } };
  }

  /** 入队一批事实：逐条落库；返回实际写入条数（去重与未知类型不计） */
  function ingest(facts, { actor = 'system', occurredAt = new Date() } = {}) {
    let written = 0;
    let prefs = {};
    try {
      // 每次写入读一次：偏好改动立刻作用于后续事实，无需重启或重建总线
      prefs = resolvePreferenceScope(getPreferences?.() ?? {});
    } catch (err) {
      logger.warn('[NotificationBus] 读取通知偏好失败，按默认策略处理:', err.message);
    }
    for (const fact of facts) {
      try {
        if (isDuplicate(fact)) continue;
        const row = applyPreferencePolicy(buildFact(fact, { actor, occurredAt }), prefs);
        NotificationModel.create(row);
        written += 1;
      } catch (err) {
        // 收件箱失败不能吞掉业务终态：记录并继续，调用方无需回滚已完成的操作
        logger.warn('[NotificationBus] 写入通知失败:', err.message);
      }
    }
    if (written > 0) scheduleChanged();
    return written;
  }

  function instanceNameOf(instanceId) {
    return serverManager.getInstance?.(instanceId)?.name ?? null;
  }

  function handle(eventName, data) {
    if (!data) return 0;
    const instanceId = data.instanceId ?? null;
    const ctx = { instanceId, instanceName: instanceNameOf(instanceId) };

    if (eventName === 'instance:performanceUpdate') {
      const active = instanceAlerts.get(instanceId) ?? new Set();
      // 阈值默认值与前端 TPS 分级同源（<15 告警）；载荷不带阈值，避免两份数字漂移
      const { facts, activeAlerts } = alertFacts({ tps: data.tps, cpu: data.cpu }, {}, active, ctx);
      instanceAlerts.set(instanceId, activeAlerts);
      return ingest(facts);
    }

    // 告警基线绑定 Minecraft 进程生命周期：新进程从空基线起判，
    // 否则上一轮的低 TPS 会让重启后同样低的读数被当成「仍在告警」而不入库
    if (eventName === 'instance:status' && (data.event === 'started' || data.event === 'stopped')) {
      instanceAlerts.delete(instanceId);
    }

    const facts = factsFromEvent(eventName, data, ctx);
    for (const fact of facts) {
      const game = fact.game;
      if (!game?.name) continue;
      const instance = serverManager.getInstance?.(instanceId);
      const player = instance?.players?.get(game.name);
      const uuid = player?.uuid ?? instance?._getPlayerUuid?.(game.name);
      if (typeof uuid === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid)) {
        game.uuid = uuid;
        if (player) player.uuid = uuid;
      }
    }
    return ingest(facts);
  }

  for (const eventName of EVENT_NAMES) {
    serverManager.on(eventName, (data) => handle(eventName, data));
  }

  /** 主机读数（整机内存/磁盘）：由常驻采样调用，不依赖是否有浏览器连接 */
  function observeHostStats(stats) {
    if (!stats) return 0;
    const diskPercent = stats.diskUsage?.primary?.percent;
    const thresholds = {
      memoryWarning: stats.memoryAlert?.warningPercent,
      diskWarning: stats.diskAlert?.warningPercent,
      diskError: stats.diskAlert?.errorPercent,
    };
    const { facts, activeAlerts } = alertFacts(
      { memoryPercent: stats.memoryPercent, diskPercent },
      thresholds,
      hostAlerts,
    );
    hostAlerts = activeAlerts;
    return ingest(facts);
  }

  function prune() {
    try {
      const removed = NotificationModel.prune(RETENTION_DAYS);
      if (removed > 0) logger.info(`[NotificationBus] 清理 ${removed} 条超龄通知`);
      return removed;
    } catch (err) {
      logger.warn('[NotificationBus] 清理失败:', err.message);
      return 0;
    }
  }

  return { ingest, observeHostStats, prune, handle };
}

export default { setupNotificationBus };
