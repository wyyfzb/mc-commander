/** 玩家名单与详情共享深链接：?q=<搜索词>&mode=<状态>&player=<玩家名>。 */
import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigationType, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { AlertTriangle } from 'lucide-react'
import { getFriendlyErrorText } from '@/api/errors'
import { queryPhase } from '@/lib/query-phase'
import { instanceLabel } from '@/lib/instance-label'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/mcs/empty-state'
import { StaleQueryNotice } from '@/components/mcs/data-states'
import { InstanceRequiredState } from '@/features/instances/components/instance-required-state'
import { PageHeader } from '@/components/mcs/page-header'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useServerStore } from '@/stores/server'
import { useInstanceStatus } from '@/api/queries'
import type { Player } from '@/api/types'
import {
  applyPlayersFilter,
  usePlayersUiStore,
  FILTER_MODE_OPTIONS,
  playerSelectionKey,
} from './store'
import type { BanFormModel } from '@/lib/mc-ban'
import { usePlayers } from './queries'
import {
  isPlayerActionUnconfirmed,
  notifyPlayerActionError,
  usePlayerAction,
  type PlayerActionRequest,
} from './mutations'
import { FilterBar, PlayerActions } from './components/filter-bar'
import { PlayerTable } from './components/player-table'
import { PlayerDetailPanel } from './components/player-detail-panel'
import { BatchBar } from './components/batch-bar'
import { BanDialog } from './components/ban-dialog'
import { BanRecordsDialog } from './components/ban-records-dialog'

/** data 未就绪时的稳定空数组（避免 ?? [] 每次渲染新建引用、污染下游 useMemo） */
const NO_PLAYERS: Player[] = []

function getListWriteDisabledReason({
  data: status,
  isError,
}: ReturnType<typeof useInstanceStatus>) {
  if (isError) return '无法确认服务器状态，请刷新后重试'
  if (!status) return '正在确认服务器状态'
  if (!status.isRunning) return '请先启动服务器'
  if (status.startupState !== 'ready') return '请等待服务器就绪'
  if (!status.capabilities.rcon && !status.capabilities.msmp) return '需要 RCON 或 MSMP 请求通道'
  return undefined
}

export function PlayersPage() {
  const instanceId = useServerStore((s) => s.instanceId)
  if (!instanceId) return <InstanceRequiredState />

  // 所有尚未提交的表单、菜单和确认窗都只属于打开它们的实例。
  return <InstancePlayersPage key={instanceId} instanceId={instanceId} />
}

