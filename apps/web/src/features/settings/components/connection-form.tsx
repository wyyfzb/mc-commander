/**
 * ConnectionForm —— 连接配置表单
 * - 设置页（settings）：顶部状态行（真实连通证据 → success 状态点）+ 中性容器表单
 * - onboarding：任务标题与面板由入口外壳提供，保存后调用 onSaved
 * - 单输入语义：面板地址为含协议端口的完整 URL
 * - 公网 http 明文传输警告（needsHttpPlaintextWarning → ConfirmDialog danger，
 *   用户确认后仍可继续；局域网/本机地址不打扰）
 * - 测试连接：用表单值临时构造 config 调 GET /api/v1/overview，不写 store；
 *   保存才 setConfig（normalizeBaseUrl 默认 https + 去尾斜杠）
 * - API Key 轮换入口的可见性由服务端能力探测（GET /auth/capabilities 的 apiKeyEnabled）决定：
 *   开关关闭时隐藏入口，未知态（加载中/探测失败）保持可见
 * - 设计纪律：实底卡片（bg-mcs-bg-muted）+ --mcs-* token；禁硬编码色值/间距/圆角
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  Info,
  Loader2,
  MonitorSmartphone,
  RefreshCw,
  Save,
  Wifi,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Card } from '@/components/mcs/card'
import { InfoHint } from '@/components/mcs/info-hint'
import { SettingsSectionCard as SectionCard, SettingsSectionHeader } from './settings-section-card'
import { cn } from '@/lib/utils'
import { ApiError, apiPost, apiRequest, type ConnectionConfig } from '@/api/client'
import type { OverviewData } from '@/api/types'
import { ErrorCode, getFriendlyErrorText } from '@/api/errors'
import { useApiKeyCapabilities } from '@/api/queries'
import {
  normalizeBaseUrl,
  needsHttpPlaintextWarning,
  panelAddress,
  panelShareAddress,
  parseConnectionConfig,
  serializeConnectionConfig,
  sessionAppliesToPanel,
} from '@/lib/mc-connection'
import { copyText } from '@/lib/clipboard'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useAuthStore } from '@/stores/auth'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import type { ConnectionFormProps } from './contracts'

type ConnectionAction = 'save' | 'test'
type ConnectionFeedback =
  | { kind: 'tested'; latencyMs: number }
  | { kind: 'connected'; latencyMs?: number }
  | { kind: 'unsaved' }
  | { kind: 'error'; message: string }

/** 地址停止输入后多久视为落定（能力探测的取值点；见 formFields 上方注释） */
const ADDRESS_SETTLE_DELAY_MS = 300

/**
 * API Key 的凭据定位（浮层正文，逐条对应代码行为：单例全局 / 无过期 / 权限等同管理员 /
 * 可整体关闭）。常驻会与地址行、会话提示挤在同一栏，故降级为输入框旁的信息入口。
 */
const API_KEY_MODEL_HINT =
  'API Key 是没有登录会话的客户端（自动化脚本、外部集成）用的机器凭据：单例全局、无过期、权限等同于管理员（可访问全部接口），轮换后旧 Key 立即失效；在服务端 .env 设 API_KEY_ENABLED=false 可整体关闭该通道。'

