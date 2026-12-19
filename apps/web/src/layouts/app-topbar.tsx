import {
  Bell,
  Check,
  ChevronDown,
  Copy,
  KeyRound,
  LogOut,
  Menu,
  Ellipsis as MenuIcon,
  Moon,
  Search,
  Settings,
  Sun,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { useContainerWidth } from '@/hooks/use-container-width'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { IconButton } from '@/components/mcs/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { StatusIndicator, type IndicatorStatus } from '@/components/mcs/status-indicator'
import { toneClasses } from '@/components/mcs/tone'
import { NotificationDrawer } from '@/layouts/notification-drawer'
import { useUiStore } from '@/stores/ui'
import { changeThemeFrom, useResolvedTheme } from '@/hooks/use-resolved-theme'
import { useServerStore } from '@/stores/server'
import { useInstanceStatus, useInstances, useNotificationSummary } from '@/api/queries'
import { useInstanceSwitch } from '@/hooks/use-instance-switch'
import { useConnectionStore } from '@/stores/connection'
import { useAuthStore } from '@/stores/auth'
import { logout } from '@/api/auth'
import { copyText } from '@/lib/clipboard'
import { sessionAppliesToPanel } from '@/lib/mc-connection'
import { clearLocalCredentials, logoutToastText } from '@/lib/logout'
import { primaryModifierLabel } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { instanceLabel } from '@/lib/instance-label'
import { instanceHueFillClass } from '@/lib/instance-hue'

export function AppTopBar() {
  const [headerRef, width] = useContainerWidth<HTMLElement>()
  const compact = width != null && width < 512
  const theme = useResolvedTheme()
  const toggleMobileNav = useUiStore((s) => s.toggleMobileNav)
  const mobileNavOpen = useUiStore((s) => s.mobileNavOpen)
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen)
  const notificationsOpen = useUiStore((s) => s.notificationsOpen)
  const setNotificationsOpen = useUiStore((s) => s.setNotificationsOpen)
  const connectionStatus = useConnectionStore((s) => s.status)
  const socketConnected = useServerStore((s) => s.socketConnected)
  const hasConnectedOnce = useServerStore((s) => s.hasConnectedOnce)
  const status = useServerStore((s) => s.status)
  const instanceId = useServerStore((s) => s.instanceId)
  // 任意路由直达时都要有地址，内外网判定由服务端给出。
  const { data: instanceDetail } = useInstanceStatus(instanceId)
  const serverAddress = instanceDetail?.address || status?.address || null
  const addressType = instanceDetail?.addressType ?? status?.addressType ?? null
  const summary = useNotificationSummary()
  const unreadCount = summary.data?.unreadCount ?? 0
  const bellLabel =
    unreadCount === 0
      ? '通知'
      : unreadCount > 9
        ? '通知，超过 9 条未读提醒'
        : `通知，${unreadCount} 条未读提醒`

  // 这里只报面板通道；服务器运行状态与刷新方式属于具体实例。
  let indicator: IndicatorStatus
  if (connectionStatus === 'unconfigured') {
    indicator = 'disconnected'
  } else if (!socketConnected && !hasConnectedOnce) {
    indicator = 'connecting'
  } else if (!socketConnected && hasConnectedOnce) {
    indicator = 'degraded'
  } else {
    indicator = 'connected'
  }

  return (
    <header
      ref={headerRef}
      className="@container h-14 shrink-0 border-b border-mcs-border-container bg-mcs-bg-muted"
    >
      {/* 390px 多实例下，名称需要 98px；先收紧间距与辅助文案，再截断名称。 */}
      <div className="flex size-full items-center gap-1 px-2 @xl:gap-3 @xl:px-4 @5xl:px-6">
        <IconButton
          onClick={toggleMobileNav}
          aria-label="打开导航菜单"
          id="mobile-navigation-trigger"
          aria-haspopup="dialog"
          aria-controls={mobileNavOpen ? 'mobile-navigation' : undefined}
          aria-expanded={mobileNavOpen}
          className="md:hidden"
        >
          <Menu aria-hidden />
        </IconButton>
        <div className="flex min-w-0 flex-1 items-center gap-2 @lg:gap-3">
          <InstancePicker instanceId={instanceId} />
          {serverAddress && (
            <GameAddress address={serverAddress} isPrivate={addressType === 'private'} />
          )}
        </div>

        <StatusIndicator status={indicator} className="@sm:mx-1 @xl:mx-0" />
        <div className="flex shrink-0 items-center gap-1 @md:gap-1.5 @xl:gap-2">
          {!compact && (
            <Button
              variant="ghost"
              size="sm"
              aria-label="搜索或执行命令"
              title={`搜索或执行命令（${primaryModifierLabel()} K）`}
              className="w-7 gap-2 px-0 text-mcs-text-muted @2xl:mr-1 @2xl:w-auto @2xl:justify-between @2xl:bg-mcs-bg-secondary @2xl:px-2 @2xl:hover:bg-mcs-state-hover @4xl:w-56"
              onClick={() => setCommandPaletteOpen(true)}
            >
              <Search className="size-4" aria-hidden />
              <span className="hidden flex-1 text-left @2xl:inline">
                搜索<span className="hidden @4xl:inline">页面、玩家或命令</span>
              </span>
              <kbd className="hidden shrink-0 rounded-mcs-xs bg-mcs-bg-muted px-1.5 py-0.5 font-mono text-mcs-2xs @2xl:inline-flex">
                {`${primaryModifierLabel()} K`}
              </kbd>
            </Button>
          )}
          <IconButton
            tooltip="通知"
            tooltipSide="bottom"
            className="relative"
            data-notification-bell
            onClick={() => setNotificationsOpen(true)}
            aria-label={bellLabel}
          >
            <Bell aria-hidden />
            {unreadCount > 0 && (
              <span
                className={cn(
                  'absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-mcs-2xs font-semibold',
                  toneClasses('error'),
                )}
                aria-hidden
              >
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </IconButton>
          <AccountMenu compact={compact} />
          {!compact && (
            <IconButton
              tooltip={theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
              tooltipSide="bottom"
              onClick={(event) => changeThemeFrom(event.currentTarget)}
              aria-label={theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
            >
              {theme === 'dark' ? <Sun aria-hidden /> : <Moon aria-hidden />}
            </IconButton>
          )}
        </div>
      </div>
      <NotificationDrawer open={notificationsOpen} onOpenChange={setNotificationsOpen} />
    </header>
  )
}

// 竖线只标识实例，不与运行状态的圆点混用。
function InstanceMark({ id }: { id: string }) {
  return (
    <span
      data-instance-hue
      className={cn('h-4 w-0.5 shrink-0 rounded-full', instanceHueFillClass(id))}
      aria-hidden
    />
  )
}

function InstancePicker({ instanceId }: { instanceId: string | null }) {
  const navigate = useNavigate()
  const { switchInstance } = useInstanceSwitch()
  const instancesQuery = useInstances()
  const instanceList = instancesQuery.data ?? []
  const selectedInstance = instanceList.find((i) => i.id === instanceId)
  const instanceNameFallback =
    instanceList.length > 0
      ? '未选择服务器'
      : instancesQuery.isError
        ? '服务器列表加载失败'
        : instancesQuery.isPending
          ? '加载中…'
          : '暂无服务器'
  const currentInstanceName = selectedInstance
    ? instanceLabel(selectedInstance)
    : instanceNameFallback
  const noInstances = instancesQuery.isSuccess && instanceList.length === 0
  const identity = (
    <>
      {selectedInstance && <InstanceMark id={selectedInstance.id} />}
      <span className="truncate" title={currentInstanceName}>
        {currentInstanceName}
      </span>
    </>
  )

  // 陈旧 id 即便只剩一个选项，也要保留选回该服务器的入口。
  if (instanceList.length === 1 && selectedInstance) {
    return (
      <span className="flex min-w-0 items-center gap-2 text-mcs-md font-semibold">{identity}</span>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="-mx-1 min-w-0 shrink gap-1 px-1 text-mcs-md font-semibold @md:gap-2"
        >
          {identity}
          <ChevronDown className="size-3.5 text-mcs-text-muted" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        collisionPadding={8}
        className="w-72 max-w-(--radix-dropdown-menu-content-available-width)"
      >
        <DropdownMenuLabel>服务器</DropdownMenuLabel>
        {noInstances && (
          <DropdownMenuItem onClick={() => navigate('/instances?tab=deploy')}>
            暂无服务器，前往部署
          </DropdownMenuItem>
        )}
        {instancesQuery.isError && <DropdownMenuItem disabled>服务器列表加载失败</DropdownMenuItem>}
        {instancesQuery.isPending && (
          <DropdownMenuItem disabled>正在加载服务器列表…</DropdownMenuItem>
        )}
        {instanceList.map((inst) => (
          <DropdownMenuItem
            key={inst.id}
            onClick={() => switchInstance(inst.id)}
            aria-current={inst.id === instanceId || undefined}
            className="gap-2 px-2 py-2"
          >
            <InstanceMark id={inst.id} />
            <span className="min-w-0 flex-1 wrap-anywhere">{instanceLabel(inst)}</span>
            {inst.id === instanceId && <Check className="size-4 text-mcs-accent-fg" aria-hidden />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function GameAddress({ address, isPrivate }: { address: string; isPrivate: boolean }) {
  const hint = isPrivate
    ? `复制内网地址 ${address}（仅同一网络可直连，公网玩家无法连接。请设置 PUBLIC_IP 后重启面板）`
    : `复制游戏地址 ${address} 发给玩家`
  async function copyAddress() {
    if (!(await copyText(address))) {
      toast.error('复制失败，请手动复制')
    } else if (isPrivate) {
      toast.warning('已复制，但这是内网地址，公网玩家连不上', { duration: 4000 })
    } else {
      toast.success('服务器地址已复制', { duration: 1500 })
    }
  }

  const label = isPrivate ? '内网地址' : '游戏地址'
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <IconButton
            aria-label="查看游戏地址"
            title={label}
            className={cn('@3xl:hidden', isPrivate && toneClasses('warning'))}
          >
            {isPrivate ? <TriangleAlert aria-hidden /> : <Copy aria-hidden />}
          </IconButton>
        </PopoverTrigger>
        <PopoverContent
          aria-label="游戏地址"
          collisionPadding={12}
          className="w-72 max-w-(--radix-popover-content-available-width) space-y-3 p-4"
        >
          <p className="text-mcs-md font-semibold">{label}</p>
          <code className="block text-mcs-sm select-all wrap-anywhere" dir="ltr">
            {address}
          </code>
          {isPrivate && (
            <p className="text-mcs-xs text-mcs-warning-fg">只有同一网络的玩家能连接此地址。</p>
          )}
          <Button size="sm" onClick={() => void copyAddress()}>
            <Copy aria-hidden />
            复制服务器地址
          </Button>
        </PopoverContent>
      </Popover>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => void copyAddress()}
        aria-label="复制服务器地址"
        aria-description={hint}
        title={hint}
        className={cn(
          'hidden max-w-56 gap-1.5 px-1.5 @3xl:inline-flex @5xl:max-w-80',
          isPrivate ? toneClasses('warning') : 'text-mcs-text-muted',
        )}
      >
        {isPrivate && <TriangleAlert className="size-3.5" aria-hidden />}
        <span className="shrink-0">{label}</span>
        <span className="truncate font-mono" dir="ltr">
          {address}
        </span>
        <Copy className="size-3.5" aria-hidden />
      </Button>
    </>
  )
}

function AccountMenu({ compact }: { compact: boolean }) {
  const theme = useResolvedTheme()
  const navigate = useNavigate()
  // 会话只对签发它的面板有效，换地址后按 API Key 直连呈现。
  const session = useAuthStore((s) => s.session)
  const apiKey = useConnectionStore((s) => s.apiKey)
  const baseUrl = useConnectionStore((s) => s.baseUrl)
  const sessionToken = sessionAppliesToPanel(session, baseUrl) ? (session?.token ?? null) : null
  const [loggingOut, setLoggingOut] = useState(false)

  const handleLogout = async () => {
    setLoggingOut(true)
    // 提示须在清除凭据前取值，登出会一并清掉本机保存的 API Key。
    const doneToast = logoutToastText(Boolean(useConnectionStore.getState().apiKey))
    try {
      if (sessionToken) {
        await logout({ baseUrl: useConnectionStore.getState().baseUrl, apiKey })
      }
      clearLocalCredentials()
      toast.info(doneToast)
      navigate('/login', { replace: true })
    } catch {
      // 服务端登出失败不阻塞本地登出（令牌已不可用）
      clearLocalCredentials()
      toast.info(doneToast)
      navigate('/login', { replace: true })
    } finally {
      setLoggingOut(false)
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          aria-label={compact ? '更多面板操作' : sessionToken ? '管理员菜单' : 'API Key 直连状态'}
          title={sessionToken ? '管理员菜单' : 'API Key 直连状态'}
        >
          {compact ? (
            <MenuIcon aria-hidden />
          ) : sessionToken ? (
            <UserRound aria-hidden />
          ) : (
            <KeyRound aria-hidden />
          )}
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>
          {sessionToken ? '管理员（会话登录）' : 'API Key 直连'}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {compact && (
          <>
            <DropdownMenuItem
              className="min-h-10"
              onSelect={() => useUiStore.getState().setCommandPaletteOpen(true)}
            >
              <Search aria-hidden />
              搜索或执行命令
            </DropdownMenuItem>
            <DropdownMenuItem className="min-h-10" onSelect={() => changeThemeFrom(null)}>
              {theme === 'dark' ? <Sun aria-hidden /> : <Moon aria-hidden />}
              {theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem onClick={() => navigate('/settings/account')} className="gap-2">
          <Settings className="size-4 text-mcs-text-muted" aria-hidden />
          登录与密码
        </DropdownMenuItem>
        {sessionToken ? (
          <DropdownMenuItem
            onClick={() => void handleLogout()}
            disabled={loggingOut}
            className="gap-2 text-mcs-error-fg focus:text-mcs-error-fg"
          >
            <LogOut className="size-4" aria-hidden />
            退出登录
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            onClick={() => {
              // 直连登出只清除本机凭据，不调用会话接口。
              const doneToast = logoutToastText(Boolean(useConnectionStore.getState().apiKey))
              clearLocalCredentials()
              toast.info(doneToast)
              navigate('/login', { replace: true })
            }}
            className="gap-2 text-mcs-error-fg focus:text-mcs-error-fg"
          >
            <LogOut className="size-4" aria-hidden />
            退出登录
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
