import { Flame, Snowflake } from 'lucide-react'
import { StatusPill } from '@/components/mcs/status-pill'
import { formatRelativeTime } from '@/lib/format'
import { formatBanRemaining } from '@/lib/mc-ban'
import type { Player } from '@/api/types'
import { HeartsArmor } from './hearts-armor'

const MARKER = 'gap-1 px-1.5 text-mcs-xs'

/** 名字是键盘详情入口。封禁和连接状态相互独立。 */
export function PlayerName({
  player,
  onOpenDetail,
}: {
  player: Player
  onOpenDetail: (name: string) => void
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <button
        type="button"
        className="min-w-0 cursor-pointer truncate rounded-mcs-xs text-left text-mcs-md font-semibold text-mcs-text-default hover:underline underline-offset-4"
        title={player.name}
        aria-label={`查看 ${player.name} 详情`}
        onClick={(event) => {
          event.stopPropagation()
          onOpenDetail(player.name)
        }}
      >
        {player.name}
      </button>
      {player.isOp && (
        <StatusPill tone="purple" className={MARKER} title="管理员">
          OP
        </StatusPill>
      )}
      {player.isFakePlayer && <StatusPill className={MARKER}>假人</StatusPill>}
    </div>
  )
}

export function PlayerPresence({ online }: { online: boolean }) {
  return online ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-mcs-xs font-medium text-mcs-success-fg">
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      在线
    </span>
  ) : (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-mcs-xs text-mcs-text-muted">
      <span className="size-1.5 rounded-full border border-current" aria-hidden />
      离线
    </span>
  )
}

export function PlayerConnection({ player }: { player: Player }) {
  if (!player.isOnline) {
    return (
      <span className="truncate text-mcs-xs text-mcs-text-muted">
        最后在线 {formatRelativeTime(player.lastSeen)}
      </span>
    )
  }
  return player.ip ? (
    <span className="min-w-0 truncate font-mono text-mcs-xs text-mcs-text-muted" title={player.ip}>
      {player.ip}
    </span>
  ) : null
}

export function PlayerVitals({ player }: { player: Player }) {
  if (!player.isOnline) return null
  return (
    <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-mcs-xs">
      <HeartsArmor health={player.health} maxHealth={player.maxHealth} armor={player.armor} />
      {player.isBurning && (
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-mcs-error-fg">
          <Flame className="size-3.5" aria-hidden />
          燃烧
        </span>
      )}
      {player.isFrozen && (
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-mcs-info-fg">
          <Snowflake className="size-3.5" aria-hidden />
          冻结
        </span>
      )}
    </div>
  )
}

export function PlayerBadges({ player }: { player: Player }) {
  // 剩余时长仅随名单刷新，不为每行单独启动计时器。
  // oxlint-disable-next-line react/purity
  const nowMs = Date.now()
  const ban =
    player.isBanned && player.banExpiresAt
      ? `封禁·${formatBanRemaining(player.banExpiresAt, nowMs) ?? '即将解封'}`
      : '已封禁'
  return (
    <>
      {(player.isBanned || player.isIpBanned) && (
        <StatusPill tone="error" className="min-w-0 shrink px-1.5 text-mcs-xs" title={ban}>
          <span className="truncate">{ban}</span>
        </StatusPill>
      )}
      {player.isWhitelisted && (
        <StatusPill tone="info" className={MARKER}>
          白名单
        </StatusPill>
      )}
      {player.isOnline && player.isAfk && <StatusPill className={MARKER}>AFK</StatusPill>}
      {player.isOnline && player.isSleeping && (
        <span className="truncate text-mcs-xs text-mcs-text-muted">入睡中</span>
      )}
    </>
  )
}
