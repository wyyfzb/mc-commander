import { useState } from 'react'
import { Download, RotateCcw, ScrollText, UserPlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { SearchInput } from '@/components/mcs/search-input'
import { FilterSelect } from '@/components/mcs/filter-select'
import {
  DIMENSION_OPTIONS,
  FILTER_MODE_OPTIONS,
  GAME_MODE_OPTIONS,
  usePlayersUiStore,
} from '../store'
import { exportPlayersToExcel } from '../player-export'
import type { Player } from '@/api/types'

interface PlayerActionsProps {
  players: Player[]
  listWriteDisabledReason: string | undefined
  onOpenBanRecords: () => void
  onAddWhitelist: () => void
}

/** 导出范围是全部匹配项，不随翻页和勾选改变。 */
export function PlayerActions({
  players,
  listWriteDisabledReason,
  onOpenBanRecords,
  onAddWhitelist,
}: PlayerActionsProps) {
  const [exporting, setExporting] = useState(false)

  const handleExport = async () => {
    setExporting(true)
    try {
      await exportPlayersToExcel(players)
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1 @xs:gap-2">
      <Button
        variant="ghost"
        size="sm"
        className="text-mcs-text-muted @max-xs:px-1.5"
        onClick={onOpenBanRecords}
      >
        <ScrollText aria-hidden className="hidden @sm:block" />
        封禁记录
      </Button>
      <Button
        variant="outline"
        size="sm"
        className="@max-xs:px-2"
        onClick={handleExport}
        disabled={exporting || players.length === 0}
        aria-label={exporting ? '导出中…' : '导出 Excel'}
        title="导出筛选结果为 Excel"
      >
        <Download aria-hidden className="hidden @sm:block" />
        {exporting ? (
          '导出中…'
        ) : (
          <>
            导出<span className="hidden @xs:inline">Excel</span>
          </>
        )}
      </Button>
      <Button
        size="sm"
        onClick={onAddWhitelist}
        disabled={Boolean(listWriteDisabledReason)}
        aria-description={listWriteDisabledReason}
        title={listWriteDisabledReason}
      >
        <UserPlus aria-hidden />
        添加白名单
      </Button>
    </div>
  )
}

const GAME_MODE_VALUE: Record<string, string> = {
  生存: 'survival',
  创造: 'creative',
  冒险: 'adventure',
  旁观: 'spectator',
}

// 最宽选项「玩家状态：白名单」加箭头及内距需 150px；双列不足时仅压缩选择器文字与留白。
const SELECT_LAYOUT = 'w-full min-w-0 gap-1 px-2 @max-xs:px-1.5 @max-xs:gap-0.5 @max-xs:text-mcs-xs'

export function FilterBar() {
  const filter = usePlayersUiStore((s) => s.filter)
  const setFilter = usePlayersUiStore((s) => s.setFilter)
  const resetFilter = usePlayersUiStore((s) => s.resetFilter)
  const hasActiveFilters =
    filter.q !== '' || filter.mode !== 'all' || filter.gameMode !== '' || filter.dimension !== ''

  return (
    <div
      role="search"
      aria-label="筛选玩家"
      // 内容宽 336px 时可同时容纳 160px 状态筛选与至少 168px 搜索框；更窄时搜索独占一行。
      // 512px 内容宽会裁切「玩家状态：白名单」，520px 可完整容纳四项筛选。
      className="grid shrink-0 grid-cols-2 items-center gap-2 @[21rem]:grid-cols-[minmax(0,1fr)_10rem] @[32.5rem]:grid-cols-[1.15fr_1.05fr_1fr_auto] @3xl:grid-cols-[minmax(0,1fr)_10rem_9.5rem_8rem_auto]"
    >
      <SearchInput
        value={filter.q}
        onValueChange={(q) => setFilter({ q })}
        placeholder="搜索玩家名或 UUID…"
        aria-label="搜索玩家"
        className="min-w-0 @max-[21rem]:col-span-full @[32.5rem]:col-span-full @3xl:col-span-1"
      />
      <FilterSelect
        label="玩家状态"
        className={SELECT_LAYOUT}
        value={filter.mode}
        allValue="all"
        options={FILTER_MODE_OPTIONS}
        onChange={(mode) => setFilter({ mode: mode as typeof filter.mode })}
      />
      <FilterSelect
        label="游戏模式"
        className={SELECT_LAYOUT}
        value={filter.gameMode}
        options={GAME_MODE_OPTIONS.map((label) => ({ value: GAME_MODE_VALUE[label]!, label }))}
        onChange={(gameMode) => setFilter({ gameMode })}
      />
      <FilterSelect
        label="维度"
        className={SELECT_LAYOUT}
        value={filter.dimension}
        options={DIMENSION_OPTIONS}
        onChange={(dimension) => setFilter({ dimension })}
      />
      {hasActiveFilters && (
        <Button
          variant="ghost"
          onClick={resetFilter}
          aria-label="重置筛选"
          className="text-mcs-text-muted"
        >
          <RotateCcw aria-hidden />
          重置
        </Button>
      )}
    </div>
  )
}
