import { create } from 'zustand'
import {
  buildAlertNotifications,
  DEFAULT_ALERT_THRESHOLDS,
  type AlertThresholds,
  type AlertType,
} from '@/lib/notifications'

/**
 * 当前服务器的超标状态（仪表盘常驻告警条的载体）。
 *
 * 只保存「此刻是否超标」，不保存通知条目：事实侧（TPS/CPU/内存/磁盘跃迁）由服务端
 * 收件箱记录，本 store 只回答界面上的一个状态问题——告警条要不要常驻。
 */

interface HealthAlertState {
  activeAlerts: Set<AlertType>
  /** performanceUpdate / systemStatsUpdate 的读数与阈值（阈值缺项则不判该项） */
  applyPerformance: (perf: {
    tps?: number | null
    cpu?: number | null
    memoryPercent?: number | null
    diskPercent?: number | null
    thresholds?: Partial<AlertThresholds>
  }) => void
  /**
   * 切换服务器或凭据重建时清空状态机：`activeAlerts` 记的是「当前服务器是否超标」，
   * 跨服务器沿用会把 A 的低 TPS 读成 B 的「已恢复」，或让 B 真实的低 TPS 被静默吞掉。
   */
  reset: (scope?: 'instance') => void
}

export const useHealthAlertStore = create<HealthAlertState>()((set) => ({
  activeAlerts: new Set(),

  applyPerformance: (perf) =>
    set((s) => ({
      activeAlerts: buildAlertNotifications(
        perf,
        perf.thresholds ? { ...DEFAULT_ALERT_THRESHOLDS, ...perf.thresholds } : undefined,
        s.activeAlerts,
      ).activeAlerts,
    })),

  reset: (scope) =>
    set((s) => ({
      activeAlerts:
        scope === 'instance'
          ? new Set(
              [...s.activeAlerts].filter((alert) => alert !== 'lowTps' && alert !== 'highCpu'),
            )
          : new Set(),
    })),
}))
