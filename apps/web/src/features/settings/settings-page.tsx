import { Suspense, lazy } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router'
import { BellRing, HardDrive, Info, Laptop, ShieldCheck } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TONE_SELECTED_CLASSES } from '@/components/mcs/tone'
import { PageHeader } from '@/components/mcs/page-header'
import { ListSkeleton } from '@/components/mcs/data-states'

// 路由表静态引用设置壳；子面板按需加载，避免所有页面都下载连接表单和通知配置。
const DevicePanel = lazy(() =>
  import('./components/device-panel').then((m) => ({ default: m.DevicePanel })),
)
const NotificationsPanel = lazy(() =>
  import('./components/notifications-panel').then((m) => ({ default: m.NotificationsPanel })),
)
const AccountPanel = lazy(() =>
  import('./components/account-panel').then((m) => ({ default: m.AccountPanel })),
)
const DataPanel = lazy(() =>
  import('./components/data-panel').then((m) => ({ default: m.DataPanel })),
)
const AboutSettings = lazy(() =>
  import('./components/about-settings').then((m) => ({ default: m.AboutSettings })),
)
const WebhookSettings = lazy(() => import('@/features/webhooks/webhook-page'))

/** 子页 chunk 加载占位：内容区骨架，切页时不留整块空白 */
function PanelFallback() {
  return (
    <div role="status" aria-label="设置内容加载中">
      <ListSkeleton rows={3} />
    </div>
  )
}

/**
 * 子导航项（五项）。分组判据是**换设备跟不跟过来**：浏览器本地偏好（连接与外观）／
 * 服务端账号（登录与密码）／服务端偏好（通知）／面板自身去留（数据与卸载）／
 * 版本更新（关于）。操作记录是数据页，入口在侧栏底部辅助区。
 */
const SUB_NAV: { to: string; label: string; icon: LucideIcon }[] = [
  { to: '/settings/device', label: '连接与外观', icon: Laptop },
  { to: '/settings/account', label: '登录与密码', icon: ShieldCheck },
  { to: '/settings/notifications', label: '通知', icon: BellRing },
  { to: '/settings/data', label: '数据与卸载', icon: HardDrive },
  { to: '/settings/about', label: '关于', icon: Info },
]

export function SettingsPage() {
  const { pathname } = useLocation()
  // 页面头标题随当前子路由（与其他列表页统一 22px 主标题层级）
  const current = SUB_NAV.find((item) => pathname.startsWith(item.to)) ?? SUB_NAV[0]

  return (
    <div className="@container h-full p-4">
      {/* 侧栏占 200px，表单至少留 552px；窄屏文字导航自然换行，不用横滑找入口。 */}
      <div className="flex h-full min-h-0 flex-col gap-3 @3xl:flex-row @3xl:gap-4">
        <nav
          aria-label="设置子导航"
          className="flex shrink-0 flex-wrap gap-1 border-b border-mcs-border-muted pb-2 @3xl:w-50 @3xl:flex-col @3xl:flex-nowrap @3xl:self-start @3xl:border-b-0 @3xl:pb-0"
        >
          <p className="hidden px-2.5 py-1.5 text-mcs-xs font-semibold text-mcs-text-muted @3xl:block">
            设置
          </p>
          {SUB_NAV.map(({ to, label, icon: Icon }) => {
            const active = pathname.startsWith(to)
            return (
              <Link
                key={to}
                to={to}
                title={label}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex min-h-9 flex-auto items-center justify-center gap-2 rounded-mcs-sm border px-2 text-mcs-xs whitespace-nowrap transition-colors @3xl:min-h-10 @3xl:justify-start @3xl:px-2.5 @3xl:text-mcs-sm',
                  active
                    ? `${TONE_SELECTED_CLASSES} font-semibold`
                    : 'border-transparent font-medium text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default',
                )}
              >
                <Icon className="hidden size-4 shrink-0 @3xl:block" aria-hidden />
                <span>{label}</span>
              </Link>
            )
          })}
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <PageHeader title={current?.label} />
          <div key={pathname} className="@container min-h-0 flex-1 overflow-y-auto">
            <div className="max-w-4xl pb-4 wrap-anywhere">
              <Outlet />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── 子页薄封装（子路由组件） ──

/** 连接与外观子页（面板连接 + 界面偏好，两项都只落浏览器 localStorage） */
export function DeviceSettingsPage() {
  return (
    <Suspense fallback={<PanelFallback />}>
      <DevicePanel />
    </Suspense>
  )
}

/** 登录与密码子页（管理员密码 / 会话管理 / 登出 / 两步验证 / 传输加密） */
export function AccountSettingsPage() {
  return (
    <Suspense fallback={<PanelFallback />}>
      <AccountPanel />
    </Suspense>
  )
}

/** 区分站内提醒与外部推送；独立的 /webhooks 也使用同一份通道管理。 */
export function NotificationSettingsLayout() {
  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="通知设置子页" className="flex items-center gap-1">
        {[
          { to: '/settings/notifications', label: '站内提醒', end: true },
          { to: '/settings/notifications/external', label: '外部推送', end: false },
        ].map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            className={({ isActive }) =>
              cn(
                'rounded-mcs-sm border px-3 py-2 text-mcs-sm transition-colors',
                isActive
                  ? `${TONE_SELECTED_CLASSES} font-semibold`
                  : 'border-transparent font-medium text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default',
              )
            }
          >
            {item.label}
          </NavLink>
        ))}
      </nav>
      <Outlet />
    </div>
  )
}

/** 站内提醒（按后果选，显式保存到服务端偏好） */
export function NotificationsSettingsPage() {
  return (
    <Suspense fallback={<PanelFallback />}>
      <NotificationsPanel />
    </Suspense>
  )
}

/** 外部推送（Webhook 通道管理，嵌在设置壳里复用唯一页头与滚动区） */
export function ExternalPushSettingsPage() {
  return (
    <Suspense fallback={<PanelFallback />}>
      <WebhookSettings embedded />
    </Suspense>
  )
}

/** 数据与卸载子页（面板自身去留） */
export function DataSettingsPage() {
  return (
    <Suspense fallback={<PanelFallback />}>
      <DataPanel />
    </Suspense>
  )
}

/**
 * 关于子页：静态介绍 + 版本更新。
 *
 * 版本更新跟着「关于」走：它回答的是「这台面板在跑什么版本、该不该换」，
 * 与「数据与卸载」的数据去留是两件事。更新流程有持续状态（等面板重启），
 * 故必须是页面而不是弹窗——关掉弹窗就看不到进度，也没人提醒刷新。
 */
export function AboutSettingsPage() {
  return (
    <Suspense fallback={<PanelFallback />}>
      <AboutSettings />
    </Suspense>
  )
}
