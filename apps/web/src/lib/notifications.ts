import { TPS_WARNING_MIN } from './mc-tps'
/**
 * 通知系统纯逻辑
 * - WS 事件 → 中文文案模板
 * - 聚合去重：内容聚合 60s / 实体聚合 30s / critical 类不聚合
 * - 告警（TPS/CPU/内存）：阈值 80% 可配，状态跃迁单次通知
 * 纯函数设计：无 I/O、无依赖，Vitest 直接单测
 */

export const SERVER_STARTING_TEXT = '服务器正在启动'
export const AUTO_START_PAUSED_TEXT = '服务器反复退出，已暂停自动启动。'
export const AUTO_START_RESUMED_TEXT = '服务器已稳定运行。'

export type NotificationCategory = 'game' | 'server' | 'management'

export type NotificationType =
  | 'join'
  | 'leave'
  | 'death'
  | 'revive'
  | 'achievement'
  | 'chat'
  | 'sleep'
  | 'serverStart'
  | 'serverStop'
  | 'serverCrash'
  | 'save'
  | 'circuitBreaker'
  | 'lowTps'
  | 'highCpu'
  | 'highMemory'
  | 'highDisk'
  | 'criticalDisk'
  | 'weatherChange'
  | 'backupStart'
  | 'backupComplete'
  | 'backupFailed'
  | 'backupSkipped'
  | 'backupCancelled'
  | 'restoreStart'
  | 'restoreComplete'
  | 'restoreFailed'
  | 'restoreCancelled'
  | 'taskFailed'
  | 'webhookFailed'
  | 'deployComplete'
  | 'deployFailed'
  | 'deployCancelled'
  | 'upgradeComplete'
  | 'upgradeFailed'
  | 'upgradeCancelled'
  // MC **世界格式**升级（服务端推送，与面板自己的 jar 升级是两件事）
  | 'worldUpgradeStart'
  | 'worldUpgradeComplete'
  | 'worldUpgradeFailed'

export interface AppNotification {
  id: string
  type: NotificationType
  category: NotificationCategory
  content: string
  timestamp: number
  count: number
  read: boolean
  /** 关联服务器（server 类事件携带；通知条目据此跳转服务器页） */
  instanceId?: string
  /**
   * 服务端事件身份（`evt-<notification_events.id>-<事件内序号>`）。
   * 同一条事件在多个标签页各生成一份条目（id 是各自 randomUUID），
   * 跨标签合并靠本字段把它们认成同一条，否则会各留一份重复条目。
   * 由前端按事件直接生成的告警（TPS/CPU/内存阈值）没有服务端事件，故缺省。
   */
  eventKey?: string
}

/** 通知严重度（严重/警告/提示；行内即时反馈分级） */
export type NotificationSeverity = 'severe' | 'warning' | 'info'

/** 通知类型元数据：中文标签 + 分类 + 严重度 */
export const NOTIFICATION_TYPE_META: Record<
  NotificationType,
  { label: string; category: NotificationCategory; severity: NotificationSeverity }
