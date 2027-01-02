import { toIsoUtc } from '../utils/db-time.js';
import { dimensionName } from './mc-server/game-events.js';
import {
  NOTIFICATION_TYPES as CONTRACT_TYPES,
  GAME_EVENTS,
  gameEventSchema,
} from '@mc-commander/schemas';

/**
 * 通知目录 —— 事件类型与其「事实」构造规则的唯一声明源。
 *
 * 目录只负责把**已归一化**的 serverManager 事件翻译成通知事实；不订阅原始
 * `msmpNotification`（与 stdout/名单对账重复），也不承担审计写入（审计由业务路由
 * 显式 recordAudit）。
 *
 * `remind` 是默认提醒策略：`always` 每次都点铃铛；`alert-transition` 只在新告警出现
 * 时提醒、恢复记录不提醒；`never` 只留存记录。偏好（P3）在此基础上再做覆盖。
 */

/** 玩家动态：高频低价值，只记录不提醒，读时按时窗折叠 */
const PLAYER = 'player';
/** 服务器健康：故障与新告警跃迁点铃铛 */
const HEALTH = 'health';
/** 运维结果：失败提醒，成功只记录（操作处已有回执） */
const OPS = 'ops';

export const NOTIFICATION_CATEGORIES = /** @type {const} */ ([PLAYER, HEALTH, OPS]);

export const GAME_SOURCES = {
  'instance:playerJoin': 'join',
  'instance:playerLeave': 'leave',
  'instance:playerDeath': 'death',
  'instance:playerRespawn': 'revive',
  'instance:achievement': 'achievement',
  'instance:playerChat': 'chat',
  'instance:playerSleep': 'sleep',
  'instance:dimensionChange': 'dimension',
  'instance:nameListChanged': 'nameList',
  'instance:gameruleChanged': 'gamerule',
  'instance:weatherUpdate': 'weatherChange',
};

/**
 * 类型声明：severity 用 critical/warning/info；group 是折叠键后缀（主机级告警用 host）。
 * title 接收事件 data 与上下文（实例名），返回一行可读标题。
 */
