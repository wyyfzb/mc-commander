/**
 * UpdateCheckSection —— 面板版本检查 + 自更新进度（关于页）
 *
 * 检查：npm/GitHub releases，1h staleTime，不轮询。
 * 更新：由 root 单元在面板进程之外执行（停面板 → 换代码 → 重装依赖 → 起 → 验版本）。
 * 故提交成功后不能只把按钮改成「正在更新…」就停住——面板此刻会断开，页面必须以
 * 可见状态一直等到它回来：
 * - 等待期轮询 `/health`，显示已等待时长；面板回来且版本变了 → 自动重新加载新界面
 *   （刷新是加载新界面必需的一步，不留给用户点按钮）
 * - 面板停过又回到原版本 → 更新失败/自动回退，给重新检查入口
 * - 长时间连不上 → 如实说明还没回来，不把「等」伪装成「成功」
 *
 * 判据用本页构建版本（__APP_VERSION__）而不是「目标版本」：页面加载的是旧 bundle，
 * 面板只要换成了任何别的版本，这个页面就需要刷新才能对上。
 */
import { useEffect, useState } from 'react'
import { CheckCircle2, ExternalLink, Loader2, RefreshCw, RotateCcw, WifiOff } from 'lucide-react'
import { useCheckUpdate, usePanelHealth } from '@/api/queries'
import { applyPanelUpdate } from '@/api/panel'
import { useConnectionStore } from '@/stores/connection'
import { useNow } from '@/hooks/use-now'
import { scheduleAutoReload } from '@/lib/panel-update-reload'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/mcs/card'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { toast } from 'sonner'

/** 等待面板重启时的健康检查间隔 */
const PROGRESS_POLL_MS = 3_000
/**
 * 提交后这么久还没看到面板停过一次，说明更新可能没有真正开始（例如单元被拒）。
 * 仍继续等，只在进度里补一句「还没检测到重启」，不据此判定失败。
 */
const NOT_RESTARTED_AFTER_MS = 60_000
/**
 * 面板停过又一直不回来：安装依赖可能需要几分钟，超过这个时长才提示去服务器确认。
 * 不自动判定失败——面板没回来时前端拿不到任何终态，断言失败是撒谎。
 */
const NOT_BACK_AFTER_MS = 10 * 60_000

interface UpdateRun {
  /** 目标版本（不带 v） */
  target: string
  startedAt: number
  /** 提交时的累计探测失败次数：两次新失败才算「面板停过」，单次网络抖动不判回退 */
  failuresAtStart: number
}