> = {
  join: { label: '进入', category: 'game', severity: 'info' },
  leave: { label: '离开', category: 'game', severity: 'info' },
  death: { label: '死亡', category: 'game', severity: 'info' },
  revive: { label: '复活', category: 'game', severity: 'info' },
  achievement: { label: '成就', category: 'game', severity: 'info' },
  chat: { label: '聊天', category: 'game', severity: 'info' },
  sleep: { label: '入睡/醒来', category: 'game', severity: 'info' },
  serverStart: { label: '启动', category: 'server', severity: 'info' },
  serverStop: { label: '停止', category: 'server', severity: 'warning' },
  serverCrash: { label: '崩溃', category: 'server', severity: 'severe' },
  circuitBreaker: { label: '反复退出', category: 'server', severity: 'severe' },
  save: { label: '保存', category: 'server', severity: 'info' },
  lowTps: { label: 'TPS 过低', category: 'server', severity: 'warning' },
  highCpu: { label: 'CPU 过高', category: 'server', severity: 'warning' },
  highMemory: { label: '内存过高', category: 'server', severity: 'warning' },
  highDisk: { label: '磁盘空间不足', category: 'server', severity: 'warning' },
  criticalDisk: { label: '磁盘空间严重不足', category: 'server', severity: 'severe' },
  weatherChange: { label: '天气变化', category: 'server', severity: 'info' },
  backupStart: { label: '备份开始', category: 'server', severity: 'info' },
  backupComplete: { label: '备份完成', category: 'server', severity: 'info' },
  backupFailed: { label: '备份失败', category: 'server', severity: 'severe' },
  backupSkipped: { label: '备份已跳过', category: 'server', severity: 'warning' },
  // 用户主动取消不是故障：severity 保持 info，不进严重告警档（与 deploy/upgrade 取消同口径）
  backupCancelled: { label: '备份已取消', category: 'server', severity: 'info' },
  restoreStart: { label: '恢复开始', category: 'server', severity: 'severe' },
  restoreComplete: { label: '恢复完成', category: 'server', severity: 'info' },
  restoreFailed: { label: '恢复失败', category: 'server', severity: 'severe' },
  // 同上：用户主动取消，info 档
  restoreCancelled: { label: '恢复已取消', category: 'server', severity: 'info' },
  taskFailed: { label: '任务失败', category: 'server', severity: 'severe' },
  webhookFailed: { label: 'Webhook 投递失败', category: 'server', severity: 'severe' },
  deployComplete: { label: '部署完成', category: 'server', severity: 'info' },
  deployFailed: { label: '部署失败', category: 'server', severity: 'severe' },
  // 用户主动取消不是故障：severity 保持 info，避免进「严重告警」筛选与聚合告警面
  deployCancelled: { label: '部署已取消', category: 'server', severity: 'info' },
  upgradeComplete: { label: '升级完成', category: 'server', severity: 'info' },
  upgradeFailed: { label: '升级失败', category: 'server', severity: 'severe' },
  // 用户主动取消不是故障：severity 保持 info，不进严重告警档
  upgradeCancelled: { label: '升级已取消', category: 'server', severity: 'info' },
  // 世界格式升级：由服务端在启动/转换存档时推送。开始与结束都要说——
  // 这段时间服务器连不上，用户不知道就会以为坏了（原来对这段完全是黑箱）
  worldUpgradeStart: { label: '世界格式升级开始', category: 'server', severity: 'warning' },
  worldUpgradeComplete: { label: '世界格式升级完成', category: 'server', severity: 'info' },
  worldUpgradeFailed: { label: '世界格式升级失败', category: 'server', severity: 'severe' },
}

/** 设置页显示顺序：game 组在前、server 组在后 */
export const NOTIFICATION_TYPE_ORDER: NotificationType[] = Object.keys(
  NOTIFICATION_TYPE_META,
) as NotificationType[]

/** 告警类型集合（阈值跃迁语义，需 _activeAlerts 状态机） */
export type AlertType = 'lowTps' | 'highCpu' | 'highMemory' | 'highDisk' | 'criticalDisk'

/** 天气英文 → 中文 */
const WEATHER_ZH: Record<string, string> = { clear: '晴天', rain: '雨天', thunder: '雷暴' }

/** 备份/恢复类缺省文案（与服务端事件语义一致） */
const BACKUP_CONTENT: Record<string, string> = {
  backupStart: '备份开始',
  backupComplete: '备份完成',
  backupFailed: '备份失败',
  backupSkipped: '定时备份已跳过（上一备份仍在进行）',
  restoreStart: '开始恢复备份',
  restoreComplete: '备份已恢复，请启动服务器生效',
  restoreFailed: '恢复失败',
}

export interface WsEventInput {
  type: string
  data?: Record<string, unknown> | null
  eventId?: number
  instanceId?: string
  timestamp?: number
}

export interface AlertThresholds {
  cpuWarning: number
  /**
   * **整机**内存使用率告警阈值。服务端下发（`config.memoryAlert`）时覆盖；
   * 缺省 80 仅作兜底——正常链路由 `systemStatsUpdate` 携带服务端阈值。
   */
  memoryWarning: number
  tpsLow: number // TPS 低于此值告警
  /**
   * 磁盘阈值由服务端下发（`config.diskAlert`），故为可选：缺省时**不判定磁盘告警**，
   * 而不是退回一份前端硬编码——否则两份数字必然漂移。
   */
  diskWarning?: number
  diskError?: number
}

