import { useRef, useState } from 'react'
import {
  Ban,
  ChevronDown,
  Drumstick,
  Gamepad2,
  HeartPulse,
  MessageSquare,
  PackageX,
  Shield,
  ShieldCheck,
  ShieldX,
  UserX,
} from 'lucide-react'
import { toast } from 'sonner'
import type { Player } from '@/api/types'
import { CardTitle } from '@/components/mcs/card'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useServerStore } from '@/stores/server'
import { notifyPlayerActionError, OP_LABELS, type PlayerActionRequest } from '../mutations'
import { vitality } from './detail-overview-format'
import { GAME_MODE_LABELS } from './player-table-config'

interface SinglePlayerAction {
  label: string
  request: PlayerActionRequest
  successText: string
  confirmation?: { description: string; warning?: string }
}

/** 确认内容和请求取同一次选择的快照，轮询更新不能改变操作方向或目标。 */
export function opAction(player: Player): SinglePlayerAction {
  const { name, isOp, bypassesPlayerLimit } = player
  return isOp
    ? {
        label: OP_LABELS.revoke,
        request: { kind: 'deop', playerName: name },
        successText: `已取消 ${name} 的 OP`,
        confirmation: {
          description: `${name} 将失去游戏内的管理员权限，不能再以 OP 身份执行管理命令。`,
          warning: bypassesPlayerLimit
            ? '该玩家的满员免排队权限也会被移除。重新设为 OP 不会自动恢复这项设置。'
            : '重新设为 OP 不保证恢复原来的权限等级。',
        },
      }
    : {
        label: OP_LABELS.grant,
        request: { kind: 'op', playerName: name },
        successText: `已设置 ${name} 为 OP`,
        confirmation: {
          description: `${name} 将成为游戏内的管理员（OP），可执行管理命令，例如踢出或封禁其他玩家。`,
          warning: '请只授予你信任的玩家。',
        },
      }
}

export function kickAction({ name }: Player): SinglePlayerAction {
  return {
    label: '踢出',
    request: { kind: 'kick', playerName: name },
    successText: `已踢出 ${name}`,
    confirmation: { description: `${name} 将立即断开连接。踢出不会封禁玩家，对方可以重新连接。` },
  }
}

export function whitelistAction({ name, isWhitelisted }: Player): SinglePlayerAction {
  return {
    label: isWhitelisted ? '移除白名单' : '加入白名单',
    request: { kind: isWhitelisted ? 'whitelistRemove' : 'whitelistAdd', playerName: name },
    successText: isWhitelisted ? `已将 ${name} 移出白名单` : `已添加 ${name} 至白名单`,
  }
}

export type PlayerWriteGate = {
  listWriteDisabledReason: string | undefined
  commandWriteDisabledReason: string | undefined
}

type ActionContext = PlayerWriteGate & {
  instanceName?: string
  player?: Player
  pardonDisabledReason?: string
}

function writeDisabledReason(request: PlayerActionRequest, gate: ActionContext) {
  if (
    gate.player &&
    !gate.player.isOnline &&
    (request.kind === 'command' || request.kind === 'kick')
  ) {
    return '该玩家当前离线'
  }
  if (request.kind === 'pardonTarget' && gate.pardonDisabledReason) return gate.pardonDisabledReason
  return request.kind === 'command' ? gate.commandWriteDisabledReason : gate.listWriteDisabledReason
}

export function useSinglePlayerActions(
  onAction: (request: PlayerActionRequest) => Promise<void>,
  gate: ActionContext,
) {
  const [pending, setPending] = useState<SinglePlayerAction | null>(null)
  const [running, setRunning] = useState(false)
  const inFlight = useRef(false)
  const returnFocus = useRef<HTMLButtonElement | null>(null)

  async function run({ request, label, successText }: SinglePlayerAction) {
    if (inFlight.current || writeDisabledReason(request, gate)) return false
    const instanceId = useServerStore.getState().instanceId
    inFlight.current = true
    setRunning(true)
    try {
      await onAction(request)
      if (instanceId === useServerStore.getState().instanceId) toast.success(successText)
      return true
    } catch (error) {
      if (instanceId === useServerStore.getState().instanceId) notifyPlayerActionError(label, error)
      return false
    } finally {
      inFlight.current = false
      setRunning(false)
      setPending(null)
    }
  }

  function requestAction(action: SinglePlayerAction, trigger?: HTMLButtonElement | null) {
    if (pending || inFlight.current || writeDisabledReason(action.request, gate)) return
    if (!action.confirmation) {
      void run(action)
      return
    }
    returnFocus.current = trigger ?? null
    setPending(action)
  }

  const blocked = pending && writeDisabledReason(pending.request, gate)
  const server = gate.instanceName || useServerStore.getState().instanceId
  const confirmation = pending?.confirmation && (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !running) setPending(null)
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        returnFocus.current?.focus({ preventScroll: true })
        returnFocus.current = null
      }}
      title={`确认${pending.label}`}
      description={pending.confirmation.description}
      warning={pending.confirmation.warning}
      confirmText={pending.label}
      danger
      loading={running}
      confirmDisabled={Boolean(blocked)}
      onConfirm={() => void run(pending)}
    >
      {server && <p className="wrap-anywhere text-mcs-sm">服务器：{server}</p>}
      {blocked && (
        <p role="alert" className="text-mcs-xs text-mcs-error-fg">
          {blocked}
        </p>
      )}
    </ConfirmDialog>
  )
  return { requestAction, run, running, confirmation }
}

type OverviewActionsProps = {
  mode: 'overview' | 'actions'
  player: Player
  running: boolean
  requestAction: ReturnType<typeof useSinglePlayerActions>['requestAction']
  onSendMessage: (trigger: HTMLButtonElement) => void
  onOpenBanDialog: (player: Player) => void
  onManage: () => void
} & PlayerWriteGate

