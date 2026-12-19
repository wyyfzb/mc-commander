/** 登录方式由面板探测结果决定；仅在探测失败时提供另址连接入口。 */
import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams, Link } from 'react-router'
import {
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  KeyRound,
  Loader2,
  RefreshCw,
  ServerOff,
  Server,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { AccessShell } from '@/layouts/access-shell'
import { IconButton } from '@/components/mcs/icon-button'
import { copyText } from '@/lib/clipboard'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { InfoHint } from '@/components/mcs/info-hint'
import { Label } from '@/components/ui/label'
import { PasswordInput } from '@/components/ui/password-input'
import { cn } from '@/lib/utils'
import { panelAddress } from '@/lib/mc-connection'
import { fetchAuthStatus, login, setupPassword } from '@/api/auth'
import { ApiError, NetworkError } from '@/api/client'
import { ErrorCode, getFriendlyErrorText } from '@/api/errors'
import {
  SECOND_FACTOR_HINT,
  SECOND_FACTOR_PLACEHOLDER,
  SECOND_FACTOR_SHAPE_HINT,
  isSecondFactorSubmittable,
  sanitizeSecondFactorInput,
} from '@/lib/second-factor'
import { useAuthStore } from '@/stores/auth'
import { useConnectionStore } from '@/stores/connection'
import {
  assessPasswordStrength,
  STRENGTH_BAR_STYLES,
  STRENGTH_TEXT_STYLES,
} from '@/lib/password-strength'

type Phase = 'probing' | 'setup' | 'login' | 'unreachable'

/** 服务端 AUTH_SETUP_TOKEN_INVALID：公网部署开启了首访设密所有权证明 */
const AUTH_SETUP_TOKEN_INVALID_CODE = 40104

/**
 * 封禁文案（42901）。锁定时长由服务端 AUTH_LOGIN_LOCK_MS 决定、不回传，故这里只说量级
 * 与下一步动作，不编造一个精确倒计时去误导用户。
 */
function lockoutMessage(hadSecondFactor: boolean): string {
  const scope = hadSecondFactor ? '密码或验证码' : '密码'
  return `${scope}错误次数过多，登录已被暂时锁定（通常约 5 分钟），请稍后再试；锁定期间请勿反复提交。`
}

/** 强度条（4 段，score 决定填充段数与色阶） */
function StrengthBar({ score, label }: { score: number; label: string }) {
  return (
    <div className="space-y-1.5" aria-live="polite">
      <div className="flex gap-1" aria-hidden>
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className={cn(
              'h-1 flex-1 rounded-full transition-colors duration-mcs-base',
              i < score ? STRENGTH_BAR_STYLES[score] : 'bg-mcs-border-muted',
            )}
          />
        ))}
      </div>
      <p className={cn('text-mcs-xs font-medium', STRENGTH_TEXT_STYLES[score])}>
        密码强度：{label}
        {score > 0 && score < 3 && '（建议混合大小写字母、数字与符号）'}
      </p>
    </div>
  )
}

