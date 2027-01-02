import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
  instanceStartupStateSchema,
  wsGameruleChangedPayloadSchema,
  wsPlayerStatsPayloadSchema,
  wsWeatherPayloadSchema,
  type NotificationItem,
  type WsStatusEventName,
} from '@mc-commander/schemas'
import { McSocket } from '@/api/ws'
import { queryKeys } from '@/api/queries'
import { applyGameruleChange } from '@/features/world/queries'
import { applyPlayerStats } from '@/features/players/queries'
import { useConnectionStore } from '@/stores/connection'
import { useAuthStore } from '@/stores/auth'
import { useServerStore } from '@/stores/server'
import { useDeployStore } from '@/stores/deploy'
import { useRestartPendingStore } from '@/stores/restart-pending'
import { applyUpgradeProgress, isUpgradeTerminal } from '@/stores/upgrade'
import { applyBackupProgress, clearBackupProgress } from '@/stores/backup-progress'
import {
  applyWorldUpgradeFraction,
  clearWorldUpgradeProgress,
} from '@/stores/world-upgrade-progress'
import { useHealthAlertStore } from '@/stores/health-alerts'
import { emitRemindedNotifications } from '@/hooks/use-notification-toasts'
import { apiGetNotifications } from '@/api/notifications'
import { useTerminalStore } from '@/stores/terminal'
import { readHostMemoryPercent } from '@/lib/instance-memory'
import { sessionAppliesToPanel } from '@/lib/mc-connection'
import type { InstanceStatus, UpgradeStage, WsMessage } from '@/api/types'
import { validateWsPayload } from '@/api/ws-payload-validation'

/**
 * useServerSocket —— WS 单例 hook
 * - 建立 McSocket（subprotocol 鉴权），订阅当前服务器
 * - 事件分派：status 快照/performanceUpdate → ServerStore；提醒弹窗消费服务端事实
 * - 断线重连由 McSocket 内置（指数退避 ≤30s，订阅自动恢复）
 * - 每次鉴权成功都重建提醒水位并失效收件箱（断线期间的写入不补弹）
 */

let socketSingleton: McSocket | null = null
/**
 * 单例的「当前订阅者」回调。McSocket 只建一次、回调在构造时固定，
 * 而 effect 会因 StrictMode/凭据变更重挂——用模块级槽位转发，避免单例握着已清理的闭包。
 */
let socketStateHandler: ((state: { open: boolean }) => void) | null = null

/** 手动重连入口（降级横幅「重连」按钮用；无单例时返回 null 由调用方兜底） */
export function getSocketSingleton(): McSocket | null {
  return socketSingleton
}

// 首读没有缓存时，单独 invalidate 会复用在途旧请求；跨过连接或会话边界必须另读。
function reconcile(client: QueryClient, queryKey: readonly unknown[]) {
  void client.cancelQueries({ queryKey })
  void client.invalidateQueries({ queryKey })
}

