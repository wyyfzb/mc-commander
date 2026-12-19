import { useState, type ReactElement } from 'react'
import { Loader2 } from 'lucide-react'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useConnectionStore } from '@/stores/connection'
import {
  apiExportPanel,
  apiPanelData,
  apiRemovalPreview,
  apiRequestRemoval,
  apiStopPanel,
  type PanelDataItem,
  type RemovalRequest,
} from '@/api/panel'
import { DangerZonePanel, RemovalProgress } from './danger-zone-panel'
import { MigrateDataSection } from './migrate-data-section'

// 清点总是逐目录返回记录；即使目录没有文件，也应有路径和零计数。
function completeInventory(items: PanelDataItem[] | undefined) {
  const keys: PanelDataItem['key'][] = ['servers', 'data', 'backups']
  return (
    Array.isArray(items) &&
    items.length === keys.length &&
    keys.every((key) =>
      items.some(
        (item) =>
          item?.key === key &&
          typeof item.path === 'string' &&
          item.path.trim() !== '' &&
          typeof item.label === 'string' &&
          item.label.trim() !== '' &&
          Number.isSafeInteger(item.entries) &&
          item.entries >= 0 &&
          Number.isSafeInteger(item.bytes) &&
          item.bytes >= 0 &&
          typeof item.freeBytes === 'number' &&
          Number.isFinite(item.freeBytes) &&
          item.freeBytes >= -1 &&
          typeof item.mountPoint === 'string',
      ),
    )
  )
}

function itemsCanExport(items: PanelDataItem[]) {
  return items.some((item) => item.key !== 'data' && item.entries > 0)
}

export type PanelCheck<T> = { data: T; notice: null } | { data?: undefined; notice: ReactElement }

// 重新清点时 Query 仍会提供缓存，只有本轮核实过的结果才能用于提交。
function checkPanelData<T>(
  query: UseQueryResult<T>,
  valid: (data: T) => boolean,
  name: string,
  next: string,
  retry: () => void,
): PanelCheck<T> {
  if (query.isPaused) {
    return {
      notice: <NoticeBanner variant="warning">{name}已暂停，请恢复网络连接后再核对。</NoticeBanner>,
    }
  }
  if (query.isPending || query.isFetching) {
    return {
      notice: (
        <NoticeBanner variant="neutral" icon={Loader2} iconClassName="animate-spin">
          正在读取{name}，请稍候…
        </NoticeBanner>
      ),
    }
  }
  if (query.isSuccess && valid(query.data)) return { data: query.data, notice: null }
  return {
    notice: (
      <NoticeBanner variant="error" role="alert" form="card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>
            {name}
            {query.isError ? '读取失败' : '不完整或已变化'}。{next}
          </p>
          <NoticeBannerAction size="sm" onClick={retry}>
            重试{name}
          </NoticeBannerAction>
        </div>
      </NoticeBanner>
    ),
  }
}

export function DataPanel() {
  const config = useConnectionStore()
  const [stopping, setStopping] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [removeError, setRemoveError] = useState('')
  const [removalStarted, setRemovalStarted] = useState(false)
  // 重新发起时要沿用上一次勾选的「保留存档」：重置成默认值会让用户以为存档没了
  const [startedKeepData, setStartedKeepData] = useState(false)

  const dataQuery = useQuery({
    queryKey: ['panel-data', config.baseUrl],
    queryFn: () => apiPanelData(config),
    staleTime: 0,
    retry: false,
  })

  const previewQuery = useQuery({
    queryKey: ['panel-removal-preview', config.baseUrl],
    queryFn: () => apiRemovalPreview(config),
    staleTime: 0,
    retry: false,
  })

  function refreshChecks() {
    void dataQuery.refetch()
    void previewQuery.refetch()
  }
  const inventory = checkPanelData(
    dataQuery,
    (data) => completeInventory(data?.items),
    '数据清单',
    '暂不能迁移、导出或删除。请检查面板连接后重试。',
    refreshChecks,
  )
  const preview = checkPanelData(
    previewQuery,
    (data) =>
      typeof data?.totpEnabled === 'boolean' &&
      typeof data.installDir === 'string' &&
      data.installDir.trim() !== '' &&
      completeInventory(data.items) &&
      data.items.every((item) =>
        inventory.data?.items.some(
          (source) =>
            source.key === item.key &&
            source.label === item.label &&
            source.path === item.path &&
            source.entries === item.entries &&
            source.bytes === item.bytes,
        ),
      ),
    '删除预览',
    '暂不能删除。请重新核对数据目录和验证要求。',
    refreshChecks,
  )

  const stopMutation = useMutation({
    mutationFn: () => apiStopPanel(config),
    onMutate: () => setStopping(true),
    onSuccess: () => toast.success('面板正在停止，数据全部保留', { duration: 4000 }),
    onError: (e: Error) => {
      setStopping(false)
      toast.error(e.message || '停用失败')
    },
  })

  const removeMutation = useMutation({
    mutationFn: (payload: RemovalRequest) => apiRequestRemoval(config, payload),
    onMutate: (payload) => {
      setRemoveError('')
      setStartedKeepData(payload.keepData === true)
    },
    onSuccess: () => {
      setRemovalStarted(true)
      toast.success('已开始清理，本页面稍后会断开', { duration: 8000 })
    },
    onError: (e: Error) => setRemoveError(e.message || '删除失败'),
  })

  // 认证走 Authorization 头，<a download> 带不上它（必然 401），故取回 blob 再存盘
  const handleExport = async () => {
    if (!inventory.data || !itemsCanExport(inventory.data.items)) return
    setExporting(true)
    try {
      const { blob, fileName } = await apiExportPanel(config)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = fileName ?? 'mc-commander-backup.tar.gz'
      document.body.appendChild(a)
      a.click()
      a.remove()
      // 立即 revoke 会在浏览器真正读取该 URL 之前把它吊销，下载静默失败
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      toast.success('已发起下载，请在浏览器中确认文件已保存')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导出失败')
    } finally {
      setExporting(false)
    }
  }

  if (removalStarted) {
    return (
      <RemovalProgress
        baseUrl={config.baseUrl}
        keepData={startedKeepData}
        onRetry={() => {
          // 回到确认表单：密码与「彻底删除」要重填一次，删除是不可逆动作，不给一键重试
          refreshChecks()
          setRemovalStarted(false)
          setRemoveError('')
        }}
      />
    )
  }

  return (
    <div key={config.baseUrl} className="flex flex-col gap-4">
      <MigrateDataSection inventory={inventory} />
      <DangerZonePanel
        inventory={inventory}
        preview={preview}
        exporting={exporting}
        stopping={stopping || stopMutation.isPending}
        onExport={handleExport}
        onStop={() => stopMutation.mutate()}
        initialKeepData={startedKeepData}
        removing={removeMutation.isPending}
        removeError={removeError}
        onRemove={(payload) => {
          if (
            !inventory.data ||
            !completeInventory(inventory.data.items) ||
            !preview.data ||
            !completeInventory(preview.data.items)
          ) {
            return
          }
          removeMutation.mutate(payload)
        }}
      />
    </div>
  )
}
