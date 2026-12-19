import { useEffect } from 'react'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { NavLink } from 'react-router'
import {
  PanelLeftClose,
  PanelLeftOpen,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleStop,
  LayoutDashboard,
  LayoutGrid,
  Users,
  Globe,
  FolderOpen,
  CalendarClock,
  History,
  Puzzle,
  ScrollText,
  Server,
  Settings,
  X,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { BrandLogo } from '@/components/mcs/brand-logo'
import { IconButton } from '@/components/mcs/icon-button'
import { SEMANTIC_TONE_CLASSES } from '@/components/mcs/tone'
import { useUiStore } from '@/stores/ui'
import { useInstanceStatus, useInstances } from '@/api/queries'
import { instanceLabel, STARTUP_STATE_LABELS } from '@/lib/instance-label'
import { instanceRefreshMark } from '@/lib/instance-refresh'
import { useServerStore } from '@/stores/server'

interface NavItem {
  to: string
  label: string
  icon: LucideIcon
}

interface NavSection {
  label: string
  items: NavItem[]
}

const NAV_SECTIONS: NavSection[] = [
  {
    label: '当前服务器',
    items: [
      { to: '/dashboard', label: '仪表盘', icon: LayoutDashboard },
      { to: '/players', label: '玩家', icon: Users },
      { to: '/world', label: '世界', icon: Globe },
      { to: '/files', label: '文件', icon: FolderOpen },
      { to: '/plugins', label: '插件', icon: Puzzle },
      { to: '/tasks', label: '定时任务', icon: CalendarClock },
      { to: '/backups', label: '备份', icon: History },
    ],
  },
  {
    label: '全局',
    items: [
      { to: '/instances', label: '服务器', icon: Server },
      { to: '/fleet', label: '服务器总览', icon: LayoutGrid },
    ],
  },
]

// 底部辅助区：低频但需要稳定可达，与日常主序列分开
const BOTTOM_NAV: NavItem[] = [
  { to: '/audit', label: '操作记录', icon: ScrollText },
  { to: '/help', label: '帮助', icon: CircleHelp },
  { to: '/settings', label: '设置', icon: Settings },
]

interface AppSidebarProps {
  collapsed: boolean
  mobileNavOpen: boolean
  onMobileNavClose: () => void
}

export function AppSidebar({ collapsed, mobileNavOpen, onMobileNavClose }: AppSidebarProps) {
  const toggleSidebar = useUiStore((s) => s.toggleSidebar)

  // 跨过 md 时结束抽屉交互，避免拖回窄屏时自动重开。
  useEffect(() => {
    if (!mobileNavOpen) return
    const desktop = window.matchMedia('(min-width: 48rem)')
    const closeOnDesktop = () => {
      if (desktop.matches) onMobileNavClose()
    }
    desktop.addEventListener('change', closeOnDesktop)
    return () => desktop.removeEventListener('change', closeOnDesktop)
  }, [mobileNavOpen, onMobileNavClose])

  return (
    <>
      {/* 桌面侧栏（≥768px）；overflow-hidden 让常驻文字随宽度过渡裁剪（防收起中溢出）
          宽度过渡是布局属性：收起/展开要重排兄弟节点，transform 无法替代（除非改「滑出浮层」模型，
          会改变交互语义）→ 保留宽度过渡，用 contain 把重排/重绘限制在侧栏内部 */}
      <aside
        className={cn(
          'hidden h-full shrink-0 flex-col overflow-hidden border-r border-mcs-border-container contain-[layout_paint] md:flex',
          'bg-mcs-bg-muted',
          'transition-[width] duration-mcs-base ease-mcs-snappy',
          collapsed ? 'w-14' : 'w-52',
        )}
        aria-label="主导航"
      >
        <SidebarBody
          variant="rail"
          collapsed={collapsed}
          onToggle={() => toggleSidebar()}
          onNavigate={onMobileNavClose}
        />
      </aside>

      <Sheet
        open={mobileNavOpen}
        onOpenChange={(open) => {
          if (!open) onMobileNavClose()
        }}
      >
        <SheetContent
          side="left"
          id="mobile-navigation"
          aria-describedby={undefined}
          showCloseButton={false}
          className="gap-0 bg-mcs-bg-muted data-[side=left]:w-64 max-w-full"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (useUiStore.getState().commandPaletteOpen) return
            const trigger = document.getElementById('mobile-navigation-trigger')
            const fallback = document.getElementById('main-content')
            ;(trigger?.getClientRects().length ? trigger : fallback)?.focus({ preventScroll: true })
          }}
        >
          <SheetTitle className="sr-only">主导航（移动端）</SheetTitle>
          <SidebarBody variant="drawer" open={mobileNavOpen} onNavigate={onMobileNavClose} />
        </SheetContent>
      </Sheet>
    </>
  )
}