export function UpdateCheckSection() {
  const config = useConnectionStore()
  const { data, isLoading, isError, refetch } = useCheckUpdate()
  const [submitting, setSubmitting] = useState(false)
  const [run, setRun] = useState<UpdateRun | null>(null)
  // 等待期每秒刷新已等待时长；空闲时降到一分钟一次，避免整页无意义重渲染
  const now = useNow(run ? 1_000 : 60_000)

  const pageVersion = __APP_VERSION__
  const health = usePanelHealth({
    enabled: run !== null,
    // 面板带回新版本就停轮询：成功了没有必要继续 3s 一探；停过又回到本页版本
    // 则是回退，同样没有继续等下去的理由。仍在断开时保持轮询。
    refetchInterval: (query) => {
      const version = query.state.data?.version
      if (version != null && version !== pageVersion) return false
      const failuresSinceStart =
        run !== null ? query.state.errorUpdateCount - run.failuresAtStart : 0
      if (query.state.status === 'success' && version === pageVersion && failuresSinceStart >= 2) {
        return false
      }
      return PROGRESS_POLL_MS
    },
  })
  const serverVersion = health.data?.version
  const updated = run !== null && serverVersion != null && serverVersion !== pageVersion
  const elapsed = run ? Math.max(0, now - run.startedAt) : 0
  // 更新单元先停面板再换代码。连续两次探测失败才认定「面板确实停过」：
  // 单次失败可能只是网络抖动，据此宣布「更新失败/已回退」会诬告一次正在进行的更新。
  // 用累计错误数而非 ref：React Compiler 禁止渲染期读 ref，且该计数在 query 缓存里，
  // 成功响应也不会把它清零。
  const failuresSinceStart = run !== null ? health.errorUpdateCount - run.failuresAtStart : 0
  const sawDown = failuresSinceStart >= 2
  const rolledBack =
    run !== null && !updated && sawDown && health.isSuccess && serverVersion === pageVersion
  const notRestarted =
    run !== null &&
    !updated &&
    !rolledBack &&
    !sawDown &&
    health.isSuccess &&
    serverVersion === pageVersion &&
    elapsed >= NOT_RESTARTED_AFTER_MS
  const notBack =
    run !== null && !updated && !rolledBack && health.isError && elapsed >= NOT_BACK_AFTER_MS

  // 更新完成不需要用户点刷新：页面自己重新加载以换上新界面。
  // 延迟几秒只为让「已更新到 vX」被看见；卸载时清掉定时器（测试与快速导航不残留）。
  useEffect(() => {
    if (!updated || serverVersion == null) return
    const timer = scheduleAutoReload(serverVersion)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [updated, serverVersion])

  const startUpdate = async () => {
    if (!data?.latest) return
    const failuresAtStart = health.errorUpdateCount
    setSubmitting(true)
    try {
      await applyPanelUpdate(config, `v${data.latest}`)
      setRun({ target: data.latest, startedAt: Date.now(), failuresAtStart })
      toast.success('已开始更新，面板会短暂断开', {
        description: '面板回来后页面会自动重新加载，无需手动刷新。',
        duration: 8000,
      })
    } catch (err) {
      // 服务端已把失败原因本地化（安装目录不可写 / sudo 白名单缺失等），必须原样透出：
      // 否则点击后按钮只闪一下，用户看到的是「没有任何反应」。
      toast.error('更新未能启动', {
        description: err instanceof Error ? err.message : '请检查面板连接后重试',
        duration: 8000,
      })
    } finally {
      setSubmitting(false)
    }
  }

  const resetRun = () => {
    setRun(null)
    void refetch()
  }

  // ── 更新进行中 / 已落地 / 已回退：优先于版本检查自身的加载与失败态 ──
  if (run) {
    if (updated) {
      return (
        <NoticeBanner variant="success" form="card" icon={CheckCircle2}>
          <div className="min-w-0">
            <div className="font-semibold text-mcs-text-default">已更新到 v{serverVersion}</div>
            <div className="text-mcs-xs text-mcs-text-muted">正在自动重新加载新界面…</div>
          </div>
        </NoticeBanner>
      )
    }

    if (rolledBack) {
      return (
        <NoticeBanner variant="warning" form="card" icon={RotateCcw}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0">
              <div className="font-semibold text-mcs-text-default">更新没有生效</div>
              <div className="text-mcs-xs text-mcs-text-muted">
                {`面板已回到 v${serverVersion}。安装或启动校验失败时，更新脚本会自动回退；可以稍后重试，或到 Releases 查看该版本说明。`}
              </div>
            </div>
            <Button variant="outline" size="sm" onClick={resetRun}>
              重新检查
            </Button>
          </div>
        </NoticeBanner>
      )
    }

    if (notBack) {
      return (
        <NoticeBanner variant="warning" form="card" icon={WifiOff}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0">
              <div className="font-semibold text-mcs-text-default">
                面板还没有回来（已等待 {Math.floor(elapsed / 60_000)} 分钟）
              </div>
              <div className="text-mcs-xs text-mcs-text-muted">
                安装依赖可能需要较长时间。若一直停在这里，请在服务器上确认
                mc-commander-update.service 的运行结果。
              </div>
            </div>
            <Button variant="outline" size="sm" onClick={() => void health.refetch()}>
              重新探测
            </Button>
          </div>
        </NoticeBanner>
      )
    }

    return (
      <NoticeBanner variant="neutral" form="card" icon={Loader2} iconClassName="animate-spin">
        <div className="min-w-0">
          <div className="font-semibold text-mcs-text-default">正在更新到 v{run.target}…</div>
          <div className="text-mcs-xs text-mcs-text-muted">
            {`更新在面板进程之外进行，面板会停止几分钟，完成后自动恢复。已等待 ${Math.floor(elapsed / 1_000)} 秒。`}
          </div>
          {notRestarted && (
            <div className="mt-1 text-mcs-xs text-mcs-warning-fg">
              还没有检测到面板重启；更新可能仍在准备，页面会继续等待。
            </div>
          )}
        </div>
      </NoticeBanner>
    )
  }

  // ── 版本检查常态 ──
  if (isLoading) {
    return (
      <Card className="flex items-center gap-3 px-4 py-3">
        <Loader2 className="size-4 animate-spin text-mcs-text-muted" aria-hidden />
        <span className="text-mcs-sm text-mcs-text-muted">正在检查更新…</span>
      </Card>
    )
  }

  // 检查失败不能静默留白：用户点进「关于」就是要知道有没有新版，空白等于什么都没说
  if (isError || !data) {
    return (
      <NoticeBanner variant="neutral" icon={WifiOff}>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span>没查到最新版本（面板连不上更新源，不影响使用）</span>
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

  // 已是最新
  if (!data.hasUpdate) {
    return (
      <Card className="flex items-center gap-3 px-4 py-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-mcs-sm bg-mcs-success-bg-subtle">
          <CheckCircle2 className="size-4 text-mcs-success-fg" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-mcs-sm font-semibold text-mcs-text-default">已是最新版本</div>
          <div className="text-mcs-xs text-mcs-text-muted">
            {data.offline ? '无法连接更新服务器（离线）' : `当前 v${data.current}`}
          </div>
        </div>
        {data.offline && <WifiOff className="size-4 text-mcs-text-muted" aria-hidden />}
        <button
          type="button"
          onClick={() => void refetch()}
          className="text-mcs-xs text-mcs-info-fg hover:underline"
          aria-label="重新检查"
        >
          <RefreshCw className="size-3.5" aria-hidden />
        </button>
      </Card>
    )
  }

  // 有更新可用
  return (
    <NoticeBanner variant="warning" form="card" icon={RefreshCw}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <div className="font-semibold text-mcs-text-default">发现新版本 v{data.latest}</div>
          <div className="text-mcs-xs text-mcs-text-muted">当前 v{data.current}</div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {data.url && (
            <a
              href={data.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-mcs-xs font-medium text-mcs-warning-fg hover:underline"
            >
              查看 <ExternalLink className="size-3" aria-hidden />
            </a>
          )}
          <Button size="sm" onClick={() => void startUpdate()} disabled={submitting}>
            {submitting ? '正在更新…' : '立即更新'}
          </Button>
        </div>
      </div>
    </NoticeBanner>
  )
}
