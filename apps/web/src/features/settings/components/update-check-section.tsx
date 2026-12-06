import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { focusManager, skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  panelUpdateAcceptedSchema,
  panelUpdateReadinessSchema,
  panelUpdateStatusSchema,
  type PanelUpdateAccepted,
  type UpdateCheckResult,
} from '@mc-commander/schemas'
import { CheckCircle2, ExternalLink, Loader2, RefreshCw, RotateCcw, WifiOff } from 'lucide-react'
import { queryKeys } from '@/api/queries'
import { ApiError, apiGet } from '@/api/client'
import { ErrorCode } from '@/api/errors'
import { apiPanelUpdateReadiness, apiPanelUpdateStatus, applyPanelUpdate } from '@/api/panel'
import { useConnectionStore } from '@/stores/connection'
import { useNow } from '@/hooks/use-now'
import { panelAddress } from '@/lib/mc-connection'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/mcs/card'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { SEMANTIC_TONE_CLASSES } from '@/components/mcs/tone'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'

interface UpdateRun extends PanelUpdateAccepted {
  startedAt: number
}

const PANEL_UPDATE_POLL_INTERVAL_MS = 3_000
const STATUS_GRACE_MS = 60_000
const STATUS_DEADLINE_MS = 15 * 60_000
const RECEIPT_TTL_MS = 24 * 60 * 60_000

/** 切回标签时先核验本机；定时采样不反复把可用的按钮置灰。 */
function usePanelUpdateReadiness() {
  const config = useConnectionStore()
  const enabled = config.status === 'ready'
  const query = useQuery({
    queryKey: queryKeys.panelUpdateReadiness(config.baseUrl),
    queryFn: async ({ signal }) =>
      panelUpdateReadinessSchema.parse(await apiPanelUpdateReadiness(config, signal)),
    enabled,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchInterval: PANEL_UPDATE_POLL_INTERVAL_MS,
    networkMode: 'always',
    retry: false,
  })
  const { refetch } = query
  const [rechecking, setRechecking] = useState(false)
  const recheck = useCallback(async () => {
    setRechecking(true)
    try {
      return await refetch({ cancelRefetch: false })
    } finally {
      setRechecking(false)
    }
  }, [refetch])

  useEffect(() => {
    if (!enabled) return
    return focusManager.subscribe((focused) => {
      if (focused) void recheck()
    })
  }, [enabled, recheck])
  return { ...query, rechecking, recheck }
}

function useCheckUpdate(current: string | undefined, enabled: boolean) {
  const config = useConnectionStore()
  return useQuery({
    queryKey: queryKeys.checkUpdate(config.baseUrl, current),
    queryFn: ({ signal }) =>
      apiGet<UpdateCheckResult>(
        '/api/v1/check-update',
        config,
        AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      ),
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: false,
    // 若维护恰在两次查询之间开始，发布检查只回在途状态，不访问外部。
    refetchInterval: (query) =>
      query.state.data?.updateBlocked === 'in_progress' ? PANEL_UPDATE_POLL_INTERVAL_MS : false,
  })
}

function readReceipt(key: string): UpdateRun | null {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const receipt = JSON.parse(raw) as { startedAt?: unknown } | null
    const accepted = panelUpdateAcceptedSchema.safeParse(receipt)
    const startedAt = receipt?.startedAt
    if (!accepted.success || typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt)) {
      return null
    }
    const age = Date.now() - startedAt
    return age >= 0 && age < RECEIPT_TTL_MS ? { ...accepted.data, startedAt } : null
  } catch {
    return null
  }
}

function saveReceipt(key: string, run: UpdateRun | null) {
  try {
    if (run) sessionStorage.setItem(key, JSON.stringify(run))
    else sessionStorage.removeItem(key)
  } catch {
    // 禁用存储时，仍可在当前页面跟踪更新。
  }
}

type RenderRuntime = (blockedReason: string | null) => ReactNode

function availableUpdateTag(data?: UpdateCheckResult) {
  return data?.hasUpdate &&
    data.latest &&
    !data.updateBlocked &&
    !data.manualOnly &&
    !data.offline &&
    !data.mirrorOnly
    ? `v${data.latest}`
    : null
}

export function UpdateCheckSection({ renderRuntime }: { renderRuntime?: RenderRuntime }) {
  const baseUrl = useConnectionStore((state) => state.baseUrl)
  const address = panelAddress(baseUrl)
  return <UpdateCheck key={address} address={address} renderRuntime={renderRuntime} />
}