/**
 * 默认告警阈值（cpu/memory 80；TPS 走 tpsLow 绝对值）。
 * `cpuWarning` 作用于 `performanceUpdate` 的**进程** CPU，口径＝占**单核**百分比
 * （累计 CPU 秒差 ÷ 墙钟秒；多核进程可 >100%，服务端截断到 100）。服务端出处与
 * 「不按核数归一」的理由见 `apps/server/services/mc-server/stats-collector.js`
 * 的 `_applyCpuSecondsSample`——归一会把「主线程打满」的真实告警抹成 100/核数。
 * 与 Dashboard CPU 卡的**整机**口径（`systemStats.cpuUsage`，/proc/stat 差分，
 * `features/dashboard/components/stat-cards.tsx`）不同源，两者不可互换或互为后备。
 */
export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = {
  cpuWarning: 80,
  memoryWarning: 80,
  tpsLow: TPS_WARNING_MIN, // 唯一源见 mc-tps：与统计卡分级同源，避免卡片说健康却弹告警
}

/**
 * 事件 → 通知（可能返回多条：团灭聚合事件逐条生成）。
 * 返回空数组表示该事件不生成通知（告警阈值判断见 buildAlertNotifications）。
 */
export function buildNotifications(
  event: WsEventInput,
): Omit<AppNotification, 'id' | 'timestamp' | 'count' | 'read'>[] {
  const d = (event.data ?? {}) as Record<string, unknown>
  const type = event.type

  switch (type) {
    case 'playerJoin':
      return [{ type: 'join', category: 'game', content: `${d.name} 加入了游戏` }]
    case 'playerLeave':
      return [{ type: 'leave', category: 'game', content: `${d.name} 离开了游戏` }]
    case 'playerDeath': {
      // 团灭聚合事件 {players:[{name,cause}], count:N} 逐条生成
      const players = d.players as Array<{ name: string; cause?: string }> | undefined
      if (Array.isArray(players)) {
        return players.map((p) => ({
          type: 'death',
          category: 'game',
          content: `${p.name} ${p.cause ?? ''}`.trim(),
        }))
      }
      return [{ type: 'death', category: 'game', content: `${d.name} ${d.cause ?? ''}`.trim() }]
    }
    case 'playerRespawn':
      return [{ type: 'revive', category: 'game', content: `${d.name} 已重生` }]
    case 'achievement':
      return [
        {
          type: 'achievement',
          category: 'game',
          content: `${d.name} ${d.isChallenge ? '完成了挑战' : '获得了成就'} [${d.advancement}]`,
        },
      ]
    case 'playerChat':
      return [{ type: 'chat', category: 'game', content: `${d.name}: ${d.message}` }]
    case 'playerSleep':
      return [
        {
          type: 'sleep',
          category: 'game',
          content: d.sleeping ? `${d.name} 入睡了` : `${d.name} 醒来了`,
        },
      ]
    case 'statusEvent': {
      const ev = d.event as string | undefined
      if (ev === 'started' && d.startupState !== 'unknown') {
        return [{ type: 'serverStart', category: 'server', content: SERVER_STARTING_TEXT }]
      }
      if (ev === 'ready') {
        return [{ type: 'serverStart', category: 'server', content: '服务器已就绪' }]
      }
      if (ev === 'stopped') {
        return [{ type: 'serverStop', category: 'server', content: '服务器已停止' }]
      }
      if (ev === 'crash') {
        return [
          {
            type: 'serverCrash',
            category: 'server',
            content: d.autoRestart ? '服务器意外退出，即将自动重启' : '服务器意外退出',
          },
        ]
      }
      if (ev === 'circuit_breaker') {
        return [{ type: 'circuitBreaker', category: 'server', content: AUTO_START_PAUSED_TEXT }]
      }
      if (ev === 'auto_start_resumed') {
        return [{ type: 'serverStart', category: 'server', content: AUTO_START_RESUMED_TEXT }]
      }
      if (ev === 'save') {
        return [{ type: 'save', category: 'server', content: '世界已保存' }]
      }
      return []
    }
    case 'weatherUpdate': {
      const zh = WEATHER_ZH[String(d.weather)] ?? String(d.weather)
      return [{ type: 'weatherChange', category: 'server', content: `天气变为${zh}` }]
    }
    case 'worldUpgrade': {
      // progress 刻意不产生通知：服务端限流 1 条/秒，做成弹窗会刷屏。
      // 「开始/完成/失败」三个跃迁才是用户需要被告知的信息（进度条属独立设计）。
      const state = String(d.state ?? '')
      if (state === 'started') {
        return [
          {
            type: 'worldUpgradeStart',
            category: 'server',
            content: '服务器正在升级世界存档格式，期间可能无法连接',
          },
        ]
      }
      if (state === 'finished') {
        return [
          { type: 'worldUpgradeComplete', category: 'server', content: '世界存档格式升级完成' },
        ]
      }
      if (state === 'failed') {
        return [{ type: 'worldUpgradeFailed', category: 'server', content: '世界存档格式升级失败' }]
      }
      return []
    }
    case 'taskFailed': {
      const errText = d.error ? `: ${d.error}` : ''
      return [
        {
          type: 'taskFailed',
          category: 'server',
          content: `定时任务「${String(d.taskName ?? '未命名')}」执行失败${errText}`,
        },
      ]
    }
    case 'webhookDeliveryFailed': {
      const name = String(d.webhookName ?? '未命名 Webhook')
      return [
        {
          type: 'webhookFailed',
          category: 'server',
          content: `Webhook「${name}」投递失败（重试耗尽）`,
        },
      ]
    }
    // 长任务终态：部署完成前服务器未入库，服务器名由 payload 携带；
    // 升级终态的服务端 payload 同样补了 instanceName
    case 'deployComplete':
      return [
        {
          type: 'deployComplete',
          category: 'server',
          content: `服务器「${String(d.instanceName ?? '未命名')}」部署完成`,
        },
      ]
    case 'deployFailed':
      return [
        {
          type: 'deployFailed',
          category: 'server',
          content: `服务器「${String(d.instanceName ?? '未命名')}」部署失败：${String(d.error || '未知错误')}`,
        },
      ]
    case 'deployCancelled':
      // 不宣称「已清理」：服务端收尾是 best-effort，清理未完成时把明细一并带出
      return [
        {
          type: 'deployCancelled',
          category: 'server',
          content: `服务器「${String(d.instanceName ?? '未命名')}」部署已取消${d.error ? `：${String(d.error)}` : ''}`,
        },
      ]
    case 'upgradeComplete':
      return [
        {
          type: 'upgradeComplete',
          category: 'server',
          content: `服务器「${String(d.instanceName ?? '未命名')}」升级完成`,
        },
      ]
    case 'upgradeFailed':
      return [
        {
          type: 'upgradeFailed',
          category: 'server',
          content: `服务器「${String(d.instanceName ?? '未命名')}」${String(d.detail || '升级失败')}`,
        },
      ]
    case 'upgradeCancelled':
      // detail 由服务端给（含「是否已回滚到旧版本」），故这里直接透传
      return [
        {
          type: 'upgradeCancelled',
          category: 'server',
          content: `服务器「${String(d.instanceName ?? '未命名')}」${String(d.detail || '升级已取消')}`,
        },
      ]
    // 备份/恢复取消走显式分支（不落 BACKUP_CONTENT 静态表）：恢复取消的
    // 服务端 content 会区分「原数据已回滚」与「回滚失败请人工检查」，
    // 静态文案会把后者这类危险明细吞掉
    case 'backupCancelled':
      return [
        {
          type: 'backupCancelled',
          category: 'server',
          content: String(d.content || '备份已取消'),
        },
      ]
    case 'restoreCancelled':
      return [
        {
          type: 'restoreCancelled',
          category: 'server',
          content: String(d.content || '恢复已取消'),
        },
      ]
    default: {
      if (type in BACKUP_CONTENT) {
        return [
          {
            type: type as NotificationType,
            category: 'server',
            content: BACKUP_CONTENT[type]!,
          },
        ]
      }
      return []
    }
  }
}

