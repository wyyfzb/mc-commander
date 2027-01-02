import type { ReactNode } from 'react'
import {
  Clock3,
  Drumstick,
  Flame,
  Heart,
  MapPin,
  Shield,
  Snowflake,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'
import type { Player } from '@/api/types'
import { Card, CardTitle } from '@/components/mcs/card'
import { StatusPill } from '@/components/mcs/status-pill'
import { SEMANTIC_TONE_CLASSES, type SemanticTone } from '@/components/mcs/tone'
import { WorldLandscape } from '@/components/mcs/world-landscape'
import { formatRelativeTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { formatPlayTime, reading, vitality } from './detail-overview-format'
import { DIMENSION_META, isVanillaDimension } from './player-table-config'

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={title} className="flex flex-col gap-2">
      <CardTitle as="h4" variant="label">
        {title}
      </CardTitle>
      {children}
    </div>
  )
}

export function InfoCell({
  label,
  value,
  mono = false,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-mcs-xs text-mcs-text-muted">{label}</span>
      <span className={cn('wrap-anywhere text-mcs-sm text-mcs-text-default', mono && 'font-mono')}>
        {value}
      </span>
    </div>
  )
}

export function StatCell({
  label,
  value,
  unit,
}: {
  label: string
  value: string | number | null | undefined
  unit?: string
}) {
  return (
    <div className="min-w-0 space-y-1">
      <dt className="text-mcs-xs text-mcs-text-muted">{label}</dt>
      <dd className="wrap-anywhere text-mcs-md text-mcs-text-default @2xl:text-mcs-lg">
        <span className="mcs-num">{value ?? '—'}</span>
        {value != null && unit && (
          <span className="ml-1 text-mcs-xs text-mcs-text-muted">{unit}</span>
        )}
      </dd>
    </div>
  )
}

function Metric({
  label,
  icon: Icon,
  value,
  limit,
  tone,
  suffix,
  low,
}: {
  label: string
  icon: LucideIcon
  value: number | null
  limit?: number | null
  tone?: SemanticTone
  suffix?: string
  low?: boolean
}) {
  const ink = tone ? SEMANTIC_TONE_CLASSES[tone].text : 'text-mcs-text-muted'
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1 text-mcs-xs text-mcs-text-muted @2xl:gap-1.5">
        <Icon aria-hidden className={cn('hidden size-3.5 @xs:block @2xl:size-4', ink)} />
        {label}
      </dt>
      <dd className="mt-1 wrap-anywhere">
        <span
          className={cn(
            'mcs-num text-mcs-lg @xs:text-mcs-xl @[820px]:text-mcs-display',
            low && 'text-mcs-error-fg',
          )}
        >
          {value ?? '—'}
        </span>
        {suffix && (
          <span className="text-mcs-xs text-mcs-text-muted @2xl:text-mcs-sm"> {suffix}</span>
        )}
        {value !== null && limit != null && value >= 0 && value <= limit && (
          <span
            role="meter"
            aria-label={label}
            aria-valuenow={value}
            aria-valuemin={0}
            aria-valuemax={limit}
            className={cn('mt-2 flex h-1.5 gap-px @lg:gap-0.5 @[820px]:gap-0.5', ink)}
          >
            {Array.from({ length: 10 }, (_, i) => (
              <span
                key={i}
                className="relative flex-1 after:absolute after:inset-0 after:border after:border-mcs-border-default"
                aria-hidden
              >
                <span
                  className="relative z-(--mcs-z-local) block h-full bg-current forced-colors:border-t-4"
                  style={{
                    width: `${Math.min(100, Math.max(0, ((value / limit) * 10 - i) * 100))}%`,
                  }}
                />
              </span>
            ))}
          </span>
        )}
      </dd>
    </div>
  )
}