function UpdateCheck({
  address,
  renderRuntime,
}: {
  address: string
  renderRuntime?: RenderRuntime
}) {
  const storageKey = `mcs-panel-update:${address}`
  const config = useConnectionStore()
  const queryClient = useQueryClient()
  const [submitting, setSubmitting] = useState(false)
  const [confirmTag, setConfirmTag] = useState<string | null>(null)
  const [run, setRun] = useState(() => readReceipt(storageKey))
  const readiness = usePanelUpdateReadiness()
  const liveVersion = readiness.data?.current
  const checkingReadiness =
    config.status === 'ready' && (!readiness.isFetchedAfterMount || readiness.rechecking)
  const readinessKnown =
    config.status === 'ready' && readiness.isFetchedAfterMount && readiness.isSuccess
  const checkRelease = run === null && readinessKnown && readiness.data?.updateBlocked === null
  const release = useCheckUpdate(liveVersion, checkRelease)
  const data = release.data?.current === liveVersion ? release.data : undefined
  const updateBlock = readinessKnown
    ? (readiness.data.updateBlocked ?? (release.isSuccess ? data?.updateBlocked : undefined))
    : undefined
  const { isFetching, isError, refetch } = release
  const updateStatus = useQuery({
    queryKey: queryKeys.panelUpdateStatus(config.baseUrl, run?.operationId ?? 'none'),
    queryFn: run
      ? async ({ signal }) => {
          const result = panelUpdateStatusSchema.safeParse(
            await apiPanelUpdateStatus(config, run.operationId, signal),
          )
          if (
            !result.success ||
            result.data.operationId !== run.operationId ||
            (result.data.available && result.data.targetTag !== run.targetTag)
          ) {
            throw new Error('未取得本次操作的有效状态')
          }
          return result.data
        }
      : skipToken,
    enabled: run !== null && config.status === 'ready',
    staleTime: (query) =>
      query.state.data?.available && query.state.data.finishedAt !== null ? Infinity : 0,
    refetchInterval: (query) =>
      query.state.data?.available && query.state.data.finishedAt !== null
        ? false
        : PANEL_UPDATE_POLL_INTERVAL_MS,
    retry: false,
  })
  const status = updateStatus.data?.available ? updateStatus.data : null
  const pending = run !== null && (status === null || status.finishedAt === null)
  const now = useNow(pending ? 1_000 : 60_000)
  const elapsed = run ? Math.max(0, now - run.startedAt) : 0
  const finishedAt = status?.finishedAt

  useEffect(() => {
    if (finishedAt != null && address === panelAddress('')) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.panelHealth() })
    }
  }, [address, finishedAt, queryClient])

  const availableTag = readinessKnown && !updateBlock && !isError ? availableUpdateTag(data) : null
  const checkingUpdate = checkingReadiness || isFetching
  if (confirmTag !== null && availableTag === null && !submitting) setConfirmTag(null)

  const startUpdate = async () => {
    const tag = confirmTag
    if (!tag || tag !== availableTag || submitting || checkingUpdate) return
    setSubmitting(true)
    try {
      const fresh = await refetch({ throwOnError: true })
      if (availableUpdateTag(fresh.data) !== tag || fresh.data?.current !== liveVersion) {
        void readiness.recheck()
        throw new Error('已不能更新到该版本，请按当前检查结果操作。')
      }
      const accepted = panelUpdateAcceptedSchema.safeParse(await applyPanelUpdate(config, tag))
      if (!accepted.success || accepted.data.targetTag !== tag) {
        throw new Error('未收到与目标版本匹配的更新回执')
      }
      const receipt = { ...accepted.data, startedAt: Date.now() }
      saveReceipt(storageKey, receipt)
      setRun(receipt)
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === ErrorCode.PANEL_UPDATE_NOT_NEWER ||
          err.code === ErrorCode.PANEL_UPDATE_IN_PROGRESS)
      ) {
        void readiness.recheck()
        void refetch()
      }
      toast.error('未确认更新请求已受理', {
        description: err instanceof Error ? err.message : '请检查面板连接后重试。',
        duration: 8_000,
      })
    } finally {
      setSubmitting(false)
      setConfirmTag(null)
    }
  }

  const recheckVersion = async () => {
    const fresh = await readiness.recheck()
    if (
      checkRelease &&
      fresh.isSuccess &&
      fresh.data.updateBlocked === null &&
      fresh.data.current === liveVersion
    ) {
      void refetch({ cancelRefetch: false })
    }
  }

  const resetRun = async () => {
    await readiness.recheck()
    saveReceipt(storageKey, null)
    setRun(null)
  }
  const blockedReason =
    updateBlock === 'rollback_unverified'
      ? '回退结果尚未确认，恢复后才能升级运行环境。'
      : submitting || pending || updateBlock === 'in_progress'
        ? '请等面板更新确认结果后再升级运行环境。'
        : checkingReadiness
          ? '正在确认面板状态，确认后才能升级运行环境。'
          : !readinessKnown
            ? '尚未确认面板状态，请先重试状态检查。'
            : null

  function renderStatus() {
    // 回执只证明本次结果，不能替代本机当前的维护状态。
    if (status && finishedAt != null && readinessKnown && !checkingReadiness && !updateBlock) {
      const succeeded = status.state === 'succeeded'
      const rolledBack = status.state === 'rolled_back'
      return (
        <NoticeBanner
          variant={succeeded ? 'success' : rolledBack ? 'warning' : 'error'}
          form="card"
          role={status.state === 'failed' ? 'alert' : 'status'}
          icon={rolledBack ? RotateCcw : undefined}
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0">
              <div className="font-semibold">
                {succeeded
                  ? `已更新到 v${status.healthVersion}`
                  : rolledBack
                    ? `已回退到 v${status.rollbackHealthVersion}`
                    : '更新失败'}
              </div>
              <div className="text-mcs-xs text-mcs-text-muted">
                {succeeded
                  ? '目标版本已通过健康检查。'
                  : rolledBack
                    ? '旧版本已通过健康检查，可以继续使用。'
                    : (status.error ?? status.message ?? '请在服务器上查看更新服务日志。')}
              </div>
              {rolledBack && (
                <div className="text-mcs-xs text-mcs-text-muted">
                  未完成更新到 {status.targetTag}。{status.error ?? '可查看更新服务日志。'}
                </div>
              )}
            </div>
            <NoticeBannerAction
              size="sm"
              onClick={() => void resetRun()}
              disabled={readiness.rechecking}
            >
              重新检查版本
            </NoticeBannerAction>
          </div>
        </NoticeBanner>
      )
    }

    if (run && pending) {
      const waiting = !updateStatus.isSuccess || status === null || config.status !== 'ready'
      const unknown = waiting && elapsed >= STATUS_GRACE_MS
      if (unknown) {
        return (
          <NoticeBanner variant="warning" form="card" icon={WifiOff}>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div className="min-w-0">
                <div className="font-semibold">尚未确认更新结果</div>
                <div className="text-mcs-xs text-mcs-text-muted">
                  页面会继续查询。若长时间没有结果，请查看 mc-commander-update.service 日志。
                  {elapsed >= STATUS_DEADLINE_MS && '停止追踪不会取消更新。'}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {elapsed >= STATUS_DEADLINE_MS && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void resetRun()}
                    disabled={readiness.rechecking}
                  >
                    停止追踪
                  </Button>
                )}
                <NoticeBannerAction size="sm" onClick={() => void updateStatus.refetch()}>
                  重新查询
                </NoticeBannerAction>
              </div>
            </div>
          </NoticeBanner>
        )
      }
      return (
        <div className="flex flex-col gap-1.5">
          <NoticeBanner variant="neutral" form="card" icon={Loader2} iconClassName="animate-spin">
            <div className="font-semibold">
              {waiting ? `已提交更新请求：${run.targetTag}` : `正在更新到 ${run.targetTag}…`}
            </div>
            <div className="text-mcs-xs text-mcs-text-muted">
              {waiting
                ? run.startConfirmed
                  ? '等待面板返回本次更新状态。'
                  : '请求已记录，尚未确认更新服务接收。'
                : (status?.message ?? '更新期间面板可能短暂断开。')}
            </div>
            {elapsed >= STATUS_DEADLINE_MS && (
              <div className="text-mcs-xs text-mcs-text-muted">
                更新仍在进行。若长时间停在同一阶段，请查看更新服务日志。
              </div>
            )}
          </NoticeBanner>
          <p className="px-3 text-mcs-xs text-mcs-text-muted">
            已等待 {Math.floor(elapsed / 1_000)} 秒
          </p>
        </div>
      )
    }

    if (updateBlock === 'in_progress') {
      return (
        <NoticeBanner variant="neutral" form="card" icon={Loader2} iconClassName="animate-spin">
          <div className="font-semibold">面板更新进行中</div>
          <div className="text-mcs-xs text-mcs-text-muted">
            页面会自动刷新维护状态，无需再次发起更新。
          </div>
        </NoticeBanner>
      )
    }

    if (updateBlock === 'rollback_unverified') {
      return (
        <NoticeBanner variant="warning" form="card" icon={RotateCcw}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0">
              <div className="font-semibold">回退结果未确认</div>
              <div className="text-mcs-xs text-mcs-text-muted">
                请在服务器上查看 mc-commander-update.service 日志，恢复后再检查版本。
              </div>
            </div>
            <NoticeBannerAction
              size="sm"
              onClick={() => void recheckVersion()}
              disabled={checkingUpdate}
            >
              {run ? '重新检查状态' : '重新检查版本'}
            </NoticeBannerAction>
          </div>
        </NoticeBanner>
      )
    }

    if ((checkingReadiness && !readinessKnown) || (checkingUpdate && !data?.hasUpdate)) {
      return (
        <NoticeBanner variant="neutral" icon={Loader2} iconClassName="animate-spin">
          正在检查更新…
        </NoticeBanner>
      )
    }

    if (!readinessKnown || isError || !data || data.offline || data.mirrorOnly || !data.latest) {
      return (
        <NoticeBanner variant="neutral" form="card" icon={WifiOff}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0">
              <div className="font-semibold">
                {readinessKnown ? '没查到最新版本' : '尚未确认面板状态'}
              </div>
              <div className="text-mcs-xs text-mcs-text-muted">
                {!readinessKnown
                  ? '未能确认面板状态，请检查连接后重试。'
                  : isError || !data
                    ? '未收到面板的版本检查结果，请检查面板连接后重试。'
                    : data.mirrorOnly && data.latest
                      ? `镜像可见 v${data.latest}，但无法连接 GitHub 确认最新版。`
                      : '无法连接更新源，不影响面板使用。'}
              </div>
            </div>
            <NoticeBannerAction size="sm" onClick={() => void recheckVersion()}>
              重试
            </NoticeBannerAction>
          </div>
        </NoticeBanner>
      )
    }

    if (!data.hasUpdate) {
      return (
        <Card className="flex items-center gap-3 px-4 py-3">
          <span
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-mcs-sm',
              SEMANTIC_TONE_CLASSES.success.bg,
              SEMANTIC_TONE_CLASSES.success.text,
            )}
          >
            <CheckCircle2 className="size-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-mcs-sm font-semibold text-mcs-text-default">
              {data.latest === data.current ? '已是最新版本' : '没有可用更新'}
            </div>
            <div className="text-mcs-xs text-mcs-text-muted">当前 v{data.current}</div>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => void recheckVersion()}
            aria-label="重新检查"
          >
            <RefreshCw aria-hidden />
          </Button>
        </Card>
      )
    }

    return (
      <NoticeBanner variant="warning" form="card" icon={RefreshCw}>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="min-w-0">
            <div className="font-semibold">发现新版本 v{data.latest}</div>
            <div className="text-mcs-xs text-mcs-text-muted">
              当前 v{data.current}
              {data.manualOnly ? ' · 自定义发布源仅支持手动更新' : ''}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {data.url && (
              <a
                href={data.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-mcs-xs font-medium text-mcs-warning-fg hover:underline"
              >
                查看发布页 <ExternalLink className="size-3" aria-hidden />
              </a>
            )}
            {availableTag && (
              <ConfirmDialog
                open={confirmTag !== null}
                onOpenChange={(open) => {
                  if (!submitting) setConfirmTag(open ? availableTag : null)
                }}
                trigger={
                  <Button size="sm" disabled={checkingUpdate}>
                    立即更新
                  </Button>
                }
                title={`更新面板到 ${confirmTag ?? availableTag}？`}
                description="更新会重启面板，管理连接会短暂中断。不会主动停止 Minecraft 实例。"
                confirmText="更新并重启面板"
                confirmDisabled={checkingUpdate || confirmTag !== availableTag}
                warning={
                  confirmTag !== availableTag ? '可用版本已变化，请取消后重新确认。' : undefined
                }
                loading={submitting}
                onConfirm={() => void startUpdate()}
              />
            )}
          </div>
        </div>
      </NoticeBanner>
    )
  }

  return (
    <>
      {renderStatus()}
      {renderRuntime?.(blockedReason)}
    </>
  )
}