function InstancePlayersPage({ instanceId }: { instanceId: string }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const { state } = useLocation()
  const navigation = useNavigationType()
  const [banTarget, setBanTarget] = useState<Player | null>(null)
  const [banRecordsOpen, setBanRecordsOpen] = useState(false)
  /** 添加白名单弹窗（页头入口；离线玩家同样生效） */
  const [whitelistOpen, setWhitelistOpen] = useState(false)
  const [whitelistName, setWhitelistName] = useState('')
  /** 白名单提交中（防重复提交） */
  const [whitelistPending, setWhitelistPending] = useState(false)

  const filter = usePlayersUiStore((s) => s.filter)
  const setFilter = usePlayersUiStore((s) => s.setFilter)
  const resetFilter = usePlayersUiStore((s) => s.resetFilter)
  const detail = usePlayersUiStore((s) => s.detail)
  const openPlayerDetail = usePlayersUiStore((s) => s.openPlayerDetail)
  const openBatchDetail = usePlayersUiStore((s) => s.openBatchDetail)
  const switchPlayerDetail = usePlayersUiStore((s) => s.switchPlayerDetail)
  const rowOrder = usePlayersUiStore((s) => s.rowOrder)
  const closeDetail = usePlayersUiStore((s) => s.closeDetail)
  const selectedUuids = usePlayersUiStore((s) => s.selectedUuids)

  const playersQuery = usePlayers(instanceId)
  const statusQuery = useInstanceStatus(instanceId)
  const listWriteDisabledReason = getListWriteDisabledReason(statusQuery)
  const commandWriteDisabledReason =
    statusQuery.isError || !statusQuery.data
      ? '无法确认服务器状态，请刷新后重试'
      : !statusQuery.data.isRunning
        ? '请先启动服务器'
        : statusQuery.data.startupState !== 'ready'
          ? '请等待服务器就绪'
          : !statusQuery.data.capabilities.rcon
            ? '需要 RCON 连接'
            : undefined
  const rawAction = usePlayerAction(instanceId)
  const handleAction = async (request: PlayerActionRequest) => {
    if (request.kind === 'command' && commandWriteDisabledReason) {
      throw new Error(commandWriteDisabledReason)
    }
    if (
      [
        'op',
        'deop',
        'kick',
        'ban',
        'pardon',
        'pardonTarget',
        'whitelistAdd',
        'whitelistRemove',
      ].includes(request.kind) &&
      listWriteDisabledReason
    ) {
      throw new Error(listWriteDisabledReason)
    }
    await rawAction(request)
  }

  const allPlayers = playersQuery.data ?? NO_PLAYERS
  // 只看筛选结果会把「选中的人没读数」误报成整服缺测。
  const hasLatencyData = allPlayers.some((p) => p.isOnline && p.ping != null)
  const instanceName = statusQuery.data ? instanceLabel(statusQuery.data) : instanceId
  const filteredPlayers = useMemo(
    () => applyPlayersFilter(allPlayers, filter),
    [allPlayers, filter],
  )
  const selectedPlayers = useMemo(() => {
    const selected = new Set(selectedUuids)
    return allPlayers.filter((p) => selected.has(playerSelectionKey(p)))
  }, [allPlayers, selectedUuids])

  // 批量命令按选中集执行，不会因搜索缩小范围。
  const outsideFilterCount = useMemo(() => {
    if (!selectedPlayers.length || filteredPlayers.length === allPlayers.length) return 0
    const visible = new Set(filteredPlayers.map(playerSelectionKey))
    return selectedPlayers.filter((player) => !visible.has(playerSelectionKey(player))).length
  }, [selectedPlayers, filteredPlayers, allPlayers.length])

  // 归属只写入浏览历史，复制的深链仍可在当前实例首次打开。换服和跨服后退均不读取旧参数。
  useEffect(() => {
    const owner = state?.playersInstanceId
    if (owner && owner !== instanceId) {
      setSearchParams('', { replace: true, state: { ...state, playersInstanceId: instanceId } })
      return
    }
    if (!searchParams.size || (owner && navigation === 'REPLACE')) return
    if (!owner) {
      setSearchParams(searchParams, {
        replace: true,
        state: { ...state, playersInstanceId: instanceId },
      })
    }
    const q = searchParams.get('q')
    const mode = searchParams.get('mode')
    const playerName = searchParams.get('player')
    const patch: Partial<typeof filter> = {}
    if (q) patch.q = q
    if (mode && FILTER_MODE_OPTIONS.some((o) => o.value === mode)) {
      patch.mode = mode as typeof filter.mode
    }
    if (Object.keys(patch).length > 0) setFilter(patch)
    if (playerName) openPlayerDetail(playerName)
  }, [instanceId, navigation, state, searchParams, setSearchParams, setFilter, openPlayerDetail])

  // ── 深链接：状态同步回 URL（防抖 300ms） ──
  useEffect(() => {
    const timer = setTimeout(() => {
      const params = new URLSearchParams()
      if (filter.q) params.set('q', filter.q)
      if (filter.mode !== 'all') params.set('mode', filter.mode)
      if (detail?.playerName) params.set('player', detail.playerName)
      const next = params.toString()
      const current = searchParams.toString()
      if (next !== current && useServerStore.getState().instanceId === instanceId) {
        setSearchParams(next, { replace: true, state: { ...state, playersInstanceId: instanceId } })
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [instanceId, state, filter.q, filter.mode, detail?.playerName, searchParams, setSearchParams])

  /** 详情面板单个玩家（列表最新数据） */
  const detailPlayer = useMemo(() => {
    if (!detail || detail.batchMode || !detail.playerName) return null
    return allPlayers.find((p) => p.name === detail.playerName) ?? null
  }, [detail, allPlayers])

  /** ‹ › 换人：按表格上报的真实行序（含表头排序）取上/下一名 */
  const detailIndex = useMemo(() => {
    if (!detailPlayer) return -1
    return rowOrder.indexOf(detailPlayer.name)
  }, [detailPlayer, rowOrder])
  const prevPlayerName = detailIndex > 0 ? rowOrder[detailIndex - 1]! : null
  const nextPlayerName =
    detailIndex >= 0 && detailIndex < rowOrder.length - 1 ? rowOrder[detailIndex + 1]! : null

  const handleBanConfirm = async (model: BanFormModel) => {
    const target = banTarget
    const isCurrentInstance = () => instanceId === useServerStore.getState().instanceId
    if (!target || !isCurrentInstance()) return
    let kicked = false
    let kickIssue: string | null = null
    if (listWriteDisabledReason) {
      toast.warning(`暂不能封禁：${listWriteDisabledReason}`)
      throw new Error(listWriteDisabledReason)
    }
    if (model.kickFirst && target.isOnline) {
      try {
        await handleAction({
          kind: 'kick',
          playerName: target.name,
          reason: `封禁：${model.reason}`,
        })
        kicked = true
      } catch (error) {
        if (!isCurrentInstance()) return
        kickIssue = isPlayerActionUnconfirmed(error)
          ? '踢出结果未确认，请核对实际状态'
          : `踢出失败：${getFriendlyErrorText(error)}`
      }
      if (!isCurrentInstance()) return
    }

    try {
      await handleAction({
        kind: 'ban',
        playerName: target.name,
        banBody: {
          reason: model.reason,
          duration: model.duration,
          ip: model.targetType === 'ip' ? target.ip : undefined,
        },
      })
    } catch (error) {
      if (isCurrentInstance()) {
        const prior = kicked ? `已踢出 ${target.name}，但封禁失败` : kickIssue
        notifyPlayerActionError(`封禁 ${target.name}`, error, prior ?? undefined)
      }
      throw error
    }
    if (!isCurrentInstance()) return

    const durationLabel = model.duration ? ` (${model.duration})` : ''
    const successText = kicked
      ? `已踢出并封禁 ${target.name}${durationLabel}`
      : `已封禁 ${target.name}${durationLabel}`
    if (kickIssue) toast.warning(successText, { description: kickIssue })
    else toast.success(successText)
  }

  /** 添加白名单：失败时保留弹窗与输入，便于修正后重试 */
  const confirmAddWhitelist = async () => {
    const name = whitelistName.trim()
    if (!name || whitelistPending || listWriteDisabledReason) return
    setWhitelistPending(true)
    try {
      await handleAction({ kind: 'whitelistAdd', playerName: name })
      if (instanceId !== useServerStore.getState().instanceId) return
      toast.success(`已添加 ${name} 至白名单`)
      setWhitelistName('')
      setWhitelistOpen(false)
    } catch (error) {
      if (instanceId === useServerStore.getState().instanceId) {
        notifyPlayerActionError(`添加 ${name} 至白名单`, error)
      }
    } finally {
      if (instanceId === useServerStore.getState().instanceId) setWhitelistPending(false)
    }
  }

  // 未选中实例时，禁用的查询不能代表真实的空名单。
  if (!instanceId) {
    return <InstanceRequiredState />
  }

  const isRconConnected = statusQuery.data?.capabilities.rcon ?? false
  const mcVersion = statusQuery.data?.mcVersion ?? ''
  /** 列表相位：有旧值可留时不把一次轮询抖动呈现成整屏故障 */
  const playersPhase = queryPhase(playersQuery)

  return (
    <div className="@container flex h-full flex-col gap-4 p-4">
      <PageHeader
        title="玩家"
        description={
          listWriteDisabledReason ? (
            `解封和添加白名单：${listWriteDisabledReason}`
          ) : playersPhase === 'ready' && allPlayers.length > 0 ? (
            <span className="tabular-nums">
              {filteredPlayers.filter((p) => p.isOnline).length} 人在线 · {filteredPlayers.length}{' '}
              人{filteredPlayers.length !== allPlayers.length && '匹配'}
            </span>
          ) : undefined
        }
        inlineDescription
        actions={
          <PlayerActions
            players={filteredPlayers}
            listWriteDisabledReason={listWriteDisabledReason}
            onOpenBanRecords={() => setBanRecordsOpen(true)}
            onAddWhitelist={() => setWhitelistOpen(true)}
          />
        }
        banner={
          playersPhase === 'stale' && (
            <StaleQueryNotice
              className="shrink-0"
              error={playersQuery.error}
              onRetry={() => void playersQuery.refetch()}
            />
          )
        }
      />
      <FilterBar />
      {selectedPlayers.length > 0 && (
        <BatchBar
          selectedPlayers={selectedPlayers}
          outsideFilterCount={outsideFilterCount}
          listWriteDisabledReason={listWriteDisabledReason}
          commandWriteDisabledReason={commandWriteDisabledReason}
          onOpenBatchDetail={openBatchDetail}
          onAction={handleAction}
        />
      )}
      {playersPhase === 'failed' ? (
        <EmptyState
          className="h-auto shrink-0"
          icon={AlertTriangle}
          title="加载失败"
          hint={`无法获取玩家列表：${getFriendlyErrorText(playersQuery.error)}`}
          action={{ label: '重试', onClick: () => void playersQuery.refetch() }}
        />
      ) : (
        <PlayerTable
          players={filteredPlayers}
          isLoading={playersPhase === 'loading'}
          totalCount={allPlayers.length}
          hasLatencyData={hasLatencyData}
          onClearFilter={resetFilter}
          listWriteDisabledReason={listWriteDisabledReason}
          commandWriteDisabledReason={commandWriteDisabledReason}
          onOpenDetail={openPlayerDetail}
          onOpenBan={setBanTarget}
          onAction={handleAction}
        />
      )}

      {/* 模态内按表格上报的行序换人，切换标签不重建弹窗。 */}
      <Dialog
        open={detail !== null}
        onOpenChange={(open) => {
          if (!open) closeDetail()
        }}
      >
        <DialogContent
          showCloseButton={false}
          className={cn(
            'flex max-h-none w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(960px,calc(100%_-_2rem))]',
            detail?.tab === 'give' ? 'h-[min(760px,90dvh)]' : 'h-[min(672px,88dvh)]',
            'max-[481px]:h-[calc(100dvh-1.5rem)] max-[481px]:max-w-[calc(100%-1.25rem)]',
            '[@media(max-height:500px)]:h-[calc(100dvh-0.75rem)] [@media(max-height:500px)]:max-w-[min(960px,calc(100%_-_1rem))]',
          )}
        >
          <DialogTitle className="sr-only">
            {detail?.batchMode
              ? `批量操作 ${selectedPlayers.length} 名玩家`
              : `${detailPlayer?.name ?? '玩家'} 详情`}
          </DialogTitle>
          <DialogDescription className="sr-only">
            玩家详情与操作面板：概览、物品栏、传送、给予物品、操作与日志
          </DialogDescription>
          <PlayerDetailPanel
            instanceId={instanceId}
            instanceName={instanceName}
            playersPhase={playersPhase}
            playersError={playersQuery.error}
            onRetryPlayers={() => void playersQuery.refetch()}
            player={detailPlayer}
            batchTargets={detail?.batchMode ? selectedPlayers : []}
            isBatchMode={detail?.batchMode ?? false}
            isRconConnected={isRconConnected}
            listWriteDisabledReason={listWriteDisabledReason}
            commandWriteDisabledReason={commandWriteDisabledReason}
            mcVersion={mcVersion}
            onAction={handleAction}
            onOpenBanDialog={setBanTarget}
            onClose={closeDetail}
            onPrevPlayer={
              detail?.batchMode || !detailPlayer
                ? null
                : prevPlayerName
                  ? () => switchPlayerDetail(prevPlayerName)
                  : null
            }
            onNextPlayer={
              detail?.batchMode || !detailPlayer
                ? null
                : nextPlayerName
                  ? () => switchPlayerDetail(nextPlayerName)
                  : null
            }
            prevPlayerName={prevPlayerName ?? undefined}
            nextPlayerName={nextPlayerName ?? undefined}
          />
        </DialogContent>
      </Dialog>

      {/* 封禁对话框 */}
      {banTarget && (
        <BanDialog
          open={banTarget !== null}
          onOpenChange={(open) => {
            if (!open) setBanTarget(null)
          }}
          instanceName={instanceName}
          player={banTarget}
          onConfirm={async (model) => {
            await handleBanConfirm(model)
          }}
        />
      )}

      {/* 页面级封禁记录弹窗 */}
      <BanRecordsDialog
        instanceId={instanceId ?? ''}
        open={banRecordsOpen}
        listWriteDisabledReason={listWriteDisabledReason}
        onOpenChange={setBanRecordsOpen}
        onAction={handleAction}
      />

      {/* 添加白名单弹窗（页头入口；离线玩家同样生效） */}
      <Dialog
        open={whitelistOpen}
        onOpenChange={(open) => {
          if (!open) {
            setWhitelistOpen(false)
            setWhitelistName('')
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>添加白名单</DialogTitle>
            <DialogDescription>
              输入玩家名加入白名单（离线玩家同样生效）。
              {listWriteDisabledReason && `暂不能添加：${listWriteDisabledReason}。`}
            </DialogDescription>
          </DialogHeader>
          <div className="py-2">
            <Input
              value={whitelistName}
              onChange={(e) => setWhitelistName(e.target.value)}
              placeholder="玩家名"
              aria-label="白名单玩家名"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void confirmAddWhitelist()
                }
              }}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWhitelistOpen(false)}>
              取消
            </Button>
            <Button
              onClick={() => void confirmAddWhitelist()}
              disabled={
                whitelistName.trim().length === 0 ||
                whitelistPending ||
                Boolean(listWriteDisabledReason)
              }
              aria-description={listWriteDisabledReason}
              title={listWriteDisabledReason}
            >
              {whitelistPending ? '添加中…' : '添加'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
