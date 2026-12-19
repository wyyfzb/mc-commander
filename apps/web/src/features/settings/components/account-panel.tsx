/**
 * AccountPanel —— 设置页「登录与密码」面板（安全主线）
 * - 当前身份卡：会话登录（Bearer）/ API Key 直连 双模式徽章 + 会话到期时间
 * - 修改密码：验旧密改新密；服务端踢其余会话保留当前（响应 kickedSessions）
 * - 未提交密码输入接入 useUnsavedGuard（与同页 connection-form 同模式），路由离开前确认
 * - 活跃会话列表：30s 轮询 + current 标记 + 踢单设备（ConfirmDialog）
 * - 登出：删除当前会话 → 清凭据 → 回登录页
 * API Key 直连用户：会话区块显示引导空态（建议改用会话登录），改密仍可用
 * 设计纪律：实底卡 + --mcs-* 语义 token + shadcn 基座
 */
import { useState } from 'react'
import { useNavigate } from 'react-router'
import {
  Clock,
  Fingerprint,
  KeyRound,
  Loader2,
  LogOut,
  MonitorSmartphone,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { DangerButton } from '@/components/mcs/danger-button'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { LoadingButton } from '@/components/mcs/loading-button'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { PasswordInput } from '@/components/ui/password-input'
import { StatusPill } from '@/components/mcs/status-pill'
import { SettingsSectionCard as SectionCard } from './settings-section-card'
import { TotpPanel } from './totp-panel'
import { HttpsPanel } from './https-panel'
import { ReadonlyCredentialPanel } from './readonly-credential-panel'

import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { EmptyState } from '@/components/mcs/empty-state'
import { queryKeys } from '@/api/queries'
import { changePassword, fetchSessions, kickSession, logout } from '@/api/auth'
import { ApiError } from '@/api/client'
import { getFriendlyErrorText } from '@/api/errors'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { useAuthStore } from '@/stores/auth'
import { useConnectionStore } from '@/stores/connection'
import { panelAddress, sessionAppliesToPanel } from '@/lib/mc-connection'
import { formatRelativeTime, formatStartTime as formatDateTime } from '@/lib/format'
import { clearLocalCredentials, logoutToastText } from '@/lib/logout'
import {
  assessPasswordStrength,
  STRENGTH_BAR_STYLES,
  STRENGTH_TEXT_STYLES,
} from '@/lib/password-strength'

/** 简易 UA 描述（浏览器名 + 移动端标记；服务端存原文，展示层简化） */
function describeUserAgent(ua: string | null): string {
  if (!ua) return '未知设备'
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '未知浏览器'
  const mobile = /Mobile|Android|iPhone/.test(ua) ? '（移动端）' : ''
  return `${browser}${mobile}`
}

export function AccountPanel() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const session = useAuthStore((s) => s.session)
  const apiKey = useConnectionStore((s) => s.apiKey)
  const baseUrl = useConnectionStore((s) => s.baseUrl)
  /**
   * 登录会话是否属于本面板：令牌只对签发它的面板有效，属于别面板时本页所有
   * 「会话」语义都要按 API Key 通道呈现，否则界面会声称一个用不上的登录态
   */
  const sessionApplies = sessionAppliesToPanel(session, baseUrl)
  const authed = Boolean(sessionApplies || apiKey)

  // ── 活跃会话（30s 轮询；API Key 直连时空态引导） ──
  const sessionsQuery = useQuery({
    queryKey: queryKeys.authSessions(),
    queryFn: () => fetchSessions({ baseUrl, apiKey }),
    enabled: authed,
    refetchInterval: 30_000,
  })

  // ── 修改密码表单 ──
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [changing, setChanging] = useState(false)
  const [changeError, setChangeError] = useState('')
  const strength = assessPasswordStrength(newPassword)

  /** 未提交的密码输入（三字段相对空初始值；提交成功清空后自动解除） */
  const passwordDirty = currentPassword !== '' || newPassword !== '' || confirmPassword !== ''
  // 未保存守卫：与同页 connection-form 同模式，切面板（子路由）/离开页面前弹确认
  const guard = useUnsavedGuard(passwordDirty)

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (changing) return
    if (!currentPassword) {
      setChangeError('请输入当前密码（未设密时留空）')
      return
    }
    if (strength.score === 0) {
      setChangeError('新密码至少需要 8 位')
      return
    }
    if (newPassword !== confirmPassword) {
      setChangeError('两次输入的新密码不一致')
      return
    }
    setChanging(true)
    setChangeError('')
    try {
      const res = await changePassword({ baseUrl, apiKey }, currentPassword, newPassword)
      toast.success(
        `密码已更新${res.kickedSessions > 0 ? `，已下线其他 ${res.kickedSessions} 个会话` : ''}`,
      )
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
    } catch (err) {
      setChangeError(getFriendlyErrorText(err))
    } finally {
      setChanging(false)
    }
  }

  // ── 踢单设备 ──
  const [kickTarget, setKickTarget] = useState<string | null>(null)
  const [kicking, setKicking] = useState(false)

  const handleKick = async () => {
    if (kickTarget == null) return
    setKicking(true)
    try {
      await kickSession({ baseUrl, apiKey }, kickTarget)
      toast.success('会话已下线')
      void queryClient.invalidateQueries({ queryKey: queryKeys.authSessions() })
    } catch (err) {
      if (err instanceof ApiError && err.code === 40103) {
        // 40103 已由 client.ts 全局处置（清会话 + 派发事件 → routes.tsx 决策跳登录页或保留 Key 续用）：
        // 此处不再自行清凭据——那会连本机 API Key 一并销毁，与「Key 顶上继续用」的通道语义相反
        // （自踢成功时服务端返回 200，此分支只在令牌已失效的竞态出现，刷新列表即可）
        void queryClient.invalidateQueries({ queryKey: queryKeys.authSessions() })
      } else {
        toast.error(`操作失败：${getFriendlyErrorText(err)}`)
      }
    } finally {
      setKicking(false)
      setKickTarget(null)
    }
  }

  // ── 登出 ──
  const [logoutOpen, setLogoutOpen] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)

  const handleLogoutLocal = (message: string) => {
    // 本机侧登出＝清空全部凭据（会话 + API Key），与会话被自己踢下线/顶栏登出同口径
    clearLocalCredentials()
    toast.info(message)
    navigate('/login', { replace: true })
  }

  const handleLogout = async () => {
    setLoggingOut(true)
    // 清 Key 与清会话是同一动作的两半，提示口径与顶栏一致（清到了就说清）
    const doneToast = logoutToastText(Boolean(useConnectionStore.getState().apiKey))
    try {
      if (sessionApplies) {
        await logout({ baseUrl, apiKey })
      }
      handleLogoutLocal(doneToast)
    } catch {
      // 服务端登出失败不阻塞本地登出（令牌已不可用）
      handleLogoutLocal(doneToast)
    } finally {
      setLoggingOut(false)
      setLogoutOpen(false)
    }
  }

  const sessions = sessionsQuery.data?.sessions ?? []

  return (
    <div className="space-y-4">
      {/* ── 当前身份 ── */}
      <SectionCard
        icon={Fingerprint}
        title="当前身份"
        description={
          <>
            当前面板：<span className="font-mono">{panelAddress(baseUrl)}</span>
            。管理员密码和两步验证对所有设备生效。
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2.5">
          {sessionApplies ? (
            <StatusPill tone="success" className="gap-1">
              <ShieldCheck className="size-3" aria-hidden />
              管理员会话
            </StatusPill>
          ) : (
            <StatusPill variant="outline" tone="warning" className="gap-1">
              <KeyRound className="size-3" aria-hidden />
              API Key 直连
            </StatusPill>
          )}
          {sessionApplies && session?.expiresAt && (
            <span className="inline-flex items-center gap-1 text-mcs-xs text-mcs-text-muted">
              <Clock className="size-3" aria-hidden />
              会话到期：{formatDateTime(session.expiresAt)}（活动自动续期）
            </span>
          )}
        </div>
        {!sessionApplies && (
          <NoticeBanner variant="warning" icon={TriangleAlert} className="mt-3">
            当前使用明文 API Key
            直连。建议退出后使用管理员密码登录（令牌仅存服务端摘要，传输/存储更安全）。
          </NoticeBanner>
        )}
      </SectionCard>

      {/* ── 修改密码 ── */}
      <SectionCard
        icon={KeyRound}
        title="修改管理员密码"
        description="修改成功后其他设备的会话将全部下线（当前浏览器保持登录）"
      >
        <form onSubmit={handleChangePassword} className="grid gap-4 @xl:grid-cols-3" noValidate>
          <div className="space-y-2">
            <Label htmlFor="current-password" className="text-mcs-xs">
              当前密码
            </Label>
            <PasswordInput
              id="current-password"
              value={currentPassword}
              onChange={setCurrentPassword}
              autoComplete="current-password"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-password" className="text-mcs-xs">
              新密码（8–128 位）
            </Label>
            <PasswordInput
              id="new-password"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="confirm-new-password" className="text-mcs-xs">
              确认新密码
            </Label>
            <PasswordInput
              id="confirm-new-password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
            />
          </div>

          {newPassword.length > 0 && (
            <div className="@xl:col-span-3">
              <div className="flex gap-1" aria-hidden>
                {[0, 1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className={`h-1 flex-1 rounded-full transition-colors duration-mcs-base ${
                      i < strength.score
                        ? STRENGTH_BAR_STYLES[strength.score]
                        : 'bg-mcs-border-muted'
                    }`}
                  />
                ))}
              </div>
              <p className={`mt-1 text-mcs-xs font-medium ${STRENGTH_TEXT_STYLES[strength.score]}`}>
                新密码强度：{strength.label}
                {strength.score > 0 && strength.score < 3 && '（建议混合大小写字母、数字与符号）'}
              </p>
            </div>
          )}

          {changeError && (
            <NoticeBanner variant="error" role="alert" className="@xl:col-span-3">
              {changeError}
            </NoticeBanner>
          )}

          <div className="@xl:col-span-3">
            <LoadingButton type="submit" loading={changing} disabled={!authed}>
              更新密码
            </LoadingButton>
          </div>
        </form>
      </SectionCard>

      {/* ── 两步验证（TOTP）挂靠向导 ── */}
      <TotpPanel baseUrl={baseUrl} apiKey={apiKey} authed={authed} />

      {/* ── 传输加密（内置 HTTPS 的根证书引导） ── */}
      <HttpsPanel baseUrl={baseUrl} apiKey={apiKey} authed={authed} />

      {/* ── 只读监控凭据（机器凭据生命周期） ── */}
      <ReadonlyCredentialPanel baseUrl={baseUrl} apiKey={apiKey} authed={authed} />

      {/* ── 活跃会话 ── */}
      <SectionCard
        icon={MonitorSmartphone}
        title="活跃会话"
        description="所有已登录设备；发现异常登录可立即下线（最长 7 天未活动自动过期）"
      >
        {sessionsQuery.isLoading ? (
          <div
            className="flex items-center justify-center gap-2 py-8 text-mcs-xs text-mcs-text-muted"
            role="status"
          >
            <Loader2 className="size-4 animate-spin" aria-hidden />
            正在加载会话列表…
          </div>
        ) : sessionsQuery.isError ? (
          <div className="flex flex-col items-center gap-1.5 py-8 text-center">
            <TriangleAlert className="size-6 text-mcs-error-fg" aria-hidden />
            <p className="text-mcs-xs text-mcs-error-fg">
              会话列表加载失败：{getFriendlyErrorText(sessionsQuery.error)}
            </p>
            <Button variant="outline" size="sm" onClick={() => void sessionsQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : sessions.length === 0 ? (
          /* 空态：EmptyState 收敛写法（同 backup-panel），dashed 孤例已消除 */
          <EmptyState
            icon={MonitorSmartphone}
            title={sessionApplies ? '暂无活跃会话' : '当前为 API Key 直连，暂无浏览器会话'}
            hint={sessionApplies ? undefined : '退出登录后通过密码登录，即可在此管理设备会话'}
          />
        ) : (
          <div className="max-h-96 overflow-y-auto rounded-mcs-sm border border-mcs-border-muted">
            <table className="w-full border-collapse text-left @max-xl:block @max-xl:[&>tbody]:block @max-xl:[&>tbody>tr]:grid">
              <thead className="@max-xl:sr-only">
                <tr className="border-b border-mcs-border-muted bg-mcs-bg-muted/60">
                  <th scope="col" className="h-9 px-2 text-mcs-xs font-medium text-mcs-text-muted">
                    设备
                  </th>
                  <th scope="col" className="h-9 px-2 text-mcs-xs font-medium text-mcs-text-muted">
                    IP 地址
                  </th>
                  <th scope="col" className="h-9 px-2 text-mcs-xs font-medium text-mcs-text-muted">
                    最后活跃
                  </th>
                  <th scope="col" className="h-9 px-2 text-mcs-xs font-medium text-mcs-text-muted">
                    到期时间
                  </th>
                  <th
                    scope="col"
                    className="h-9 w-10 px-2 text-right text-mcs-xs font-medium text-mcs-text-muted"
                  >
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr
                    key={s.id}
                    className="border-b border-mcs-border-subtle last:border-b-0 @max-xl:grid-cols-[minmax(0,1fr)_auto] @max-xl:gap-y-1 @max-xl:py-2 @max-xl:[&>td]:py-0.5"
                  >
                    <td className="px-2 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="text-mcs-xs font-medium text-mcs-text-default">
                          {describeUserAgent(s.userAgent)}
                        </span>
                        {s.current && (
                          <StatusPill variant="outline" tone="accent" className="text-mcs-xs">
                            本机
                          </StatusPill>
                        )}
                      </div>
                      <p
                        className="mt-0.5 max-w-52 truncate text-mcs-xs text-mcs-text-muted"
                        title={s.userAgent ?? undefined}
                      >
                        登录于 {formatDateTime(s.createdAt)}
                      </p>
                    </td>
                    <td className="col-span-full px-2 py-2.5 font-mono text-mcs-xs text-mcs-text-muted">
                      <span className="mr-2 font-sans @xl:hidden">IP 地址</span>
                      {s.ip ?? '—'}
                    </td>
                    <td className="col-span-full px-2 py-2.5 text-mcs-xs text-mcs-text-muted">
                      <span className="mr-2 @xl:hidden">最后活跃</span>
                      {formatRelativeTime(s.lastSeenAt)}
                    </td>
                    <td className="col-span-full px-2 py-2.5 text-mcs-xs text-mcs-text-muted">
                      <span className="mr-2 @xl:hidden">到期时间</span>
                      {formatDateTime(s.expiresAt)}
                    </td>
                    <td className="col-start-2 row-start-1 px-2 py-2.5 text-right">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`下线会话（${describeUserAgent(s.userAgent)}）`}
                        onClick={() => setKickTarget(String(s.id))}
                        className="text-mcs-text-muted hover:text-mcs-error-fg"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      {/* ── 登出 ── */}
      <SectionCard
        icon={LogOut}
        title="退出登录"
        description="清除本浏览器保存的全部凭据（登录会话与 API Key），下次访问需重新登录或重新配置连接"
      >
        <DangerButton
          type="button"
          size="sm"
          onClick={() => setLogoutOpen(true)}
          // 会话与 API Key 任一存在都可清（描述承诺的是「全部凭据」，那就得对两种凭据都可达）；
          // 这里问的是「本机有没有凭据可清」，故意**不用**面板判据（异面板会话也是本机凭据）
          disabled={!session?.token && !apiKey}
          title={session?.token || apiKey ? undefined : '本机已无凭据可清除'}
        >
          <LogOut className="size-3.5" aria-hidden />
          退出登录
        </DangerButton>
      </SectionCard>

      {/* 踢单设备确认 */}
      <ConfirmDialog
        open={kickTarget != null}
        onOpenChange={(open) => {
          if (!open) setKickTarget(null)
        }}
        title="下线该会话？"
        description={
          kickTarget != null && sessions.find((s) => String(s.id) === kickTarget)?.current
            ? '这是当前浏览器的会话，下线后需要重新登录。'
            : '该设备将被强制登出，需重新输入密码才能访问面板。'
        }
        confirmText="下线"
        danger
        loading={kicking}
        onConfirm={() => void handleKick()}
      />

      {/* 登出确认 */}
      <ConfirmDialog
        open={logoutOpen}
        onOpenChange={setLogoutOpen}
        title="退出登录？"
        description="将清除本浏览器保存的全部凭据（登录会话与 API Key），下次访问需重新登录或重新配置连接。"
        confirmText="退出登录"
        danger
        loading={loggingOut}
        onConfirm={() => void handleLogout()}
      />

      {/* 未提交密码守卫：切面板/离开页面前弹确认（同 connection-form 语义） */}
      <ConfirmDialog
        open={guard.isBlocked}
        onOpenChange={(open) => !open && guard.cancel()}
        title="密码修改尚未提交"
        description="离开页面将丢失未提交的密码输入，确定离开吗？"
        confirmText="放弃修改并离开"
        cancelText="留下"
        danger
        onConfirm={guard.proceed}
      />
    </div>
  )
}