export const FACT_DEFS = {
  ...Object.fromEntries(
    Object.entries(GAME_SOURCES).map(([event, type]) => [
      type,
      {
        category: PLAYER,
        severity: 'info',
        remind: 'never',
        group: type === 'chat' ? 'chat' : type === 'weatherChange' ? 'weather' : 'player',
        producer: `serverManager:${event}`,
        title: gameTitle,
      },
    ]),
  ),
  serverStart: {
    category: HEALTH,
    severity: 'info',
    remind: 'never',
    group: 'lifecycle',
    producer: 'serverManager:instance:status',
  },
  serverStop: {
    category: HEALTH,
    severity: 'warning',
    remind: 'never',
    group: 'lifecycle',
    producer: 'serverManager:instance:status',
  },
  serverCrash: {
    category: HEALTH,
    severity: 'critical',
    remind: 'always',
    group: 'crash',
    producer: 'serverManager:instance:status',
  },
  circuitBreaker: {
    category: HEALTH,
    severity: 'critical',
    remind: 'always',
    group: 'crash',
    producer: 'serverManager:instance:status',
  },
  save: {
    category: HEALTH,
    severity: 'info',
    remind: 'never',
    group: 'save',
    producer: 'serverManager:instance:status',
  },
  lowTps: {
    category: HEALTH,
    severity: 'warning',
    remind: 'alert-transition',
    group: 'tps',
    producer: 'serverManager:instance:performanceUpdate',
  },
  highCpu: {
    category: HEALTH,
    severity: 'warning',
    remind: 'alert-transition',
    group: 'cpu',
    producer: 'serverManager:instance:performanceUpdate',
  },
  highMemory: {
    category: HEALTH,
    severity: 'warning',
    remind: 'alert-transition',
    group: 'host:memory',
    producer: 'websocket:systemStatsUpdate',
  },
  highDisk: {
    category: HEALTH,
    severity: 'warning',
    remind: 'alert-transition',
    group: 'host:disk',
    producer: 'websocket:systemStatsUpdate',
  },
  criticalDisk: {
    category: HEALTH,
    severity: 'critical',
    remind: 'always',
    group: 'host:disk',
    producer: 'websocket:systemStatsUpdate',
  },
  backupStart: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'backup',
    producer: 'serverManager:instance:backupStart',
    title: () => '备份开始',
  },
  backupComplete: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'backup',
    producer: 'serverManager:instance:backupComplete',
    title: () => '备份完成',
  },
  backupFailed: {
    category: OPS,
    severity: 'critical',
    remind: 'always',
    group: 'backup',
    producer: 'serverManager:instance:backupFailed',
    title: () => '备份失败',
  },
  backupSkipped: {
    category: OPS,
    severity: 'warning',
    remind: 'never',
    group: 'backup',
    producer: 'serverManager:instance:backupSkipped',
    title: () => '定时备份已跳过（上一备份仍在进行）',
  },
  backupCancelled: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'backup',
    producer: 'serverManager:instance:backupCancelled',
    title: (d) => String(d.content || '备份已取消'),
  },
  restoreStart: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'restore',
    producer: 'serverManager:instance:restoreStart',
    title: () => '开始恢复备份',
  },
  restoreComplete: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'restore',
    producer: 'serverManager:instance:restoreComplete',
    title: () => '备份已恢复，请启动服务器生效',
  },
  restoreFailed: {
    category: OPS,
    severity: 'critical',
    remind: 'always',
    group: 'restore',
    producer: 'serverManager:instance:restoreFailed',
    title: () => '恢复失败',
  },
  restoreCancelled: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'restore',
    producer: 'serverManager:instance:restoreCancelled',
    title: (d) => String(d.content || '恢复已取消'),
  },
  taskFailed: {
    category: OPS,
    severity: 'critical',
    remind: 'always',
    group: 'task',
    producer: 'serverManager:instance:taskFailed',
    title: (d) => `定时任务「${d.taskName ?? '未命名'}」执行失败${d.error ? `: ${d.error}` : ''}`,
  },
  webhookFailed: {
    category: OPS,
    severity: 'critical',
    remind: 'always',
    group: 'webhook',
    producer: 'serverManager:instance:webhookDeliveryFailed',
    title: (d) => `Webhook「${d.webhookName ?? '未命名 Webhook'}」投递失败（重试耗尽）`,
  },
  deployComplete: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'deploy',
    producer: 'serverManager:deployProgress(stage=complete)',
    title: (d, ctx) => `服务器「${d.instanceName ?? ctx.instanceName ?? '未命名'}」部署完成`,
  },
  deployFailed: {
    category: OPS,
    severity: 'critical',
    remind: 'always',
    group: 'deploy',
    producer: 'serverManager:deployProgress(stage=error)',
    title: (d, ctx) =>
      `服务器「${d.instanceName ?? ctx.instanceName ?? '未命名'}」部署失败：${d.error || '未知错误'}`,
  },
  deployCancelled: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'deploy',
    producer: 'serverManager:deployProgress(stage=cancelled)',
    title: (d, ctx) =>
      `服务器「${d.instanceName ?? ctx.instanceName ?? '未命名'}」部署已取消${d.error ? `：${d.error}` : ''}`,
  },
  upgradeComplete: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'upgrade',
    producer: 'serverManager:instance:upgradeProgress(stage=completed)',
    title: (d, ctx) => `服务器「${d.instanceName ?? ctx.instanceName ?? '未命名'}」升级完成`,
  },
  upgradeFailed: {
    category: OPS,
    severity: 'critical',
    remind: 'always',
    group: 'upgrade',
    producer: 'serverManager:instance:upgradeProgress(stage=failed)',
    title: (d, ctx) =>
      `服务器「${d.instanceName ?? ctx.instanceName ?? '未命名'}」${d.detail || '升级失败'}`,
  },
  upgradeCancelled: {
    category: OPS,
    severity: 'info',
    remind: 'never',
    group: 'upgrade',
    producer: 'serverManager:instance:upgradeProgress(stage=cancelled)',
    title: (d, ctx) =>
      `服务器「${d.instanceName ?? ctx.instanceName ?? '未命名'}」${d.detail || '升级已取消'}`,
  },
  worldUpgradeStart: {
    category: HEALTH,
    severity: 'warning',
    remind: 'never',
    group: 'world',
    producer: 'serverManager:instance:worldUpgrade(state=started)',
    title: () => '服务器正在升级世界存档格式，期间可能无法连接',
  },
  worldUpgradeComplete: {
    category: HEALTH,
    severity: 'info',
    remind: 'never',
    group: 'world',
    producer: 'serverManager:instance:worldUpgrade(state=finished)',
    title: () => '世界存档格式升级完成',
  },
  worldUpgradeFailed: {
    category: HEALTH,
    severity: 'critical',
    remind: 'always',
    group: 'world',
    producer: 'serverManager:instance:worldUpgrade(state=failed)',
    title: () => '世界存档格式升级失败',
  },
};

