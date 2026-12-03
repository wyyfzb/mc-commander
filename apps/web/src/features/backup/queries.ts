/**
 * 设置页备份域 TanStack Query hooks
 * - useBackups：备份列表 30s 轮询
 * - 事件驱动刷新：WS 的备份/恢复事件在 use-server-socket 内直接失效列表，无需等 30s
 * - useCreateBackup / useRestoreBackup / useDeleteBackup：mutation，成功后失效列表
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/api/queries'
import { apiGetWorldRollback, apiRollbackWorld } from '@/api/world'
import {
  apiCancelBackupOperation,
  apiCreateBackup,
  apiAttachArchive,
  apiDeleteBackup,
  apiGetArchivedSnapshots,
  apiGetBackups,
  apiRestoreBackup,
} from '@/api/backups'
import { useConnectionStore } from '@/stores/connection'

/** 备份列表（30s 轮询；服务器切换自动切换 query key） */
export function useBackups(instanceId: string | null) {
  const config = useConnectionStore()
  return useQuery({
    queryKey: queryKeys.backups(instanceId ?? ''),
    queryFn: () => apiGetBackups(config, instanceId ?? ''),
    enabled: config.status === 'ready' && Boolean(instanceId),
    refetchInterval: 30_000,
  })
}

/** 创建备份（POST；服务端 status=creating 异步完成）；成功后立即刷新（201 列表可见 creating 行） */
export function useCreateBackup(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async () => {
      if (!instanceId) throw new Error('未选择服务器')
      return apiCreateBackup(config, instanceId)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups(instanceId ?? '') })
    },
  })
}

/** 恢复备份（POST restore；202 异步 + WS 事件）；成功后立即刷新 */
export function useRestoreBackup(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()

  return useMutation({
    // confirmName 由调用点按契约层的 restoreConfirmTarget 派生（服务器名 → 备份名 → 备份 id）
    mutationFn: async (args: { backupId: number; confirmName: string }) => {
      return apiRestoreBackup(config, args.backupId, args.confirmName)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups(instanceId ?? '') })
    },
  })
}

/** 删除备份（DELETE；creating/restoring 中服务端拒绝）；成功后立即刷新 */
export function useDeleteBackup(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (backupId: number) => {
      return apiDeleteBackup(config, backupId)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups(instanceId ?? '') })
    },
  })
}

/**
 * 取消该服务器进行中的备份/恢复。取消是尽力而为：命中后实际终态经
 * backup/restoreCancelled 事件推送（事件刷新会失效列表）；无进行中操作
 * （40904）多为「刚完成」的竞态，同样失效列表让 UI 看到终态即可
 */
export function useCancelBackupOperation(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async () => {
      if (!instanceId) throw new Error('未选择服务器')
      return apiCancelBackupOperation(config, instanceId)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups(instanceId ?? '') })
    },
  })
}

/**
 * 归档快照清点：磁盘上有、备份表里没有索引的服务器级快照目录。
 * 全局面（与所选服务器无关），故 query key 不带服务器 id；60s 轮询足够——
 * 归档只在「卸载服务器 / 手工挪回目录」时出现，且挂载动作后本 hook 会被失效。
 */
export function useArchivedSnapshots(enabled: boolean) {
  const config = useConnectionStore()
  return useQuery({
    queryKey: queryKeys.archivedSnapshots(),
    queryFn: () => apiGetArchivedSnapshots(config),
    enabled: config.status === 'ready' && enabled,
    refetchInterval: 60_000,
  })
}

/** 挂载归档快照到当前服务器；成功后失效该服务器的备份列表与归档清点（挂过的不再出现） */
export function useAttachArchive(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (archiveId: string) => {
      if (!instanceId) throw new Error('未选择服务器')
      return apiAttachArchive(config, instanceId, archiveId)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups(instanceId ?? '') })
      void queryClient.invalidateQueries({ queryKey: queryKeys.archivedSnapshots() })
    },
  })
}

/** 上一代存档回退可用性（不轮询：文件 stat 只在进页面/回退后需要） */
export function useWorldRollback(instanceId: string | null) {
  const config = useConnectionStore()
  return useQuery({
    queryKey: queryKeys.worldRollback(instanceId ?? ''),
    queryFn: () => apiGetWorldRollback(config, instanceId ?? ''),
    enabled: config.status === 'ready' && Boolean(instanceId),
    staleTime: 10_000,
  })
}

/** 用 level.dat_old 覆盖 level.dat；成功后刷新回退状态与世界信息（种子/难度等已变） */
export function useRollbackWorld(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      if (!instanceId) throw new Error('未选择服务器')
      return apiRollbackWorld(config, instanceId)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.worldRollback(instanceId ?? '') })
      void queryClient.invalidateQueries({ queryKey: queryKeys.world(instanceId ?? '') })
    },
  })
}
