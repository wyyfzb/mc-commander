import type { ColumnDef } from '@tanstack/react-table'
import { Checkbox } from '@/components/ui/checkbox'
import { dimensionLabel, formatCoords } from './teleport/teleport-utils'
import type { Player } from '@/api/types'
import { playerSelectionKey, type PlayerDetailTab } from '../store'
import { paginatePlayerRows } from '../player-pagination'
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
  features,
  isVanillaDimension,
} from './player-table-config'

export const SECONDARY_COLUMN_IDS = new Set([
  'gameMode',
  'location',
  'ping',
  'onlineDuration',
  'totalPlayTime',
])

interface PlayerColumnsDeps {
  selectedSet: Set<string>
  onOpenDetail: (name: string, tab?: PlayerDetailTab) => void
  onOpenBan: (player: Player) => void
  toggleSelect: (key: string) => void
  toggleSelectPage: (pageKeys: string[]) => void
  pageSize: number
  pageIndex: number
}

function formatTimeShort(seconds: number): string {
  if (seconds < 60) return `${Math.floor(seconds)}s`
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return hours ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}m`
}

export function buildPlayerColumns({
  selectedSet,
  onOpenDetail,
  onOpenBan,
  toggleSelect,
  toggleSelectPage,
  pageSize,
  pageIndex,
}: PlayerColumnsDeps): ColumnDef<typeof features, Player>[] {
  const columns: ColumnDef<typeof features, Player>[] = [
    {
      id: 'select',
      enableSorting: false,
      header: ({ table }) => {
        const pageIds = paginatePlayerRows(table.getRowModel().rows, pageSize, pageIndex).rows.map(
          (r) => playerSelectionKey(r.original),
        )
        const allSelected = pageIds.length > 0 && pageIds.every((u) => selectedSet.has(u))
        const someSelected = pageIds.some((u) => selectedSet.has(u))
        return (
          <Checkbox
            checked={allSelected ? true : someSelected ? 'indeterminate' : false}
            onCheckedChange={() => toggleSelectPage(pageIds)}
            aria-label={pageSize === -1 ? '全选全部筛选结果' : '全选当前页'}
          />
        )
      },
      cell: ({ row }) => (
        <Checkbox
          checked={selectedSet.has(playerSelectionKey(row.original))}
          onCheckedChange={() => toggleSelect(playerSelectionKey(row.original))}
          aria-label={`选择 ${row.original.name}`}
        />
      ),
      size: 40,
    },
    {
      id: 'player',
      header: '玩家',
      accessorFn: (p) => p.name,
      cell: ({ row }) => {
        const p = row.original
        return (
          <div className="flex min-w-0 items-center gap-2.5">
            <PlayerAvatar
              name={p.name}
              isOnline={p.isOnline}
              isFakePlayer={p.isFakePlayer}
              size={36}
            />
            <div className="min-w-0">
              <PlayerName player={p} onOpenDetail={onOpenDetail} />
              <div className="mt-0.5 flex min-w-0 items-center gap-2">
                <PlayerPresence online={p.isOnline} />
                <PlayerConnection player={p} />
              </div>
            </div>
          </div>
        )
      },
      size: 236,
    },
    {
      id: 'status',
      header: '当前状态',
      cell: ({ row: { original: player } }) => (
        <div className="flex min-w-0 flex-col gap-1">
          <PlayerVitals player={player} />
          <div className="flex min-w-0 items-center gap-1 empty:hidden">
            <PlayerBadges player={player} />
            {!player.isOnline &&
              !player.isBanned &&
              !player.isIpBanned &&
              !player.isWhitelisted && <span className="text-mcs-xs text-mcs-text-muted">—</span>}
          </div>
        </div>
      ),
      size: 180,
    },
    {
      id: 'location',
      header: '所在位置',
      accessorFn: (p) => (p.dimension ? dimensionLabel(p.dimension) : ''),
      cell: ({ row }) => {
        const p = row.original
        const meta = isVanillaDimension(p.dimension) ? DIMENSION_META[p.dimension] : null
        const coords = p.position ? formatCoords(p.position) : null
        return (
          <div className="min-w-0 text-mcs-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-mcs-text-default">
              {meta && (
                <span
                  className="inline-block size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: `var(${meta.token})` }}
                  aria-hidden
                />
              )}
              <span className="truncate" title={p.dimension ?? undefined}>
                {dimensionLabel(p.dimension)}
              </span>
            </span>
            <span
              className="block truncate font-mono text-mcs-xs text-mcs-text-muted"
              title={coords ?? undefined}
            >
              {coords ?? '坐标未知'}
            </span>
          </div>
        )
      },
      size: 180,
    },
    {
      id: 'gameMode',
      header: '模式',
      accessorFn: (p) => (p.gameMode ? GAME_MODE_LABELS[p.gameMode] : ''),
      cell: ({ getValue }) => <span>{String(getValue() || '—')}</span>,
      size: 72,
    },
    {
      id: 'ping',
      header: '延迟',
      accessorFn: (p) => (p.isOnline ? (p.ping ?? undefined) : undefined),
      sortUndefined: 'last',
      cell: ({ row }) => {
        const ping = row.original.isOnline ? row.original.ping : null
        if (ping == null) return <span className="text-mcs-xs text-mcs-text-muted">—</span>
        const color =
          ping < 50
            ? 'var(--mcs-success-fg)'
            : ping < 150
              ? 'var(--mcs-warning-fg)'
              : 'var(--mcs-error-fg)'
        return (
          <span className="inline-flex items-center justify-end gap-1.5 font-mono text-mcs-xs tabular-nums text-mcs-text-muted">
            <span
              className="inline-block size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: color }}
              aria-hidden
            />
            {ping} ms
          </span>
        )
      },
      size: 82,
    },
    {
      id: 'onlineDuration',
      header: '本次在线',
      accessorFn: (p) => (p.isOnline ? (p.onlineTime ?? undefined) : undefined),
      sortUndefined: 'last',
      cell: ({ row }) => (
        <span className="mcs-num block truncate text-mcs-xs">
          {row.original.isOnline && row.original.onlineTime != null
            ? formatTimeShort(row.original.onlineTime)
            : '—'}
        </span>
      ),
      size: 88,
    },
    {
      id: 'totalPlayTime',
      header: '累计游戏',
      accessorFn: (p) => p.totalPlayTime,
      cell: ({ row }) => (
        <span className="mcs-num block truncate text-mcs-xs">
          {formatTimeShort(row.original.totalPlayTime)}
        </span>
      ),
      size: 88,
    },
    {
      id: 'actions',
      header: '',
      enableSorting: false,
      cell: ({ row }) => (
        <PlayerRowMenu player={row.original} onOpenDetail={onOpenDetail} onOpenBan={onOpenBan} />
      ),
      size: 48,
    },
  ]

  return columns
}