export function ConnectionForm({
  variant = 'settings',
  bare = false,
  onSaved,
}: ConnectionFormProps) {
  const storedBaseUrl = useConnectionStore((s) => s.baseUrl)
  const storedApiKey = useConnectionStore((s) => s.apiKey)
  const status = useConnectionStore((s) => s.status)
  /** 浏览器登录会话（与 API Key 并列的第二条凭据；**属于本地址时**才具备连接能力） */
  const session = useAuthStore((s) => s.session)

  const [{ baseUrl: url, apiKey }, setDraft] = useState({
    baseUrl: storedBaseUrl,
    apiKey: storedApiKey,
  })
  /**
   * 能力探测专用的稳定地址：逐击键的中间态（`h`、`192.168.1.100:` …）各自都是一个新
   * query key，逐击键取值最坏发「按键数」发（27 字符地址：门槛挡掉 scheme 前 8 个中间态后实发 19 发）。
   * 停止输入 ADDRESS_SETTLE_DELAY_MS 后落定。
   */
  const settledUrl = useDebouncedValue(url, ADDRESS_SETTLE_DELAY_MS)
  const [showApiKey, setShowApiKey] = useState(false)
  const [activeAction, setActiveAction] = useState<ConnectionAction | 'rotate' | null>(null)
  const [pendingAction, setPendingAction] = useState<ConnectionAction | null>(null)
  const [feedback, setFeedback] = useState<ConnectionFeedback | null>(null)
  const [rotationUnsaved, setRotationUnsaved] = useState(false)
  const [showKeyError, setShowKeyError] = useState(false)
  const busy = activeAction !== null
  const testing = activeAction === 'test'
  const saving = activeAction === 'save'
  const rotating = activeAction === 'rotate'
  /** 粘贴导入区是否展开（默认收起：它是「换设备/帮别人配」的旁路，不是每次配置都要走） */
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importError, setImportError] = useState('')

  /** 未保存修改（与 store 对比） */
  const dirty = url !== storedBaseUrl || apiKey !== storedApiKey
  // 服务端轮换已生效时，表单与内存一致，但地址仍可能没有保存。
  const guard = useUnsavedGuard(dirty || rotationUnsaved)

  // 确认离开到路由卸载之间仍可能收到回执；只作废普通保存，服务端轮换必须兑现。
  const saveVersion = useRef(0)
  const leaveDecision = useRef<Promise<void> | null>(null)
  function discardSave() {
    saveVersion.current += 1
  }
  useLayoutEffect(() => discardSave, [])

  // 确认框关闭后再提交，避免成功回执替用户作决定。
  useLayoutEffect(() => {
    if (!guard.isBlocked || !saving) return
    let resume: () => void
    leaveDecision.current = new Promise<void>((resolve) => {
      resume = resolve
    })
    return () => {
      leaveDecision.current = null
      resume()
    }
  }, [guard.isBlocked, saving])

  function editDraft(next: ConnectionConfig) {
    setDraft(next)
    setFeedback(null)
    setShowKeyError(false)
  }

  /**
   * 会话对本表单地址是否有效（令牌只对签发它的面板发；换地址即改用 API Key 通道）。
   * 用表单地址而非已存地址：用户改到别的面板时，提示与校验都要跟着走。
   */
  const sessionApplies = sessionAppliesToPanel(session, url)
  const foreignSession = Boolean(session?.token) && !sessionApplies

  /**
   * API Key 通道是否开放（服务端部署开关 API_KEY_ENABLED）。按**表单草稿**取面板身份与
   * 凭据：用已存值会让「填完 Key 才拿到真实答案」的路径失效。
   *
   * 地址取**停止输入后落定**的值（防抖；见 ADDRESS_SETTLE_DELAY_MS）：逐击键取值会打出「按键数」
   * 发请求（门槛再挡掉 scheme 前的中间态），落定点的语义也正是「用户已经指明了面板」。
   *
   * 轮换入口的隐藏条件有两个：① 已知态下 `data?.apiKeyEnabled === false`（通道关闭）；
   * ② onboarding 语境（那是「粘贴部署输出的一次性 Key 后进面板」的流程，轮换紧贴输入框，
   * 误触即让刚粘贴的 Key 立刻作废）——轮换属凭据管理，归设置页；此处不提供不等于无处可做，
   * 连上后面板设置页即在同一位置提供该入口。
   * 加载中、请求失败、响应不可判读（未知态）一律保持可见——隐藏是不可自证的，误隐藏会让用户
   * 以为没有该能力且无从恢复；误显示的最坏结果只是点到一次 fail-closed 的 403（已有通道关闭文案）。
   * 通道关闭时凭据本身仍可能有效（Key 照常可粘贴，只是无 API Key 鉴权通道），故输入框不隐藏。
   */
  // 地址防抖期间不探测：新草稿的 Key 不能与上一个面板的地址配对。
  const capabilities = useApiKeyCapabilities(settledUrl === url ? url : '', apiKey)
  const apiKeyChannelDisabled = capabilities.data?.apiKeyEnabled === false

  /** 实时通道在线状态——与顶栏状态点同源（见 layouts/app-topbar.tsx 的 indicator） */
  const socketConnected = useServerStore((s) => s.socketConnected)

  // 实时通道和凭据状态属于已应用的配置，不能替未保存的草稿证明连通性。
  const tested = feedback?.kind === 'tested'
  const unsaved = feedback?.kind === 'unsaved'
  const isConnected = tested || feedback?.kind === 'connected' || (!dirty && socketConnected)
  const idleLabel = !dirty && status === 'ready' ? '凭据已配置' : '未连接'
  const statusLabel = tested
    ? '连接成功'
    : isConnected
      ? '已连接'
      : unsaved
        ? '配置未保存'
        : idleLabel
  const keyMissing = !sessionApplies && apiKey.trim() === ''
  const keyError = showKeyError && keyMissing
  const saveLabels =
    variant === 'onboarding'
      ? { idle: '连接并进入面板', busy: '连接中...' }
      : { idle: '保存连接', busy: '保存中...' }

  /**
   * 当前站点的面板身份（会话签发面板用的同一口径）。
   * 空地址＝同源，取当前站点根；复制配置时用它把「留空」落成别的设备能解析的绝对地址。
   */
  const currentPanelAddress = panelAddress('')
  /** null = 当前是本机地址，别的设备访问不到，卡片改为指路到服务器 IP */
  const shareAddress =
    typeof window === 'undefined'
      ? null
      : panelShareAddress({ origin: window.location.origin, hostname: window.location.hostname })

  /* 「从其他设备访问」段的标题说明：bare 与自带卡片两种形态共用同一份，
     差别只在外面套不套卡片面 */
  const shareDescription =
    shareAddress === null
      ? '当前地址只有这台机器能打开，其他设备需要一个服务器地址'
      : '在手机、另一台电脑的浏览器里打开下面这个地址，即可管理同一个面板'

  function ensureFilled(): boolean {
    setShowKeyError(keyMissing)
    return !keyMissing
  }

  async function runConnection(action: ConnectionAction) {
    const config = { baseUrl: normalizeBaseUrl(url), apiKey }
    const version = saveVersion.current
    setActiveAction(action)
    setFeedback(null)
    const t0 = performance.now()
    let latencyMs: number
    try {
      // 探测目标可能是别的面板，不因它返回 40103 就拆掉当前会话。
      await apiRequest<OverviewData>('/api/v1/overview', config, {
        method: 'GET',
        ignoreSessionExpiry: true,
      })
      latencyMs = Math.round(performance.now() - t0)
      if (action === 'save' && leaveDecision.current) await leaveDecision.current
      if (version !== saveVersion.current) return
    } catch (e) {
      const reason =
        e instanceof ApiError
          ? e.code === ErrorCode.AUTH_SESSION_EXPIRED && sessionApplies
            ? '当前地址的登录会话已过期：退出登录后重新登录该面板即可继续'
            : getFriendlyErrorText(e)
          : '连接失败，请检查配置'
      setFeedback({
        kind: 'error',
        message: `${action === 'test' ? '连接测试' : '保存'}失败：${reason}`,
      })
      return
    } finally {
      setActiveAction(null)
    }

    if (action === 'test') {
      setFeedback({ kind: 'tested', latencyMs })
      return
    }
    if (!useConnectionStore.getState().setConfig(config, 'required')) {
      setFeedback({ kind: 'unsaved' })
      return
    }
    // onSaved 会立即导航，须先让未保存守卫看到规范化后的地址和写入结果。
    flushSync(() => {
      setDraft(config)
      setRotationUnsaved(false)
      setFeedback({ kind: 'connected', latencyMs })
    })
    toast.success('面板地址已保存')
    onSaved?.()
  }

  function handleConnection(action: ConnectionAction) {
    if (!ensureFilled()) return
    if (needsHttpPlaintextWarning(normalizeBaseUrl(url))) {
      setPendingAction(action)
      return
    }
    void runConnection(action)
  }

  /**
   * 复制当前连接配置。**只复制表单里的值，不读 store**：
   * 用户此刻看到的地址/Key 就是他想给出去的那份，读 store 会在「改完未保存」时
   * 复制出与他眼前所见不符的旧配置。
   */
  async function handleCopyConfig() {
    if (!ensureFilled()) return
    // 地址留空＝同源，只有本机能解析；复制给别的设备必须写绝对地址，否则那边导入解析不出面板
    const target = normalizeBaseUrl(url) || currentPanelAddress
    // copyText 内部降级 execCommand，且绝不抛异常（HTTP 非安全上下文也可用）
    const ok = await copyText(serializeConnectionConfig({ baseUrl: target, apiKey }))
    if (ok) {
      toast.success('连接配置已复制', {
        description: apiKey
          ? '粘贴到另一台设备的「粘贴导入」即可，注意它含 API Key 明文'
          : '仅复制了面板地址，不含登录凭据。',
        duration: 4000,
      })
    } else {
      toast.error('复制失败，请手动选中复制')
    }
  }

  /** 复制当前面板地址（不带任何凭据：给的是「去哪」，不是「以什么身份进」） */
  async function handleCopyPanelAddress() {
    if (shareAddress === null) return
    const ok = await copyText(shareAddress)
    if (ok) toast.success('地址已复制')
    else toast.error('复制失败，请手动选中复制')
  }

  /** 该段内容（两种形态共用）：地址缺省时指路，有地址时给可复制的值 */
  const shareBody =
    shareAddress === null ? (
      <NoticeBanner variant="info" icon={Info}>
        本机地址只有这台机器能打开。用服务器的公网或内网 IP 重新打开面板后，这里会显示可分享的地址。
      </NoticeBanner>
    ) : (
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-mcs-sm bg-mcs-bg-inset px-2.5 py-2 font-mono text-mcs-sm text-mcs-text-default">
          {shareAddress}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void handleCopyPanelAddress()}
        >
          <Copy className="size-3.5" aria-hidden />
          复制地址
        </Button>
      </div>
    )

  /** 导入只填表，提交时自动测试。 */
  function handleImport() {
    const parsed = parseConnectionConfig(importText)
    if (!parsed) {
      setImportError('没找到面板地址：粘贴的内容里要有一行「面板地址: https://…」')
      return
    }
    editDraft(parsed)
    setImportError('')
    setImportText('')
    setImportOpen(false)

    /* 导入的 Key 可能是**已被管理员关闭的通道**（服务端 .env API_KEY_ENABLED=false）：
       那时它填了也连不上，而失败会以「凭据无效」的形式出现——与「Key 打错了」不可区分。
       能力探测（POST /instances 之前的 GET /auth/capabilities）能提前告诉我们这一点，
       故这里据实说明，而不是让用户去猜是不是自己抄错了。
       注意地址是刚填进去的，探测结果对应的是**旧地址**——故只在地址未变时才据此提示。 */
    if (parsed.apiKey !== '' && apiKeyChannelDisabled && parsed.baseUrl === storedBaseUrl) {
      toast.warning('已填入，但当前面板已关闭 API Key 通道', {
        description:
          '该 Key 会被服务端拒绝（与「Key 无效」表现相同）。若你还有登录会话可用，清空 Key 也能连。',
        duration: 6000,
      })
      return
    }

    toast.success(
      parsed.apiKey === '' ? '已填入面板地址（未含 API Key）' : '已填入面板地址与 API Key',
      {
        description: `尚未保存。点击「${saveLabels.idle}」会自动测试连接并保存地址。`,
        duration: 4000,
      },
    )
  }

  /**
   * 重新生成 API Key：服务端轮换后旧 Key 立即失效，必须同步写入 store，
   * 否则后续请求全部 401（新 Key 由服务端刚生成，无需再走测试连接）
   */
  async function handleRotate() {
    if (!ensureFilled()) return
    setActiveAction('rotate')
    setFeedback(null)
    try {
      const baseUrl = normalizeBaseUrl(url)
      const res = await apiPost<{ apiKey: string }>('/api/v1/rotate-key', { baseUrl, apiKey }, {})
      const next = { baseUrl, apiKey: res.apiKey }
      const persisted = useConnectionStore.getState().setConfig(next)
      setDraft(next)
      setFeedback({ kind: 'connected' })
      setRotationUnsaved(!persisted)
      if (persisted)
        toast.success('新 API Key 已生成并启用，旧 Key 已失效。请在刷新或关闭页面前备份新 Key')
    } catch (e) {
      if (e instanceof ApiError) toast.error(`生成失败：${getFriendlyErrorText(e)}`)
      else toast.error('重新生成失败，请检查连接配置')
    } finally {
      setActiveAction(null)
    }
  }

  function confirmContinue() {
    setPendingAction(null)
    if (pendingAction) void runConnection(pendingAction)
  }

  const formFields = (
    <>
      <div className="flex flex-col gap-2">
        <Label htmlFor="connection-url">面板地址</Label>
        <Input
          id="connection-url"
          value={url}
          disabled={busy}
          onChange={(e) => {
            const baseUrl = e.target.value
            editDraft({
              baseUrl,
              apiKey: panelAddress(baseUrl) === panelAddress(url) ? apiKey : '',
            })
          }}
          aria-describedby="connection-url-hint"
          placeholder="https://192.168.1.100:25566"
          autoComplete="off"
          spellCheck={false}
        />
        <p id="connection-url-hint" className="text-mcs-xs text-mcs-text-muted">
          留空即用当前地址。连接其他面板时，填写完整的 HTTP 或 HTTPS 地址，并重新输入对应的 Key。
        </p>
        {foreignSession && (
          <NoticeBanner variant="info" icon={Info}>
            当前登录会话属于 <span className="font-mono break-all">{session?.issuedFor}</span>
            ，本地址将改用 API Key 鉴权（不会因此退出登录）。如需以登录会话管理该面板，
            请先退出登录，再用该地址登录。
          </NoticeBanner>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <Label htmlFor="connection-api-key">API Key</Label>
            {!apiKeyChannelDisabled && (
              <InfoHint label="API Key 说明">
                {sessionApplies
                  ? '已登录：浏览器用登录会话鉴权，此处可留空。'
                  : '当前地址没有可用的登录会话：必须填写 API Key 才能连接。'}
                {API_KEY_MODEL_HINT}
              </InfoHint>
            )}
          </div>
          {!apiKeyChannelDisabled && variant !== 'onboarding' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void handleRotate()}
              disabled={busy}
            >
              <RefreshCw className={cn('size-3.5', rotating && 'animate-spin')} aria-hidden />
              {rotating ? '生成中...' : '重新生成'}
            </Button>
          )}
        </div>
        <div className="relative">
          <Input
            id="connection-api-key"
            type={showApiKey ? 'text' : 'password'}
            value={apiKey}
            disabled={busy}
            aria-required={!sessionApplies}
            aria-invalid={keyError || undefined}
            aria-describedby={keyError ? 'connection-api-key-error' : undefined}
            onChange={(e) => editDraft({ baseUrl: url, apiKey: e.target.value })}
            placeholder="输入 API Key"
            autoComplete="off"
            spellCheck={false}
            className="pr-10"
          />
          <button
            type="button"
            onClick={() => setShowApiKey((v) => !v)}
            aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
            className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-mcs-text-muted transition-colors hover:text-mcs-text-default"
          >
            {showApiKey ? (
              <EyeOff className="size-4" aria-hidden />
            ) : (
              <Eye className="size-4" aria-hidden />
            )}
          </button>
        </div>
        {keyError && (
          <p id="connection-api-key-error" role="alert" className="text-mcs-xs text-mcs-error-fg">
            请填写 API Key
          </p>
        )}
        {apiKeyChannelDisabled && (
          <p className="flex items-center gap-1 text-mcs-xs text-mcs-text-muted">
            当前面板的部署配置已关闭 API Key 通道：Key 在 HTTP 与 WebSocket 上一律被拒绝。
            {/* 关闭原因与恢复路径收进浮层，行内只留状态与后果——两者是「填了也没用」的直接解释 */}
            <InfoHint label="API Key 通道关闭说明">
              {variant === 'onboarding'
                ? '本页不提供轮换入口（轮换属凭据管理，连接后在设置页可见）。'
                : '轮换入口已隐藏；值仍保留在服务端 .env，改回开启即恢复。'}
            </InfoHint>
          </p>
        )}
      </div>

      {rotationUnsaved && (
        <NoticeBanner variant="warning" role="alert">
          新 API Key 已生效，旧 Key 已失效，但面板地址未能保存到此浏览器。
          {unsaved && !dirty && '重试保存仍未成功。'}
          {dirty ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => editDraft({ baseUrl: storedBaseUrl, apiKey: storedApiKey })}
            >
              恢复新 Key 和地址
            </Button>
          ) : (
            '请在刷新或关闭页面前备份新 Key，检查网站存储权限和剩余空间后点击「保存连接」重试保存地址，无需重新生成。'
          )}
        </NoticeBanner>
      )}
      {unsaved && (!rotationUnsaved || dirty) && (
        <NoticeBanner variant="error" role="alert">
          连接测试通过，但面板地址未能保存到此浏览器。请检查网站存储权限和剩余空间，再点「
          {saveLabels.idle}」。
        </NoticeBanner>
      )}
      {feedback?.kind === 'error' && (
        <NoticeBanner variant="error" role="alert">
          {feedback.message}
        </NoticeBanner>
      )}
      {variant === 'onboarding' && tested && (
        <NoticeBanner variant="success">
          <span>连接成功</span>，尚未保存。点击「{saveLabels.idle}」继续。
        </NoticeBanner>
      )}

      <div
        className={
          variant === 'onboarding' ? 'flex flex-col gap-2 @xs:flex-row' : 'flex flex-wrap gap-2'
        }
      >
        <Button
          type="button"
          variant="outline"
          className={variant === 'onboarding' ? '@xs:flex-1' : 'flex-1'}
          onClick={() => handleConnection('test')}
          disabled={busy}
        >
          {testing ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Wifi className="size-4" aria-hidden />
          )}
          {testing ? '测试中...' : '测试连接'}
        </Button>
        <Button
          type="button"
          className={variant === 'onboarding' ? '@xs:flex-1' : 'flex-1'}
          onClick={() => handleConnection('save')}
          disabled={busy}
        >
          {saving ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Save className="size-4" aria-hidden />
          )}
          {saving ? saveLabels.busy : saveLabels.idle}
        </Button>
      </div>

      {/* 复制 / 粘贴导入：跨设备或多人共用同一面板时免手抄地址与 Key。
          两者都是「同一份配置换个载体」的辅助动作 → ghost，不占页面的次操作名额。 */}
      <div className="flex flex-wrap items-center gap-2 border-t border-mcs-border-muted pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void handleCopyConfig()}
          disabled={busy}
        >
          <Copy className="size-3.5" aria-hidden />
          复制配置
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setImportOpen((v) => !v)
            setImportError('')
          }}
          disabled={busy}
          aria-expanded={importOpen}
        >
          <ClipboardPaste className="size-3.5" aria-hidden />
          粘贴导入
        </Button>
        <InfoHint label="复制配置说明">
          {apiKey
            ? '复制出的文本含 API Key 明文，只应粘贴到你信任的设备；它相当于该面板的管理员凭据。'
            : '只复制面板地址，不含登录凭据。'}
        </InfoHint>
      </div>

      {importOpen && (
        <div className="flex flex-col gap-2">
          <Label htmlFor="connection-import">粘贴连接配置</Label>
          <Textarea
            id="connection-import"
            value={importText}
            disabled={busy}
            aria-invalid={importError ? true : undefined}
            aria-describedby={importError ? 'connection-import-error' : undefined}
            onChange={(e) => {
              setImportText(e.target.value)
              setImportError('')
            }}
            placeholder={['面板地址: https://192.168.1.100:25566', 'API Key: mc_…'].join('\n')}
            spellCheck={false}
            className="min-h-16 font-mono"
          />
          {importError && (
            <p id="connection-import-error" role="alert" className="text-mcs-xs text-mcs-error-fg">
              {importError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleImport}
              disabled={busy}
            >
              填入表单
            </Button>
            <span className="text-mcs-xs text-mcs-text-muted">只填入，不会自动保存。</span>
          </div>
        </div>
      )}
    </>
  )

  return (
    <div className="w-full">
      {variant === 'settings' && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-mcs-sm border border-mcs-border-container bg-mcs-bg-subtle px-4 py-2.5"
        >
          <span
            className={cn(
              'size-2 rounded-full',
              isConnected ? 'bg-mcs-success-fg' : 'bg-mcs-text-muted',
            )}
            aria-hidden
          />
          <span className="text-mcs-sm font-medium text-mcs-text-default">{statusLabel}</span>
          {feedback && 'latencyMs' in feedback && feedback.latencyMs != null && (
            <span className="text-mcs-xs text-mcs-text-muted">
              延迟 {feedback.latencyMs}ms{tested && dirty && ' · 尚未保存'}
            </span>
          )}
        </div>
      )}

      {bare ? (
        // 调用方已有区块卡：这里只输出字段，不再套一层同款卡片面
        <div className={cn('flex flex-col gap-4', variant === 'settings' && 'mt-4')}>
          {formFields}
        </div>
      ) : (
        <Card
          as="div"
          size="panel"
          className={cn('flex flex-col gap-4', variant === 'settings' && 'mt-4')}
        >
          {formFields}
        </Card>
      )}

      {variant === 'settings' && (
        <div className="mt-4">
          {/* bare：调用方已是区块卡，本段只出区块头 + 内容，不再套第二层卡片面 */}
          {bare ? (
            <>
              <SettingsSectionHeader
                icon={MonitorSmartphone}
                title="从其他设备访问"
                description={shareDescription}
              />
              {shareBody}
            </>
          ) : (
            <SectionCard
              icon={MonitorSmartphone}
              title="从其他设备访问"
              description={shareDescription}
            >
              {shareBody}
            </SectionCard>
          )}
        </div>
      )}

      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingAction(null)
        }}
        title="明文传输警告"
        description="您正在通过 HTTP（非加密）连接公网服务器，API Key 与数据将以明文传输，存在被窃听的风险。建议改用 HTTPS 或确保目标地址可信。确定要继续吗？"
        confirmText="仍然继续"
        cancelText="取消"
        danger
        onConfirm={confirmContinue}
      />

      {/* 未保存修改守卫：切子页/切页面弹确认 */}
      <ConfirmDialog
        open={guard.isBlocked}
        onOpenChange={(open) => !open && guard.cancel()}
        title="连接配置尚未保存"
        description="离开页面将丢失未保存的连接配置修改，确定离开吗？"
        confirmText="放弃修改并离开"
        cancelText="留下"
        danger
        onConfirm={() => {
          discardSave()
          guard.proceed()
        }}
      />
    </div>
  )
}
