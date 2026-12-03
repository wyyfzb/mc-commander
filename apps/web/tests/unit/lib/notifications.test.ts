import { describe, it, expect } from 'vitest'
import {
  buildAlertNotifications,
  buildNotifications,
  DEFAULT_ALERT_THRESHOLDS,
  NOTIFICATION_TYPE_META,
  type AlertThresholds,
} from '@/lib/notifications'

/**
 * 通知系统单测（WS 事件 → 文案模板、告警状态机）
 */

describe('buildNotifications 文案模板', () => {
  it('playerJoin → 中文文案', () => {
    const [n] = buildNotifications({ type: 'playerJoin', data: { name: 'Steve' } })
    expect(n).toMatchObject({ type: 'join', category: 'game', content: 'Steve 加入了游戏' })
  })

  it('playerDeath 团灭聚合事件逐条生成', () => {
    const ns = buildNotifications({
      type: 'playerDeath',
      data: {
        players: [
          { name: 'A', cause: '被僵尸杀死' },
          { name: 'B', cause: '坠落' },
        ],
        count: 2,
      },
    })
    expect(ns).toHaveLength(2)
    expect(ns[0]?.content).toBe('A 被僵尸杀死')
    expect(ns[1]?.content).toBe('B 坠落')
  })

  it('achievement 区分挑战', () => {
    const [n] = buildNotifications({
      type: 'achievement',
      data: { name: 'Steve', advancement: '钻石!', isChallenge: true },
    })
    expect(n?.content).toBe('Steve 完成了挑战 [钻石!]')
  })

  it('进程启动回执不承诺 Minecraft 已就绪', () => {
    expect(buildNotifications({ type: 'statusEvent', data: { event: 'started' } })).toEqual([
      { type: 'serverStart', category: 'server', content: '服务器正在启动' },
    ])
  })

  it('status 事件映射（ready/stopped/crash）', () => {
    expect(buildNotifications({ type: 'statusEvent', data: { event: 'ready' } })[0]?.content).toBe(
      '服务器已就绪',
    )
    expect(
      buildNotifications({ type: 'statusEvent', data: { event: 'stopped' } })[0]?.content,
    ).toBe('服务器已停止')
    expect(
      buildNotifications({ type: 'statusEvent', data: { event: 'crash', autoRestart: true } })[0]
        ?.content,
    ).toBe('服务器意外退出，即将自动重启')
  })

  describe('worldUpgrade（MC 世界格式升级，服务端推送）', () => {
    it('开始 → 提示「期间可能无法连接」（用户不知道就会以为服务器坏了）', () => {
      const [n] = buildNotifications({
        type: 'worldUpgrade',
        data: { state: 'started', progress: null },
      })
      expect(n?.type).toBe('worldUpgradeStart')
      expect(n?.content).toContain('世界存档格式')
      expect(n?.content).toContain('可能无法连接')
    })

    it('完成 / 失败各自成一档', () => {
      expect(
        buildNotifications({ type: 'worldUpgrade', data: { state: 'finished' } })[0]?.type,
      ).toBe('worldUpgradeComplete')
      expect(buildNotifications({ type: 'worldUpgrade', data: { state: 'failed' } })[0]?.type).toBe(
        'worldUpgradeFailed',
      )
    })

    it('progress 不产生通知（服务端 1 条/秒，做成弹窗会刷屏）', () => {
      expect(
        buildNotifications({ type: 'worldUpgrade', data: { state: 'progress', progress: 0.5 } }),
      ).toEqual([])
    })

    it('未知 state 不产生通知（协议演进时宁可不报，也不报错话）', () => {
      expect(buildNotifications({ type: 'worldUpgrade', data: { state: 'wat' } })).toEqual([])
      expect(buildNotifications({ type: 'worldUpgrade', data: {} })).toEqual([])
    })
  })

  it('weatherUpdate 英文映射中文', () => {
    const [n] = buildNotifications({ type: 'weatherUpdate', data: { weather: 'thunder' } })
    expect(n?.content).toBe('天气变为雷暴')
  })

  it('备份/恢复类缺省文案', () => {
    expect(buildNotifications({ type: 'backupComplete' })[0]?.content).toBe('备份完成')
    expect(buildNotifications({ type: 'backupSkipped' })[0]?.content).toBe(
      '定时备份已跳过（上一备份仍在进行）',
    )
  })

  it('备份/恢复取消透传服务端 content（回滚失败这类危险明细不得被静态文案吞掉）', () => {
    // 服务端 content 优先：恢复取消时区分「已回滚」与「回滚失败请人工检查」
    const [cancelled] = buildNotifications({
      type: 'restoreCancelled',
      data: { content: '恢复已取消，但原数据回滚失败，请检查服务器目录或残留的 pre_restore 目录' },
    })
    expect(cancelled).toMatchObject({ type: 'restoreCancelled', category: 'server' })
    expect(cancelled?.content).toBe(
      '恢复已取消，但原数据回滚失败，请检查服务器目录或残留的 pre_restore 目录',
    )

    expect(
      buildNotifications({
        type: 'backupCancelled',
        data: { content: '备份已取消，未产生备份' },
      })[0]?.content,
    ).toBe('备份已取消，未产生备份')

    // content 缺失时回退静态文案（老服务端/异常 payload 不致空白条目）
    expect(buildNotifications({ type: 'restoreCancelled' })[0]?.content).toBe('恢复已取消')
    expect(buildNotifications({ type: 'backupCancelled' })[0]?.content).toBe('备份已取消')
  })

  it('taskFailed 文案含任务名与错误摘要', () => {
    const [n] = buildNotifications({
      type: 'taskFailed',
      data: { taskName: '每日重启', taskType: 'restart', error: '端口被占用' },
    })
    expect(n).toMatchObject({ type: 'taskFailed', category: 'server' })
    expect(n?.content).toBe('定时任务「每日重启」执行失败: 端口被占用')
  })

  it('taskFailed 缺错误字段时仅含任务名', () => {
    const [n] = buildNotifications({ type: 'taskFailed', data: { taskName: '每日重启' } })
    expect(n?.content).toBe('定时任务「每日重启」执行失败')
  })

  it('webhookDeliveryFailed 生成 server 类 severe 通知', () => {
    const [n] = buildNotifications({
      type: 'webhookDeliveryFailed',
      data: { webhookName: 'Discord 告警', webhookId: 42, error: 'HTTP 403' },
    })
    expect(n).toMatchObject({ type: 'webhookFailed', category: 'server' })
    expect(n?.content).toContain('Discord 告警')
    expect(n?.content).toContain('重试耗尽')
  })

  it('webhookDeliveryFailed 缺名称时使用默认文案', () => {
    const [n] = buildNotifications({ type: 'webhookDeliveryFailed', data: {} })
    expect(n?.content).toBe('Webhook「未命名 Webhook」投递失败（重试耗尽）')
  })

  it('非通知事件返回空数组', () => {
    expect(buildNotifications({ type: 'log', data: { text: 'x' } })).toEqual([])
  })

  it('反复退出通知简述暂停状态', () => {
    const [notification] = buildNotifications({
      type: 'statusEvent',
      data: { event: 'circuit_breaker', consecutiveCrashes: 3 },
    })
    expect(notification).toMatchObject({
      type: 'circuitBreaker',
      category: 'server',
      content: '服务器反复退出，已暂停自动启动。',
    })
  })

  it('恢复通知只确认服务器稳定，不承诺自动启停偏好', () => {
    const [notification] = buildNotifications({
      type: 'statusEvent',
      data: { event: 'auto_start_resumed' },
    })
    expect(notification).toMatchObject({
      type: 'serverStart',
      category: 'server',
      content: '服务器已稳定运行。',
    })
  })

  it('deployComplete 生成 server 类 info 通知（含服务器名）', () => {
    const [n] = buildNotifications({
      type: 'deployComplete',
      data: { instanceName: '生存服', instanceId: 'paper-abc1', stage: 'complete' },
    })
    expect(n).toMatchObject({ type: 'deployComplete', category: 'server' })
    expect(n?.content).toBe('服务器「生存服」部署完成')
  })

  it('deployFailed 生成 server 类 severe 通知（含失败原因）', () => {
    const [n] = buildNotifications({
      type: 'deployFailed',
      data: { instanceName: 'Forge 服', error: 'Forge installer timed out (120s)' },
    })
    expect(n).toMatchObject({ type: 'deployFailed', category: 'server' })
    expect(n?.content).toBe('服务器「Forge 服」部署失败：Forge installer timed out (120s)')
  })

  it('deployComplete 缺服务器名时使用默认文案', () => {
    const [n] = buildNotifications({ type: 'deployComplete', data: {} })
    expect(n?.content).toBe('服务器「未命名」部署完成')
  })

  it('deployCancelled 生成 server 类 info 通知（用户取消不是告警）', () => {
    const [n] = buildNotifications({
      type: 'deployCancelled',
      data: { instanceName: '演示服务器', instanceId: 'paper-abc1', stage: 'cancelled' },
    })
    expect(n).toMatchObject({ type: 'deployCancelled', category: 'server' })
    // 不宣称「已清理」：清理成不成只有服务端知道，成功时也不多话
    expect(n?.content).toBe('服务器「演示服务器」部署已取消')
    // 与 deployFailed（severe，进严重告警档）分档：主动取消不该混进告警筛选
    expect(NOTIFICATION_TYPE_META.deployCancelled.severity).toBe('info')
    expect(NOTIFICATION_TYPE_META.deployFailed.severity).toBe('severe')
  })

  it('deployCancelled 带收尾明细时一并显示（清理失败不得被吞成「已清理」）', () => {
    const [n] = buildNotifications({
      type: 'deployCancelled',
      data: { instanceName: '演示服务器', error: '服务器目录未能删除（EBUSY: resource busy）' },
    })
    expect(n?.content).toBe(
      '服务器「演示服务器」部署已取消：服务器目录未能删除（EBUSY: resource busy）',
    )
  })

  it('upgradeCancelled 透传服务端 detail（含是否已回滚），severity 为 info 不进告警档', () => {
    const [n] = buildNotifications({
      type: 'upgradeCancelled',
      data: {
        instanceName: '演示服务器',
        instanceId: 'paper-abc1',
        detail: '已取消，已回滚到 1.20.4',
      },
    })
    expect(n).toMatchObject({ type: 'upgradeCancelled', category: 'server' })
    expect(n?.content).toBe('服务器「演示服务器」已取消，已回滚到 1.20.4')
    expect(NOTIFICATION_TYPE_META.upgradeCancelled.severity).toBe('info')
    expect(NOTIFICATION_TYPE_META.upgradeFailed.severity).toBe('severe')
  })

  it('upgradeComplete 生成 server 类 info 通知（含服务器名）', () => {
    const [n] = buildNotifications({
      type: 'upgradeComplete',
      data: { instanceName: '生存服', instanceId: 'paper-abc1', stage: 'completed' },
    })
    expect(n).toMatchObject({ type: 'upgradeComplete', category: 'server' })
    expect(n?.content).toBe('服务器「生存服」升级完成')
  })

  it('upgradeFailed 透出服务端 detail（含回滚说明）', () => {
    const [n] = buildNotifications({
      type: 'upgradeFailed',
      data: { instanceName: '生存服', detail: '升级失败并已回滚: 下载失败' },
    })
    expect(n).toMatchObject({ type: 'upgradeFailed', category: 'server' })
    expect(n?.content).toBe('服务器「生存服」升级失败并已回滚: 下载失败')
  })

  it('upgradeFailed 缺 detail 时使用默认文案', () => {
    const [n] = buildNotifications({ type: 'upgradeFailed', data: { instanceName: '生存服' } })
    expect(n?.content).toBe('服务器「生存服」升级失败')
  })
})