export function useServerSocket(instanceId: string | null) {
  const apiKey = useConnectionStore((s) => s.apiKey)
  const baseUrl = useConnectionStore((s) => s.baseUrl)
  const connectionReady = useConnectionStore((s) => s.status === 'ready')
  // 安全主线：会话令牌优先于 API Key 作为 WS 鉴权凭据（登录后 session 变更触发重建连接）；
  // 令牌只在签发它的面板上有效，换地址后回落 API Key——否则等于拿 A 的令牌去连 B 的实时通道
  const session = useAuthStore((s) => s.session)
  const sessionToken = sessionAppliesToPanel(session, baseUrl) ? (session?.token ?? null) : null
  const applyWsSnapshot = useServerStore((s) => s.applyWsSnapshot)
  const applyWsPerformance = useServerStore((s) => s.applyWsPerformance)
  const applyWsWeather = useServerStore((s) => s.applyWsWeather)
  const applyWsStatusEvent = useServerStore((s) => s.applyWsStatusEvent)
  const setSocketConnected = useServerStore((s) => s.setSocketConnected)
  const setHasConnectedOnce = useServerStore((s) => s.setHasConnectedOnce)
  const applyHealthPerformance = useHealthAlertStore((s) => s.applyPerformance)
  const resetHealthAlerts = useHealthAlertStore((s) => s.reset)
  const clearRestartPending = useRestartPendingStore((s) => s.clearPending)
  const clearPhase = useServerStore((s) => s.setPhase)
  const applyDeployProgress = useDeployStore((s) => s.applyDeployProgress)
  const pushLog = useTerminalStore((s) => s.pushEntry)
  const queryClient = useQueryClient()

  // 当前订阅的服务器（ref 供事件处理器读取最新值）
  const instanceRef = useRef(instanceId)
  const pushState = useRef<boolean | undefined>(undefined)
  const subscribedId = useRef<string | null>(null)
  // eslint-disable-next-line react/refs -- latest-ref 模式：WS 事件处理器闭包读最新 instanceId，避免重建连接
  instanceRef.current = instanceId

  useEffect(() => {
    // 登出/凭据清空：显式关闭并置空单例（旧 token 不得占用实时通道，重连定时器一并清空）
    if (!connectionReady || (!apiKey && !sessionToken)) {
      if (socketSingleton) {
        socketSingleton.close()
        socketSingleton = null
      }
      // 凭据消失（登出/改配置）：旧收件箱缓存不得留给下一位使用者
      queryClient.removeQueries({ queryKey: queryKeys.notificationsRoot() })
      resetHealthAlerts()
      return
    }

    let disconnected = false
    // 连接身份包含面板地址：同 API Key 换地址也是另一条通道，不能复用旧连接
    if (socketSingleton && !socketSingleton.credentialsMatch({ apiKey, sessionToken, baseUrl })) {
      disconnected = true
      pushState.current = undefined
      // 换凭据后旧正文/计数不得短暂露出（缓存隔离按面板身份，API Key 变更时键不变）
      queryClient.removeQueries({ queryKey: queryKeys.notificationsRoot() })
      socketSingleton.close()
      socketSingleton = null
    }

    let disposed = false
    /* toast 水位：只播报连接期间新增的 remind 事实。首连与重连先取一次基线，
       断线期间补写的记录不再补弹（它们已经安静地进了收件箱）。 */
    let lastToastId: number | null = null
    let toastWatermarkBusy = false
    let toastRefreshQueued = false

    /**
     * 从基线之后逐页补齐候选提醒：只看最新一页会让 20 条普通记录把更早的提醒挤出窗口。
     * 单次最多补 5 页（1000 条）；仍落后就放弃这一轮——通知是增强面，不能无限重取。
     */
    const fetchFactsAfter = async (baseline: number) => {
      const collected: NotificationItem[] = []
      let beforeId: number | undefined
      for (let page = 0; page < 5; page += 1) {
        const res = await apiGetNotifications(useConnectionStore.getState(), {
          limit: 200,
          ...(beforeId != null ? { beforeId } : {}),
        })
        collected.push(...res.items)
        const oldest = res.items[res.items.length - 1]?.id
        if (!res.hasMore || oldest == null || oldest <= baseline) break
        beforeId = oldest
      }
      return collected.filter((item) => item.id > baseline)
    }

    const refreshToastFacts = async () => {
      if (disposed) return
      // 在途请求期间来的失效不能丢：记下来，等本轮结束后补取一次
      if (toastWatermarkBusy) {
        toastRefreshQueued = true
        return
      }
      toastWatermarkBusy = true
      try {
        if (lastToastId === null) {
          const page = await apiGetNotifications(useConnectionStore.getState(), { limit: 1 })
          lastToastId = page.items[0]?.id ?? 0
          return
        }
        const baseline = lastToastId
        const fresh = await fetchFactsAfter(baseline)
        if (disposed) return
        if (fresh.length > 0) {
          lastToastId = Math.max(...fresh.map((item) => item.id))
          emitRemindedNotifications(fresh.reverse())
        }
      } catch {
        // toast 是增强面：失败由收件箱错误态承担，不在这里再弹一条错误
      } finally {
        toastWatermarkBusy = false
        if (toastRefreshQueued && !disposed) {
          toastRefreshQueued = false
          void refreshToastFacts()
        }
      }
    }

    let socket = socketSingleton
    if (!socket) {
      socket = new McSocket({
        apiKey,
        baseUrl,
        sessionToken,
        // 连接生命周期边沿：断线即时置 false（激活「实时推送已断」降级态
        // 与降级横幅——只在 effect 挂载/卸载时置位的话，断线
        // 永远感知不到，degraded 态是死码）；重连成功 onopen 置回 true。
        // 经模块级槽位转发给当前 effect（单例可能比某一轮 effect 活得久）。
        onStateChange: (state) => socketStateHandler?.(state),
      })
      socketSingleton = socket
    }
    const handleSocketState = ({ open }: { open: boolean }) => {
      setSocketConnected(open)
      if (!open) {
        disconnected = true
        pushState.current = undefined
        return
      }
      const id = instanceRef.current
      if (id && disconnected) {
        socket?.subscribe(id)
        reconcile(queryClient, queryKeys.gamerules(id))
        reconcile(queryClient, queryKeys.players(id))
      }
      disconnected = false
      setHasConnectedOnce(true)
      // 每次重连先重建水位：断线期间的写入只进收件箱，不补弹
      lastToastId = null
      // 断线期间的事实要立即可见，不等下一次失效信号
      void queryClient.invalidateQueries({ queryKey: queryKeys.notificationsRoot() })
      void refreshToastFacts()
    }
    socketStateHandler = handleSocketState

    /* 失效信号合并窗口：服务端按 tick 合并，但聊天等高频事件仍可能每帧一信号；
       客户端再合并到最多 1 次/秒，避免每次信号把已加载的每一页都重取一遍 */
    let inboxInvalidateTimer: ReturnType<typeof setTimeout> | null = null
    /** 合并窗口内是否出现过新事实（读状态变化不补播提醒） */
    let inboxPendingNew = false
    const scheduleInboxInvalidate = (reason: unknown) => {
      if (reason !== 'read') inboxPendingNew = true
      if (inboxInvalidateTimer) return
      inboxInvalidateTimer = setTimeout(() => {
        inboxInvalidateTimer = null
        const hadNew = inboxPendingNew
        inboxPendingNew = false
        void queryClient.invalidateQueries({ queryKey: queryKeys.notificationsRoot() })
        if (hadNew) void refreshToastFacts()
      }, 1000)
    }

    const handleMessage = (msg: WsMessage) => {
      // 入口统一观测一次载荷结构：只告警不丢消息。丢弃会把「服务端改了字段」
      // 表现成「功能偶发消失」，而下面的兜底读取本来就是为字段缺失准备的
      validateWsPayload(msg.type, msg.data)
      const data = (msg.data ?? {}) as Record<string, unknown>

      /* 收件箱失效信号：不带正文/计数/eventId，只表示「去重取 REST」。
         它与服务器事件游标完全隔离——没有 eventId，所以既不会推进 lastEventId，
         也不会被 lastEventId 跳过。`reason=read` 只说明读状态变了，不用补播提醒。 */
      if (msg.type === 'notificationsChanged') {
        scheduleInboxInvalidate(data.reason)
        return
      }

      // 全局系统资源统计推送（broadcastAll，无 instanceId）
      if (msg.type === 'systemStatsUpdate') {
        void queryClient.invalidateQueries({ queryKey: queryKeys.systemStats() })
        /* 整机告警（磁盘 + 内存）：读数与阈值都在这条载荷里（阈值唯一来源分别是服务端
           config.diskAlert / config.memoryAlert）。整机指标与 TPS/CPU 不同源——后两者来自
           服务器 performanceUpdate，整机是 15s 一拍的系统读数，故在此分发而非并入
           服务器告警状态机的 performanceUpdate 链路。
           阈值缺失则不下发对应读数：buildAlertNotifications 便不判该项（宁可不告警，
           也不退回前端自带的一份数字与部署配置漂移）。
           ⚠️ memoryPercent 是**整机**已用 ÷ 整机总量，不是 MC 进程 RSS（那是
           performanceUpdate 的 memory 字段，分子分母不同源、不可当比例用），也不是 JVM 堆。 */
        const stats = data as {
          totalMemory?: number
          memoryPercent?: number
          diskUsage?: { primary?: { percent?: number } }
          diskAlert?: { warningPercent?: number; errorPercent?: number }
          memoryAlert?: { warningPercent?: number }
        }
        const diskPercent = stats.diskUsage?.primary?.percent
        const memoryPercent = readHostMemoryPercent(stats.totalMemory, stats.memoryPercent)
        // 阈值必须**合并进同一个对象**再下发：告警状态机只读一个 thresholds 键，
        // 若把磁盘与内存各写一个 thresholds 键（对象字面量里后者覆盖前者），磁盘阈值会
        // 被静默丢掉——表现是「磁盘告警消失」而内存告警照常，很难回溯。
        const thresholds: {
          diskWarning?: number
          diskError?: number
          memoryWarning?: number
        } = {}
        const perf: {
          diskPercent?: number
          memoryPercent?: number
          thresholds?: typeof thresholds
        } = {}
        // 读数与其阈值同源成对生效：只有一方到位时不判该项（宁可不告警，也不退回前端数字）
        if (diskPercent != null && stats.diskAlert) {
          perf.diskPercent = diskPercent
          thresholds.diskWarning = stats.diskAlert.warningPercent
          thresholds.diskError = stats.diskAlert.errorPercent
        }
        if (memoryPercent != null && stats.memoryAlert) {
          perf.memoryPercent = memoryPercent
          thresholds.memoryWarning = stats.memoryAlert.warningPercent
        }
        if (Object.keys(thresholds).length > 0) perf.thresholds = thresholds
        applyHealthPerformance(perf)
        return
      }

      /* 失败事件全局广播，出事的服务器未必是当前视图；弹窗由收件箱事实统一承担。
         backupFailed 仍需收敛进度条与备份列表——它走的是全局分支，不到下面的服务器门 */
      if (msg.type === 'backupFailed') {
        if (msg.instanceId) {
          clearBackupProgress(msg.instanceId)
          void queryClient.invalidateQueries({ queryKey: queryKeys.backups(msg.instanceId) })
        }
        return
      }
      if (msg.type === 'taskFailed' || msg.type === 'webhookDeliveryFailed') return
      if (msg.type === 'statusEvent' && msg.instanceId && typeof data.event === 'string') {
        // 游标已由 McSocket 推进；历史跃迁不能确认当前操作，也不能清掉保存后的待重启标记。
        if (msg.replayed) return
        const id = msg.instanceId
        const ev = data.event
        const isCurrent = id === instanceRef.current
        const crash = ev === 'crash'
        const paused = ev === 'circuit_breaker'
        const resumed = ev === 'auto_start_resumed'
        // 待重启标记与启停阶段按服务器归属，不跟随当前视图。
        if (ev === 'started') clearRestartPending(id)
        if (ev === 'started' || ev === 'stopped' || crash || paused) clearPhase(id, null)
        void queryClient.invalidateQueries({ queryKey: queryKeys.instances(), exact: true })
        void queryClient.invalidateQueries({ queryKey: queryKeys.instance(id), exact: true })
        if (data.refreshOnly === true || (!isCurrent && !crash && !paused && !resumed)) return

        if (isCurrent) applyWsStatusEvent(ev as WsStatusEventName)
        if (crash) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.crashArtifact(id) })
          void queryClient.invalidateQueries({ queryKey: queryKeys.crashHistory(id) })
        }
        return
      }
      if (msg.instanceId && msg.instanceId !== instanceRef.current) return

      // 全局进度事件（部署：创建新服务器前即有进度，无服务器归属）。
      // 归属字段（instanceId/instanceName 等）透传：连接补发恢复显示、部署横幅
      // 与「取消部署」定位服务端在途任务都需要它（取消端点按服务器 id 精确匹配）
      if (msg.type === 'deployProgress') {
        applyDeployProgress({
          stage: String(data.stage ?? ''),
          percent: Number(data.percent ?? 0),
          transferred: Number(data.transferred ?? 0),
          total: Number(data.total ?? 0),
          ...(data.error ? { error: String(data.error) } : {}),
          ...(data.instanceId ? { instanceId: String(data.instanceId) } : {}),
          ...(data.instanceName ? { instanceName: String(data.instanceName) } : {}),
        })
        return
      }

      // 部署终态（服务端已落收件箱，信封无 instanceId——部署服务器未入库）：
      // 完成时新服务器已入库，刷新列表（取消不产生服务器，无需刷新）
      if (
        msg.type === 'deployComplete' ||
        msg.type === 'deployFailed' ||
        msg.type === 'deployCancelled'
      ) {
        if (msg.type === 'deployComplete') {
          void queryClient.invalidateQueries({ queryKey: queryKeys.instances() })
        }
        return
      }

      // 升级终态（服务端已落收件箱；列表刷新由 upgradeProgress
      // 终态分支处理，不重复）
      if (
        msg.type === 'upgradeComplete' ||
        msg.type === 'upgradeFailed' ||
        msg.type === 'upgradeCancelled'
      ) {
        return
      }

      // 升级进度：服务器归属在 payload（信封 instanceId 由服务端 broadcast 盖章），
      // 可针对非当前查看服务器 → 只要求信封带 instanceId（服务端已按订阅过滤）
      if (msg.type === 'upgradeProgress') {
        if (!msg.instanceId) return
        const stage = String(data.stage ?? 'backup') as UpgradeStage
        applyUpgradeProgress({
          instanceId: String(data.instanceId ?? msg.instanceId),
          stage,
          percent: Number(data.percent ?? 0),
          detail: String(data.detail ?? ''),
          timestamp: Number(data.timestamp ?? Date.now()),
        })
        if (isUpgradeTerminal(stage)) {
          // 终态：刷新服务器列表（版本号/JAR 已变更；取消也可能经回滚改写 DB）
          void queryClient.invalidateQueries({ queryKey: queryKeys.instances() })
        }
        return
      }

      if (!msg.instanceId || msg.instanceId !== instanceRef.current) return

      switch (msg.type) {
        case 'statusSnapshot': {
          // 订阅和生命周期变化推送当前值，不从历史事件还原状态。
          const startupState = instanceStartupStateSchema.safeParse(data.startupState)
          const isRunning = Boolean(data.isRunning)
          const currentStartupState = startupState.data ?? (isRunning ? 'unknown' : 'stopped')
          const tps = typeof data.tps === 'number' ? data.tps : null
          const players = Array.isArray(data.players) ? data.players : []
          if (typeof data.msmpPush === 'boolean') {
            if (data.msmpPush && pushState.current === false) {
              reconcile(queryClient, queryKeys.gamerules(msg.instanceId))
            }
            pushState.current = data.msmpPush
          }
          if (currentStartupState !== 'ready') resetHealthAlerts('instance')
          applyWsSnapshot(msg.instanceId, {
            status: String(data.status ?? ''),
            isRunning,
            startupState: currentStartupState,
            players,
            tps,
            msmpPush: typeof data.msmpPush === 'boolean' ? data.msmpPush : undefined,
          })
          // 推送面连通状态（`capabilities.msmpPush`）也随快照回来：REST 详情是轮询取的，
          // 断连不会让它失效，界面会滞后一个轮询周期才把「实时」翻成「轮询」——期间它在说一件
          // 已经不再成立的事。快照是推送的 ⇒ 就地写进详情缓存，界面即时对齐。
          // 三态同 `worldUpgrade`：布尔＝权威值、**字段缺席＝未知**（旧服务端）⇒ 保持现状。
          queryClient.setQueryData<InstanceStatus>(queryKeys.instance(msg.instanceId), (detail) => {
            if (!detail) return detail
            return {
              ...detail,
              isRunning,
              startupState: currentStartupState,
              players,
              playerCount: players.length,
              tps,
              capabilities:
                typeof data.msmpPush === 'boolean'
                  ? { ...detail.capabilities, msmpPush: data.msmpPush }
                  : detail.capabilities,
            }
          })
          if (startupState.success) {
            queryClient.setQueryData<InstanceStatus[]>(queryKeys.instances(), (list) =>
              list?.map((item) =>
                item.id === msg.instanceId
                  ? {
                      ...item,
                      isRunning,
                      startupState: currentStartupState,
                      players,
                      playerCount: players.length,
                      tps,
                    }
                  : item,
              ),
            )
          }
          // 世界格式升级属 state 类事件（契约 WS_EVENT_KINDS），权威读法随快照回来。
          // 三态必须分开：对象＝在途、null＝**确认空闲**（清掉本地残留）、
          // **字段缺席＝未知**（旧服务端或无权限，保持现状）——缺席时若按「没有升级」处理，
          // 会把正在跑的进度条抹掉。
          if ('worldUpgrade' in data) {
            const inFlight = data.worldUpgrade as { progress?: number | null } | null
            if (inFlight === null) clearWorldUpgradeProgress(msg.instanceId)
            else applyWorldUpgradeFraction(msg.instanceId, inFlight?.progress)
          }
          break
        }
        case 'performanceUpdate': {
          const p = {
            cpu: Number(data.cpu ?? 0),
            memory: Number(data.memory ?? 0),
            tps: typeof data.tps === 'number' ? data.tps : null,
            mspt: Number(data.mspt ?? 0),
            worldTime: data.worldTime == null ? null : Number(data.worldTime),
            worldDay: data.worldDay == null ? null : Number(data.worldDay),
            sleepingPlayers: Number(data.sleepingPlayers ?? 0),
            sleepingPlayerNames: (data.sleepingPlayerNames as string[]) ?? [],
            awakePlayerNames: (data.awakePlayerNames as string[]) ?? [],
          }
          applyWsPerformance(p)
          /* 告警状态机（TPS/CPU/内存跃迁单次通知）。
             只传 tps/cpu，**刻意不传 memoryPercent**：payload 的 `memory` 是进程 RSS
             （Windows WorkingSet / Linux statm RSS / macOS ps rss，见
             mc-server/stats-collector.js），要得出「内存使用率」还缺一个合法分母——
             整机 RAM 会让比例失真（stat-cards.tsx 明示「进程内存 / 整机总量」不可用），
             -Xmx 堆上限又因 RSS ≠ 堆（含元空间/线程栈/直接内存/GC 余量）同样不准。
             阈值 80% 因此在本链路上无可靠输入，highMemory 结构性不可触发；
             补这条通道要先由服务端提供真实堆使用率（如 JMX / /proc 的堆指标），
             属独立的能力项，不在前端接线范围内。 */
          const startupState =
            useServerStore.getState().status?.startupState ??
            queryClient.getQueryData<InstanceStatus>(queryKeys.instance(msg.instanceId))
              ?.startupState
          applyHealthPerformance({
            ...(startupState === 'ready' && p.tps !== null ? { tps: p.tps } : {}),
            cpu: p.cpu,
          })
          break
        }
        case 'log': {
          pushLog(
            msg.instanceId,
            String(data.text ?? ''),
            (data.type as 'stdout' | 'stderr' | 'command') ?? 'stdout',
          )
          break
        }
        case 'gameruleChanged': {
          const change = wsGameruleChangedPayloadSchema.safeParse(data)
          if (change.success) applyGameruleChange(queryClient, msg.instanceId, change.data)
          break
        }
        case 'playerStatsUpdate': {
          const stats = wsPlayerStatsPayloadSchema.safeParse(data)
          if (stats.success) applyPlayerStats(queryClient, msg.instanceId, stats.data)
          break
        }
        // 官方名单变化（面板外的 /op、/whitelist、/ban 也会推来）：只失效重取，
        // **不落通知条目**——面板自己的操作已经给过反馈，落条目会让同一次操作在通知中心
        // 出现两条（这正是「重复不双报」要避免的）
        case 'nameListChanged':
          void queryClient.invalidateQueries({ queryKey: queryKeys.players(msg.instanceId) })
          break
        case 'playerJoin':
        case 'playerLeave':
          if (!msg.replayed) reconcile(queryClient, queryKeys.players(msg.instanceId))
          break
        case 'playerChat':
          // 聊天不改变物品栏或复活点，避免每条消息都重查详情。
          if (!msg.replayed)
            void queryClient.invalidateQueries({
              queryKey: queryKeys.players(msg.instanceId),
              exact: true,
            })
          break
        case 'playerDeath':
        case 'playerRespawn':
        case 'playerSleep':
        case 'achievement':
          if (!msg.replayed)
            void queryClient.invalidateQueries({ queryKey: queryKeys.players(msg.instanceId) })
          break
        case 'backupProgress':
        case 'restoreProgress': {
          // 进度推送（1s 节流）：瞬态 UI 状态进 backup-progress store，
          // 不进通知中心（高频事件落库会挤占断线补齐配额）
          applyBackupProgress(
            msg.instanceId,
            msg.type === 'backupProgress' ? 'create' : 'restore',
            Number(data.backupId ?? 0),
            Number(data.percent ?? 0),
          )
          break
        }
        case 'backupComplete':
        case 'backupCancelled':
        case 'restoreComplete':
        case 'restoreFailed':
        case 'restoreCancelled':
          // 终态清除进度条 + 直接失效备份列表（不再借收件箱的 items[0] 触发）
          clearBackupProgress(msg.instanceId)
          void queryClient.invalidateQueries({ queryKey: queryKeys.backups(msg.instanceId) })
          break
        case 'backupStart':
        case 'restoreStart':
          // 新操作开始：清上一次的进度条目——终态事件对非当前服务器会被上方
          // 服务器门拦下，回切后陈旧百分比会污染本次进度条（降级路径无新推送时
          // 会整段显示旧值）
          clearBackupProgress(msg.instanceId)
          void queryClient.invalidateQueries({ queryKey: queryKeys.backups(msg.instanceId) })
          break
        // worldUpgrade（MC 世界格式升级，服务端经 MSMP 推送）单列：进度是「同一条消息的
        // 连续修正」（1 条/秒），交通知层会刷爆列表，故就地更新一条进度条，只有跃迁
        // （started / finished / failed）才交回通知层——见 lib/notifications.ts。
        case 'worldUpgrade': {
          const data = msg.data as Record<string, unknown>
          // 结构告警已在入口统一做过（见 handleMessage 顶部），这里只按宽松读取取用：
          // 解析失败时仍要尽力显示进度，否则「服务端改了字段」表现为「进度条有时不出现」
          const state = String(data.state ?? '')
          if (state === 'progress') {
            const raw = data.progress
            // 判据必须是 typeof number：契约允许 progress 为 null（零参通知的 params 整个缺席
            // 时服务端就发 null），而 `Number(null) === 0` 会被当成合法的 0% 渲染出一条恒空的条。
            // 量纲（0..1 分数 → 百分数）在 applyWorldUpgradeFraction 里只换算一次。
            if (typeof raw === 'number') applyWorldUpgradeFraction(msg.instanceId, raw)
            break
          }
          // 开始与终态都清一次：开始清掉上一轮残留（服务端被强杀时没有终态事件），
          // 终态清掉本条进度条
          clearWorldUpgradeProgress(msg.instanceId)
          break
        }
        case 'weatherUpdate': {
          const weather = wsWeatherPayloadSchema.safeParse(data)
          if (weather.success) applyWsWeather(weather.data)
          break
        }
        case 'backupSkipped':
          void queryClient.invalidateQueries({ queryKey: queryKeys.backups(msg.instanceId) })
          break
        default:
          break
      }
    }

    const off = socket.on(handleMessage)

    void socket
      .connect()
      .then(() => {
        if (disposed) return
        setSocketConnected(true)
        setHasConnectedOnce(true)
        if (instanceRef.current) {
          socket?.subscribe(instanceRef.current)
        }
        // 复用已打开的连接（effect 重挂/StrictMode）时不会再收到 open 边沿：
        // 这一轮还没有水位就补建，否则下一次失效帧会被当成「首连」而不播报
        if (lastToastId === null) void refreshToastFacts()
      })
      .catch(() => {
        // 连接失败由 McSocket 重连逻辑接管
      })

    return () => {
      disposed = true
      if (socketStateHandler === handleSocketState) socketStateHandler = null
      if (inboxInvalidateTimer) clearTimeout(inboxInvalidateTimer)
      off()
      setSocketConnected(false)
      // 单例保留（跨页面复用）；服务器切换由下方 effect 处理订阅
    }
  }, [
    connectionReady,
    apiKey,
    sessionToken,
    baseUrl,
    applyWsSnapshot,
    applyWsPerformance,
    applyWsWeather,
    applyWsStatusEvent,
    setSocketConnected,
    setHasConnectedOnce,
    applyHealthPerformance,
    applyDeployProgress,
    pushLog,
    clearPhase,
    resetHealthAlerts,
    clearRestartPending,
    queryClient,
  ])

  // 服务器切换：更新订阅 + 清空告警状态机。
  // 状态机记的是「当前服务器是否处于超标态」，跨服务器沿用会串味：A 低 TPS 置位后切到
  // 正常的 B，会把 B 读成「已恢复」；反之 B 也低时会因已在集合里而吞掉真实告警。
  // 清空后首个 performanceUpdate 会重新判定。
  useEffect(() => {
    const socket = socketSingleton
    resetHealthAlerts('instance')
    pushState.current = undefined
    // 离开期间的增量不写缓存。只标记旧服，不能打断新服刚开始的首读。
    const previous = subscribedId.current
    if (previous && previous !== instanceId) {
      for (const queryKey of [queryKeys.gamerules(previous), queryKeys.players(previous)]) {
        void queryClient.cancelQueries({ queryKey })
        void queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
      }
    }
    subscribedId.current = instanceId
    if (!socket || !connectionReady || !instanceId) return
    socket.subscribe(instanceId)
  }, [instanceId, connectionReady, resetHealthAlerts, queryClient])

  return socketSingleton
}