/**
 * SidebarBody —— 侧栏主体（品牌行 + 导航 + 服务器迷你卡），两种形态共用一份标记
 *
 * 形态差异用判别联合表达，且 **drawer 形态拿不到 collapsed**：
 * - rail：桌面常驻导轨，占布局宽，可收起（w-52 ↔ w-14）⇒ 带 collapsed 与开合交互
 * - drawer：<768 的 256px 浮层，不占布局宽 ⇒ 没有「收起」概念，恒展开态
 *
 * drawer 恒展开态是硬约束：桌面 sidebarCollapsed 渗进来会让窄屏下开抽屉只剩图标、
 * 服务器迷你卡也被条件卸载。判别联合把这条约束变成编译期事实，不依赖调用约定自觉。
 */
type SidebarBodyProps = {
  onNavigate: () => void
} & (
  | { variant: 'rail'; collapsed: boolean; onToggle: () => void }
  | { variant: 'drawer'; open: boolean }
)

function SidebarBody(props: SidebarBodyProps) {
  const { onNavigate } = props
  const instanceId = useServerStore((s) => s.instanceId)
  const socketConnected = useServerStore((s) => s.socketConnected)
  const instancesQuery = useInstances()
  const current = instancesQuery.data?.find((i) => i.id === instanceId)
  const isCollapsed = props.variant === 'rail' && props.collapsed
  const { data: instanceDetail } = useInstanceStatus(instanceId)
  const startupState = instanceDetail?.startupState ?? current?.startupState ?? 'unknown'
  const playerCount = instanceDetail?.playerCount ?? current?.playerCount

  // 推送通道变化不广播 capabilities，刷新标记最多滞后一个详情轮询周期。
  const refresh = instanceRefreshMark(socketConnected, instanceDetail?.capabilities?.msmpPush)
  const StateIcon = {
    ready: CircleCheck,
    stopped: CircleStop,
    starting: CircleDashed,
    unknown: CircleHelp,
  }[startupState]

  const renderLink = ({ to, label, icon }: NavItem) => (
    <SidebarLink
      key={to}
      to={to}
      label={label}
      icon={icon}
      collapsed={isCollapsed}
      onClick={onNavigate}
    />
  )

  const heading = 'px-2.5 pb-1.5 text-mcs-xs font-medium text-mcs-text-muted'
  const divider = <div className="mx-2 border-t border-mcs-border-container" aria-hidden />

  return (
    <>
      <BrandRow {...props} />
      {/* 矮屏时两组导航共用滚动区，避免底部辅助入口挤掉主序列。 */}
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-2.5 py-4">
        <nav aria-label="页面导航" className="flex flex-col gap-6">
          {NAV_SECTIONS.map((section, index) => (
            <div
              key={section.label}
              role="group"
              aria-label={section.label}
              className="flex flex-col gap-0.5"
            >
              {isCollapsed ? index > 0 && divider : <p className={heading}>{section.label}</p>}
              {section.items.map(renderLink)}
            </div>
          ))}
        </nav>
        <nav aria-label="辅助导航" className="mt-auto flex flex-col gap-0.5">
          {isCollapsed ? divider : <p className={heading}>辅助</p>}
          {BOTTOM_NAV.map(renderLink)}
        </nav>
      </div>
      {!isCollapsed && current && (
        <div className="shrink-0 border-t border-mcs-border-container px-5 py-3">
          <div className="flex items-center gap-2 text-mcs-xs font-semibold">
            <StateIcon
              className={cn(
                'size-4 shrink-0',
                startupState === 'ready'
                  ? SEMANTIC_TONE_CLASSES.success.text
                  : 'text-mcs-text-muted',
              )}
              aria-hidden
            />
            {/* 抽屉盖住了顶栏，需在状态旁完整标明操作对象。 */}
            {props.variant === 'drawer' && props.open ? (
              <span className="wrap-anywhere">{instanceLabel(current)}</span>
            ) : (
              '服务器状态'
            )}
          </div>
          <div
            className="mt-1 text-mcs-xs text-mcs-text-muted tabular-nums"
            title={refresh?.description}
          >
            {STARTUP_STATE_LABELS[startupState]}
            {startupState === 'ready' && playerCount != null && ` · ${playerCount} 人在线`}
            {refresh && ` · ${refresh.short}`}
            {refresh && <span className="sr-only">，{refresh.description}</span>}
          </div>
        </div>
      )}
    </>
  )
}