export const NOTIFICATION_TYPES = Object.keys(FACT_DEFS);

// 目录与共享契约必须逐项对齐：漏一个类型意味着「契约允许、服务端却写不出」，
// 多一个则是「服务端私自发前端不认识的类型」——两种都要在启动时炸出来
{
  const catalogTypes = new Set(NOTIFICATION_TYPES);
  const missing = CONTRACT_TYPES.filter((t) => !catalogTypes.has(t));
  const extra = NOTIFICATION_TYPES.filter((t) => !CONTRACT_TYPES.includes(t));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `通知目录与契约不一致：缺 ${missing.join(',') || '无'}；多 ${extra.join(',') || '无'}`,
    );
  }
}

const WEATHER_ZH = { clear: '晴天', rain: '雨天', thunder: '雷暴' };

const LISTS = { allowlist: '白名单', operators: '管理员', bans: '封禁名单', ipBans: 'IP 封禁名单' };
const RULES = {
  show_advancement_messages: '进度播报',
  show_death_messages: '死亡消息',
  keep_inventory: '死亡保留物品',
  mob_griefing: '生物破坏',
  do_daylight_cycle: '昼夜循环',
  do_weather_cycle: '天气变化',
};

// 只从已知事件提取允许展示和投递的字段；在线对象包含地址、会话等无关信息。
function projectGame(type, data) {
  if (data.baseline || (type === 'join' && data.source === 'sample')) return null;
  const source =
    data.source ??
    (type === 'nameList' || type === 'gamerule'
      ? 'msmp'
      : type === 'dimension' || type === 'sleep'
        ? 'sample'
        : 'log');
  const input = { ...data, type, source };
  if (type === 'nameList' && (data.list === 'ipBans' || !data.target)) delete input.target;
  if (type === 'achievement')
    input.frame = data.isChallenge ? 'challenge' : data.isGoal ? 'goal' : 'task';
  const result = gameEventSchema.safeParse(input);
  return result.success ? result.data : null;
}

export function gameTitle(game) {
  const { name } = game;
  switch (game.type) {
    case 'join':
      return `${name} 加入了游戏`;
    case 'leave':
      return `${name} ${game.source === 'sample' ? '已不在在线名单中' : '离开了游戏'}`;
    case 'death':
      if (game.source === 'sample')
        return `${name} 的在线统计新增 ${game.count} 次死亡（具体时间未知）`;
      return game.source === 'save'
        ? `${name} 的存档补录了 ${game.count} 次死亡（具体时间未知）`
        : `${name} ${game.cause || '死亡'}`;
    case 'revive':
      return `${name} 已重生`;
    case 'achievement':
      return `${name} ${game.frame === 'challenge' ? '完成了挑战' : game.frame === 'goal' ? '达成了目标' : '获得了进度'} [${game.advancement}]`;
    case 'chat':
      return `${name}: ${game.message}`;
    case 'sleep':
      return `${name} ${game.sleeping ? '入睡了' : '醒来了'}`;
    case 'dimension':
      return `${name} 的维度变化：${dimensionName(game.from)} → ${dimensionName(game.to)}`;
    case 'nameList':
      return `${LISTS[game.list]}${game.action === 'added' ? '新增' : '移除'}${game.target ? '：' + game.target : '一项'}`;
    case 'gamerule': {
      const key = game.key
        .replace(/^minecraft:/, '')
        .replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      const label = Object.hasOwn(RULES, key) ? RULES[key] : game.key;
      return `游戏规则「${label}」设为${game.value === true ? '开启' : game.value === false ? '关闭' : game.value}`;
    }
    case 'weatherChange':
      return `天气变为${WEATHER_ZH[game.weather]}`;
    default:
      return GAME_EVENTS[game.type]?.label;
  }
}

/** 折叠键：主机级告警按 host 归属，其余按实例；缺实例时不串到别的服务器 */
export function groupKeyFor(type, instanceId) {
  const group = FACT_DEFS[type].group;
  if (group.startsWith('host:')) return group;
  return `${instanceId ?? 'unknown'}:${group}`;
}

/**
 * 把归一化事件翻译成收件箱事实。
 * 返回项含 type/instanceId/title/remind；category/severity/groupKey 由 buildFact 补齐。
 */
