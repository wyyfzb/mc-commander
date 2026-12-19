import { useEffect, useId, useRef, useState } from 'react'
import {
  ArrowRight,
  Check,
  Loader2,
  Pencil,
  Play,
  Send,
  ShieldAlert,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { useMutation } from '@tanstack/react-query'
import { IconButton } from '@/components/mcs/icon-button'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  apiSendCommand,
  commandResponseText,
  COMMAND_DELIVERED_WITHOUT_RESPONSE,
} from '@/api/players'
import type { ConnectionConfig } from '@/api/client'
import {
  ErrorCode,
  getFriendlyErrorMessage,
  getFriendlyErrorText,
  isCommandUnconfirmed,
} from '@/api/errors'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { useTerminalStore } from '@/stores/terminal'
import { useCommandBus } from '@/stores/command-bus'
import { cn } from '@/lib/utils'
import {
  preferenceSaveError,
  usePanelPreferencesStore,
  writePreference,
} from '@/stores/panel-preferences'
import { useCommandHistory } from '@/api/queries'
import { completeCommands, iconForCommand, type CompletionItem } from '@/lib/mc-commands'
import { DEFAULT_COMMAND_PRESETS } from '@/lib/mc-command-presets'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { Card } from '@/components/mcs/card'

/**
 * 命令输入行
 * - `>` 前缀 + 回车/按钮发送；游戏回执与仅投递状态均插入终端
 * - / 开头触发补全（命令名前缀 / 参数子串，最多 10 条）
 * - ↑↓ 翻命令历史（读服务端 command_history，与审计页同源；连续重复去重；导航中保留草稿）
 * - 快捷 chips：5 默认 + 面板偏好，播放=立即发送，点主体=仅填充，X=删除
 * - RCON 未启用时显示降级横幅
 *
 * @design-system-ok: 补全下拉是 ARIA APG 的 combobox + listbox 手写实现，不是自造控件：
 * 焦点必须常驻输入框（终端输入不能中断），故用 aria-activedescendant 播报高亮项，
 * 而 ui/select 是「弹层接管焦点」的模型，装不下这个场景。全套语义已实现：
 * role=combobox + aria-expanded + aria-controls + aria-activedescendant，
 * listbox 的每个 option 有 aria-selected 与稳定 id，↑↓ 在列表内循环、Enter 取当前项。
 */

const HISTORY_LIMIT = 50

/** 命令历史条目状态 */
type CommandStatus = 'responded' | 'delivered' | 'failed' | 'unconfirmed'