function disabledBy(reason?: string) {
  return { disabled: Boolean(reason), title: reason, 'aria-description': reason }
}

export function OverviewActions({
  mode,
  player,
  running,
  requestAction,
  onSendMessage,
  onOpenBanDialog,
  onManage,
  listWriteDisabledReason,
  commandWriteDisabledReason,
}: OverviewActionsProps) {
  const managing = mode === 'actions'
  const busy = running ? '已有玩家操作正在处理' : undefined
  const offline = !player.isOnline ? '该玩家当前离线' : undefined
  const command = disabledBy(busy || offline || commandWriteDisabledReason)
  const list = disabledBy(busy || listWriteDisabledReason)
  const kick = disabledBy(busy || offline || listWriteDisabledReason)
  const op = opAction(player)
  const whitelist = whitelistAction(player)
  const effect = (label: string, effectArgs: string) =>
    requestAction({
      label,
      request: { kind: 'command', command: `effect give ${player.name} minecraft:${effectArgs}` },
      successText: `已向 ${player.name} 发送${label}命令`,
    })

  return (
    <>
      <div role="group" aria-label="游戏操作" className="flex flex-col gap-2.5">
        {managing && <CardTitle>游戏操作</CardTitle>}
        <div className="grid grid-cols-2 gap-1.5 @lg:flex @lg:flex-wrap @lg:gap-2">
          <Button
            variant={player.isOnline && vitality(player).low ? 'default' : 'secondary'}
            {...command}
            onClick={() => effect('治疗', 'instant_health 1 255')}
          >
            <HeartPulse aria-hidden />
            治疗
          </Button>
          <Button
            variant="secondary"
            {...command}
            onClick={() => effect('喂饱', 'saturation 30 255')}
          >
            <Drumstick aria-hidden />
            喂饱
          </Button>
          <Button
            variant="secondary"
            {...command}
            onClick={(event) => onSendMessage(event.currentTarget)}
          >
            <MessageSquare aria-hidden />
            发消息
          </Button>
          {managing ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" {...command}>
                  <Gamepad2 aria-hidden />
                  游戏模式
                  <ChevronDown aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {Object.entries(GAME_MODE_LABELS).map(([value, label]) => (
                  <DropdownMenuItem
                    key={value}
                    disabled={command.disabled || player.gameMode === value}
                    onSelect={() =>
                      requestAction({
                        label: '切换游戏模式',
                        request: { kind: 'command', command: `gamemode ${value} ${player.name}` },
                        successText: `已向 ${player.name} 发送切换至${label}模式的命令`,
                      })
                    }
                  >
                    {label}
                    {player.gameMode === value && '（当前）'}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button
              variant="ghost"
              className="bg-mcs-bg-default @lg:ml-auto @lg:bg-transparent @lg:pr-1"
              onClick={onManage}
            >
              <Shield aria-hidden />
              权限与处置
            </Button>
          )}
        </div>
        {player.isOnline && commandWriteDisabledReason && (
          <p className="text-mcs-xs text-mcs-text-muted">
            游戏操作不可用：{commandWriteDisabledReason}
          </p>
        )}
        {managing && offline && (
          <p className="text-mcs-xs text-mcs-text-muted">玩家离线，无法执行游戏命令或踢出。</p>
        )}
        {managing && player.isOnline && player.isBurning && (
          <p className="text-mcs-xs text-mcs-error-fg">燃烧中，治疗不会解除燃烧。</p>
        )}
      </div>
      {managing && (
        <>
          <div
            role="group"
            aria-label="权限与白名单"
            className="space-y-2.5 border-t border-mcs-border-muted pt-4"
          >
            <CardTitle>权限与白名单</CardTitle>
            {listWriteDisabledReason && (
              <p className="text-mcs-xs text-mcs-text-muted">
                名单操作不可用：{listWriteDisabledReason}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                {...list}
                onClick={(event) => requestAction(op, event.currentTarget)}
              >
                {player.isOp ? <ShieldX aria-hidden /> : <ShieldCheck aria-hidden />}
                {op.label}
              </Button>
              <Button variant="secondary" {...list} onClick={() => requestAction(whitelist)}>
                {player.isWhitelisted ? <ShieldX aria-hidden /> : <ShieldCheck aria-hidden />}
                {whitelist.label}
              </Button>
            </div>
          </div>
          <div
            role="group"
            aria-label="管理处置"
            className="space-y-2.5 border-t border-mcs-border-muted pt-4"
          >
            <CardTitle>管理处置</CardTitle>
            <p className="text-mcs-xs text-mcs-text-muted">
              踢出会断开连接但允许重连；清空会永久删除背包物品；封禁期间玩家无法连接。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="destructive-outline"
                {...kick}
                onClick={(event) => requestAction(kickAction(player), event.currentTarget)}
              >
                <UserX aria-hidden />
                踢出
              </Button>
              <Button
                variant="destructive-outline"
                {...command}
                onClick={(event) =>
                  requestAction(
                    {
                      label: '清空背包',
                      request: { kind: 'command', command: `clear ${player.name}` },
                      successText: `已向 ${player.name} 发送清空背包命令`,
                      confirmation: {
                        description: `将删除 ${player.name} 背包中的全部物品，包括穿戴的装备。`,
                        warning: '物品会被永久删除，无法撤销。',
                      },
                    },
                    event.currentTarget,
                  )
                }
              >
                <PackageX aria-hidden />
                清空背包
              </Button>
              <Button
                variant="destructive-outline"
                {...list}
                onClick={() => onOpenBanDialog(player)}
              >
                <Ban aria-hidden />
                封禁…
              </Button>
            </div>
          </div>
        </>
      )}
    </>
  )
}
