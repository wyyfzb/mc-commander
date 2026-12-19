import { useId, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { ChevronDown, ArrowRight, CheckCircle2, MoonStar, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { serverTypeLabel } from '@/lib/instance-label'
import { useUiStore } from '@/stores/ui'
import type { InstanceStatus } from '@/api/types'
import { Card, CardHeader, CardTitle } from '@/components/mcs/card'
import { SEMANTIC_TONE_CLASSES } from '@/components/mcs/tone'
import { Skeleton } from '@/components/ui/skeleton'
import { PlayerAvatar } from '@/features/players/components/player-avatar'
import { usePlayersUiStore } from '@/features/players/store'
import { formatRelativeTime, formatStartTime, formatUptime } from '@/lib/format'
import { readHostMemory } from '@/lib/instance-memory'
import { tpsLevel } from '@/lib/mc-tps'
import { cn } from '@/lib/utils'
import { useServerStore } from '@/stores/server'

export function tpsColor(tps: number | null, isRunning: boolean): string {
  if (!isRunning || tps == null) return 'text-mcs-text-muted'
  const level = tpsLevel(tps)
  if (level === 'healthy') return SEMANTIC_TONE_CLASSES.success.text
  if (level === 'warning') return SEMANTIC_TONE_CLASSES.warning.text
  return SEMANTIC_TONE_CLASSES.error.text
}

function StatSection({
  title,
  action,
  isLoading,
  className,
  children,
}: {
  title: string
  action?: ReactNode
  isLoading: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <Card
      surface="plain"
      size="flush"
      className={cn(
        '@container/stat flex min-w-0 flex-col justify-between gap-1.5 px-2.5 @xs:px-3 @3xl/dashboard:px-4 @5xl/dashboard:px-5',
        className,
      )}
      aria-busy={isLoading}
    >
      <CardHeader className="min-h-6 flex-wrap justify-between gap-1">
        <CardTitle variant="label" className="whitespace-nowrap">
          {title}
        </CardTitle>
        {action}
      </CardHeader>
      {isLoading ? (
        <div role="status" aria-label={`${title}加载中`} className="flex flex-col gap-2">
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-4" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      ) : (
        children
      )}
    </Card>
  )
}

const MAX_GROUP_PLAYERS = 3

function PlayerDetails({
  status,
  compact = false,
}: {
  status: InstanceStatus | null
  compact?: boolean
}) {
  const navigate = useNavigate()
  if (status?.startupState === 'stopped') return <p>服务器已停止，暂无玩家数据</p>
  if (status?.startupState !== 'ready' || !status.isRunning) return <p>尚未确认在线玩家</p>
  const { playerCount, sleepingPlayerNames, awakePlayerNames } = status
  if (playerCount === 0) return <p>暂无玩家在线</p>
  if (!sleepingPlayerNames.length && !awakePlayerNames.length) return <p>暂无玩家明细</p>
  const names = [
    ...awakePlayerNames.slice(0, MAX_GROUP_PLAYERS),
    ...sleepingPlayerNames.slice(0, MAX_GROUP_PLAYERS),
  ]
  const remaining = awakePlayerNames.length + sleepingPlayerNames.length - names.length
  return (
    <ul
      className={cn(
        'flex flex-wrap items-center gap-x-1 overflow-y-auto text-mcs-text-default @min-[14rem]/stat:gap-x-2',
        compact ? 'max-h-30 text-mcs-sm' : 'max-h-14',
      )}
    >
      {names.map((name) => {
        const sleeping = sleepingPlayerNames.includes(name)
        return (
          <li key={name} className="min-w-0 max-w-full @min-[17rem]/stat:max-w-2/5">
            <button
              type="button"
              onClick={() => navigate(`/players?player=${encodeURIComponent(name)}`)}
              aria-label={`查看 ${name} 详情`}
              aria-description={sleeping ? '入睡' : '清醒'}
              title={name}
              className={cn(
                'flex h-7 max-w-full items-center gap-1 rounded-mcs-xs px-0.5 font-medium hover:bg-mcs-state-hover focus-visible:-outline-offset-2',
                compact && 'h-10',
              )}
            >
              <PlayerAvatar
                name={name}
                isOnline
                size={20}
                className="hidden @min-[16rem]/stat:inline-flex"
              />
              <span className="truncate">{name}</span>
              {sleeping && (
                <MoonStar className="size-3.5 shrink-0 text-mcs-text-muted" aria-hidden />
              )}
            </button>
          </li>
        )
      })}
      {remaining > 0 && <li className="tnum text-mcs-text-muted">+{remaining}</li>}
    </ul>
  )
}

function AllPlayers({ compact = false }: { compact?: boolean }) {
  const navigate = useNavigate()
  return (
    <button
      type="button"
      onClick={() => {
        usePlayersUiStore.getState().resetFilter()
        navigate('/players')
      }}
      aria-label="查看全部玩家"
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-mcs-xs text-mcs-xs font-medium text-mcs-accent-fg underline-offset-2 hover:underline',
        compact && 'h-10 text-mcs-sm',
      )}
    >
      {compact ? '全部玩家' : '全部'} <ArrowRight className="size-3.5" aria-hidden />
    </button>
  )
}
function PlayerCounts({ status }: { status: InstanceStatus }) {
  if (status.playerCount === 0) return null
  return (
    <div className="tnum flex flex-wrap items-center gap-x-2 gap-y-1 @min-[16rem]/stat:gap-x-3">
      <span>
        <span>清醒</span> {Math.max(status.playerCount - status.sleepingPlayers, 0)}
      </span>
      <span>
        <span>入睡</span> {status.sleepingPlayers}
      </span>
      {status.opCount > 0 && (
        <span className="flex min-w-0 items-center gap-1">
          <span className="shrink-0">
            OP {status.opCount}/{status.playerCount}
          </span>
          <span className="truncate" title={status.opNames.join('、')}>
            {status.opNames.slice(0, 2).join('、')}
            {status.opNames.length > 2 && '…'}
          </span>
        </span>
      )}
    </div>
  )
}