export function factsFromEvent(eventName, data = {}, ctx = {}) {
  const at = (type, title, remind) => ({ type, instanceId: ctx.instanceId ?? null, title, remind });
  const titleOf = (type, d = data) => FACT_DEFS[type].title(d, ctx);

  if (Object.hasOwn(GAME_SOURCES, eventName)) {
    const type = GAME_SOURCES[eventName];
    const game = projectGame(type, data);
    if (!game) return [];
    const last = game.lastDeath;
    const body = last
      ? `最近死亡位置：${dimensionName(last.dimension)} ${last.x}, ${last.y}, ${last.z}`
      : null;
    return [{ ...at(type, gameTitle(game), false), game, body }];
  }
  switch (eventName) {
    case 'instance:status': {
      const ev = data?.event;
      if (ev === 'started' && data.startupState !== 'unknown') {
        return [at('serverStart', '服务器正在启动', false)];
      }
      if (ev === 'ready') return [at('serverStart', '服务器已就绪', false)];
      if (ev === 'stopped') return [at('serverStop', '服务器已停止', false)];
      if (ev === 'crash') {
        return [
          at(
            'serverCrash',
            data.autoRestart ? '服务器意外退出，即将自动重启' : '服务器意外退出',
            true,
          ),
        ];
      }
      if (ev === 'circuit_breaker') {
        return [at('circuitBreaker', '服务器反复退出，已暂停自动启动。', true)];
      }
      if (ev === 'auto_start_resumed') {
        return [at('serverStart', '服务器已稳定运行。', false)];
      }
      if (ev === 'save') return [at('save', '世界已保存', false)];
      return [];
    }
    case 'instance:worldUpgrade': {
      if (data?.state === 'started')
        return [at('worldUpgradeStart', titleOf('worldUpgradeStart'), false)];
      if (data?.state === 'finished') {
        return [at('worldUpgradeComplete', titleOf('worldUpgradeComplete'), false)];
      }
      if (data?.state === 'failed') {
        return [at('worldUpgradeFailed', titleOf('worldUpgradeFailed'), true)];
      }
      return [];
    }
    case 'instance:taskFailed':
      return [at('taskFailed', titleOf('taskFailed'), true)];
    case 'instance:webhookDeliveryFailed':
      return [at('webhookFailed', titleOf('webhookFailed'), true)];
    case 'instance:backupStart':
      return [at('backupStart', titleOf('backupStart'), false)];
    case 'instance:backupComplete':
      return [at('backupComplete', titleOf('backupComplete'), false)];
    case 'instance:backupFailed':
      return [at('backupFailed', titleOf('backupFailed'), true)];
    case 'instance:backupSkipped':
      return [at('backupSkipped', titleOf('backupSkipped'), false)];
    case 'instance:backupCancelled':
      return [at('backupCancelled', titleOf('backupCancelled'), false)];
    case 'instance:restoreStart':
      return [at('restoreStart', titleOf('restoreStart'), false)];
    case 'instance:restoreComplete':
      return [at('restoreComplete', titleOf('restoreComplete'), false)];
    case 'instance:restoreFailed':
      return [at('restoreFailed', titleOf('restoreFailed'), true)];
    case 'instance:restoreCancelled':
      // 取消本身只记录；回滚失败是事故（数据未回到可用状态），按失败档落
      return data?.rollbackFailed
        ? [at('restoreFailed', String(data.content || '恢复已取消，但原数据回滚失败'), true)]
        : [at('restoreCancelled', titleOf('restoreCancelled'), false)];
    case 'deployProgress': {
      if (data?.stage === 'complete') {
        return [at('deployComplete', titleOf('deployComplete'), false)];
      }
      if (data?.stage === 'error') return [at('deployFailed', titleOf('deployFailed'), true)];
      if (data?.stage === 'cancelled') {
        // 取消失败只在于收尾没做完（目录/记录残留），结果是事故而非「已取消」
        if (data.error) {
          const name = data.instanceName ?? ctx.instanceName ?? '未命名';
          return [
            at('deployFailed', `服务器「${name}」部署已取消，但收尾未完成：${data.error}`, true),
          ];
        }
        return [at('deployCancelled', titleOf('deployCancelled'), false)];
      }
      return [];
    }
    case 'instance:upgradeProgress': {
      if (data?.stage === 'completed') {
        return [at('upgradeComplete', titleOf('upgradeComplete'), false)];
      }
      if (data?.stage === 'failed') {
        return [at('upgradeFailed', titleOf('upgradeFailed'), true)];
      }
      if (data?.stage === 'cancelled') {
        return [at('upgradeCancelled', titleOf('upgradeCancelled'), false)];
      }
      return [];
    }
    default:
      return [];
  }
}

