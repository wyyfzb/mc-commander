import { lazy, Suspense, useEffect, useState } from 'react'
import { matchQuery, useQueryClient } from '@tanstack/react-query'
import type { InstanceStatus } from '@/api/types'
import { Outlet } from 'react-router'
import { toast } from 'sonner'
import { AppTopBar } from './app-topbar'
import { AppSidebar } from './app-sidebar'
import { CommandBridge, usePaletteShortcut } from './command-bridge'
import { DegradationBanners } from './degradation-banners'
import { ErrorBoundary } from '@/components/mcs/error-boundary'
import { LastOutputDialog } from '@/components/mcs/last-output-dialog'
import { useUiStore } from '@/stores/ui'
import { useServerStore } from '@/stores/server'
import { queryKeys, useInstances, useInstanceStatus } from '@/api/queries'
import { useNotificationToasts } from '@/hooks/use-notification-toasts'
import { useServerSocket } from '@/hooks/use-server-socket'
import { usePanelPreferencesHydrate } from '@/hooks/use-panel-preferences-hydrate'

const CommandPalette = lazy(() =>
  import('./command-palette').then(({ CommandPalette }) => ({ default: CommandPalette })),
)

const PerfSheet = lazy(() =>
  import('@/features/diagnostics/perf-sheet').then(({ PerfSheet }) => ({ default: PerfSheet })),
)

function LoadingPanel({ kind }: { kind: 'commands' | 'diagnostics' }) {
  const commands = kind === 'commands'
  const active = useUiStore((s) =>
    commands ? s.commandPaletteOpen : s.perfSheetInstanceId !== null,
  )
  useEffect(() => {
    if (!active) return
    const cancel = () => {
      const ui = useUiStore.getState()
      if (commands) ui.setCommandPaletteOpen(false)
      else ui.setPerfSheetInstanceId(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel()
    }
    window.addEventListener('keydown', onKey)
    const id = toast.loading(commands ? '正在加载命令面板…' : '正在加载性能诊断…', {
      cancel: { label: '取消', onClick: cancel },
    })
    return () => {
      window.removeEventListener('keydown', onKey)
      toast.dismiss(id)
    }
  }, [commands, active])
  return null
}

/** 面板代码还未加载时，快捷键也必须可用。 */
function PaletteShortcut() {
  usePaletteShortcut(false)
  return <LoadingPanel kind="commands" />
}

// 首次打开才加载，关闭后保留命令确认和诊断快照。
function GlobalPanels() {
  const commandsOpen = useUiStore((s) => s.commandPaletteOpen)
  const perfOpen = useUiStore((s) => s.perfSheetInstanceId !== null)
  const [commandsMounted, mountCommands] = useState(commandsOpen)
  const [perfMounted, mountPerf] = useState(perfOpen)
  if (commandsOpen && !commandsMounted) mountCommands(true)
  if (perfOpen && !perfMounted) mountPerf(true)

  const shortcut = <PaletteShortcut />
  return (
    <>
      <Suspense fallback={shortcut}>{commandsMounted ? <CommandPalette /> : shortcut}</Suspense>
      <Suspense fallback={<LoadingPanel kind="diagnostics" />}>
        {perfMounted && <PerfSheet />}
      </Suspense>
    </>
  )
}

/** 全站共享详情基线；切页和 WS 局部更新不应触发缓存回写。 */
export function InstanceStatusSync() {
  const instanceId = useServerStore((s) => s.instanceId)
  const client = useQueryClient()
  useInstanceStatus(instanceId)
  useEffect(() => {
    if (!instanceId) return
    const queryKey = queryKeys.instance(instanceId)
    const { setStatus, beginStatusRead, status } = useServerStore.getState()
    const cached = client.getQueryData<InstanceStatus>(queryKey)
    if (cached && !status) setStatus(cached)
    if (client.isFetching({ queryKey, exact: true })) beginStatusRead(instanceId)

    // setQueryData 只合并名单等局部字段，不能当作完整详情。即使轮询与缓存同值，也要接受真实读数。
    return client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || !matchQuery({ queryKey, exact: true }, event.query)) return
      const { action } = event
      if (action.type === 'fetch') beginStatusRead(instanceId)
      if (action.type === 'success' && !action.manual) {
        const detail = client.getQueryData<InstanceStatus>(queryKey)
        if (detail) setStatus(detail)
      }
    })
  }, [client, instanceId])
  return null
}

/** 侧栏与顶栏常驻，页面内容在 main 内独立滚动。 */
export function AppShell() {
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed)
  const mobileNavOpen = useUiStore((s) => s.mobileNavOpen)
  const setMobileNavOpen = useUiStore((s) => s.setMobileNavOpen)
  const instanceId = useServerStore((s) => s.instanceId)
  const pendingInstanceId = useServerStore((s) => s.pendingInstanceId)
  const setInstanceId = useServerStore((s) => s.setInstanceId)
  const { data: instances, isSuccess, isFetching } = useInstances()

  useEffect(() => {
    // 部署完成后刷新列表期间，缓存里还没有刚选中的服务器。
    if (!isSuccess || isFetching) return
    const preferred = instanceId ?? pendingInstanceId
    const next = instances.find((item) => item.id === preferred)?.id ?? instances[0]?.id ?? null
    if (pendingInstanceId || next !== instanceId) setInstanceId(next)
  }, [instances, isSuccess, isFetching, instanceId, pendingInstanceId, setInstanceId])

  // 面板偏好（跨设备一致的配置）：全站唯一拉取点，之后各消费方同步读内存
  usePanelPreferencesHydrate()
  // WS 实时层（全局挂载：通知/状态/日志跨页面共享）
  useServerSocket(instanceId)
  // 游戏内事件 toast 播报（通知中心之外的一过性即时反馈）
  useNotificationToasts()

  return (
    <div className="mcs-shell-bg relative flex h-dvh overflow-hidden text-mcs-text-default">
      {/* 无障碍（P5）：键盘 Tab 首站跳过侧栏/顶栏直达内容区，平时移出屏外 */}
      <a
        href="#main-content"
        className="absolute left-3 top-3 z-(--mcs-z-toast) -translate-y-24 rounded-mcs-sm bg-mcs-bg-emphasis px-3 py-2 text-mcs-sm font-medium text-mcs-text-default shadow-mcs-raised ring-1 ring-mcs-border-default transition-transform duration-mcs-fast focus-visible:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mcs-focus-ring"
      >
        跳到主要内容
      </a>
      <InstanceStatusSync />
      <AppSidebar
        collapsed={sidebarCollapsed}
        mobileNavOpen={mobileNavOpen}
        onMobileNavClose={() => setMobileNavOpen(false)}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppTopBar />
        {/* 降级横幅：WS 断开/RCON 未连接时的诚实提示 + 处置入口 */}
        <DegradationBanners />
        <main
          id="main-content"
          tabIndex={-1}
          className="min-h-0 flex-1 overflow-y-auto focus-visible:outline-none"
        >
          <ErrorBoundary>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>
      <GlobalPanels />
      {/* 全局命令执行器（命令面板全站可用） */}
      <CommandBridge />
      {/* 末尾日志弹窗（崩溃/熔断 toast 深入链接入口） */}
      <LastOutputDialog />
    </div>
  )
}
