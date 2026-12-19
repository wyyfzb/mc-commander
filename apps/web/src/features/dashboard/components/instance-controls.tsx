import { useRef, useState } from 'react'
import { instanceLabel } from '@/lib/instance-label'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ChevronDown, Loader2, Play, RefreshCw, Save, Square } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ApiError } from '@/api/client'
import { apiRestartInstance, apiSaveInstance, INSTANCE_RESTART_SPAWNED } from '@/api/instances'
import { ErrorCode, getFriendlyErrorText } from '@/api/errors'
import { queryKeys } from '@/api/queries'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { useTerminalStore } from '@/stores/terminal'
import { useStartInstanceWithEula } from '@/hooks/use-start-instance-with-eula'
import { useStopInstance } from '@/hooks/use-instance-stop'

export function InstanceControls({
  compact = false,
  stale = false,
}: {
  compact?: boolean
  stale?: boolean
}) {
  const queryClient = useQueryClient()
  const config = useConnectionStore()
  const instanceId = useServerStore((s) => s.instanceId)
  const status = useServerStore((s) => (s.status?.id === instanceId ? s.status : null))
  const currentPhase = useServerStore((s) => (instanceId ? s.phase[instanceId] : undefined))
  const resetTerminal = useTerminalStore((s) => s.resetForRestart)
  const [confirmation, setConfirmation] = useState<{
    instanceId: string
    action: '停止' | '重启'
  } | null>(null)

  const { startInstance, startPending, pendingStartId, eulaDialog } = useStartInstanceWithEula()
  const stopMutation = useStopInstance()

  const refreshLifecycle = (id: string) => {
    if (useServerStore.getState().instanceId === id) resetTerminal()
    void queryClient.invalidateQueries({ queryKey: queryKeys.instance(id), exact: true })
    void queryClient.invalidateQueries({ queryKey: queryKeys.instances(), exact: true })
  }

  const mutation = useMutation({
    mutationFn: async ({ id, action }: { id: string; action: 'restart' | 'save' }) => {
      if (action === 'save') {
        await apiSaveInstance(config, id)
      } else {
        await apiRestartInstance(config, id)
      }
    },
    onSuccess: (_data, { id, action }) => {
      if (action === 'restart') {
        toast.success(INSTANCE_RESTART_SPAWNED)
        refreshLifecycle(id)
      } else {
        toast.success('存档已写入磁盘')
      }
    },
    onError: (err, { action }) => {
      if (
        action === 'save' &&
        err instanceof ApiError &&
        err.code === ErrorCode.BACKUP_IN_PROGRESS
      ) {
        toast.error('备份期间无法手动存档，请等备份结束后重试')
        return
      }
      toast.error(
        `${action === 'save' ? '未确认存档完成' : '重启失败'}：${getFriendlyErrorText(err)}`,
      )
    },
  })

  const isRunning = status?.isRunning === true
  const isStarting = status?.startupState === 'starting'
  const startBusy = (startPending && pendingStartId === instanceId) || currentPhase === 'starting'
  const stopBusy =
    (stopMutation.isPending && stopMutation.variables === instanceId) || currentPhase === 'stopping'
  const pendingAction =
    mutation.isPending && mutation.variables.id === instanceId ? mutation.variables.action : null
  const lifecycleBusy = stopBusy || pendingAction === 'restart'
  const canRestart = isRunning && !lifecycleBusy && !pendingAction
  const canSave = canRestart && !isStarting && !startBusy
  const confirmAction = confirmation?.instanceId === instanceId ? confirmation?.action : undefined

  const opener = useRef<HTMLButtonElement | null>(null)
  const target = status ? instanceLabel(status) : instanceId
  const playerNames =
    status?.players.flatMap((player) =>
      player && typeof player === 'object' && 'name' in player && typeof player.name === 'string'
        ? [player.name]
        : [],
    ) ?? []
  const online =
    status?.startupState === 'ready' && status.playerCount > 0
      ? `${status.playerCount} 名玩家当前在线${playerNames.length ? `（${playerNames.slice(0, 3).join('、')}${playerNames.length > 3 ? '…' : ''}）` : ''}。`
      : ''

  const buttons = [
    {
      action: '启动' as const,
      icon: Play,
      disabled: !status || isRunning || isStarting || startBusy || lifecycleBusy,
      confirm: null,
    },
    {
      action: '停止' as const,
      icon: Square,
      disabled: (!isRunning && !isStarting) || lifecycleBusy,
      confirm: {
        title: '关闭服务器',
        description: `${target} · ${online}${isStarting ? '如果服务器没有响应，面板将强制结束进程。' : '停止后，在线玩家将断开连接。'}`,
      },
    },
    {
      action: '重启' as const,
      icon: RefreshCw,
      disabled: !canRestart,
      confirm: {
        title: '重启服务器',
        description: `${target} · ${online}重启期间玩家将断开连接。`,
      },
    },
    {
      action: '保存' as const,
      icon: Save,
      disabled: !canSave,
      confirm: null,
    },
  ]
  const manageRef = useRef<HTMLButtonElement>(null)
  const confirmButton = buttons.find((b) => b.action === confirmAction)

  const doStart = (id: string) => {
    startInstance(id, {
      onStarted: () => {
        toast.success('启动指令已发送')
        refreshLifecycle(id)
      },
    })
  }

  const doConfirm = () => {
    setConfirmation(null)
    if (stale || !instanceId || !confirmButton || confirmButton.disabled) return
    if (confirmAction === '停止') {
      stopMutation.mutate(instanceId)
    } else if (confirmAction === '重启') {
      mutation.mutate({ id: instanceId, action: 'restart' })
    }
  }

  function act(action: (typeof buttons)[number]['action'], trigger: HTMLButtonElement | null) {
    if (!instanceId || stale) return
    opener.current = trigger
    if (action === '启动') doStart(instanceId)
    else if (action === '保存') mutation.mutate({ id: instanceId, action: 'save' })
    else setConfirmation({ instanceId, action })
  }
  const actions = buttons.filter((b) => b.action !== '启动').reverse()
  return (
    <>
      <div
        role="group"
        aria-label="服务器控制"
        className="flex flex-wrap items-center justify-end gap-2"
      >
        {compact && (isRunning || isStarting || stopBusy) ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={manageRef}
                variant="secondary"
                aria-label="管理服务器"
                disabled={stale || lifecycleBusy || !!pendingAction}
              >
                {lifecycleBusy || pendingAction ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : null}
                {stopBusy
                  ? '停止中'
                  : pendingAction === 'save'
                    ? '存档中'
                    : pendingAction === 'restart'
                      ? '重启中'
                      : '管理'}{' '}
                <ChevronDown aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" collisionPadding={12} className="w-52">
              <DropdownMenuLabel className="wrap-anywhere">{target}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {actions.map((b) => (
                <DropdownMenuItem
                  key={b.action}
                  className="min-h-10"
                  variant={b.action === '停止' ? 'destructive' : 'default'}
                  disabled={b.disabled}
                  onSelect={() => act(b.action, manageRef.current)}
                >
                  <b.icon aria-hidden />
                  {b.action === '保存' ? '保存世界' : b.action + '服务器'}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          buttons
            .filter((b) =>
              b.action === '启动' ? !isRunning || isStarting : isRunning || isStarting || stopBusy,
            )
            .map((b) => (
              <Tooltip key={b.action}>
                <TooltipTrigger asChild>
                  <Button
                    variant={
                      b.action === '停止'
                        ? 'destructive-outline'
                        : b.action === '启动'
                          ? 'default'
                          : 'secondary'
                    }
                    size="sm"
                    className="px-2 @lg:px-3"
                    disabled={stale || b.disabled}
                    aria-label={b.action}
                    onClick={(event) => act(b.action, event.currentTarget)}
                  >
                    {(b.action === '启动' && (startBusy || isStarting)) ||
                    (b.action === '停止' && stopBusy) ||
                    (b.action === '重启' && pendingAction === 'restart') ||
                    (b.action === '保存' && pendingAction === 'save') ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden />
                    ) : (
                      <b.icon className="size-3.5" aria-hidden />
                    )}
                    {b.action}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{b.action}</TooltipContent>
              </Tooltip>
            ))
        )}
      </div>

      <ConfirmDialog
        open={!!confirmButton}
        onOpenChange={(open) => !open && setConfirmation(null)}
        title={confirmButton?.confirm?.title ?? ''}
        description={confirmButton?.confirm?.description ?? ''}
        confirmText={confirmAction ?? '确定'}
        danger={confirmAction === '停止'}
        confirmDisabled={stale || confirmButton?.disabled}
        onConfirm={doConfirm}
        onCloseAutoFocus={(event) => {
          if (opener.current?.isConnected && !opener.current.disabled) {
            event.preventDefault()
            opener.current.focus()
          }
        }}
      />

      {/* EULA 首启特例（共享 hook：同意写入 eula.txt 后自动续启） */}
      {eulaDialog}
    </>
  )
}
