/** 表格和卡片共享排序、分页和勾选集；仅「全部」档开启虚拟滚动。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { flexRender, useTable, type ColumnDef, type SortingState } from '@tanstack/react-table'
import { cn } from '@/lib/utils'
import { DataTableShell } from '@/components/mcs/data-table-shell'
import { EmptyStateVisual } from '@/components/mcs/data-states'
import { Pagination } from '@/components/mcs/pagination'
import { Card } from '@/components/mcs/card'
import { Checkbox } from '@/components/ui/checkbox'
import { ArrowUpDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BREAKPOINT_BELOW_SM, useMediaQuery } from '@/hooks/use-media-query'
import { useContainerWidth } from '@/hooks/use-container-width'
import type { Player } from '@/api/types'
import { playerSelectionKey, usePlayersUiStore, type PlayerDetailTab } from '../store'
import type { PlayerActionRequest } from '../mutations'
import { PlayerRowActions } from './player-row-menu'
import { useSinglePlayerActions } from './overview-actions'
import { paginatePlayerRows } from '../player-pagination'
import { PAGE_SIZE_OPTIONS, ROW_HEIGHT, CARD_HEIGHT, features } from './player-table-config'
import { buildPlayerColumns, SECONDARY_COLUMN_IDS } from './player-table-columns'
import { PlayerRow } from './player-table-row'
import { PlayerCardList } from './player-card-list'

interface PlayerTableProps {
  /** 已过滤+排序的玩家列表 */
  players: Player[]
  isLoading: boolean
  /** 未筛选总数（空态双文案判断：0=暂无玩家，>0=无匹配） */
  totalCount: number
  /** 无匹配空态的清空筛选回调（有筛选时展示 CTA） */
  onClearFilter?: () => void
  /** 延迟列是否可用由整服名单决定，筛选与换页不影响。 */
  hasLatencyData: boolean
  onOpenDetail: (name: string, tab?: PlayerDetailTab) => void
  onOpenBan: (player: Player) => void
  onAction: (req: PlayerActionRequest) => Promise<void>
  listWriteDisabledReason: string | undefined
  commandWriteDisabledReason: string | undefined
}

// 含延迟列时给卡片边线、垂直滚动条和操作列留足空间。
const FULL_COLUMNS_MIN_WIDTH = 1016