/**
 * 告警状态机：同一档位只在跃迁时出一条事实（降档/恢复各一条，不连发）。
 * 磁盘两档按当前档位比较：85% 直接冲到 96% 只出 critical 一条。
 * 返回的新集合由调用方持久保存（按实例/主机分别维护）。
 */
export function alertFacts(perf, thresholds, activeAlerts, ctx = {}) {
  const next = new Set(activeAlerts);
  const facts = [];
  const push = (type, title, onset) => {
    facts.push({
      type,
      instanceId: ctx.instanceId ?? null,
      title,
      remind: onset && FACT_DEFS[type].remind !== 'never',
    });
  };

  const { tps, cpu, memoryPercent: mem, diskPercent: disk } = perf ?? {};

  if (tps != null) {
    if (tps < (thresholds.tpsLow ?? 15)) {
      if (!next.has('lowTps')) {
        next.add('lowTps');
        push('lowTps', `TPS 过低: ${tps.toFixed(1)}`, true);
      }
    } else if (next.has('lowTps')) {
      next.delete('lowTps');
      push('lowTps', 'TPS 已恢复正常', false);
    }
  }

  if (cpu != null) {
    if (cpu > (thresholds.cpuWarning ?? 80)) {
      if (!next.has('highCpu')) {
        next.add('highCpu');
        push('highCpu', `CPU 使用率过高: ${cpu.toFixed(1)}%（单核口径）`, true);
      }
    } else if (next.has('highCpu')) {
      next.delete('highCpu');
      push('highCpu', 'CPU 使用率已恢复正常', false);
    }
  }

  // 整机内存，不是 MC 进程内存；口径必须写进文案，否则会被读成进程吃满
  if (mem != null) {
    if (mem > (thresholds.memoryWarning ?? 80)) {
      if (!next.has('highMemory')) {
        next.add('highMemory');
        push('highMemory', `内存使用率过高: ${mem.toFixed(1)}%（整机口径）`, true);
      }
    } else if (next.has('highMemory')) {
      next.delete('highMemory');
      push('highMemory', '内存使用率已恢复正常', false);
    }
  }

  // 阈值缺失（含只给一半）不判：拿半套推档位会把 error 误报成 warning
  const warn = thresholds?.diskWarning;
  const err = thresholds?.diskError;
  if (disk != null && warn != null && err != null) {
    const tier = disk >= err ? 2 : disk >= warn ? 1 : 0;
    const prev = next.has('criticalDisk') ? 2 : next.has('highDisk') ? 1 : 0;
    if (tier !== prev) {
      next.delete('highDisk');
      next.delete('criticalDisk');
      if (tier === 2) {
        next.add('criticalDisk');
        push('criticalDisk', `磁盘空间严重不足: ${disk.toFixed(1)}%（阈值 ${err}%）`, true);
      } else if (tier === 1) {
        next.add('highDisk');
        push('highDisk', `磁盘空间不足: ${disk.toFixed(1)}%（阈值 ${warn}%）`, true);
      } else {
        push('highDisk', '磁盘空间已恢复正常', false);
      }
    }
  }

  return { facts, activeAlerts: next };
}

/** 补齐事实的目录字段（category/severity/groupKey/occurredAt/actor） */
export function buildFact(fact, { occurredAt = new Date(), actor = 'system' } = {}) {
  const def = FACT_DEFS[fact.type];
  if (!def) throw new Error(`未知通知类型: ${fact.type}`);
  return {
    instanceId: fact.instanceId ?? null,
    category: def.category,
    type: fact.type,
    severity: def.severity,
    title: fact.title ?? def.title?.({}, {}) ?? def.producer,
    body: fact.body ?? null,
    ...(fact.game ? { game: fact.game } : {}),
    groupKey: groupKeyFor(fact.type, fact.instanceId),
    remind: Boolean(fact.remind),
    // 目录口径的「要不要点铃铛」在偏好介入前固定下来，分诊「异常」视图据此筛
    anomaly: Boolean(fact.remind),
    correlationId: fact.correlationId ?? null,
    actor,
    occurredAt: toIsoUtc(occurredAt),
  };
}