function Location({ player }: { player: Player }) {
  const { dimension, position } = player
  const world = isVanillaDimension(dimension) ? dimension : null
  const title = player.isOnline ? '当前位置' : '最后记录的位置'
  return (
    <div
      role="group"
      aria-label={title}
      className={cn(
        'relative isolate flex min-h-28 min-w-0 items-center overflow-hidden rounded-mcs-md @2xl:min-h-38 [@media(max-height:500px)]:min-h-24',
        world ? 'text-mcs-scene-ink' : 'bg-mcs-bg-inset text-mcs-text-default',
      )}
    >
      {world && <WorldLandscape world={world} />}
      <div className="relative flex min-w-0 flex-col gap-1.5 px-4 py-3 @2xl:gap-2 @2xl:p-5">
        <span className="flex items-center gap-1.5 text-mcs-xs">
          <MapPin className="size-4" aria-hidden />
          {title}
        </span>
        <strong className="wrap-anywhere text-mcs-xl">
          {world ? DIMENSION_META[world].label : (dimension ?? '维度未知')}
        </strong>
        {position ? (
          <div className="flex w-fit flex-wrap gap-x-3 gap-y-1 rounded-mcs-xs bg-(--mcs-scene-shade) px-2 py-1 font-mono text-mcs-xs text-mcs-scene-ink tabular-nums @lg:text-mcs-sm">
            {(['x', 'y', 'z'] as const).map((axis) => {
              const value = reading(position[axis])
              return (
                <span key={axis} className="whitespace-nowrap">
                  {axis.toUpperCase()} {value == null ? '—' : Math.round(value)}
                </span>
              )
            })}
          </div>
        ) : (
          <span className="text-mcs-xs">暂无坐标</span>
        )}
      </div>
    </div>
  )
}

export function PlayerSituation({ player, bans }: { player: Player; bans: ReactNode }) {
  const { health, maxHealth, low, armor } = vitality(player)
  const { isOnline, isBurning, isFrozen } = player
  const behavior = [
    player.isSleeping && '入睡中',
    player.isAfk && 'AFK',
    player.isFlying && '飞行',
    player.isSprinting && '疾跑',
    player.isSneaking && '潜行',
  ]
    .filter(Boolean)
    .join(' · ')
  const hpHint =
    health === null
      ? '生命未采集。'
      : maxHealth === null
        ? '生命上限未知。'
        : low
          ? '生命不足一半。'
          : ''
  const hint = hpHint + (isBurning ? '治疗不会解除燃烧。' : '')
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 @[608px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] @[820px]:grid-cols-[minmax(0,1.27fr)_minmax(0,1fr)] @[820px]:gap-8">
      <Card
        surface="plain"
        size="flush"
        className="flex min-w-0 flex-col justify-center gap-3.5 @2xl:gap-4 @2xl:py-1"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>{isOnline ? '当前状态' : '最后在线'}</CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            {isOnline && isBurning && (
              <StatusPill tone="error" className="h-6 gap-1 rounded-mcs-xs">
                <Flame className="size-3.5" aria-hidden />
                燃烧中
              </StatusPill>
            )}
            {isOnline && isFrozen && (
              <StatusPill tone="info" className="h-6 gap-1 rounded-mcs-xs">
                <Snowflake className="size-3.5" aria-hidden />
                冻结中
              </StatusPill>
            )}
            {bans}
            {isOnline && !isBurning && !isFrozen && !bans && player.onlineTime != null && (
              <span className="inline-flex items-center gap-1 text-mcs-xs text-mcs-text-muted">
                <Clock3 className="size-3.5" aria-hidden />
                在线 {formatPlayTime(player.onlineTime)}
              </span>
            )}
          </div>
        </div>
        {isOnline ? (
          <>
            <dl className="grid grid-cols-[1.2fr_1fr_1fr_0.8fr] gap-1.5 @xs:gap-2.5 @[820px]:grid-cols-4 @[820px]:gap-5">
              <Metric
                label="生命"
                icon={Heart}
                value={health}
                limit={maxHealth}
                suffix={`/ ${maxHealth ?? '—'}`}
                low={low}
                tone={low ? 'error' : undefined}
              />
              <Metric
                label="饥饿"
                icon={Drumstick}
                value={reading(player.hunger)}
                limit={20}
                suffix="/ 20"
                tone="warning"
              />
              <Metric
                label="护甲"
                icon={Shield}
                value={armor}
                limit={20}
                suffix={armor != null && armor <= 20 ? '/ 20' : undefined}
                tone="info"
              />
              <Metric
                label="等级"
                icon={Sparkles}
                value={reading(player.xpLevel)}
                suffix={player.xpLevel != null ? '级' : undefined}
                tone="accent"
              />
            </dl>
            <p className="text-mcs-xs text-mcs-text-muted">
              {hint && (
                <span className={low || isBurning ? 'text-mcs-error-fg' : undefined}>{hint}</span>
              )}
              {behavior ||
                (!hint &&
                  !isFrozen &&
                  (isBurning == null || isFrozen == null
                    ? '部分行为未采集。'
                    : '暂无特殊行为记录。'))}
            </p>
          </>
        ) : (
          <>
            <strong className="text-mcs-xl">{formatRelativeTime(player.lastSeen)}</strong>
            <p className="text-mcs-xs text-mcs-text-muted">离线期间无法获取实时状态。</p>
          </>
        )}
      </Card>
      <Location player={player} />
    </div>
  )
}