export function PlayerTable({
  players,
  isLoading,
  totalCount,
  onClearFilter,
  hasLatencyData,
  onOpenDetail,
  onOpenBan,
  onAction,
  listWriteDisabledReason,
  commandWriteDisabledReason,
}: PlayerTableProps) {
  const actions = useSinglePlayerActions(onAction, {
    listWriteDisabledReason,
    commandWriteDisabledReason,
  })
  const selectedUuids = usePlayersUiStore((s) => s.selectedUuids)
  const toggleSelect = usePlayersUiStore((s) => s.toggleSelect)
  const toggleSelectPage = usePlayersUiStore((s) => s.toggleSelectPage)
  const setRowOrder = usePlayersUiStore((s) => s.setRowOrder)
  const [sorting, setSorting] = useState<SortingState>([])
  const [pageSize, setPageSize] = useState<(typeof PAGE_SIZE_OPTIONS)[number]>(20)
  const [pageIndex, setPageIndex] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)

  const selectedSet = useMemo(() => new Set(selectedUuids), [selectedUuids])
  // 仅卡片形态按视口切换，表格裁列取侧栏伸缩后的实宽。
  const isCardLayout = useMediaQuery(BREAKPOINT_BELOW_SM)
  const [tableRef, tableWidth] = useContainerWidth<HTMLDivElement>()
  const isCompactColumns = tableWidth != null && tableWidth < FULL_COLUMNS_MIN_WIDTH
  /** 用户主动要回全部列（此时由横向滚动承担溢出，不再静默删列） */
  const [showAllColumns, setShowAllColumns] = useState(false)

  const columns = useMemo<ColumnDef<typeof features, Player>[]>(
    () =>
      buildPlayerColumns({
        selectedSet,
        onOpenDetail,
        onOpenBan,
        toggleSelect,
        toggleSelectPage,
        pageSize,
        pageIndex,
      }),
    [selectedSet, onOpenDetail, onOpenBan, toggleSelect, toggleSelectPage, pageSize, pageIndex],
  )

  // 只隐藏列，不移除排序键；折叠侧栏或切卡片时详情换人顺序仍与行序一致。
  const columnVisibility = useMemo(() => {
    const compact = isCompactColumns && !showAllColumns
    return Object.fromEntries(
      [...SECONDARY_COLUMN_IDS].map((id) => [id, !compact && (id !== 'ping' || hasLatencyData)]),
    )
  }, [hasLatencyData, isCompactColumns, showAllColumns])
  const secondaryCount = SECONDARY_COLUMN_IDS.size - (hasLatencyData ? 0 : 1)

  const table = useTable({
    features,
    data: players,
    // 表格、卡片和全选共用 row.id；空 UUID 的玩家不能共用一个勾选位。
    getRowId: playerSelectionKey,
    columns,
    state: { sorting, columnVisibility },
    onSortingChange: setSorting,
  })

  const allRows = table.getRowModel().rows

  /* 把**实际渲染的行序**（含表头排序）上报给 store：详情弹窗的 ‹ › 按它换人。
     外部复算要复制排序键/列 id/undefined 口径，任一处漂移都会让 ‹ › 跳到看不见的名字上。 */
  const rowOrderKey = allRows.map((r) => r.original.name).join('\u0000')
  useEffect(() => {
    setRowOrder(rowOrderKey === '' ? [] : rowOrderKey.split('\u0000'))
  }, [rowOrderKey, setRowOrder])

  // 切片口径与表头「全选当前页」共用同一实现（player-pagination），勿就地重写
  const {
    rows: visibleRows,
    pageCount: totalPages,
    safePageIndex,
  } = paginatePlayerRows(allRows, pageSize, pageIndex)

  // 表头全选范围（卡片态的全选入口复用同一口径：-1 档作用于全部筛选结果）
  const pageRowIds =
    pageSize === -1
      ? allRows.map((r) => playerSelectionKey(r.original))
      : visibleRows.map((r) => playerSelectionKey(r.original))
  const allSelected = pageRowIds.length > 0 && pageRowIds.every((u) => selectedSet.has(u))
  const someSelected = pageRowIds.some((u) => selectedSet.has(u))

  // TanStack Virtual 自管内部缓存，与 React Compiler 互斥（官方不兼容清单），不可自动 memo 化
  // eslint-disable-next-line react/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: pageSize === -1 ? allRows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (isCardLayout ? CARD_HEIGHT : ROW_HEIGHT),
    overscan: 12,
  })

  // estimateSize 变化不会清掉 TanStack Virtual 的行偏移缓存。
  useLayoutEffect(() => {
    rowVirtualizer.measure()
  }, [rowVirtualizer, isCardLayout])

  const virtualItems = rowVirtualizer.getVirtualItems()
  const topPadding = virtualItems.length > 0 ? virtualItems[0]!.start : 0
  const bottomPadding =
    virtualItems.length > 0
      ? rowVirtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]?.end ?? 0)
      : 0

  const rowsToRender = pageSize === -1 ? virtualItems.map((v) => allRows[v.index]) : visibleRows

  /** 空态文案与 CTA：卡片态与表格态（DataTableShell）共用同一份 */
  const emptyText = totalCount === 0 ? '暂无玩家数据' : '没有匹配的玩家'
  const emptyActions =
    totalCount > 0 && onClearFilter ? (
      <Button
        variant="outline"
        size="sm"
        onClick={onClearFilter}
        data-testid="players-clear-filter"
      >
        清空筛选
      </Button>
    ) : undefined

  return (
    <div ref={tableRef} className="flex min-h-0 flex-1 flex-col" aria-busy={isLoading}>
      <div className="mb-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-mcs-xs text-mcs-text-muted">
        {isCardLayout && !isLoading && allRows.length > 0 && (
          <label className="flex cursor-pointer items-center gap-2 pl-3">
            <Checkbox
              checked={allSelected ? true : someSelected ? 'indeterminate' : false}
              onCheckedChange={() => toggleSelectPage(pageRowIds)}
              aria-label={pageSize === -1 ? '全选全部筛选结果' : '全选当前页'}
            />
            全选
          </label>
        )}
        <div
          role="status"
          className={cn(
            'flex flex-wrap items-center gap-x-3 tabular-nums',
            isCardLayout && 'ml-auto',
          )}
        >
          {isLoading
            ? '正在加载玩家…'
            : totalCount > 0 && (
                <>
                  <span className="whitespace-nowrap font-medium text-mcs-text-default">
                    {allRows.length} / {totalCount} 名玩家
                  </span>
                  {!hasLatencyData && players.some((p) => p.isOnline) && (
                    <span>当前服务器未提供玩家延迟</span>
                  )}
                  {allRows.length > 0 && (
                    <span className="whitespace-nowrap">
                      其中 {players.filter((p) => p.isOnline).length} 人在线
                    </span>
                  )}
                </>
              )}
        </div>
        {isCompactColumns && !isCardLayout && (
          <Button
            type="button"
            className="ml-auto"
            size="sm"
            variant="ghost"
            onClick={() => setShowAllColumns((v) => !v)}
          >
            {showAllColumns ? '收起次要列' : `显示全部列（已隐藏 ${secondaryCount} 列）`}
          </Button>
        )}
      </div>
      {/* 列表保留至少一行可操作空间；短屏由外壳 main 承接额外高度，分页跟随实际内容。 */}
      <PlayerRowActions value={{ ...actions, listWriteDisabledReason, commandWriteDisabledReason }}>
        {isCardLayout ? (
          <Card
            as="div"
            size="flush"
            ref={scrollRef}
            className={cn('overflow-auto', allRows.length === 1 ? 'min-h-16' : 'min-h-40')}
          >
            {!isLoading && allRows.length === 0 ? (
              <div className="flex h-40 items-center justify-center">
                <EmptyStateVisual text={emptyText} actions={emptyActions} />
              </div>
            ) : (
              <PlayerCardList
                rows={rowsToRender.filter(Boolean) as typeof visibleRows}
                isLoading={isLoading}
                selectedSet={selectedSet}
                toggleSelect={toggleSelect}
                onOpenDetail={onOpenDetail}
                onOpenBan={onOpenBan}
                topPadding={pageSize === -1 ? topPadding : 0}
                bottomPadding={pageSize === -1 ? bottomPadding : 0}
              />
            )}
          </Card>
        ) : (
          <DataTableShell
            className={cn('flex flex-col', allRows.length === 1 ? 'min-h-24' : 'min-h-36')}
            skeletonWidths={columns.map(() => 'w-full')}
            scrollRef={scrollRef}
            columns={table.getHeaderGroups()[0]?.headers.length ?? 0}
            isLoading={isLoading}
            isEmpty={!isLoading && allRows.length === 0}
            emptyText={emptyText}
            emptyActions={emptyActions}
            tableClassName="table-fixed text-left"
            header={
              <thead className="sticky top-0 z-(--mcs-z-local) bg-mcs-bg-secondary">
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id} className="border-b border-mcs-border-muted">
                    {headerGroup.headers.map((header) => {
                      // 数值列（延迟/在线时长/总时长）表头与 cell 同向右对齐
                      const rightAlign = ['ping', 'onlineDuration', 'totalPlayTime'].includes(
                        header.column.id,
                      )
                      const sorted = header.column.getIsSorted()
                      const canSort = header.column.getCanSort()
                      return (
                        <th
                          key={header.id}
                          scope="col"
                          style={{ width: header.getSize() }}
                          // 排序态由 aria-sort 承担：箭头是 aria-hidden 的纯视觉提示，
                          // 不能作为唯一信息源（读屏用户拿不到「当前按哪列排、什么方向」）
                          aria-sort={
                            !header.isPlaceholder && canSort
                              ? sorted === 'asc'
                                ? 'ascending'
                                : sorted === 'desc'
                                  ? 'descending'
                                  : 'none'
                              : undefined
                          }
                          className={cn(
                            'h-10 px-2 text-mcs-xs font-medium text-mcs-text-muted first:pl-3',
                            rightAlign && 'text-right',
                          )}
                        >
                          {header.isPlaceholder ? null : canSort ? (
                            <button
                              type="button"
                              className={cn(
                                'flex min-h-7 cursor-pointer items-center gap-1 hover:text-mcs-text-default',
                                sorted && 'text-mcs-text-default',
                                rightAlign && 'w-full justify-end',
                              )}
                              onClick={header.column.getToggleSortingHandler()}
                            >
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              {!sorted && <ArrowUpDown className="size-3" aria-hidden />}
                              {sorted === 'asc' && <span aria-hidden>↑</span>}
                              {sorted === 'desc' && <span aria-hidden>↓</span>}
                            </button>
                          ) : (
                            <span
                              className={cn('flex items-center gap-1', rightAlign && 'justify-end')}
                            >
                              {flexRender(header.column.columnDef.header, header.getContext())}
                            </span>
                          )}
                        </th>
                      )
                    })}
                  </tr>
                ))}
              </thead>
            }
          >
            <tbody>
              {/* 虚拟滚动上下留白行（仅「全部」档）；children 仅在数据就绪时被壳渲染，
                骨架/空态期不会出现悬空 padding */}
              {pageSize === -1 && topPadding > 0 && (
                <tr style={{ height: topPadding }} aria-hidden />
              )}
              {rowsToRender.map((row) =>
                row ? (
                  <PlayerRow
                    key={row.id}
                    row={row}
                    selected={selectedSet.has(playerSelectionKey(row.original))}
                    onOpenDetail={onOpenDetail}
                  />
                ) : null,
              )}
              {pageSize === -1 && bottomPadding > 0 && (
                <tr style={{ height: bottomPadding }} aria-hidden />
              )}
            </tbody>
          </DataTableShell>
        )}
      </PlayerRowActions>
      {actions.confirmation}

      {/* 「全部」档仍需保留每页行数入口。 */}
      {!isLoading && allRows.length > 0 && (
        <div className="shrink-0 [&>div]:border-0 [&>div]:px-1 [&>div]:py-3 [&>div>div]:flex-wrap">
          <Pagination
            page={safePageIndex + 1}
            totalPages={totalPages}
            totalItems={allRows.length}
            onPageChange={(p) => setPageIndex(p - 1)}
            variant="numbers"
            pageSize={pageSize}
            pageSizeOptions={[...PAGE_SIZE_OPTIONS.filter((s) => s !== -1)]}
            onPageSizeChange={(size) => {
              setPageSize(size as (typeof PAGE_SIZE_OPTIONS)[number])
              setPageIndex(0)
            }}
            showAllOption
            showPageSizeSelector
          />
        </div>
      )}
    </div>
  )
}