export function CommandInput({
  active = true,
  compact = false,
}: {
  active?: boolean
  compact?: boolean
}) {
  const [showPresets, setShowPresets] = useState(false)
  const instanceId = useServerStore((s) => s.instanceId)
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const isStarting = status?.startupState === 'starting'
  const canSend = status?.isRunning === true && !isStarting
  const isRconConnected = status?.capabilities.rcon ?? false
  const pushEntry = useTerminalStore((s) => s.pushEntry)
  const [value, setValue] = useState('')
  /** 快捷指令列表直接派生自面板偏好：另存一份本地副本就会在拉取完成前读到默认值，
   *  此时保存会把默认值整份写回，覆盖用户已有指令 */
  const presets = usePanelPreferencesStore(
    (s) => s.remote?.commandPresets ?? DEFAULT_COMMAND_PRESETS,
  )
  const preferenceGeneration = usePanelPreferencesStore((s) => s.generation)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const inputRevisionRef = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const [completionAccepted, setCompletionAccepted] = useState(false)
  const updateValue = (next: string, acceptedCompletion = false) => {
    inputRevisionRef.current += 1
    setValue(next)
    setCompletionAccepted(acceptedCompletion)
  }
  /**
   * 命令历史：服务端 command_history 是唯一事实源（审计页读同一张表）。
   *
   * 发送后不重取——重取会打乱用户正在导航的位置，且新命令可能还没落库。
   * 本会话发过的命令另存一份，与最近一次服务端快照合并：服务端按 id 倒序返回，
   * 导航要时间正序，故先反转再追加本地未回流的那些。
   */
  const historyQuery = useCommandHistory({ page: 1, pageSize: HISTORY_LIMIT })
  const historyRef = useRef<string[]>([])
  /** 本会话发送的命令及其状态（服务端快照里可能还没有，且失败原因只有这里有） */
  const sessionStatusRef = useRef<Record<string, { status: CommandStatus; error?: string }>>({})
  /** 导航时的状态查询表（服务端快照 + 本会话记录合并后的结果） */
  const statusMapRef = useRef<Record<string, { status: CommandStatus; error?: string }>>({})
  useEffect(() => {
    const rows = historyQuery.data?.data
    if (!rows) return
    const ordered = [...rows].reverse().map((r) => r.command)
    const fromServer = new Set(ordered)
    const pending = Object.keys(sessionStatusRef.current).filter((c) => !fromServer.has(c))
    historyRef.current = [...ordered, ...pending].slice(-HISTORY_LIMIT)
    const map: Record<string, { status: CommandStatus; error?: string }> = {}
    for (const row of rows) {
      map[row.command] = row.success
        ? { status: row.response === null ? 'delivered' : 'responded' }
        : { status: 'failed', error: row.response ?? undefined }
    }
    statusMapRef.current = { ...map, ...sessionStatusRef.current }
  }, [historyQuery.data])
  /** 历史导航态：index=当前条目、draft=进入导航前的未发送输入 */
  const navRef = useRef<{ index: number; draft: string } | null>(null)
  /** 导航中当前条目的状态（用于显示状态指示器） */
  const [navStatus, setNavStatus] = useState<{ status: CommandStatus; error?: string } | null>(null)
  // 删除快捷指令经二次确认（待删命令全文；null=未发起）
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  // 快捷指令编辑态：editingIndex 指向正在改的那条（null=没有在改）；editMode 是整块编辑开关
  const [editMode, setEditMode] = useState(false)
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  type PresetChange = {
    operation: 'save' | 'edit' | 'delete'
    target: string
    original?: string
    generation: number
  }
  type PresetError = PresetChange & { message: string; retryable: boolean }
  const [presetError, setPresetError] = useState<PresetError | null>(null)
  const [savingPreset, setSavingPreset] = useState(false)
  const savingPresetRef = useRef(false)
  useEffect(() => {
    setPresetError(null)
    setDeleteTarget(null)
    setEditingIndex(null)
    setDraft('')
    savingPresetRef.current = false
    setSavingPreset(false)
  }, [preferenceGeneration])

  const completions: CompletionItem[] =
    value.startsWith('/') && !completionAccepted ? completeCommands(value) : []
  /** 补全列表的高亮项（键盘 ↑↓ 在列表内移动；-1 = 未选中） */
  const [activeCompletion, setActiveCompletion] = useState(-1)
  /** 补全项 id 前缀（aria-activedescendant 指向它） */
  const completionIdPrefix = useId()

  // 概况下终端不可见，命令面板由全局执行器反馈结果。
  const setOverlayRunner = useCommandBus((s) => s.setOverlayRunner)
  useEffect(() => {
    if (!active) return
    setOverlayRunner((cmd) => send(cmd))
    return () => setOverlayRunner(null)
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- send 是组件内普通函数（非 useCallback），加入会每帧重注册 runner
  }, [instanceId, canSend, isStarting, active])

  interface CommandRequest {
    instanceId: string
    command: string
    inputRevision: number | null
    config: ConnectionConfig
  }

  const mutation = useMutation({
    mutationFn: async ({ instanceId: targetId, command, config: requestConfig }: CommandRequest) =>
      apiSendCommand(requestConfig, targetId, command),
    onSuccess: (response, request) => {
      if (useServerStore.getState().instanceId !== request.instanceId) return
      pushEntry(request.instanceId, commandResponseText(response), 'stdout')
      if (request.inputRevision !== null && inputRevisionRef.current === request.inputRevision) {
        updateValue('')
        setNavStatus(null)
        navRef.current = null
        inputRef.current?.focus()
      }
      pushHistory(request.command, response === null ? 'delivered' : 'responded')
    },
    onError: (err, request) => {
      if (useServerStore.getState().instanceId !== request.instanceId) return
      const friendly = getFriendlyErrorText(err)
      const unconfirmed = isCommandUnconfirmed(err)
      pushHistory(request.command, unconfirmed ? 'unconfirmed' : 'failed', friendly)
      if (unconfirmed) {
        toast.warning(`未确认命令结果：${getFriendlyErrorMessage(ErrorCode.COMMAND_UNCONFIRMED)}`)
      } else {
        toast.error(`命令发送失败：${friendly}`)
      }
    },
    onSettled: () => {
      sendingRef.current = false
      setSending(false)
    },
  })

  const send = (command: string, inputRevision: number | null = null) => {
    const trimmed = command.trim()
    const target = useServerStore.getState()
    const targetId = target.instanceId
    const targetStatus = target.status
    const targetCanSend =
      targetStatus?.id === targetId &&
      targetStatus.isRunning &&
      targetStatus.startupState !== 'starting'
    if (!trimmed || !targetId || sendingRef.current) return
    if (!targetCanSend) {
      if (targetStatus?.startupState === 'starting') toast.info('服务器正在启动，就绪后可发送命令')
      return
    }
    sendingRef.current = true
    setSending(true)
    mutation.mutate({
      instanceId: targetId,
      command: trimmed,
      inputRevision,
      config: { ...useConnectionStore.getState() },
    })
  }

  /** 入列历史（shell 语义：与最近一条相同则跳过；超出上限裁头）——落库由服务端在命令执行处完成 */
  const pushHistory = (command: string, status: CommandStatus, error?: string) => {
    const h = historyRef.current
    if (h[h.length - 1] !== command) {
      historyRef.current = [...h, command].slice(-HISTORY_LIMIT)
    }
    sessionStatusRef.current[command] = { status, error }
    statusMapRef.current[command] = { status, error }
  }

  const finishPresetChange = (change: PresetChange) => {
    if (change.generation !== usePanelPreferencesStore.getState().generation) return
    setPresetError(null)
    if (change.operation === 'delete') setDeleteTarget(null)
    if (change.operation === 'edit') {
      setEditingIndex(null)
      setDraft('')
    }
  }

  const commitPresetChange = async (change: PresetChange) => {
    if (
      savingPresetRef.current ||
      change.generation !== usePanelPreferencesStore.getState().generation
    ) {
      return
    }
    const remote = usePanelPreferencesStore.getState().remote
    if (!remote) {
      const label =
        change.operation === 'save' ? '保存' : change.operation === 'edit' ? '更新' : '删除'
      setPresetError({
        ...change,
        message: `${label}快捷指令失败：面板偏好尚未加载。`,
        retryable: true,
      })
      return
    }
    const current = remote.commandPresets ?? DEFAULT_COMMAND_PRESETS
    let next: string[]
    if (change.operation === 'save') {
      if (current.includes(change.target)) {
        finishPresetChange(change)
        toast.info('该指令已保存')
        return
      }
      next = [...current, change.target]
    } else if (change.operation === 'delete') {
      if (!current.includes(change.target)) {
        finishPresetChange(change)
        toast.success(`已删除快捷指令: ${change.target}`)
        return
      }
      next = current.filter((preset) => preset !== change.target)
    } else {
      const index = current.indexOf(change.original ?? '')
      if (index < 0) {
        setPresetError({
          ...change,
          message: '原快捷指令已不存在，请核对最新列表。',
          retryable: false,
        })
        return
      }
      if (current.some((preset, i) => i !== index && preset === change.target)) {
        setPresetError({
          ...change,
          message: '该指令已存在，请修改后重试。',
          retryable: false,
        })
        return
      }
      next = current.map((preset, i) => (i === index ? change.target : preset))
    }

    savingPresetRef.current = true
    setSavingPreset(true)
    setPresetError(null)
    try {
      await writePreference('commandPresets', next)
      finishPresetChange(change)
      if (change.operation === 'save') toast.success(`已保存快捷指令: ${change.target}`)
      if (change.operation === 'edit') toast.success('已更新快捷指令')
      if (change.operation === 'delete') toast.success(`已删除快捷指令: ${change.target}`)
    } catch (error) {
      if (change.generation === usePanelPreferencesStore.getState().generation) {
        const label =
          change.operation === 'save' ? '保存' : change.operation === 'edit' ? '更新' : '删除'
        setPresetError({
          ...change,
          message: `${label}快捷指令失败：${preferenceSaveError(error)}`,
          retryable: true,
        })
      }
    } finally {
      if (change.generation === usePanelPreferencesStore.getState().generation) {
        savingPresetRef.current = false
        setSavingPreset(false)
      }
    }
  }

  /** ↑↓ 历史导航：↑ 上移，↓ 下移；↓ 越过最新恢复草稿；任何编辑退出导航 */
  const navigateHistory = (dir: 'up' | 'down') => {
    const h = historyRef.current
    if (dir === 'up') {
      if (h.length === 0) return
      if (navRef.current == null) navRef.current = { index: h.length - 1, draft: value }
      else if (navRef.current.index > 0) navRef.current.index -= 1
      const nav = navRef.current
      const cmd = h[nav.index] ?? ''
      updateValue(cmd)
      setNavStatus(statusMapRef.current[cmd] ?? null)
    } else {
      const nav = navRef.current
      if (nav == null) return
      if (nav.index < h.length - 1) {
        nav.index += 1
        const cmd = h[nav.index] ?? ''
        updateValue(cmd)
        setNavStatus(statusMapRef.current[cmd] ?? null)
      } else {
        updateValue(nav.draft)
        navRef.current = null
        setNavStatus(null)
      }
    }
  }

  const savePreset = (target = value.trim().replace(/^\//, '')) => {
    if (!target) {
      toast.info('请先在输入框中输入要保存的命令')
      return
    }
    const remote = usePanelPreferencesStore.getState().remote
    if (remote && presets.includes(target)) {
      toast.info('该指令已保存')
      return
    }
    void commitPresetChange({
      operation: 'save',
      target,
      generation: preferenceGeneration,
    })
  }

  const removePreset = () => {
    if (deleteTarget === null) return
    void commitPresetChange({
      operation: 'delete',
      target: deleteTarget,
      generation: preferenceGeneration,
    })
  }

  /** 改写第 index 条：整份覆盖（偏好只有整份写一种访问方式） */
  const updatePreset = (index: number) => {
    const trimmed = draft.trim().replace(/^\//, '')
    if (!trimmed) {
      toast.info('命令不能为空')
      return
    }
    const original = presets[index]
    if (!original) return
    if (presets.some((preset, i) => i !== index && preset === trimmed)) {
      toast.info('该指令已存在')
      return
    }
    void commitPresetChange({
      operation: 'edit',
      target: trimmed,
      original,
      generation: preferenceGeneration,
    })
  }

  const retryPresetChange = async () => {
    if (!presetError?.retryable || savingPresetRef.current) return
    const { operation, target, original, generation } = presetError
    if (generation !== usePanelPreferencesStore.getState().generation) return
    if (usePanelPreferencesStore.getState().remote === null) {
      await usePanelPreferencesStore.getState().hydrate()
    }
    if (usePanelPreferencesStore.getState().remote === null) {
      setPresetError({
        ...presetError,
        message: '无法重新读取面板偏好，请检查连接后重试。',
        retryable: true,
      })
      return
    }
    await commitPresetChange({ operation, target, original, generation })
  }

  /** 退出编辑态时丢弃未提交的改动 */
  const leaveEditMode = () => {
    setEditMode(false)
    setEditingIndex(null)
    setDraft('')
  }

  return (
    <Card
      size="compact"
      surface="plain"
      aria-label="命令输入与快捷指令"
      className="@container relative flex min-w-0 shrink-0 flex-col gap-2 border-t border-mcs-border-muted @3xl/dashboard:px-4"
    >
      {isStarting ? (
        <NoticeBanner variant="neutral" icon={Loader2} iconClassName="animate-spin">
          服务器正在启动，就绪后可发送命令
        </NoticeBanner>
      ) : canSend && !isRconConnected ? (
        <NoticeBanner variant="warning" icon={ShieldAlert}>
          RCON 未启用，无法查看命令响应
        </NoticeBanner>
      ) : null}
      {presetError && presetError.operation !== 'delete' && (
        <NoticeBanner variant="error" role="alert">
          <span>{presetError.message}</span>
          {presetError.retryable && (
            <NoticeBannerAction
              type="button"
              size="xs"
              disabled={savingPreset}
              onClick={retryPresetChange}
            >
              重试快捷指令「{presetError.target}」
            </NoticeBannerAction>
          )}
        </NoticeBanner>
      )}
      {/* 历史导航状态指示器 */}
      {navStatus && navRef.current != null && (
        <div
          className={cn('flex items-center gap-1 text-mcs-xs', {
            'text-mcs-success-fg': navStatus.status === 'responded',
            'text-mcs-text-muted': navStatus.status === 'delivered',
            'text-mcs-error-fg': navStatus.status === 'failed',
            'text-mcs-warning-fg': navStatus.status === 'unconfirmed',
          })}
        >
          {navStatus.status === 'responded' && <Check className="size-3" aria-hidden />}
          {(navStatus.status === 'failed' || navStatus.status === 'unconfirmed') && (
            <X className="size-3" aria-hidden />
          )}
          {navStatus.status === 'responded'
            ? '游戏已响应'
            : navStatus.status === 'delivered'
              ? COMMAND_DELIVERED_WITHOUT_RESPONSE
              : navStatus.status === 'unconfirmed'
                ? `结果未确认：${navStatus.error ?? '请检查服务器后再判断是否重试'}`
                : `失败: ${navStatus.error ?? '未知'}`}
        </div>
      )}

      {/* 输入行 */}
      <div className="flex flex-col gap-2 @lg:flex-row @lg:items-center">
        <div className="relative flex min-w-0 flex-1 items-center gap-2">
          <Input
            ref={inputRef}
            value={value}
            onChange={(e) => {
              // 编辑即退出历史导航（shell 语义：导航态下输入中断恢复）
              navRef.current = null
              setNavStatus(null)
              updateValue(e.target.value)
            }}
            onKeyDown={(e) => {
              // IME 组合期（中文候选）↑↓ 用于选词，不触发历史导航/补全移动
              if (e.nativeEvent.isComposing) return
              /* 补全下拉打开时 ↑↓/Enter 归下拉（ARIA combobox 口径）：
               输入框是 listbox 的宿主，焦点始终留在输入框，靠 aria-activedescendant 播报高亮项 */
              const completionOpen = completions.length > 0
              if (completionOpen && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                e.preventDefault()
                const delta = e.key === 'ArrowDown' ? 1 : -1
                setActiveCompletion((i) => {
                  const next = i + delta
                  if (next < 0) return completions.length - 1
                  if (next >= completions.length) return 0
                  return next
                })
                return
              }
              if (completionOpen && e.key === 'Enter' && activeCompletion >= 0) {
                e.preventDefault()
                const picked = completions[activeCompletion]
                if (picked) updateValue(picked.text, true)
                return
              }
              if (e.key === 'Enter') send(value, inputRevisionRef.current)
              if (e.key === 'Escape') {
                navRef.current = null
                setNavStatus(null)
                updateValue('')
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                navigateHistory('up')
              }
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                navigateHistory('down')
              }
            }}
            placeholder="输入服务器命令…"
            disabled={!canSend}
            className="min-w-0 flex-1 pl-8 font-mono text-mcs-text-default"
            aria-label="服务器命令输入"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={completions.length > 0}
            aria-controls={completions.length > 0 ? `${completionIdPrefix}-listbox` : undefined}
            aria-activedescendant={
              completions.length > 0 && activeCompletion >= 0
                ? `${completionIdPrefix}-option-${activeCompletion}`
                : undefined
            }
          />
          {/* shell 语义前缀：内嵌输入框内 */}
          <span
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-mcs-accent-fg"
            aria-hidden
          >
            &gt;
          </span>
          <IconButton
            variant="ghost"
            size="icon"
            onClick={() => savePreset()}
            aria-label="存为预设"
            title="存为预设"
          >
            <Star className="size-4" aria-hidden />
          </IconButton>
          <Button
            onClick={() => send(value, inputRevisionRef.current)}
            disabled={sending || !canSend}
            aria-label="发送命令"
            className="min-w-10 @lg:px-4"
          >
            <Send className="size-4" aria-hidden />
            <span className="hidden @lg:inline">发送</span>
          </Button>

          {/* 补全下拉 */}
          {completions.length > 0 && (
            <div
              id={`${completionIdPrefix}-listbox`}
              className="absolute bottom-full left-0 right-0 z-(--mcs-z-dropdown) mb-1 max-h-44 overflow-y-auto rounded-mcs-sm border border-mcs-border-default bg-mcs-bg-emphasis p-1 shadow-mcs-raised"
              role="listbox"
              aria-label="命令补全"
            >
              {completions.map((item, index) => {
                const Icon = item.kind === 'command' ? iconForCommand(item.name) : ArrowRight
                const active = index === activeCompletion
                return (
                  <button
                    key={`${item.kind}-${item.text}`}
                    id={`${completionIdPrefix}-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    tabIndex={-1}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-mcs-xs px-2 py-1 text-left text-mcs-xs',
                      active ? 'bg-mcs-state-hover text-mcs-text-default' : 'text-mcs-text-default',
                    )}
                    onMouseEnter={() => setActiveCompletion(index)}
                    onClick={() => {
                      updateValue(item.text, true)
                      inputRef.current?.focus()
                    }}
                  >
                    <Icon className="size-3 text-mcs-accent-fg" aria-hidden />
                    <span className="font-mono">{item.text}</span>
                    {item.usage && (
                      <span className="ml-auto truncate text-mcs-text-muted">{item.usage}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {compact && presets.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="self-start @lg:self-center"
            aria-expanded={showPresets}
            onClick={() => setShowPresets(!showPresets)}
          >
            {showPresets ? '收起快捷指令' : '快捷指令'} · {presets.length}
          </Button>
        )}
      </div>
      {/* 选择命令仅填入；立即执行与编辑各有独立热区。预设过多时局部滚动，避免挤掉日志。 */}
      {presets.length > 0 && (!compact || showPresets) && (
        <div className="flex items-start gap-2">
          <span className="hidden h-7 shrink-0 items-center text-mcs-xs text-mcs-text-muted @lg:flex">
            快捷指令
          </span>
          <div className="flex max-h-28 min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-y-auto p-0.5 @lg:max-h-20">
            {presets.map((preset, index) => {
              if (editingIndex === index) {
                return (
                  <span
                    key={`edit-${index}`}
                    className="inline-flex max-w-full items-center gap-1 rounded-mcs-sm border border-mcs-accent-border bg-mcs-bg-default px-1.5 py-0.5"
                  >
                    <Input
                      autoFocus
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') updatePreset(index)
                        if (e.key === 'Escape') {
                          setEditingIndex(null)
                          setDraft('')
                        }
                      }}
                      aria-label={`编辑快捷指令 ${preset}`}
                      className="h-7 w-64 font-mono md:text-mcs-xs"
                    />
                    <button
                      type="button"
                      aria-label="保存修改"
                      className="-m-1 cursor-pointer p-1 text-mcs-text-muted hover:text-mcs-success-fg"
                      onClick={() => updatePreset(index)}
                    >
                      <Check className="size-3" aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label="取消修改"
                      className="-m-1 cursor-pointer p-1 text-mcs-text-muted hover:text-mcs-error-fg"
                      onClick={() => {
                        setEditingIndex(null)
                        setDraft('')
                      }}
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </span>
                )
              }
              return (
                <span
                  key={preset}
                  className="inline-flex max-w-full items-center rounded-mcs-xs border border-mcs-border-muted bg-mcs-bg-secondary text-mcs-xs text-mcs-text-muted"
                >
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="h-6 min-w-0 max-w-40 cursor-pointer truncate rounded-mcs-xs px-2 font-mono hover:bg-mcs-state-hover hover:text-mcs-text-default focus-visible:-outline-offset-2 @min-[50rem]:max-w-52"
                        onClick={() => {
                          updateValue(preset)
                          setNavStatus(null)
                          navRef.current = null
                          inputRef.current?.focus()
                        }}
                      >
                        {preset}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">{preset}</TooltipContent>
                  </Tooltip>
                  {editMode ? (
                    <>
                      <button
                        type="button"
                        aria-label={`编辑 ${preset}`}
                        className="-m-1 cursor-pointer p-1 text-mcs-text-muted hover:text-mcs-accent-fg"
                        onClick={() => {
                          setEditingIndex(index)
                          setDraft(preset)
                        }}
                      >
                        <Pencil className="size-3" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除 ${preset}`}
                        className="-m-1 cursor-pointer p-1 text-mcs-text-muted hover:text-mcs-error-fg"
                        onClick={() => setDeleteTarget(preset)}
                      >
                        <Trash2 className="size-3" aria-hidden />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`发送 ${preset}`}
                      className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-mcs-xs border-l border-mcs-border-muted text-mcs-text-muted enabled:hover:bg-mcs-state-hover enabled:hover:text-mcs-accent-fg disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={!canSend}
                      onClick={() =>
                        send(preset, value.trim() === preset ? inputRevisionRef.current : null)
                      }
                    >
                      <Play className="size-3" aria-hidden />
                    </button>
                  )}
                </span>
              )
            })}
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={editMode ? '完成编辑' : '编辑快捷指令'}
                aria-pressed={editMode}
                className={
                  'grid size-7 shrink-0 cursor-pointer place-items-center rounded-mcs-sm transition-colors ' +
                  (editMode
                    ? 'bg-mcs-state-hover text-mcs-accent-fg'
                    : 'text-mcs-text-muted hover:text-mcs-text-default')
                }
                onClick={() => (editMode ? leaveEditMode() : setEditMode(true))}
              >
                {editMode ? (
                  <Check className="size-3" aria-hidden />
                ) : (
                  <Pencil className="size-3" aria-hidden />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{editMode ? '完成编辑' : '编辑快捷指令'}</TooltipContent>
          </Tooltip>
        </div>
      )}

      {/* 删除快捷指令：二次确认（danger 标红确认键） */}
      <ConfirmDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open && !savingPreset) {
            setDeleteTarget(null)
            setPresetError(null)
          }
        }}
        title="删除快捷指令"
        description={deleteTarget != null ? `确定删除「${deleteTarget}」？` : ''}
        confirmText={savingPreset ? '删除中…' : '删除'}
        danger
        loading={savingPreset}
        onConfirm={removePreset}
      >
        {presetError?.operation === 'delete' && (
          <NoticeBanner variant="error" role="alert">
            <span>{presetError.message}</span>
            {presetError.retryable && (
              <NoticeBannerAction
                type="button"
                size="xs"
                disabled={savingPreset}
                onClick={retryPresetChange}
              >
                重试删除
              </NoticeBannerAction>
            )}
          </NoticeBanner>
        )}
      </ConfirmDialog>
    </Card>
  )
}