export function PlayersCard({ isLoading = false }: { isLoading?: boolean }) {
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const ready = status?.isRunning && status.startupState === 'ready'
  return (
    <StatSection title="在线玩家" isLoading={isLoading} action={<AllPlayers />}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span className="mcs-num wrap-anywhere text-mcs-xl leading-none @min-[13rem]/stat:text-mcs-display">
          {ready ? status.playerCount : '—'}
          {status && (
            <span className="ml-1.5 text-mcs-sm font-normal text-mcs-text-muted @min-[13rem]/stat:text-mcs-lg">
              /{status.maxPlayers}
            </span>
          )}
        </span>
        {status && (
          <span className="tnum whitespace-nowrap text-mcs-xs text-mcs-text-muted">
            今日新增 <b className="font-semibold text-mcs-text-default">{status.todayNewPlayers}</b>
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col justify-center gap-1 text-mcs-xs text-mcs-text-muted">
        <PlayerDetails status={status} />
        {ready && <PlayerCounts status={status} />}
      </div>
    </StatSection>
  )
}

function TickQuality({ tps }: { tps: number }) {
  const level = tpsLevel(tps)
  const Icon = level === 'healthy' ? CheckCircle2 : TriangleAlert
  return (
    <span className={cn('inline-flex items-center gap-1 text-mcs-xs', tpsColor(tps, true))}>
      <Icon className="hidden size-3.5 @min-[9rem]/stat:block" aria-hidden />
      {level === 'healthy' ? '健康' : level === 'warning' ? '卡顿' : '严重卡顿'}
    </span>
  )
}

function duration(seconds: number) {
  return seconds === 0 ? '0m' : formatUptime(seconds)
}

function MissingTps({ status }: { status: InstanceStatus | null }) {
  const mspt = status?.isRunning && status.startupState === 'ready' ? status.mspt : 0
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 self-start text-mcs-xs text-mcs-text-muted">
      {mspt > 0 && (
        <span className="tnum text-mcs-sm font-medium text-mcs-text-default">每刻 {mspt} ms</span>
      )}
      <span>TPS 暂无读数</span>
    </div>
  )
}

function RunTimes({ status }: { status: InstanceStatus }) {
  const infoLines = [
    { label: '本次运行', value: status.isRunning ? duration(status.uptime) : '未运行' },
    { label: '累计运行', value: duration(status.totalUptime) },
    {
      label: status.isRunning ? '本次启动' : '上次启动',
      value: formatStartTime(status.startTime, '—'),
    },
    {
      label: '上次存档',
      value: formatStartTime(status.lastSave, '—'),
      tooltip: status.lastSave ? `相对时间：${formatRelativeTime(status.lastSave)}` : undefined,
    },
  ]

  return (
    <dl className="grid gap-x-4 gap-y-1 text-mcs-xs @min-[18rem]/stat:grid-cols-2">
      {infoLines.map(({ label, value, tooltip }) => (
        <div
          key={label}
          className="flex flex-wrap items-baseline justify-between gap-x-1"
          title={tooltip}
        >
          <dt className="text-mcs-text-muted">{label}</dt>
          <dd className="tnum font-mono font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export function RuntimeInfoCard({
  isLoading = false,
  stale = false,
}: {
  isLoading?: boolean
  stale?: boolean
}) {
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const tps = status?.isRunning && status.startupState === 'ready' ? status.tps : null
  return (
    <StatSection
      title="运行状态"
      className="border-l border-mcs-border-muted"
      isLoading={isLoading}
      action={!isLoading && !stale && tps != null && <TickQuality tps={tps} />}
    >
      {tps == null ? (
        <MissingTps status={status} />
      ) : (
        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 @min-[13rem]/stat:gap-x-2">
          <span
            className={cn(
              'mcs-num text-mcs-xl leading-none @min-[13rem]/stat:text-mcs-display',
              !stale && tpsLevel(tps) !== 'healthy' && tpsColor(tps, true),
            )}
          >
            {tps.toFixed(1)}
          </span>
          <span className="text-mcs-sm text-mcs-text-muted @min-[13rem]/stat:text-mcs-lg">TPS</span>
          <span
            className="text-mcs-xs text-mcs-text-muted"
            title="服务器未提供 TPS 采样时刻，可在终端查卡顿取样"
          >
            {stale ? '读数可能已过期' : '最近读数'}
          </span>
        </div>
      )}
      {status && <RunTimes status={status} />}
    </StatSection>
  )
}

export function CompactOverview({
  isLoading,
  stale,
  transitioning,
}: {
  isLoading: boolean
  stale: boolean
  transitioning: boolean
}) {
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const ready = !transitioning && status?.isRunning && status.startupState === 'ready'
  const tps = ready ? status.tps : null
  const slow = !stale && tps != null && tpsLevel(tps) !== 'healthy'
  return (
    <Card
      aria-label="服务器概况"
      aria-busy={isLoading}
      size="flush"
      className="@container/stat shrink-0 px-3 pt-4 @xs:px-4"
    >
      {isLoading ? (
        <Skeleton className="mb-3 h-24" />
      ) : (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
            <div className="min-w-0">
              <CardTitle variant="label">{stale ? '上次在线人数' : '在线玩家'}</CardTitle>
              <div className="mcs-num mt-1 text-mcs-xl @min-[17rem]/stat:text-mcs-display leading-none wrap-anywhere">
                {ready ? status.playerCount : '—'}
                {status && (
                  <span className="ml-1.5 text-mcs-sm font-normal text-mcs-text-muted">
                    /{status.maxPlayers}
                  </span>
                )}
              </div>
            </div>
            <div className="min-w-0 border-l border-mcs-border-muted pl-3 @xs:pl-4">
              <CardTitle variant="label">{stale ? '上次读数' : '最近读数'}</CardTitle>
              <div className="mt-1 flex min-h-8 flex-wrap items-baseline gap-x-1 text-mcs-sm text-mcs-text-muted">
                {tps == null ? (
                  <MissingTps status={ready ? status : null} />
                ) : (
                  <>
                    <span
                      className={cn(
                        'mcs-num text-mcs-xl @min-[17rem]/stat:text-mcs-display leading-none',
                        slow ? tpsColor(tps, true) : 'text-mcs-text-default',
                      )}
                    >
                      {tps.toFixed(1)}
                    </span>
                    TPS
                  </>
                )}
              </div>
            </div>
          </div>
          {status && slow && (
            <div className="mt-2 flex items-center justify-between">
              <TickQuality tps={tps} />
              <Button
                variant="outline"
                size="sm"
                onClick={() => useUiStore.getState().setPerfSheetInstanceId(status.id)}
              >
                查卡顿
              </Button>
            </div>
          )}
          <div className="mt-2 mb-2 flex min-h-9 items-center text-mcs-sm text-mcs-text-muted">
            {transitioning ? '等待服务器状态更新' : <PlayerDetails status={status} compact />}
          </div>
        </>
      )}
      <div className="flex items-center justify-between border-t border-mcs-border-muted py-1">
        <Button
          variant="ghost"
          className="px-0"
          disabled={!status}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded(!expanded)}
        >
          运行详情 <ChevronDown className={expanded ? 'rotate-180' : undefined} aria-hidden />
        </Button>
        <AllPlayers compact />
      </div>
      <div
        id={detailsId}
        hidden={!expanded}
        className="space-y-2 border-t border-mcs-border-muted py-3 text-mcs-xs"
      >
        {status && (
          <>
            <div className="flex flex-wrap justify-between gap-2">
              <span className="wrap-anywhere">
                {serverTypeLabel(status.modLoader)} {status.mcVersion}
              </span>
              <span>今日新增 {status.todayNewPlayers}</span>
            </div>
            {ready && <PlayerCounts status={status} />}
            <RunTimes status={status} />
          </>
        )}
      </div>
    </Card>
  )
}

// 整机负载色阶不等于进程单核 CPU 告警阈值。
const LOAD_WARN_PERCENT = 85
const LOAD_DANGER_PERCENT = 95

function ResourceRow({
  label,
  detail,
  percent,
}: {
  label: string
  detail?: ReactNode
  percent: number | null
}) {
  const p = percent != null && percent >= 0 && percent <= 100 ? percent : null
  const color =
    p != null && p >= LOAD_DANGER_PERCENT
      ? 'bg-mcs-error-fg'
      : p != null && p >= LOAD_WARN_PERCENT
        ? 'bg-mcs-warning-fg'
        : 'bg-mcs-text-muted'
  return (
    <div className="grid min-w-0 grid-cols-[2.5rem_minmax(0,1fr)_auto_3.5rem] items-center gap-x-2 text-mcs-xs @5xl/dashboard:text-mcs-sm">
      <span className="font-medium">{label}</span>
      {p != null && (
        <div
          role="progressbar"
          aria-label={`${label} 使用率`}
          aria-valuenow={p}
          aria-valuemin={0}
          aria-valuemax={100}
          className="col-start-2 row-start-1 h-1.5 overflow-hidden rounded-full bg-mcs-bg-secondary"
        >
          <div
            className={cn(
              'h-full rounded-full motion-safe:transition-transform duration-mcs-base ease-mcs-snappy',
              color,
            )}
            style={{ transform: `translateX(${p - 100}%)` }}
          />
        </div>
      )}
      {detail != null && (
        <span className="tnum col-start-3 row-start-1 max-w-32 text-mcs-xs text-mcs-text-muted wrap-anywhere">
          {detail}
        </span>
      )}
      <span className="col-start-4 row-start-1 text-right">
        {p != null ? (
          <span className="mcs-num">{p.toFixed(1)}%</span>
        ) : (
          <span className="text-mcs-xs text-mcs-text-muted">暂无数据</span>
        )}
      </span>
    </div>
  )
}

export function HostResourcesCard({ isLoading = false }: { isLoading?: boolean }) {
  // 整机采样独立于实例状态。进程 RSS、单核 CPU 都不能用作整机读数的后备。
  const stats = useServerStore((s) => s.systemStats)
  const memory = readHostMemory(stats)
  const disk = stats?.diskUsage?.primary
  return (
    <StatSection
      title="整机资源"
      className="border-mcs-border-muted @3xl/dashboard:border-l"
      isLoading={isLoading}
      action={
        stats && (
          <span className="tnum text-mcs-xs text-mcs-text-muted">
            {stats.cpuCores > 0 && <span>{stats.cpuCores} 核</span>}
            {stats.cpuCores > 0 && memory && ' · '}
            {memory && `${memory.total} GB`}
          </span>
        )
      }
    >
      <div className="grid flex-1 content-around items-start gap-2.5 @3xl/dashboard:gap-1.5">
        <ResourceRow label="CPU" percent={stats?.cpuUsage ?? null} />
        <ResourceRow
          label="内存"
          detail={
            memory && (
              <>
                <span>{memory.used.toFixed(1)}</span> / {memory.total} GB
              </>
            )
          }
          percent={memory?.percent ?? null}
        />
        <ResourceRow
          label="磁盘"
          detail={disk && `${disk.usedGB} / ${disk.totalGB} GB`}
          percent={disk?.percent ?? null}
        />
      </div>
    </StatSection>
  )
}
