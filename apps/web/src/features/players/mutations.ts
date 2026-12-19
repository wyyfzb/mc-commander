/**
 * 玩家操作 mutations
 * 统一模式：操作 → invalidate 玩家列表+封禁记录 → 调用方 toast（getFriendlyErrorMessage）
 */
import { useCallback } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/api/queries'
import { ApiError } from '@/api/client'
import {
  ErrorCode,
  getFriendlyErrorMessage,
  getFriendlyErrorText,
  isCommandUnconfirmed,
} from '@/api/errors'
import { toast } from 'sonner'
import { useConnectionStore } from '@/stores/connection'
import {
  apiAddWhitelist,
  apiBanPlayer,
  apiDeopPlayer,
  apiKickPlayer,
  apiOpPlayer,
  apiPardonBan,
  apiPardonPlayer,
  apiRemoveWhitelist,
  apiSendCommand,
} from '@/api/players'
import type { BanRequestBody } from '@/api/types'

export type PlayerActionKind =
  | 'op'
  | 'deop'
  | 'kick'
  | 'ban'
  | 'pardon'
  | 'pardonTarget'
  | 'whitelistAdd'
  | 'whitelistRemove'
  | 'command'

export interface PlayerActionRequest {
  kind: PlayerActionKind
  /** 目标玩家名（pardonTarget 时为封禁目标） */
  playerName?: string
  /** kick 理由 */
  reason?: string
  /** 封禁请求体 */
  banBody?: BanRequestBody
  /** pardonTarget 的目标类型 */
  targetType?: 'player' | 'ip'
  /** 通用命令文本（kind='command'） */
  command?: string
}

export { isCommandUnconfirmed as isPlayerActionUnconfirmed }

/** 仅供直接执行的入口使用；批量操作由汇总回执负责。 */
export function notifyPlayerActionError(label: string, error: unknown, note?: string) {
  const suffix = note ? `；${note}` : ''
  if (isCommandUnconfirmed(error)) {
    toast.warning(
      `${label}结果未确认：${getFriendlyErrorMessage(ErrorCode.COMMAND_UNCONFIRMED)}${suffix}`,
    )
  } else {
    toast.error(`${label}失败：${getFriendlyErrorText(error)}${suffix}`)
  }
}

/** 按钮使用动词，批量汇总使用动作名。 */
export const OP_LABELS = {
  /** 按钮/菜单项：未授予 OP 时显示 */
  grant: '设为 OP',
  /** 按钮/菜单项：已授予 OP 时显示 */
  revoke: '取消 OP',
  /** 批量汇总里的动作名（formatBatchSummary 会前置「批量」） */
  batchGrant: '设置 OP',
  batchRevoke: '取消 OP',
  /** 操作成功回执 */
  granted: '已设置 OP',
  revoked: '已取消 OP',
} as const

interface PlayerActionVariables {
  instanceId: string
  config: ReturnType<typeof useConnectionStore.getState>
  req: PlayerActionRequest
}

/** 观察器会在重渲染时更新选项；请求和回执必须共用提交时的实例。 */
export function usePlayerAction(instanceId: string) {
  const queryClient = useQueryClient()

  const { mutateAsync } = useMutation({
    mutationFn: async ({ instanceId, config, req }: PlayerActionVariables) => {
      switch (req.kind) {
        case 'op':
          return apiOpPlayer(config, instanceId, req.playerName!)
        case 'deop':
          return apiDeopPlayer(config, instanceId, req.playerName!)
        case 'kick':
          return apiKickPlayer(config, instanceId, req.playerName!, req.reason)
        case 'ban':
          return apiBanPlayer(config, instanceId, req.playerName!, req.banBody ?? {})
        case 'pardon':
          return apiPardonPlayer(config, instanceId, req.playerName!)
        case 'pardonTarget':
          return apiPardonBan(config, instanceId, req.playerName!, req.targetType ?? 'player')
        case 'whitelistAdd':
          return apiAddWhitelist(config, instanceId, req.playerName!)
        case 'whitelistRemove':
          return apiRemoveWhitelist(config, instanceId, req.playerName!)
        case 'command': {
          const response = await apiSendCommand(config, instanceId, req.command!, undefined, {
            requireResponse: true,
          })
          if (response === null) {
            const code = ErrorCode.COMMAND_UNCONFIRMED
            throw new ApiError(code, 503, getFriendlyErrorMessage(code), null)
          }
          return response
        }
      }
    },
    onSettled: (_, error, { instanceId }) => {
      // 回执缺失也可能已执行；名单前缀同时覆盖详情和封禁记录。
      if (!error || isCommandUnconfirmed(error)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.players(instanceId) })
      }
    },
  })

  return useCallback(
    async (req: PlayerActionRequest) => {
      await mutateAsync({ instanceId, config: useConnectionStore.getState(), req })
    },
    [instanceId, mutateAsync],
  )
}
