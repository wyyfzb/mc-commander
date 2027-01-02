/**
 * DegradationBanners —— 全局横幅组（连接降级、数据缺失与版本落后的诚实提示）
 * - 面板版本与本页构建版本不一致：这台页面加载的是旧 bundle，必须换新资产才能对上；
 *   有仅存于内存的直连密钥时由用户决定何时刷新，避免丢失尚未备份的密钥。
 * - WS 断开：已降级 HTTP 轮询 + 手动重连按钮；间隔取自 queries 的常量。文案只陈述
 *   「WS 断了」这一已知事实，不替 HTTP 侧打包票（面板是否同样不可达这里无从判定）
 * - 从未连上（冷启动即断线 / 反代未放行 Upgrade）且连接超宽限期：顶栏只会停在
 *   「连接中」，这里补齐同一降级事实；判定带宽限期，正常握手期内不闪
 * - WS 断开且服务端有部署在途：写明进度由服务端继续、脚本刷新补位，并明确
 *   「不要重新发起部署」（重复发起会产出重复服务器）——本版不支持取消部署，
 *   故不给「取消」类出口，也不承诺做不到的动作
 * - RCON 未连接：实时数据（睡眠状态等）不可用 + 需在服务器上开启的说明
 *   （enable-rcon 属安全敏感项，properties-panel 对其恒渲染只读占位符——
 *   故不给「前往启用」这类界面做不到的出口，只写实情与动作）
 * 设计纪律：NoticeBanner 四色 token；禁用文案值一律由代码常量拼接，不写死
 */
import { useEffect } from 'react'
import { CloudDownload, RefreshCw, ShieldAlert, WifiOff } from 'lucide-react'
import { useNavigate } from 'react-router'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { getSocketSingleton } from '@/hooks/use-server-socket'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useDeployStatusFallback } from '@/features/instances/hooks/use-deploy-status-fallback'
import { FALLBACK_POLL_INTERVAL_MS, usePanelHealth } from '@/api/queries'
import { hasAttemptedAutoReload, scheduleAutoReload } from '@/lib/panel-update-reload'
import { DEPLOY_STAGE_LABELS, useDeployStore } from '@/stores/deploy'

export function DegradationBanners() {
  const navigate = useNavigate()
  const socketConnected = useServerStore((s) => s.socketConnected)
  const hasConnectedOnce = useServerStore((s) => s.hasConnectedOnce)
  const status = useServerStore((s) => s.status)
  const connectionReady = useConnectionStore((s) => s.status === 'ready')
  const keyInMemory = useConnectionStore((s) => Boolean(s.apiKey))
  // 部署兜底快照：断线文案据实区分「有无部署在途」；冷启动断线由连接宽限期兜底
  const { duplicateDeployBlocked, connectStalled } = useDeployStatusFallback()
  // 部署进度常驻：向导可关而服务端仍在跑，进度须在关窗后仍可见
  const deploying = useDeployStore((s) => s.deploying)
  const progress = useDeployStore((s) => s.progress)
  const health = usePanelHealth(connectionReady)
  const serverVersion = health.isSuccess ? health.data : null
  const outdatedVersion =
    connectionReady && serverVersion !== __APP_VERSION__ ? serverVersion : null
  const autoReloadBlocked =
    keyInMemory || (outdatedVersion !== null && hasAttemptedAutoReload(outdatedVersion))

  useEffect(() => {
    if (!outdatedVersion || autoReloadBlocked) return
    const timer = scheduleAutoReload(outdatedVersion)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [outdatedVersion, autoReloadBlocked])

  const wsDown = connectionReady && !socketConnected && (hasConnectedOnce || connectStalled)
  const rconDown =
    status?.isRunning === true &&
    status.startupState !== 'starting' &&
    status.capabilities.rcon === false

  if (!deploying && !wsDown && !rconDown && !outdatedVersion) return null

  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-4 pt-2">
      {outdatedVersion && (
        <NoticeBanner variant="info" icon={RefreshCw}>
          <span className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <b>面板版本 v{outdatedVersion}</b> ·{' '}
              {keyInMemory
                ? '请先备份 API Key，再重新加载。直连需要重新输入密钥。'
                : autoReloadBlocked
                  ? `当前页面仍是 v${__APP_VERSION__}，自动重新加载没有换上新界面`
                  : `当前页面是 v${__APP_VERSION__}，正在自动重新加载新界面…`}
            </span>
            {autoReloadBlocked && (
              <NoticeBannerAction onClick={() => window.location.reload()}>
                <RefreshCw className="size-3" aria-hidden />
                重新加载
              </NoticeBannerAction>
            )}
          </span>
        </NoticeBanner>
      )}
      {deploying && (
        <NoticeBanner variant="neutral" icon={CloudDownload}>
          <span className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <b>
                {progress?.instanceName != null
                  ? `正在部署「${progress.instanceName}」`
                  : '正在部署服务器'}
              </b>
              {' · '}
              {progress
                ? (progress.detail ?? DEPLOY_STAGE_LABELS[progress.stage] ?? progress.stage)
                : '准备中…'}
              {progress != null &&
                progress.percent > 0 &&
                `（${Math.round(progress.percent * 100)}%）`}
            </span>
            <NoticeBannerAction onClick={() => navigate('/instances?tab=deploy')}>
              查看进度
            </NoticeBannerAction>
          </span>
        </NoticeBanner>
      )}
      {wsDown && (
        <NoticeBanner variant="error" icon={WifiOff}>
          {/* 层级分离：文案靠左成一体，重连按钮独立右侧动作为实心边界按钮，
              不再以同色 inline ghost 融入提示文字 */}
          <span className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <b>{hasConnectedOnce ? 'WebSocket 已断开' : '实时通道未连接'}</b> ·
              已降级为定时刷新（每 {FALLBACK_POLL_INTERVAL_MS / 1000} 秒）
              {/* 不写「数据仍可用」：本条只知道 WS 断了，面板地址是否同样不可达在此无从判定。
                  真后端实测（2026-09-17）：服务端整体不可达时本横幅与内容区「加载失败」同屏，
                  那句承诺会被现场当场推翻——按「不承诺做不到的事」的口径只陈述已知事实。 */}
              {duplicateDeployBlocked &&
                `；服务端仍有部署在进行，进度经服务端刷新，请勿重新发起部署（会重复创建服务器）`}
            </span>
            <NoticeBannerAction onClick={() => void getSocketSingleton()?.connect()}>
              <RefreshCw className="size-3" aria-hidden />
              重连
            </NoticeBannerAction>
          </span>
        </NoticeBanner>
      )}
      {rconDown && (
        <NoticeBanner variant="warning" icon={ShieldAlert}>
          <span className="min-w-0">
            <b>RCON 未连接</b> · 玩家血量、坐标、睡眠等实时数据不可用；需在服务器上把
            server.properties 的 enable-rcon 设为 true（并配置 rcon.password）后重启服务器，
            该键属安全敏感项、面板不代为修改
          </span>
        </NoticeBanner>
      )}
    </div>
  )
}
