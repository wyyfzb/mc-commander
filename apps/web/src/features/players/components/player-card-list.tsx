import type { Row } from '@tanstack/react-table'
import { Checkbox } from '@/components/ui/checkbox'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import type { Player } from '@/api/types'
import { playerSelectionKey, type PlayerDetailTab } from '../store'
import { PlayerAvatar } from './player-avatar'
import {
  PlayerBadges,
  PlayerConnection,
  PlayerName,
  PlayerPresence,
  PlayerVitals,
} from './player-badges'
import { PlayerRowMenu } from './player-row-menu'
import {
  DIMENSION_META,
  GAME_MODE_LABELS,
  SELECTED_ROW,
  CARD_HEIGHT,
  features,
} from './player-table-config'
import { formatCoords } from './teleport/teleport-utils'

interface PlayerCardListProps {
  rows: Row<typeof features, Player>[]
  isLoading: boolean
  selectedSet: ReadonlySet<string>
  toggleSelect: (key: string) => void
  onOpenDetail: (name: string, tab?: PlayerDetailTab) => void
  onOpenBan: (player: Player) => void
  /** 「全部」档虚拟滚动的上下占位（与表格的占位行同口径） */
  topPadding?: number
  bottomPadding?: number
}

export function PlayerCardList({
  rows,
  isLoading,
  selectedSet,
  toggleSelect,
  onOpenDetail,
  onOpenBan,
  topPadding = 0,
  bottomPadding = 0,
}: PlayerCardListProps) {
  return (
    <ul className="flex flex-col">
      {isLoading &&
        Array.from({ length: 5 }, (_, i) => (
          <li
            key={`skeleton-${i}`}
            className="flex items-center gap-3 border-b border-mcs-border-subtle px-3 py-3"
            aria-hidden
          >
            <Skeleton className="size-9 rounded-mcs-sm" />
            <Skeleton className="h-3.5 w-2/5" />
          </li>
        ))}
      {!isLoading && topPadding > 0 && <li style={{ height: topPadding }} aria-hidden />}
      {!isLoading &&
        rows.map((row) => (
          <PlayerCard
            key={row.id}
            row={row}
            selected={selectedSet.has(playerSelectionKey(row.original))}
            toggleSelect={toggleSelect}
            onOpenDetail={onOpenDetail}
            onOpenBan={onOpenBan}
          />
        ))}
      {!isLoading && bottomPadding > 0 && <li style={{ height: bottomPadding }} aria-hidden />}
    </ul>
  )
}

/** 单张玩家卡：勾选 + 头像 + 姓名 + 徽标 + 摘要行 + 操作菜单 */
function PlayerCard({
  row,
  selected,
  toggleSelect,
  onOpenDetail,
  onOpenBan,
}: {
  row: Row<typeof features, Player>
  selected: boolean
} & Pick<PlayerCardListProps, 'toggleSelect' | 'onOpenDetail' | 'onOpenBan'>) {
  const p = row.original
  const dimension = p.dimension ? DIMENSION_META[p.dimension].label : '未知维度'
  const coords = p.position ? formatCoords(p.position) : null

  return (
    <li
      className={cn(
        'flex shrink-0 items-center gap-2 border-b border-mcs-border-subtle px-3 last:border-transparent @max-xs:gap-1.5 @max-xs:px-2',
        selected && SELECTED_ROW,
      )}
      style={{ height: CARD_HEIGHT }}
    >
      <Checkbox
        checked={selected}
        onCheckedChange={() => toggleSelect(playerSelectionKey(p))}
        aria-label={`选择 ${p.name}`}
      />
      <PlayerAvatar name={p.name} isOnline={p.isOnline} isFakePlayer={p.isFakePlayer} size={32} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 whitespace-nowrap text-mcs-xs text-mcs-text-muted">
        <div className="flex min-w-0 items-center gap-2">
          <PlayerName player={p} onOpenDetail={onOpenDetail} />
          <PlayerPresence online={p.isOnline} />
        </div>
        <div className="flex min-w-0 items-center justify-between gap-1.5">
          <span className="shrink-0" title={coords ? `${dimension} · ${coords}` : dimension}>
            {dimension}
          </span>
          {p.isOnline ? <PlayerVitals player={p} /> : <PlayerConnection player={p} />}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 empty:hidden">
          <PlayerBadges player={p} />
          {p.gameMode && <span className="shrink-0">{GAME_MODE_LABELS[p.gameMode]}</span>}
          {p.isOnline && <PlayerConnection player={p} />}
        </div>
      </div>
      <PlayerRowMenu player={p} onOpenDetail={onOpenDetail} onOpenBan={onOpenBan} />
    </li>
  )
}