describe('buildAlertNotifications 告警状态机', () => {
  it('TPS 低于阈值首次触发告警', () => {
    const { notifications, activeAlerts } = buildAlertNotifications(
      { tps: 10 },
      undefined,
      new Set(),
    )
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.content).toBe('TPS 过低: 10.0')
    expect(activeAlerts.has('lowTps')).toBe(true)
  })

  it('持续超阈值不重复告警（跃迁单次）', () => {
    const { notifications } = buildAlertNotifications({ tps: 10 }, undefined, new Set(['lowTps']))
    expect(notifications).toHaveLength(0)
  })

  it('恢复后产生恢复通知并清除激活态', () => {
    const { notifications, activeAlerts } = buildAlertNotifications(
      { tps: 20 },
      undefined,
      new Set(['lowTps']),
    )
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.content).toBe('TPS 已恢复正常')
    expect(activeAlerts.has('lowTps')).toBe(false)
  })

  it('CPU/内存阈值 80% 告警与恢复', () => {
    const { notifications } = buildAlertNotifications({ cpu: 85 }, undefined, new Set())
    expect(notifications[0]?.content).toBe('CPU 使用率过高: 85.0%（单核口径）')

    const recovered = buildAlertNotifications({ cpu: 50 }, undefined, new Set(['highCpu']))
    expect(recovered.notifications[0]?.content).toBe('CPU 使用率已恢复正常')
  })

  describe('磁盘两档阈值', () => {
    // 完整阈值对象：AlertThresholds 的 cpu/memory/tps 为必填，磁盘两项可选
    const disk: AlertThresholds = { ...DEFAULT_ALERT_THRESHOLDS, diskWarning: 85, diskError: 95 }

    it('越过 warning 档 → 一条 warning 告警', () => {
      const { notifications, activeAlerts } = buildAlertNotifications(
        { diskPercent: 88 },
        disk,
        new Set(),
      )
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.type).toBe('highDisk')
      expect(notifications[0]?.content).toBe('磁盘空间不足: 88.0%（阈值 85%）')
      expect(activeAlerts.has('highDisk')).toBe(true)
    })

    it('warning 与 error 之间不重复告警（跃迁单次）', () => {
      const { notifications } = buildAlertNotifications(
        { diskPercent: 90 },
        disk,
        new Set(['highDisk']),
      )
      expect(notifications).toHaveLength(0)
    })

    it('直接冲到 error 档 → 只发一条 severe，不叠加 warning', () => {
      const { notifications, activeAlerts } = buildAlertNotifications(
        { diskPercent: 96 },
        disk,
        new Set(),
      )
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.type).toBe('criticalDisk')
      expect(activeAlerts.has('criticalDisk')).toBe(true)
      expect(activeAlerts.has('highDisk')).toBe(false)
    })

    it('error 档降回 warning 档 → 发 warning（不是「已恢复」，与事实不符）', () => {
      const { notifications, activeAlerts } = buildAlertNotifications(
        { diskPercent: 88 },
        disk,
        new Set(['criticalDisk']),
      )
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.type).toBe('highDisk')
      expect(activeAlerts.has('criticalDisk')).toBe(false)
      expect(activeAlerts.has('highDisk')).toBe(true)
    })

    it('降到阈值以下 → 恢复通知并清空两档', () => {
      const { notifications, activeAlerts } = buildAlertNotifications(
        { diskPercent: 40 },
        disk,
        new Set(['highDisk']),
      )
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.content).toBe('磁盘空间已恢复正常')
      expect(activeAlerts.size).toBe(0)
    })

    it('阈值取「大于等于」：正好等于 warning/error 即告警（边界闭区间）', () => {
      const atWarn = buildAlertNotifications({ diskPercent: 85 }, disk, new Set())
      expect(atWarn.notifications[0]?.type).toBe('highDisk')
      expect(atWarn.activeAlerts.has('highDisk')).toBe(true)

      const atErr = buildAlertNotifications({ diskPercent: 95 }, disk, new Set())
      expect(atErr.notifications[0]?.type).toBe('criticalDisk')
      expect(atErr.activeAlerts.has('criticalDisk')).toBe(true)
    })

    it('阈值未下发（服务端未提供）→ 不判定磁盘告警', () => {
      const { notifications, activeAlerts } = buildAlertNotifications(
        { diskPercent: 99 },
        undefined,
        new Set(),
      )
      expect(notifications).toHaveLength(0)
      expect(activeAlerts.size).toBe(0)
    })

    it('阈值只给一半（缺 errorPercent）→ 整段不判（fail-closed，不用半套阈值猜）', () => {
      const partial: AlertThresholds = { ...DEFAULT_ALERT_THRESHOLDS, diskWarning: 85 }
      const { notifications, activeAlerts } = buildAlertNotifications(
        { diskPercent: 99 },
        partial,
        new Set(),
      )
      expect(notifications).toHaveLength(0)
      expect(activeAlerts.size).toBe(0)
    })
  })
})