function BrandRow(props: SidebarBodyProps) {
  const drawer = props.variant === 'drawer'
  const collapsed = !drawer && props.collapsed
  const label = drawer ? '关闭导航菜单' : collapsed ? '展开侧栏' : '收起侧栏'
  const Icon = drawer ? X : collapsed ? PanelLeftOpen : PanelLeftClose
  return (
    <div
      className={cn(
        'flex h-14 shrink-0 items-center',
        collapsed ? 'justify-center' : 'gap-1.5 px-3',
      )}
    >
      {!collapsed && (
        <>
          <BrandLogo className="size-6" />
          <span className="min-w-0 flex-1 truncate text-mcs-md font-semibold">MC Commander</span>
        </>
      )}
      <IconButton
        aria-label={label}
        aria-expanded={drawer ? undefined : !collapsed}
        title={label}
        onClick={drawer ? props.onNavigate : props.onToggle}
      >
        <Icon aria-hidden />
      </IconButton>
    </div>
  )
}

function SidebarLink({
  to,
  label,
  icon: Icon,
  collapsed,
  onClick,
}: NavItem & { collapsed: boolean; onClick?: () => void }) {
  return (
    <NavLink
      to={to}
      title={collapsed ? label : undefined}
      onClick={onClick}
      className={({ isActive }) =>
        cn(
          'relative flex h-10 items-center gap-3 rounded-mcs-sm px-2.5 text-mcs-sm [@media(max-height:820px)]:h-8',
          'text-mcs-text-muted transition-colors duration-mcs-fast',
          'hover:bg-mcs-state-hover active:bg-mcs-state-pressed hover:text-mcs-text-default',
          'focus-visible:outline-2',
          // 激活指示条：2px accent 左缘 inset（伪元素常驻 + opacity 过渡，避免 display 切换不可过渡）
          'before:pointer-events-none before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full before:bg-mcs-accent-fg before:opacity-0 before:transition-opacity before:duration-mcs-fast',
          isActive && 'bg-mcs-accent-bg-subtle font-semibold text-mcs-accent-fg before:opacity-100',
          collapsed && 'justify-center gap-0 px-0',
        )
      }
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      {/* 文字常驻挂载：收起时 max-w + opacity 与容器宽度同曲线渐隐（条件卸载会抖动） */}
      <span
        className={cn(
          'min-w-0 truncate whitespace-nowrap',
          'transition-[max-width,opacity] duration-mcs-base ease-mcs-snappy',
          collapsed ? 'max-w-0 opacity-0' : 'max-w-28 opacity-100',
        )}
      >
        {label}
      </span>
    </NavLink>
  )
}
