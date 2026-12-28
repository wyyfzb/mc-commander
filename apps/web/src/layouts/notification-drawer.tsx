import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Ban,
  CalendarX,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircuitBoard,
  CloudSun,
  Cpu,
  Gauge,
  HardDrive,
  HeartPulse,
  History,
  Layers,
  LogIn,
  LogOut,
  MemoryStick,
  MessageSquare,
  MoonStar,
  Play,
  RefreshCw,
  Rocket,
  Save,
  Settings2,
  SkipForward,
  Skull,
  Square,
  Trophy,
  Undo2,
  Webhook,
  WifiOff,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { gameAction, openGameEvent } from '@/hooks/use-notification-toasts'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import type { NotificationItem, NotificationTypeId, NotificationView } from '@mc-commander/schemas'
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { SEMANTIC_TONE_CLASSES, type SemanticTone, type ToneClasses } from '@/components/mcs/tone'
import { ProgressBar } from '@/components/mcs/progress-bar'
import {
  useInstances,
  useMarkAllNotificationsRead,
  useMarkNotificationsRead,
  useNotificationInbox,
  useUndoNotificationsReadAll,
} from '@/api/queries'
import { ApiError } from '@/api/client'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { useWorldUpgradeProgressStore } from '@/stores/world-upgrade-progress'
import { formatNotificationTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { instanceHueFillClass } from '@/lib/instance-hue'

/**
 * 通知抽屉 —— 服务端收件箱的分诊层。
 *
 * 数据只有一套来源：REST 分页列表（WS 的 `notificationsChanged` 只负责失效重取）。
 * 默认看「异常」（目录口径的事故/告警跃迁），「全部记录」在展示层按 groupKey + 小时
 * 折叠；折叠只发生在这里，事实表始终一行一条，展开后仍能逐条标读与跳转。
 */

const TYPE_ICON: Record<NotificationTypeId, LucideIcon> = {
  gamerule: Settings2,
  dimension: Layers,
  nameList: History,
  join: LogIn,
  leave: LogOut,
  death: Skull,
  revive: HeartPulse,
  achievement: Trophy,
  chat: MessageSquare,
  sleep: MoonStar,
  serverStart: Play,
  serverStop: Square,
  serverCrash: AlertTriangle,
  save: Save,
  circuitBreaker: CircuitBoard,
  lowTps: Gauge,
  highCpu: Cpu,
  highMemory: MemoryStick,
  highDisk: HardDrive,
  criticalDisk: HardDrive,
  weatherChange: CloudSun,
  backupStart: Archive,
  backupComplete: CheckCircle2,
  backupFailed: AlertCircle,
  backupSkipped: SkipForward,
  backupCancelled: Ban,
  restoreStart: History,
  restoreComplete: CheckCheck,
  restoreFailed: XCircle,
  restoreCancelled: Ban,
  taskFailed: CalendarX,
  webhookFailed: Webhook,
  deployComplete: Rocket,
  deployFailed: XCircle,
  deployCancelled: Ban,
  upgradeComplete: CheckCircle2,
  upgradeFailed: XCircle,
  upgradeCancelled: Ban,
  worldUpgradeStart: AlertTriangle,
  worldUpgradeComplete: CheckCircle2,
  worldUpgradeFailed: XCircle,
}

/** 中性档（进出/停服等无成败含义的事件）：次级底，不占语义六色 */
const NEUTRAL_TYPE_COLOR: ToneClasses = {
  text: 'text-mcs-text-muted',
  bg: 'bg-mcs-bg-secondary',
  border: 'border-mcs-border-default',
}

/**
 * 类型 → 语义档（色值来自 components/mcs/tone，勿在此手抄）。
 * 用档位名而非类名建表：三处着色（底/边/图标）由一处派生，改档不会漏改其中一处。
 */
export const NOTIFICATION_TONE: Record<NotificationTypeId, SemanticTone | 'neutral'> = {
  gamerule: 'info',
  dimension: 'info',
  nameList: 'info',
  join: 'success',
  leave: 'neutral',
  death: 'error',
  revive: 'success',
  achievement: 'purple',
  chat: 'info',
  sleep: 'info',
  serverStart: 'success',
  serverStop: 'neutral',
  serverCrash: 'error',
  circuitBreaker: 'error',
  save: 'info',
  lowTps: 'warning',
  highCpu: 'warning',
  highMemory: 'warning',
  highDisk: 'warning',
  criticalDisk: 'error',
  weatherChange: 'info',
  backupStart: 'info',
  backupComplete: 'success',
  backupFailed: 'error',
  backupSkipped: 'warning',
  backupCancelled: 'neutral',
  restoreStart: 'info',
  restoreComplete: 'success',
  restoreFailed: 'error',
  restoreCancelled: 'neutral',
  taskFailed: 'error',
  webhookFailed: 'error',
  deployComplete: 'success',
  deployFailed: 'error',
  deployCancelled: 'neutral',
  upgradeComplete: 'success',
  upgradeFailed: 'error',
  upgradeCancelled: 'neutral',
  worldUpgradeStart: 'warning',
  worldUpgradeComplete: 'success',
  worldUpgradeFailed: 'error',
}

function notificationColor(type: NotificationTypeId): ToneClasses {
  const tone = NOTIFICATION_TONE[type]
  return tone === 'neutral' ? NEUTRAL_TYPE_COLOR : SEMANTIC_TONE_CLASSES[tone]
}

/** 折叠摘要里的动词：同一小时窗口内按类型计数 */
const GROUP_VERB: Partial<Record<NotificationTypeId, string>> = {
  gamerule: '规则变化',
  dimension: '维度变化',
  nameList: '名单变化',
  join: '加入',
  leave: '离开',
  death: '死亡',
  revive: '重生',
  achievement: '达成成就',
  chat: '聊天',
  sleep: '睡眠变化',
  save: '保存',
  serverStart: '启动',
  serverStop: '停止',
  weatherChange: '天气变化',
  backupStart: '备份开始',
  backupComplete: '备份完成',
  backupSkipped: '备份跳过',
  restoreStart: '恢复开始',
  restoreComplete: '恢复完成',
  deployComplete: '部署完成',
  upgradeComplete: '升级完成',
  worldUpgradeStart: '世界升级开始',
  worldUpgradeComplete: '世界升级完成',
}

interface Destination {
  to: string
  label: string
  /** 目标页面按全局选中服务器渲染时，必须一并切换归属（备份页即此形态） */
  switchInstanceId?: string
}

function destinationOf(item: NotificationItem): Destination | null {
  if (item.type === 'webhookFailed') {
    return { to: '/settings/notifications/external', label: '检查外部推送' }
  }
  if (item.type.startsWith('backup') || item.type.startsWith('restore')) {
    return {
      to: '/backups',
      label: '查看备份记录',
      ...(item.instanceId ? { switchInstanceId: item.instanceId } : {}),
    }
  }
  if (item.instanceId) {
    return {
      to: `/instances?focus=${encodeURIComponent(item.instanceId)}`,
      label: '查看服务器',
    }
  }
  if (item.category === 'health') return { to: '/dashboard', label: '查看诊断' }
  if (item.category === 'ops') return { to: '/instances', label: '查看服务器' }
  return null
}

interface NotificationDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * 单条事实行。
 *
 * 进度订阅下沉到行内且只取本条服务器：世界格式升级是 1 条/秒的推送，订阅整张表会让
 * 全部条目跟着重渲染。
 */
function NotificationRow({
  item,
  serverName,
  onOpenChange,
  nested = false,
}: {
  item: NotificationItem
  /** 归属服务器名（按钮内子节点在无障碍树里是 presentational，必须拼进 aria-label） */
  serverName: string | null
  onOpenChange: (open: boolean) => void
  nested?: boolean
}) {
  const navigate = useNavigate()
  const markRead = useMarkNotificationsRead()
  const upgradePercent = useWorldUpgradeProgressStore((s) =>
    item.type === 'worldUpgradeStart' && item.instanceId ? s.progress[item.instanceId] : undefined,
  )
  const Icon = TYPE_ICON[item.type]
  const color = notificationColor(item.type)
  const isPlayer = item.category === 'player'
  const unread = item.readAt === null
  const action = gameAction(item)
  const destination = action ? { label: action, to: '' } : destinationOf(item)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const source =
    item.game?.source === 'sample' ? '状态采样' : item.game?.source === 'save' ? '存档读数' : null

  const open = () => {
    const markOpened = () => {
      if (unread)
        markRead.mutate([item.id], {
          onError: () => toast.error('标记已读失败，请重试'),
        })
    }
    // 未读视图标读后会卸载当前行，须先完成身份核对，否则会中断跳转。
    if (action) {
      pending.current?.abort()
      pending.current = new AbortController()
      void openGameEvent(
        item,
        navigate,
        usePanelPreferencesStore.getState().generation,
        () => {
          markOpened()
          onOpenChange(false)
        },
        pending.current.signal,
      )
      return
    }
    markOpened()
    if (!destination) return
    onOpenChange(false)
    // 备份页按全局选中服务器渲染：先切归属再跳，否则会打开另一台服务器的备份
    if (destination.switchInstanceId) {
      useServerStore.getState().setInstanceId(destination.switchInstanceId)
    }
    navigate(destination.to)
  }

  // 条目整体是 button ⇒ 子节点在无障碍树里一律 presentational，时间/归属/正文/进度都得拼进 aria-label
  const detail = [
    serverName ?? '主机级',
    formatNotificationTime(Date.parse(item.occurredAt)),
    unread && item.remind ? '未读提醒' : null,
    source,
    item.body?.trim() || null,
  ]
    .filter(Boolean)
    .join('，')
  const baseLabel = `${unread ? '未读：' : ''}${item.title}，${detail}${
    destination ? `，点击${destination.label}` : ''
  }`
  const entryLabel =
    upgradePercent === undefined
      ? baseLabel
      : `${baseLabel}，升级进度 ${Math.round(upgradePercent)}%`

  return (
    <button
      type="button"
      onClick={open}
      className={cn(
        'flex w-full shrink-0 gap-2 rounded-mcs-sm border px-3 py-2 text-left wrap-anywhere',
        !nested && !isPlayer && 'bg-mcs-bg-secondary',
        isPlayer && color.bg,
        item.readAt === null ? cn('border', color.border) : 'border-mcs-border-muted',
        destination && 'cursor-pointer transition-colors hover:border-mcs-accent-border',
      )}
      aria-label={entryLabel}
    >
      {/* 服务器固定色相标识（非语义 identity）：独立左列，**不进**操作入口那行 */}
      {item.instanceId && (
        <span className="flex shrink-0 items-start pt-0.5" aria-hidden>
          <span
            data-instance-hue
            className={cn('size-2 rounded-full', instanceHueFillClass(item.instanceId))}
          />
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-mcs-xs text-mcs-text-muted">
          <Icon className={cn('size-3.5 shrink-0', color.text)} aria-hidden />
          {unread &&
            (item.remind ? (
              <span className="font-semibold text-mcs-accent-fg">未读提醒</span>
            ) : (
              <span className="size-1.5 shrink-0 rounded-full bg-mcs-text-muted" aria-hidden />
            ))}
          <span className="min-w-0 flex-auto">{serverName ?? '主机级'}</span>
          {source && <span>{source}</span>}
          <time dateTime={item.occurredAt} className="mcs-num shrink-0">
            {formatNotificationTime(Date.parse(item.occurredAt))}
          </time>
        </span>
        <span
          className={cn(
            isPlayer ? 'text-mcs-sm' : 'line-clamp-3 text-mcs-xs',
            item.readAt === null
              ? 'font-medium text-mcs-text-default'
              : 'font-normal text-mcs-text-muted',
          )}
        >
          {item.title}
        </span>
        {item.body && (
          <span className="line-clamp-2 text-mcs-xs text-mcs-text-muted">{item.body}</span>
        )}
        {upgradePercent !== undefined && (
          <span className="flex items-center gap-2">
            <ProgressBar percent={upgradePercent} />
            <span className="shrink-0 text-mcs-xs text-mcs-text-muted tnum">
              {Math.round(upgradePercent)}%
            </span>
          </span>
        )}
        {destination && (
          <span className="flex items-center gap-0.5 text-mcs-xs text-mcs-info-fg">
            {destination.label}
            <ChevronRight className="size-3" aria-hidden />
          </span>
        )}
      </span>
    </button>
  )
}

type DisplayEntry =
  | { kind: 'item'; item: NotificationItem }
  | {
      kind: 'group'
      key: string
      hour: number
      items: NotificationItem[]
      serverName: string | null
    }

function groupKeyOf(item: NotificationItem): string {
  // 按 epoch 小时分桶：夏令时回拨会让两个不同的钟点读到同一个本地时/分，
  // 用本地年月日时会合并成一组、把两个小时的记录算进同一个计数
  const hourBucket = Math.floor(Date.parse(item.occurredAt) / 3_600_000)
  return `${item.groupKey}|${hourBucket}`
}

function summarizeGroup(items: NotificationItem[]): string {
  const counts = new Map<NotificationTypeId, number>()
  for (const item of items) counts.set(item.type, (counts.get(item.type) ?? 0) + 1)
  return [...counts.entries()]
    .map(([type, count]) => `${count} 次${GROUP_VERB[type] ?? type}`)
    .join('、')
}

/** 折叠只发生在展示层；事故/告警跃迁永不进折叠组，失败明细因此始终逐条可见 */
function buildEntries(
  items: NotificationItem[],
  instanceNames: Map<string, string>,
  fold: boolean,
): DisplayEntry[] {
  const groups = new Map<string, Extract<DisplayEntry, { kind: 'group' }>>()
  const entries: DisplayEntry[] = []
  for (const item of items) {
    if (!fold || item.anomaly || (item.game && (item.remind || item.type !== 'chat'))) {
      entries.push({ kind: 'item', item })
      continue
    }
    const key = groupKeyOf(item)
    const existing = groups.get(key)
    if (existing) {
      existing.items.push(item)
      continue
    }
    const entry: Extract<DisplayEntry, { kind: 'group' }> = {
      kind: 'group',
      key,
      hour: new Date(item.occurredAt).getHours(),
      items: [item],
      serverName: item.instanceId ? (instanceNames.get(item.instanceId) ?? item.instanceId) : null,
    }
    groups.set(key, entry)
    entries.push(entry)
  }
  // 单条成组没有折叠收益，退回普通行
  return entries.map((entry) =>
    entry.kind === 'group' && entry.items.length === 1
      ? { kind: 'item', item: entry.items[0]! }
      : entry,
  )
}

const DAY_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
})

function dayLabel(iso: string): string {
  const date = new Date(iso)
  const today = new Date()
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  if (startOfDate >= startOfToday) return '今天'
  if (startOfDate >= startOfToday - 86_400_000) return '昨天'
  return `更早（${DAY_FORMATTER.format(date)}）`
}

function hourRange(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00–${String(hour).padStart(2, '0')}:59`
}

function GroupRow({
  entry,
  expanded,
  onToggle,
}: {
  entry: Extract<DisplayEntry, { kind: 'group' }>
  expanded: boolean
  onToggle: () => void
}) {
  const unread = entry.items.some((item) => item.readAt === null)
  const summary = summarizeGroup(entry.items)
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      className="flex items-start gap-2 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-secondary px-3 py-2 text-left transition-colors hover:border-mcs-accent-border"
    >
      <Layers className="mt-0.5 size-3.5 shrink-0 text-mcs-text-muted" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-mcs-xs text-mcs-text-default">
          {unread && <span className="size-1.5 rounded-full bg-mcs-text-muted" aria-hidden />}
          <span className="tnum">
            {hourRange(entry.hour)} · {entry.serverName ?? '主机'}
          </span>
        </span>
        <span className="text-mcs-xs text-mcs-text-muted">{summary}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1 text-mcs-2xs text-mcs-text-muted">
        {entry.items.length}
        <ChevronDown
          className={cn('size-3.5 transition-transform', expanded && 'rotate-180')}
          aria-hidden
        />
      </span>
    </button>
  )
}

export function NotificationDrawer({ open, onOpenChange }: NotificationDrawerProps) {
  const navigate = useNavigate()
  const [view, setView] = useState<NotificationView>('anomaly')
  const [instanceFilter, setInstanceFilter] = useState<string | null>(null)
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [undo, setUndo] = useState<{
    batch: string
    updated: number
    view: NotificationView
    instanceId: string | null
    connectionKey: string
  } | null>(null)

  const { data: instances } = useInstances()
  const connectionKey = useConnectionStore((s) => `${s.baseUrl}|${s.apiKey}`)
  const socketConnected = useServerStore((s) => s.socketConnected)
  const multiServer = (instances?.length ?? 0) > 1
  // 选中的服务器可能已被删除、只剩一台时下拉也已隐藏：筛选从当前有效列表派生，
  // 否则隐藏的旧 id 仍会参与查询与批量标读
  const filterExists =
    instanceFilter != null && (instances ?? []).some((item) => item.id === instanceFilter)
  const effectiveFilter = multiServer && filterExists ? instanceFilter : null

  const inbox = useNotificationInbox({ view, instanceId: effectiveFilter })
  const markAllRead = useMarkAllNotificationsRead()
  const undoMarkAll = useUndoNotificationsReadAll()

  const items = useMemo(() => inbox.data?.pages.flatMap((page) => page.items) ?? [], [inbox.data])
  const summary = inbox.data?.pages[0]
  const unreadGame = summary?.unreadGame ?? 0
  const unreadAnomaly = summary?.unreadAnomaly ?? 0
  const unreadCount =
    summary?.unreadGame != null && summary?.unreadAnomaly != null
      ? unreadGame + unreadAnomaly
      : (summary?.unreadCount ?? 0)
  const unreadRecords = summary?.unreadRecords ?? 0
  const newestId = items[0]?.id
  const forbidden = inbox.error instanceof ApiError && inbox.error.httpStatus === 403
  const instanceNames = useMemo(
    () => new Map((instances ?? []).map((item) => [item.id, item.name])),
    [instances],
  )
  const entries = useMemo(
    () => buildEntries(items, instanceNames, view !== 'anomaly'),
    [items, instanceNames, view],
  )

  // 撤销目标随身携带操作时的视图/筛选/面板身份：换筛选或换面板后旧目标不再展示，
  // 也不会把令牌用到另一台面板的库上
  const activeUndo =
    undo &&
    undo.view === view &&
    undo.instanceId === effectiveFilter &&
    undo.connectionKey === connectionKey
      ? undo
      : null

  const markCurrentRead = () => {
    if (newestId == null) return
    markAllRead.mutate(
      {
        beforeId: newestId,
        view,
        ...(effectiveFilter ? { instanceId: effectiveFilter } : {}),
      },
      {
        onSuccess: (data) => {
          if (data.updated > 0) {
            setUndo({
              batch: data.batch,
              updated: data.updated,
              view,
              instanceId: effectiveFilter,
              connectionKey,
            })
          }
        },
        onError: () => toast.error('标记已读失败，请重试'),
      },
    )
  }

  const undoRead = () => {
    if (!activeUndo) return
    undoMarkAll.mutate(
      { batch: activeUndo.batch },
      {
        onSuccess: () => setUndo(null),
        onError: () => toast.error('撤销失败，请重试'),
      },
    )
  }

  const clearFilter = () => {
    setInstanceFilter(null)
    setView('all')
    setUndo(null)
  }

  // 换筛选/视图即作废上一次批量标读的撤销入口：旧批次不属于当前列表，
  // 切回来也不该把旧操作重新摆出来
  const changeView = (next: NotificationView) => {
    setView(next)
    setUndo(null)
  }
  const changeFilter = (next: string | null) => {
    setInstanceFilter(next)
    setUndo(null)
  }

  const inGame = view === 'game' || view === 'game-unread'
  const emptyCopy =
    view === 'game-unread'
      ? '当前范围内没有未读游戏提醒。'
      : effectiveFilter
        ? '没有匹配的通知。'
        : view === 'game'
          ? '最近 30 天没有游戏动态。'
          : view === 'anomaly'
            ? '当前范围内没有异常记录。'
            : '最近 30 天没有通知记录。'

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="flex max-w-96 flex-col gap-0 p-0 shadow-mcs-overlay data-[side=right]:w-full"
        // Radix 没有绑定 trigger：默认关闭后焦点落到 body，键盘用户丢失位置
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          document.querySelector<HTMLElement>('[data-notification-bell]')?.focus()
        }}
      >
        <SheetHeader className="flex-row items-center justify-between border-b border-mcs-border-muted py-3 pl-4 pr-3">
          <SheetTitle className="flex items-center gap-2 text-mcs-lg">
            通知
            {unreadCount > 0 && (
              <>
                <span className="sr-only">，{unreadCount} 条未读提醒</span>
                <span
                  aria-hidden
                  className="rounded-full bg-mcs-accent px-1.5 py-0.5 text-mcs-2xs font-medium text-mcs-on-accent"
                >
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              </>
            )}
          </SheetTitle>
          {/* 关闭按钮并入操作组统一排布（SheetContent 内置的 absolute X 会与最右按钮重叠） */}
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              disabled={unreadRecords === 0 || newestId == null || markAllRead.isPending}
              onClick={markCurrentRead}
              className="text-mcs-xs"
            >
              <CheckCheck aria-hidden /> 标记筛选为已读
            </Button>
            <SheetClose asChild>
              <Button variant="ghost" size="icon-sm" aria-label="关闭通知">
                <X aria-hidden />
              </Button>
            </SheetClose>
          </div>
        </SheetHeader>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-mcs-border-muted px-4 py-2">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="通知视图">
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={view === 'anomaly'}
              onClick={() => changeView('anomaly')}
              className={cn(
                'text-mcs-xs',
                view === 'anomaly' && 'bg-mcs-accent-bg-subtle font-semibold text-mcs-accent-fg',
              )}
            >
              异常
              {unreadAnomaly > 0 && (
                <span className="text-mcs-error-fg font-semibold">
                  {' '}
                  · {unreadAnomaly > 99 ? '99+' : unreadAnomaly}
                </span>
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={inGame}
              onClick={() => changeView('game')}
              className={cn(
                'text-mcs-xs',
                inGame && 'bg-mcs-accent-bg-subtle font-semibold text-mcs-accent-fg',
              )}
            >
              游戏动态{unreadGame > 0 && <span> · {unreadGame > 99 ? '99+' : unreadGame}</span>}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={view === 'all'}
              onClick={() => changeView('all')}
              className={cn(
                'text-mcs-xs',
                view === 'all' && 'bg-mcs-accent-bg-subtle font-semibold text-mcs-accent-fg',
              )}
            >
              全部记录
            </Button>
          </div>
          {multiServer && (
            <Select
              value={effectiveFilter ?? '__all__'}
              onValueChange={(value) => changeFilter(value === '__all__' ? null : value)}
            >
              <SelectTrigger size="sm" aria-label="按服务器筛选" className="ml-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">所有服务器</SelectItem>
                {(instances ?? []).map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
          {!socketConnected && !forbidden && (
            <NoticeBanner variant="warning" icon={WifiOff}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>实时推送已断开，新通知可能延迟。</span>
                {!inbox.isError && (
                  <NoticeBannerAction
                    onClick={() => void inbox.refetch()}
                    disabled={inbox.isFetching}
                  >
                    刷新记录
                  </NoticeBannerAction>
                )}
              </div>
            </NoticeBanner>
          )}

          {inbox.isError && items.length > 0 && (
            <NoticeBanner variant="error">
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0">无法刷新通知，已加载的记录仍可查看。</span>
                <NoticeBannerAction
                  onClick={() => void inbox.refetch()}
                  disabled={inbox.isFetching}
                >
                  <RefreshCw className="size-3" aria-hidden />
                  重试
                </NoticeBannerAction>
              </span>
            </NoticeBanner>
          )}

          {view === 'game-unread' ? (
            <NoticeBanner variant="neutral">
              <div className="flex flex-wrap items-center justify-between gap-2">
                仅显示未读游戏提醒
                <NoticeBannerAction onClick={() => changeView('game')}>
                  全部游戏动态
                </NoticeBannerAction>
              </div>
            </NoticeBanner>
          ) : (
            view !== 'all' &&
            unreadGame > 0 && (
              <NoticeBanner variant="neutral">
                <NoticeBannerAction onClick={() => changeView('game-unread')}>
                  查看 {unreadGame} 条未读游戏提醒
                </NoticeBannerAction>
              </NoticeBanner>
            )
          )}
          {activeUndo && (
            <NoticeBanner variant="success">
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0">
                  已将当前筛选中的 {activeUndo.updated} 条记录标为已读。
                </span>
                <NoticeBannerAction onClick={undoRead} disabled={undoMarkAll.isPending}>
                  <Undo2 className="size-3" aria-hidden />
                  撤销
                </NoticeBannerAction>
              </span>
            </NoticeBanner>
          )}

          {forbidden ? (
            <p className="flex flex-1 items-center justify-center text-center text-mcs-sm text-mcs-text-muted">
              当前凭据为只读，无法查看通知记录
            </p>
          ) : inbox.isPending ? (
            <div role="status" aria-label="正在加载通知" className="flex flex-col gap-2">
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="flex items-start gap-2 rounded-mcs-sm border p-3">
                  <Skeleton className="size-4 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <Skeleton className="h-3 w-1/3" />
                    <Skeleton className="h-4 w-4/5" />
                  </div>
                </div>
              ))}
            </div>
          ) : items.length === 0 ? (
            inbox.isError ? (
              <NoticeBanner variant="error" form="card">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0">无法加载通知。当前看不到历史与未读数。</span>
                  <NoticeBannerAction
                    onClick={() => void inbox.refetch()}
                    disabled={inbox.isFetching}
                  >
                    <RefreshCw className="size-3" aria-hidden />
                    重试
                  </NoticeBannerAction>
                </span>
              </NoticeBanner>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                <p className="text-mcs-sm text-mcs-text-muted">{emptyCopy}</p>
                {effectiveFilter ? (
                  <Button variant="outline" size="sm" onClick={clearFilter}>
                    清空筛选
                  </Button>
                ) : view === 'anomaly' ? (
                  <Button variant="outline" size="sm" onClick={() => changeView('all')}>
                    查看全部记录
                  </Button>
                ) : null}
              </div>
            )
          ) : (
            <>
              {entries.map((entry, index) => {
                const anchor = entry.kind === 'item' ? entry.item : entry.items[0]!
                const previous = entries[index - 1]
                const previousAnchor =
                  previous == null
                    ? null
                    : previous.kind === 'item'
                      ? previous.item
                      : previous.items[0]!
                const section = dayLabel(anchor.occurredAt)
                const previousSection =
                  previousAnchor == null ? null : dayLabel(previousAnchor.occurredAt)
                return (
                  <div
                    key={entry.kind === 'group' ? entry.key : entry.item.id}
                    className="contents"
                  >
                    {section !== previousSection && (
                      <h3 className="mt-1 text-mcs-2xs font-semibold text-mcs-text-muted">
                        {section}
                      </h3>
                    )}
                    {entry.kind === 'item' ? (
                      <NotificationRow
                        item={entry.item}
                        serverName={
                          entry.item.instanceId
                            ? (instanceNames.get(entry.item.instanceId) ?? entry.item.instanceId)
                            : null
                        }
                        onOpenChange={onOpenChange}
                      />
                    ) : (
                      <>
                        <GroupRow
                          entry={entry}
                          expanded={expandedGroups.has(entry.key)}
                          onToggle={() =>
                            setExpandedGroups((current) => {
                              const next = new Set(current)
                              if (next.has(entry.key)) next.delete(entry.key)
                              else next.add(entry.key)
                              return next
                            })
                          }
                        />
                        {expandedGroups.has(entry.key) && (
                          <div className="ml-3 flex flex-col gap-2 border-l border-mcs-border-muted pl-3">
                            {entry.items.map((item) => (
                              <NotificationRow
                                key={item.id}
                                item={item}
                                serverName={
                                  item.instanceId
                                    ? (instanceNames.get(item.instanceId) ?? item.instanceId)
                                    : null
                                }
                                onOpenChange={onOpenChange}
                                nested
                              />
                            ))}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )
              })}
              {inbox.hasNextPage && (
                <>
                  {view === 'all' && (
                    <p className="text-center text-mcs-2xs text-mcs-text-muted">
                      还有更早的记录；加载后会并入同一小时的计数。
                    </p>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-1 self-center text-mcs-xs"
                    disabled={inbox.isFetchingNextPage}
                    onClick={() => void inbox.fetchNextPage()}
                  >
                    {inbox.isFetchingNextPage ? '正在加载…' : '加载更多'}
                  </Button>
                </>
              )}
            </>
          )}
        </div>

        <footer className="flex shrink-0 gap-2 border-t border-mcs-border-muted p-3">
          <Button
            variant="ghost"
            size="sm"
            className="flex-1"
            onClick={() => {
              onOpenChange(false)
              navigate('/settings/notifications')
            }}
          >
            <Settings2 aria-hidden />
            站内提醒设置
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="flex-1"
            onClick={() => {
              onOpenChange(false)
              navigate('/settings/notifications/external')
            }}
          >
            <Webhook aria-hidden />
            外部推送
          </Button>
        </footer>
      </SheetContent>
    </Sheet>
  )
}