function PanelDestination({ address }: { address: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  async function copyAddress() {
    const ok = await copyText(address)
    setCopied(ok)
    if (!ok) toast.error('复制失败，请手动选择面板地址复制')
  }
  return (
    <div className="flex min-w-0 items-center gap-2 border-y border-mcs-border-muted py-3 @xs:gap-3">
      <Server aria-hidden className="size-5 shrink-0 text-mcs-text-muted" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-2 text-mcs-xs text-mcs-text-muted">
          <span>面板地址</span>
          <span role="status">{copied ? '已复制' : null}</span>
        </div>
        <p className="select-all break-all font-mono text-mcs-sm font-medium">{address}</p>
      </div>
      <IconButton
        aria-label="复制面板地址"
        title="复制面板地址"
        onClick={() => void copyAddress()}
        className="text-mcs-text-muted"
      >
        {copied ? <Check className="text-mcs-success-fg" aria-hidden /> : <Copy aria-hidden />}
      </IconButton>
      {/* 供密码管理器按面板区分条目，不额外占用键盘焦点。 */}
      <input
        type="text"
        name="username"
        autoComplete="username"
        value={address}
        readOnly
        hidden
        tabIndex={-1}
      />
    </div>
  )
}

// 每次提交都产生独立的请求对象，允许原址重试；空串保留同源语义。
function probeTarget(input: string) {
  return { baseUrl: input.trim() ? panelAddress(input) : '' }
}

export function LoginPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const returnTo = searchParams.get('returnTo') ?? '/dashboard'

  const [phase, setPhase] = useState<Phase>('probing')
  const [baseUrlOpen, setBaseUrlOpen] = useState(false)
  // 草稿只在显式连接时生效。重试、登录与会话绑定始终指向已探测的面板。
  const [request, setRequest] = useState(() => probeTarget(useConnectionStore.getState().baseUrl))
  const { baseUrl } = request
  const [addressDraft, setAddressDraft] = useState(baseUrl)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  // 首访设密所有权证明：服务端返回 40104 时展示 SETUP_TOKEN 输入框
  const [needsSetupToken, setNeedsSetupToken] = useState(false)
  const [setupToken, setSetupToken] = useState('')
  /**
   * 第二因子（40105：密码已通过、服务端未签发会话）。
   * 就地展开验证码输入框——密码仍在 state 里原样保留，不跳页、不要求重输。
   */
  const [totpRequired, setTotpRequired] = useState(false)
  const [totpCode, setTotpCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState('')
  const strength = assessPasswordStrength(password)
  const targetPanelAddress = panelAddress(baseUrl)

  function probe(input: string) {
    setPhase('probing')
    setRequest(probeTarget(input))
  }

  useEffect(() => {
    let active = true
    void fetchAuthStatus(request.baseUrl).then(
      (status) => {
        if (!active) return
        setPhase(status.hasPassword ? 'login' : 'setup')
        setNeedsSetupToken(status.setupTokenRequired)
      },
      () => {
        if (active) setPhase('unreachable')
      },
    )
    return () => {
      active = false
    }
  }, [request])

  const handleAuthSuccess = (token: string, sessionId: string, expiresAt: string) => {
    const connection = useConnectionStore.getState()
    useAuthStore.getState().setSession({
      token,
      sessionId,
      expiresAt,
      issuedFor: targetPanelAddress,
    })
    if (baseUrl !== connection.baseUrl) connection.setConfig({ baseUrl })
    else connection.refreshStatus()
    toast.success(phase === 'setup' ? '管理员密码设置成功' : '登录成功')
    navigate(returnTo.startsWith('/') ? returnTo : '/dashboard', { replace: true })
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return

    if (phase === 'setup') {
      if (strength.score === 0) {
        setErrorText('密码至少需要 8 位')
        return
      }
      if (password !== confirmPassword) {
        setErrorText('两次输入的密码不一致')
        return
      }
      if (needsSetupToken && !setupToken.trim()) {
        setErrorText('请输入 SETUP_TOKEN（部署完成时输出的一次性令牌）')
        return
      }
    }
    if (!password) {
      setErrorText('请输入管理员密码')
      return
    }
    // 第二因子已展开后，空值/形状不符都不发请求：错误尝试在服务端计入登录失败封禁，
    // 拿必然失败的往返去换一句「格式不对」是净损失
    if (totpRequired) {
      if (!totpCode) {
        setErrorText('请输入认证器中的 6 位验证码，或一枚恢复码')
        return
      }
      if (!isSecondFactorSubmittable(totpCode)) {
        setErrorText(SECOND_FACTOR_SHAPE_HINT)
        return
      }
    }

    setSubmitting(true)
    setErrorText('')
    try {
      const session =
        phase === 'setup'
          ? await setupPassword(baseUrl, password, needsSetupToken ? setupToken.trim() : undefined)
          : await login(baseUrl, password, totpRequired ? totpCode : undefined)
      handleAuthSuccess(session.token, session.sessionId, session.expiresAt)
    } catch (err) {
      if (err instanceof ApiError) {
        // 40911：探测到未设密后他人抢先设密 → 回登录模式重试
        if (err.code === 40911) {
          setPhase('login')
          setTotpRequired(false)
          setErrorText('管理员密码已被设置，请直接登录')
        } else if (err.code === AUTH_SETUP_TOKEN_INVALID_CODE) {
          // 40104：公网部署开启了首访设密所有权证明 → 展示 SETUP_TOKEN 输入框
          setNeedsSetupToken(true)
          setErrorText(err.message || 'SETUP_TOKEN 缺失或错误：请粘贴部署完成时输出的一次性令牌')
        } else if (err.code === ErrorCode.AUTH_TOTP_REQUIRED) {
          // 40105：密码已通过、仅缺第二因子。服务端此时未签发会话也未计失败，
          // 故这不是「错误」而是流程下一步——展开输入框，不用错误色播报
          setTotpRequired(true)
        } else if (err.code === ErrorCode.AUTH_TOTP_INVALID) {
          // 40106：第二因子错误（与密码错误 40102 分开提示）；清空已提交的码，避免原样重提
          setTotpRequired(true)
          setTotpCode('')
          setErrorText(getFriendlyErrorText(err))
        } else if (err.code === ErrorCode.AUTH_LOGIN_LOCKED) {
          // 42901：密码错与第二因子错共用同一封禁计数，文案随是否已进入第二因子区分
          setErrorText(lockoutMessage(totpRequired))
        } else if (err.code === ErrorCode.RATE_LIMITED) {
          // 42900：/api/ 通用洪泛限流（与登录失败计数无关）——复用封禁文案会把它
          // 谎报成「密码错误次数过多」，把限流说成凭据问题
          setErrorText('提交过于频繁，已被临时限流，请稍后再试（与密码是否正确无关）。')
        } else {
          setErrorText(getFriendlyErrorText(err))
        }
      } else if (err instanceof NetworkError) {
        setErrorText('网络连接失败，请检查面板地址与服务器状态')
      } else {
        setErrorText('操作失败，请重试')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const heading =
    phase === 'setup'
      ? '设置管理员密码'
      : phase === 'login'
        ? totpRequired
          ? '两步验证'
          : '管理员登录'
        : '连接面板'

  const description =
    phase === 'setup'
      ? '密码为 8–128 位，设置后自动登录。'
      : phase === 'probing'
        ? '正在确认面板的登录方式…'
        : phase === 'unreachable'
          ? '请核对面板地址和服务端运行状态。'
          : totpRequired
            ? '请输入认证器中的 6 位验证码或一次性恢复码。'
            : '请核对面板地址，再输入管理员密码。'

  return (
    <AccessShell
      title={heading}
      description={description}
      headline={phase === 'setup' ? '开启你的世界。' : '回到你的世界。'}
      footer={
        phase === 'login' &&
        !totpRequired && (
          <>
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="size-4" aria-hidden />
              会话默认 7 天有效，使用时自动续期
            </span>
            <InfoHint label="会话管理说明">
              可在「设置 → 登录与密码」中查看和下线设备。实际有效期与续期上限由面板配置决定。
            </InfoHint>
          </>
        )
      }
    >
      {/* 探测中骨架 */}
      {phase === 'probing' && (
        <div
          className="flex flex-col items-center gap-3 py-8"
          role="status"
          aria-label="正在探测面板状态"
        >
          <Loader2 className="size-6 animate-spin text-mcs-text-muted" aria-hidden />
          <div className="w-full space-y-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        </div>
      )}

      {/* 不可达错误态 */}
      {phase === 'unreachable' && (
        <div className="space-y-4">
          <NoticeBanner variant="error" form="card" icon={ServerOff} role="alert">
            <p className="font-semibold">连接失败</p>
            <p className="mt-1 break-all font-mono text-mcs-sm">{targetPanelAddress}</p>
            <p className="mt-1">请确认服务端已启动，默认端口为 25566。</p>
          </NoticeBanner>
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="flex-1" onClick={() => probe(baseUrl)}>
              <RefreshCw className="size-4" aria-hidden />
              重新探测
            </Button>
            {(baseUrl || (baseUrlOpen && addressDraft)) && (
              <Button
                type="button"
                variant="outline"
                className="flex-1"
                onClick={() => {
                  setAddressDraft('')
                  probe('')
                }}
              >
                恢复默认地址
              </Button>
            )}
          </div>
          {/* 「连接其他地址」入口仅出现在连接失败时（渐进披露，正常路径不出现） */}
          <div>
            <button
              type="button"
              onClick={() => setBaseUrlOpen((v) => !v)}
              aria-expanded={baseUrlOpen}
              className="flex min-h-7 items-center gap-1 text-mcs-sm font-medium text-mcs-text-muted transition-colors hover:text-mcs-text-default"
            >
              <ChevronDown className={cn('size-4', baseUrlOpen && 'rotate-180')} aria-hidden />
              尝试连接其他面板地址
            </button>
            {baseUrlOpen && (
              <div className="mt-2.5 space-y-2">
                <Label htmlFor="base-url" className="text-mcs-xs">
                  面板服务端地址（用于面板网页与服务端分开部署的场景）
                </Label>
                <form
                  className="flex flex-col gap-2 @xs:flex-row"
                  onSubmit={(event) => {
                    event.preventDefault()
                    probe(addressDraft)
                  }}
                >
                  <Input
                    id="base-url"
                    value={addressDraft}
                    onChange={(e) => setAddressDraft(e.target.value)}
                    placeholder="http://your-server:25566"
                    className="font-mono"
                  />
                  <Button type="submit" variant="outline" className="shrink-0">
                    连接
                  </Button>
                </form>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 设密 / 登录表单 */}
      {(phase === 'setup' || phase === 'login') && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-4 @xs:gap-5" noValidate>
          <PanelDestination address={targetPanelAddress} />
          {phase === 'setup' && needsSetupToken && (
            <div className="space-y-2">
              <div className="flex items-center gap-1">
                <Label htmlFor="setup-token">第 1 步 · 一次性令牌 SETUP_TOKEN</Label>
                <InfoHint label="部署保护说明">
                  该面板已开启部署保护：公网部署场景下需证明您是部署者
                  （令牌见部署脚本完成输出，用后即作废）。填好它再设置下面的管理员密码。
                </InfoHint>
              </div>
              <PasswordInput
                id="setup-token"
                revealLabels={{ show: '显示部署令牌', hide: '隐藏部署令牌' }}
                value={setupToken}
                onChange={(v) => {
                  setSetupToken(v)
                  setErrorText('')
                }}
                placeholder="粘贴部署输出中的 SETUP_TOKEN"
                autoComplete="off"
                autoFocus
              />
            </div>
          )}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <Label htmlFor="admin-password">
                {phase === 'setup' && needsSetupToken ? '第 2 步 · 管理员密码' : '管理员密码'}
              </Label>
              {phase === 'login' && !totpRequired && (
                <span className="text-mcs-xs text-mcs-text-muted">
                  <InfoHint variant="inline" label="忘记密码？">
                    请联系面板部署者。若由你部署，请在项目文档「升级 / 卸载 /
                    忘记密码」中查看重置说明。管理员密码无法通过网页找回。
                  </InfoHint>
                </span>
              )}
            </div>
            <PasswordInput
              id="admin-password"
              value={password}
              onChange={(v) => {
                setPassword(v)
                setErrorText('')
                // 输入框不锁定、也不清空：改密码后第二因子需要重走一次（服务端按当前密码判是否已启用），
                // 但已输入的验证码留着——它可能仍然有效，重新提交即可
              }}
              placeholder={phase === 'setup' ? '设置 8–128 位密码' : '输入密码'}
              autoComplete={phase === 'setup' ? 'new-password' : 'current-password'}
              // 设密且需令牌时，焦点应落在第 1 步的令牌框，密码框不再抢焦点
              autoFocus={!totpRequired && !(phase === 'setup' && needsSetupToken)}
            />
          </div>
          {phase === 'login' && totpRequired && (
            <div className="space-y-2">
              <Label htmlFor="totp-code">两步验证码</Label>
              <Input
                id="totp-code"
                value={totpCode}
                onChange={(e) => {
                  setTotpCode(sanitizeSecondFactorInput(e.target.value))
                  setErrorText('')
                }}
                placeholder={SECOND_FACTOR_PLACEHOLDER}
                // 一次性验证码的浏览器输入习惯：数字键盘 + 系统/密码管理器自动填充建议；
                // 不自动提交（onChange 里凑满 6 位就发请求会让「码还没看清」也算一次错误尝试）
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                spellCheck={false}
                className="font-mono"
              />
              <p className="text-mcs-xs text-mcs-text-muted">{SECOND_FACTOR_HINT}</p>
            </div>
          )}
          {phase === 'setup' && (
            <div className="space-y-2">
              <Label htmlFor="confirm-password">确认密码</Label>
              {/* 与上方「管理员密码」同走 PasswordInput：打字错位的风险恰恰落在第二次输入上，
                    只让第一个框能显隐等于把最容易核对的那半藏起来 */}
              <PasswordInput
                id="confirm-password"
                value={confirmPassword}
                onChange={(v) => {
                  setConfirmPassword(v)
                  setErrorText('')
                }}
                placeholder="再次输入密码"
                autoComplete="new-password"
              />
            </div>
          )}
          {phase === 'setup' && (password.length > 0 || confirmPassword.length > 0) && (
            <StrengthBar score={strength.score} label={strength.label} />
          )}

          {errorText && (
            <NoticeBanner variant="error" role="alert" icon={TriangleAlert}>
              {errorText}
            </NoticeBanner>
          )}

          <Button
            type="submit"
            size="lg"
            className="w-full font-semibold"
            disabled={submitting}
            aria-busy={submitting}
          >
            {submitting && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {phase === 'setup' ? '设置密码并登录' : totpRequired ? '验证并登录' : '登录'}
            {!submitting && <ArrowRight className="size-4" aria-hidden />}
          </Button>
        </form>
      )}
      <div className="flex items-center gap-3 text-mcs-xs text-mcs-text-muted">
        <span className="h-px flex-1 bg-mcs-border-muted" />或
        <span className="h-px flex-1 bg-mcs-border-muted" />
      </div>
      <Link
        to="/onboarding"
        className="-my-2 flex min-h-10 items-center justify-center gap-2 rounded-mcs-sm text-mcs-sm font-medium transition-colors hover:bg-mcs-state-hover"
      >
        <KeyRound className="size-4 text-mcs-text-muted" aria-hidden />
        使用 API Key 直连
      </Link>
    </AccessShell>
  )
}
