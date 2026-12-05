/**
 * RuntimeStatusSection —— 运行环境（Node.js）检查
 *
 * 面板自更新只换代码，不动 Node 运行时；宿主机的 Node 补丁线一旦落后，
 * 用户既看不到也管不了。这里把「当前 / 官方最新」摆出来，能自动升级时给按钮。
 *
 * 只有软链指向本面板安装的 Node 才允许升级：指向别处时只提示原因，
 * 因为改它会破坏用户自己的系统环境。
 */
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert } from 'lucide-react'
import { apiRuntimeStatus, apiUpgradeRuntime } from '@/api/panel'
import { useConnectionStore } from '@/stores/connection'
import { Card } from '@/components/mcs/card'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { toast } from 'sonner'

export function RuntimeStatusSection({ blockedReason }: { blockedReason: string | null }) {
  const config = useConnectionStore()
  const [confirming, setConfirming] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [requested, setRequested] = useState(false)
  const queryKey = ['panel-runtime', config.baseUrl] as const

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiRuntimeStatus(config, signal),
    staleTime: 60 * 60_000,
    retry: false,
  })

  useEffect(() => {
    if (!requested) return
    const timer = window.setTimeout(() => {
      void refetch().finally(() => setRequested(false))
    }, 90_000)
    return () => window.clearTimeout(timer)
  }, [refetch, requested])

  const disabled = blockedReason !== null || submitting || requested || config.status !== 'ready'
  const startUpgrade = async () => {
    if (disabled) return
    setSubmitting(true)
    try {
      await apiUpgradeRuntime(config)
      setRequested(true)
      toast.info('已提交运行环境升级请求', {
        description: '升级完成前请勿重复操作。',
      })
    } catch (err) {
      toast.error('未能启动运行环境升级', {
        description: err instanceof Error ? err.message : '请检查面板连接后重试。',
      })
    } finally {
      setSubmitting(false)
      setConfirming(false)
    }
  }

  if (isLoading) {
    return (
      <Card className="flex items-center gap-3 px-4 py-3">
        <Loader2 className="size-4 animate-spin text-mcs-text-muted" aria-hidden />
        <span className="text-mcs-sm text-mcs-text-muted">正在检查运行环境…</span>
      </Card>
    )
  }

  // 查不到就如实说查不到：把「没查到」显示成「已最新」会让用户以为无需处理
  if (isError || !data) {
    return (
      <NoticeBanner variant="neutral" icon={ShieldAlert}>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span>没查到运行环境状态（不影响使用）</span>
          <button
            type="button"
            onClick={() => void refetch()}
            className="text-mcs-xs font-medium text-mcs-info-fg hover:underline"
          >
            重试
          </button>
        </div>
      </NoticeBanner>
    )
  }

  // 落后且有可升级路径：这才是需要用户动手的状态
  if (data.hasUpdate && data.managed) {
    return (
      <NoticeBanner variant="warning" form="card" icon={AlertTriangle}>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="min-w-0">
            <div className="font-semibold text-mcs-text-default">
              运行环境需要更新（{data.current} → {data.latest}）
            </div>
            <div className="text-mcs-xs text-mcs-text-muted">
              {blockedReason ?? `Node.js ${data.current} 有可用更新。`}
            </div>
          </div>
          <ConfirmDialog
            open={confirming}
            onOpenChange={(open) => {
              if (!submitting) setConfirming(open)
            }}
            trigger={
              <NoticeBannerAction size="sm" disabled={disabled}>
                {requested ? '已提交升级请求' : '升级并重启'}
              </NoticeBannerAction>
            }
            title="升级 Node.js 并重启面板？"
            description="升级会重启面板，管理连接会短暂中断。"
            confirmText="升级并重启面板"
            confirmDisabled={disabled}
            warning={blockedReason ?? undefined}
            loading={submitting}
            onConfirm={() => void startUpgrade()}
          />
        </div>
      </NoticeBanner>
    )
  }

  // 落后但不可自动升级：说明原因与出路，不给按钮
  if (data.hasUpdate && !data.managed) {
    return (
      <NoticeBanner variant="neutral" form="card" icon={ShieldAlert}>
        <div className="min-w-0">
          <div className="font-semibold text-mcs-text-default">
            运行环境需要更新（{data.current} → {data.latest}）
          </div>
          <div className="text-mcs-xs text-mcs-text-muted">
            {data.reason ?? '当前 Node 不是本面板安装的，无法自动升级。'}
          </div>
        </div>
      </NoticeBanner>
    )
  }

  // 已是最新，或查询失败但当前不低于已知版本
  return (
    <Card className="flex items-center gap-3 px-4 py-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-mcs-sm bg-mcs-success-bg-subtle">
        <CheckCircle2 className="size-4 text-mcs-success-fg" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-mcs-sm font-semibold text-mcs-text-default">运行环境正常</div>
        <div className="text-mcs-xs text-mcs-text-muted">
          {data.latest
            ? `Node.js ${data.current}（${data.latest} 线最新）`
            : `Node.js ${data.current}`}
        </div>
      </div>
    </Card>
  )
}