/**
 * 告警状态机：performanceUpdate → TPS/CPU/内存告警（状态跃迁单次）。
 * activeAlerts：当前激活的告警集合（传入并原地感知，返回新的激活集合与新增通知）。
 */
export function buildAlertNotifications(
  perf: {
    tps?: number | null
    cpu?: number | null
    memoryPercent?: number | null
    diskPercent?: number | null
  },
  thresholds: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
  activeAlerts: ReadonlySet<AlertType> = new Set(),
): {
  notifications: Omit<AppNotification, 'id' | 'timestamp' | 'count' | 'read'>[]
  activeAlerts: Set<AlertType>
} {
  const next = new Set(activeAlerts)
  const notifications: Omit<AppNotification, 'id' | 'timestamp' | 'count' | 'read'>[] = []
  const tps = perf.tps
  const cpu = perf.cpu
  const mem = perf.memoryPercent
  const disk = perf.diskPercent

  // TPS 告警（低于阈值 → 告警；恢复 → 恢复通知）
  if (tps != null) {
    if (tps < (thresholds.tpsLow ?? TPS_WARNING_MIN)) {
      if (!next.has('lowTps')) {
        next.add('lowTps')
        notifications.push({
          type: 'lowTps',
          category: 'server',
          content: `TPS 过低: ${tps.toFixed(1)}`,
        })
      }
    } else if (next.has('lowTps')) {
      next.delete('lowTps')
      notifications.push({ type: 'lowTps', category: 'server', content: 'TPS 已恢复正常' })
    }
  }

  if (cpu != null) {
    if (cpu > thresholds.cpuWarning) {
      if (!next.has('highCpu')) {
        next.add('highCpu')
        notifications.push({
          type: 'highCpu',
          category: 'server',
          content: `CPU 使用率过高: ${cpu.toFixed(1)}%（单核口径）`,
        })
      }
    } else if (next.has('highCpu')) {
      next.delete('highCpu')
      notifications.push({ type: 'highCpu', category: 'server', content: 'CPU 使用率已恢复正常' })
    }
  }

  if (mem != null) {
    if (mem > thresholds.memoryWarning) {
      if (!next.has('highMemory')) {
        next.add('highMemory')
        notifications.push({
          type: 'highMemory',
          category: 'server',
          // 标注口径：这是**整机**内存，不是 MC 进程内存。不写会让用户把它读成
          // 「服务器进程吃满了」（那是另一个数、另一条链路）
          content: `内存使用率过高: ${mem.toFixed(1)}%（整机口径）`,
        })
      }
    } else if (next.has('highMemory')) {
      next.delete('highMemory')
      notifications.push({
        type: 'highMemory',
        category: 'server',
        content: '内存使用率已恢复正常',
      })
    }
  }

  /* 磁盘告警：两档阈值，按「当前档位」比较而非两个独立布尔，使升档/降档各只发一条
     （否则从 85% 直接冲到 96% 会同时发 warning 与 error 两条，而降档时会发一条
     「warning 已恢复」这种与事实相反的文案）。
     阈值缺失则整段不判——含「只给一半」的情形：拿半套阈值推档位会把 error 档误报成
     warning 档，宁可不判（服务端契约保证两档同时下发）。 */
  const warn = thresholds.diskWarning
  const err = thresholds.diskError
  if (disk != null && warn != null && err != null) {
    const tier = disk >= err ? 2 : disk >= warn ? 1 : 0
    const prevTier = next.has('criticalDisk') ? 2 : next.has('highDisk') ? 1 : 0
    if (tier !== prevTier) {
      next.delete('highDisk')
      next.delete('criticalDisk')
      if (tier === 2) {
        next.add('criticalDisk')
        notifications.push({
          type: 'criticalDisk',
          category: 'server',
          content: `磁盘空间严重不足: ${disk.toFixed(1)}%（阈值 ${err}%）`,
        })
      } else if (tier === 1) {
        next.add('highDisk')
        notifications.push({
          type: 'highDisk',
          category: 'server',
          content: `磁盘空间不足: ${disk.toFixed(1)}%（阈值 ${warn}%）`,
        })
      } else {
        notifications.push({
          type: 'highDisk',
          category: 'server',
          content: '磁盘空间已恢复正常',
        })
      }
    }
  }

  return { notifications, activeAlerts: next }
}
