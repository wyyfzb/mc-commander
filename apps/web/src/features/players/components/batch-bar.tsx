import { type ReactElement, useId, useRef, useState } from 'react'
import {
  ChevronDown,
  Gamepad2,
  Gift,
  PackageX,
  Send,
  ShieldCheck,
  ShieldX,
  UserX,
  X,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { toast } from 'sonner'
import {
  type BatchPlan,
  batchToastVariant,
  formatBatchSummary,
  formatFailureDetails,
  prepareBatch,
  runBatchPlan,
} from '@/lib/mc-batch'
import { OP_LABELS, type PlayerActionRequest } from '../mutations'
import {
  applyPlayersFilter,
  GAME_MODE_OPTIONS,
  playerSelectionKey,
  usePlayersUiStore,
} from '../store'
import type { Player } from '@/api/types'

const GAME_MODE_VALUE = {
  生存: 'survival',
  创造: 'creative',
  冒险: 'adventure',
  旁观: 'spectator',
} as const

interface BatchBarProps {
  selectedPlayers: Player[]
  outsideFilterCount?: number
  listWriteDisabledReason: string | undefined
  commandWriteDisabledReason: string | undefined
  onOpenBatchDetail: (tab: 'teleport' | 'give') => void
  onAction: (req: PlayerActionRequest) => Promise<void>
}

interface BatchAction {
  label: string
  requireOnline: boolean
  channel: 'structured' | 'command'
  unchanged?: (player: Player) => boolean
  request: (name: string) => PlayerActionRequest
}

interface ReviewAction extends BatchAction {
  confirm: string
  impact: string
  skipReason?: string
}

// 快照、采集不全或未知都不能证明玩家现在是空背包。末影箱不受 clear 影响。
function hasEmptyInventory({ inventory }: Player) {
  return (
    inventory?.source === 'realtime' &&
    !inventory.partial &&
    !inventory.quickbar.some(Boolean) &&
    !inventory.main.some(Boolean) &&
    !Object.values(inventory.equipment).some(Boolean)
  )
}

const GRANT: ReviewAction = {
  label: OP_LABELS.batchGrant,
  confirm: '授予管理员权限',
  impact: '这些玩家将成为管理员（OP），可以使用管理命令。只授予你信任的人。',
  requireOnline: false,
  channel: 'structured',
  unchanged: (p) => p.isOp,
  skipReason: '已是管理员',
  request: (playerName) => ({ kind: 'op', playerName }),
}

const REVOKE: ReviewAction = {
  label: OP_LABELS.batchRevoke,
  confirm: '移除管理员权限',
  impact: '这些玩家将失去管理员（OP）权限，不能再以管理员身份执行命令。',
  requireOnline: false,
  channel: 'structured',
  unchanged: (p) => !p.isOp,
  skipReason: '不是管理员',
  request: (playerName) => ({ kind: 'deop', playerName }),
}

const CLEAR: ReviewAction = {
  label: '清空背包',
  confirm: '清空背包',
  impact: '背包、快捷栏、身上穿戴和副手的物品将被永久删除，不影响末影箱。',
  requireOnline: true,
  channel: 'command',
  unchanged: hasEmptyInventory,
  skipReason: '背包已空',
  request: (name) => ({ kind: 'command', command: `clear ${name}` }),
}

const KICK: ReviewAction = {
  label: '踢出',
  confirm: '踢出玩家',
  impact: '这些玩家会立即断开连接，不会被封禁，可以重新加入。',
  requireOnline: true,
  channel: 'structured',
  request: (playerName) => ({ kind: 'kick', playerName }),
}

function samePlayers(left: Player[], right: Player[], action: BatchAction) {
  return (
    left.length === right.length &&
    left.every((player, index) => {
      const current = right[index]
      return (
        !!current &&
        playerSelectionKey(player) === playerSelectionKey(current) &&
        player.name === current.name &&
        player.isOnline === current.isOnline &&
        action.unchanged?.(player) === action.unchanged?.(current)
      )
    })
  )
}

function samePlan(left: BatchPlan<Player>, right: BatchPlan<Player>, action: BatchAction) {
  return (
    samePlayers(left.ready, right.ready, action) &&
    samePlayers(left.offline, right.offline, action) &&
    samePlayers(left.unchanged, right.unchanged, action)
  )
}

function ReviewList({ plan, skipReason }: { plan: BatchPlan<Player>; skipReason?: string }) {
  const filter = usePlayersUiStore((s) => s.filter)
  const all = [...plan.ready, ...plan.offline, ...plan.unchanged]
  const visible = new Set(applyPlayersFilter(all, filter))
  const outside = all.filter((p) => !visible.has(p)).length

  const group = (title: string, players: Player[], note?: string) =>
    players.length > 0 && (
      <div role="group" aria-label={title} className="space-y-1">
        <p className="text-mcs-xs font-medium text-mcs-text-muted">
          {title} {players.length} 人{note && ` · ${note}`}
        </p>
        <div className="flex flex-wrap gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
          {players.map((player) => (
            <span key={playerSelectionKey(player)}>
              {player.name}
              {!visible.has(player) && (
                <span className="text-mcs-xs text-mcs-warning-fg">（筛选外）</span>
              )}
            </span>
          ))}
        </div>
      </div>
    )

  return (
    <div className="min-w-0 space-y-2 text-mcs-sm">
      {outside > 0 && <p className="text-mcs-xs text-mcs-warning-fg">含 {outside} 名筛选外玩家</p>}
      <div className="max-h-[min(36dvh,16rem)] space-y-3 overflow-y-auto overscroll-contain">
        {group('将处理', plan.ready)}
        {group('跳过离线', plan.offline)}
        {group('跳过无变化', plan.unchanged, skipReason)}
      </div>
    </div>
  )
}

export function BatchBar({
  selectedPlayers,
  outsideFilterCount = 0,
  listWriteDisabledReason,
  commandWriteDisabledReason,
  onOpenBatchDetail,
  onAction,
}: BatchBarProps) {
  const [expanded, setExpanded] = useState(false)
  const actionsId = useId()
  const clearSelection = usePlayersUiStore((s) => s.clearSelection)
  const [review, setReview] = useState<{ action: ReviewAction; plan: BatchPlan<Player> } | null>(
    null,
  )
  const [running, setRunning] = useState(false)
  const inFlight = useRef(false)
  const batchTargets = Array.from(
    new Map(selectedPlayers.map((player) => [playerSelectionKey(player), player])).values(),
  )
  const hasTargets = batchTargets.length > 0

  const actionDisabledReason = (action: BatchAction) =>
    action.channel === 'command' ? commandWriteDisabledReason : listWriteDisabledReason
  const actionDisabled = (action: BatchAction) =>
    running || !hasTargets || !!actionDisabledReason(action)
  const actionDescription = (action: BatchAction) =>
    actionDisabledReason(action) ?? (hasTargets ? undefined : '没有可操作的已选玩家')
  const canRun = (action: BatchAction) => !actionDisabled(action)
  const listActionDisabled = running || !hasTargets || !!listWriteDisabledReason
  const listActionDescription =
    listWriteDisabledReason ?? (hasTargets ? undefined : '没有可操作的已选玩家')
  const commandActionDisabled = running || !hasTargets || !!commandWriteDisabledReason
  const commandActionDescription =
    commandWriteDisabledReason ?? (hasTargets ? undefined : '没有可操作的已选玩家')
  const planFor = (action: BatchAction) =>
    prepareBatch(batchTargets, action.requireOnline, action.unchanged)

  const run = async (action: BatchAction, plan = planFor(action)) => {
    if (inFlight.current || !canRun(action)) return
    inFlight.current = true
    setRunning(true)
    try {
      const result = await runBatchPlan(plan, (p) => onAction(action.request(p.name)))
      toast[batchToastVariant(result)](formatBatchSummary(action.label, result), {
        description: formatFailureDetails(result),
      })
    } finally {
      setReview(null)
      setRunning(false)
      inFlight.current = false
    }
  }

  const runWhitelist = (add: boolean) =>
    void run({
      label: add ? '加入白名单' : '移除白名单',
      requireOnline: false,
      channel: 'structured',
      unchanged: (p) => p.isWhitelisted === add,
      request: (playerName) => ({ kind: add ? 'whitelistAdd' : 'whitelistRemove', playerName }),
    })

  const runGamemode = (label: (typeof GAME_MODE_OPTIONS)[number]) => {
    const mode = GAME_MODE_VALUE[label]
    void run({
      label: `切换为${label}模式`,
      requireOnline: true,
      channel: 'command',
      unchanged: (p) => p.gameMode === mode,
      request: (name) => ({ kind: 'command', command: `gamemode ${mode} ${name}` }),
    })
  }

  const reviewButton = (action: ReviewAction, trigger: ReactElement) => {
    const plan = review?.action === action ? review.plan : null
    const blockedReason = actionDisabledReason(action)
    const current = plan && !running ? planFor(action) : null
    const changed = !!(plan && current && !samePlan(plan, current, action))
    return (
      <ConfirmDialog
        trigger={trigger}
        open={!!plan}
        onOpenChange={(open) => {
          if (!open) return setReview(null)
          if (!canRun(action)) return
          const next = planFor(action)
          if (!next.ready.length) return void run(action, next)
          setReview({ action, plan: next })
        }}
        title={`批量${action.confirm}`}
        description={action.impact}
        confirmText={action.confirm}
        danger
        loading={running}
        confirmDisabled={changed || !!blockedReason}
        warning={blockedReason ?? (changed ? '操作对象有变化，请取消后重新核对。' : undefined)}
        onConfirm={() => {
          if (plan && !changed && !blockedReason && samePlan(plan, planFor(action), action)) {
            void run(action, plan)
          }
        }}
      >
        {plan && <ReviewList plan={plan} skipReason={action.skipReason} />}
      </ConfirmDialog>
    )
  }

  return (
    <div
      role="group"
      aria-label="批量操作"
      aria-busy={running}
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 rounded-mcs-md bg-mcs-bg-muted px-3 py-2"
    >
      <span
        role="status"
        className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 text-mcs-xs font-medium tabular-nums @max-md:max-w-[calc(100%-2.5rem)] @5xl:flex-col @5xl:items-start"
      >
        <span className="text-mcs-accent-fg">已选择 {batchTargets.length} 名玩家</span>
        {outsideFilterCount > 0 && (
          <span className="text-mcs-warning-fg">含 {outsideFilterCount} 名筛选外玩家</span>
        )}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        className="@md:order-last"
        onClick={clearSelection}
        aria-label="清除选择"
        disabled={running}
      >
        <X aria-hidden />
      </Button>
      <div className="flex items-center gap-1 @max-md:w-full @max-md:justify-between">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onOpenBatchDetail('teleport')}
          disabled={commandActionDisabled}
          aria-description={commandActionDescription}
        >
          <Send aria-hidden />
          传送
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onOpenBatchDetail('give')}
          disabled={commandActionDisabled}
          aria-description={commandActionDescription}
        >
          <Gift aria-hidden />
          给予物品
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="px-2 @5xl:hidden"
          aria-expanded={expanded}
          aria-controls={actionsId}
          onClick={() => setExpanded((open) => !open)}
          disabled={running}
        >
          {expanded ? '收起操作' : '更多操作'}
          <ChevronDown aria-hidden className={cn(expanded && 'rotate-180')} />
        </Button>
      </div>
      <div
        id={actionsId}
        className={cn(
          'w-full grid-cols-2 gap-1.5 @md:grid-cols-4 @5xl:flex @5xl:w-auto @5xl:items-center',
          expanded ? 'grid' : 'hidden',
        )}
      >
        <Button
          variant="secondary"
          size="sm"
          onClick={() => runWhitelist(true)}
          disabled={listActionDisabled}
          aria-description={listActionDescription}
        >
          <ShieldCheck aria-hidden />
          加入白名单
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => runWhitelist(false)}
          disabled={listActionDisabled}
          aria-description={listActionDescription}
        >
          <ShieldX aria-hidden />
          移除白名单
        </Button>
        {reviewButton(
          GRANT,
          <Button
            variant="secondary"
            size="sm"
            disabled={listActionDisabled}
            aria-description={listActionDescription}
          >
            <ShieldCheck aria-hidden />
            {OP_LABELS.grant}
          </Button>,
        )}
        {reviewButton(
          REVOKE,
          <Button
            variant="secondary"
            size="sm"
            disabled={listActionDisabled}
            aria-description={listActionDescription}
          >
            <ShieldX aria-hidden />
            {OP_LABELS.revoke}
          </Button>,
        )}
        <span
          className="mx-1 hidden h-4 w-px shrink-0 bg-mcs-border-muted @5xl:block"
          aria-hidden
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="secondary"
              size="sm"
              className="@max-md:col-span-2"
              disabled={commandActionDisabled}
              aria-description={commandActionDescription}
            >
              <Gamepad2 aria-hidden />
              游戏模式
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {GAME_MODE_OPTIONS.map((label) => (
              <DropdownMenuItem key={label} onSelect={() => runGamemode(label)}>
                {label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <span
          className="mx-1 hidden h-4 w-px shrink-0 bg-mcs-border-muted @5xl:block"
          aria-hidden
        />
        {reviewButton(
          CLEAR,
          <Button
            variant="destructive-outline"
            size="sm"
            disabled={actionDisabled(CLEAR)}
            aria-description={actionDescription(CLEAR)}
          >
            <PackageX aria-hidden />
            清空背包
          </Button>,
        )}
        {reviewButton(
          KICK,
          <Button
            variant="destructive-outline"
            size="sm"
            disabled={actionDisabled(KICK)}
            aria-description={actionDescription(KICK)}
          >
            <UserX aria-hidden />
            踢出
          </Button>,
        )}
      </div>
    </div>
  )
}
