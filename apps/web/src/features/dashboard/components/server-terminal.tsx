import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchDecorationOptions } from '@xterm/addon-search'
// 官方 CSS 必须引入：缺失会导致测量元素可见（32 个问号乱码行）+ 光标/选区样式缺失
import '@xterm/xterm/css/xterm.css'
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Download,
  Eraser,
  Eye,
  EyeOff,
  Loader2,
  Search,
  TerminalSquare,
  Copy,
  Check,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { IconButton } from '@/components/mcs/icon-button'
import { CardTitle } from '@/components/mcs/card'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { queryFailed } from '@/lib/query-phase'
import { useTerminalStore } from '@/stores/terminal'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useInstanceLogs } from '@/api/queries'
import { apiGet } from '@/api/client'
import { getFriendlyErrorText } from '@/api/errors'
import { formatLogFileName } from '@/lib/format'
import { primaryModifierLabel } from '@/lib/platform'
import { copyText } from '@/lib/clipboard'
import { useUiStore } from '@/stores/ui'
import { useResolvedTheme } from '@/hooks/use-resolved-theme'
import type { LogEntry } from '@/api/types'
import { MAX_BUFFER_ENTRIES, type LogLevel, type TerminalLogEntry } from '@/lib/terminal-log'

/**
 * ServerTerminal —— xterm 终端（business 组件）
 * - 独立深底（--mcs-bg-subtle）+ 等宽；级别四色编码（无文字前缀，仅颜色）
 * - 缓冲 2000 条（store，切页不丢）；上滚暂停跟随，回到底部恢复
 * - JVM 警告默认隐藏（眼睛切换）；清空；下载日志；终端内搜索
 *   （放大镜 / Ctrl/⌘+F 打开，SearchAddon 装饰高亮 + n/m 计数，Esc 关闭清除回焦点）
 */

/** 级别 → ANSI 前景色序号（xterm theme 调色板映射 token） */
const LEVEL_ANSI: Record<LogLevel, number> = {
  INFO: 37,
  WARN: 33,
  ERROR: 31,
  INPUT: 32,
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || undefined!
}

/** 终端主题与主主题解耦：独立深底 token（亮暗同值；级别色用深底变体） */
function buildXtermTheme() {
  const accent = cssVar('--mcs-terminal-accent')
  const error = cssVar('--mcs-terminal-error')
  const warning = cssVar('--mcs-terminal-warning')
  const text = cssVar('--mcs-terminal-fg')
  const bg = cssVar('--mcs-terminal-bg')
  const subtle = cssVar('--mcs-terminal-subtle')
  return {
    background: bg,
    foreground: text,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: subtle,
    red: error,
    yellow: warning,
    brightYellow: warning,
    green: accent,
    white: text,
    brightBlack: subtle,
  }
}

/** 屏读镜像：保留最近 N 行纯文本，供 aria-live 推送给屏幕阅读器 */
const SR_LINE_COUNT = 20

/**
 * 搜索装饰颜色（canvas 绘制需具体色值，cssVar 取 token 运行时值）：
 * 当前命中 accent 亮显、其余命中 subtle 弱显；overview ruler 两色对应（addon 要求必填）
 */
function buildSearchDecorations(): ISearchDecorationOptions {
  const accent = cssVar('--mcs-terminal-accent')
  const subtle = cssVar('--mcs-terminal-subtle')
  return {
    matchBackground: subtle,
    matchOverviewRuler: subtle,
    activeMatchBackground: accent,
    activeMatchColorOverviewRuler: accent,
  }
}

/** 搜索结果计数（addon resultIndex 从 0 起；-1 表示超过 highlightLimit 阈值） */
interface SearchResult {
  resultIndex: number
  resultCount: number
}

export function ServerTerminal({
  headerNotice,
  visible = true,
  compact = false,
}: {
  headerNotice?: ReactNode
  visible?: boolean
  compact?: boolean
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<Terminal | null>(null)
  const srLiveRef = useRef<HTMLDivElement>(null)
  const theme = useResolvedTheme()
  const instanceId = useServerStore((s) => s.instanceId)
  const hasLogs = useTerminalStore((s) => s.instanceId === instanceId && s.buffer.length > 0)
  const setInstance = useTerminalStore((s) => s.setInstance)
  const clearTerminal = useTerminalStore((s) => s.clear)
  const fillHistory = useTerminalStore((s) => s.fillHistory)
  const stopped = useServerStore(
    (s) => s.status?.id === s.instanceId && s.status?.startupState === 'stopped',
  )
  const config = useConnectionStore()
  const [showJvmWarnings, setShowJvmWarnings] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [copied, setCopied] = useState(false)
  // 终端内搜索（SearchAddon；canvas 渲染下浏览器原生 Ctrl/⌘+F 对终端内容无效）
  // 状态收敛单对象：服务器切换时在渲染期整体重置（React 官方 adjusting-state 模式，避免 effect 级联 setState）
  const searchAddonRef = useRef<SearchAddon | null>(null)
  const [search, setSearch] = useState<{
    open: boolean
    query: string
    result: SearchResult | null
  }>({ open: false, query: '', result: null })
  const [searchInstanceId, setSearchInstanceId] = useState(instanceId)
  if (searchInstanceId !== instanceId) {
    setSearchInstanceId(instanceId)
    setSearch({ open: false, query: '', result: null })
  }

  // 切服先绑定缓冲，缓存命中的历史日志在首个 effect 周期就可能回填。
  const logsQuery = useInstanceLogs(instanceId ?? '', 200)
  const logsFailed = queryFailed(logsQuery)
  useEffect(() => {
    setInstance(instanceId)
    searchAddonRef.current?.clearDecorations()
  }, [instanceId, setInstance])

  useEffect(() => {
    if (instanceId && logsQuery.data) fillHistory(instanceId, logsQuery.data)
  }, [instanceId, logsQuery.data, fillHistory])

  // xterm 在隐藏容器中会缓存零宽字格；只在终端可见时挂载画布，日志由实例缓冲保留。
  useEffect(() => {
    if (!visible || !containerRef.current) return
    const fontFamily = cssVar('--mcs-font-mono') || 'monospace'
    const fontSize = Number.parseFloat(cssVar('--mcs-font-size-xs'))
    const font = `${fontSize}px ${fontFamily}`
    // xterm 缓存首次测出的字宽。字体未到时先用系统等宽栈，加载后切换字体触发重新测量。
    const fontReady = !document.fonts || document.fonts.check(font)
    const term = new Terminal({
      convertEol: true,
      fontSize,
      fontFamily: fontReady ? fontFamily : 'monospace',
      lineHeight: 1.5,
      theme: buildXtermTheme(),
      scrollback: MAX_BUFFER_ENTRIES,
      allowProposedApi: true,
      screenReaderMode: true,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    const searchAddon = new SearchAddon()
    term.loadAddon(searchAddon)
    searchAddon.onDidChangeResults((r) =>
      setSearch((s) => ({
        ...s,
        result: { resultIndex: r.resultIndex, resultCount: r.resultCount },
      })),
    )
    // Ctrl/⌘+F：仅终端聚焦时生效（attachCustomKeyEventHandler 只在 xterm 持有焦点时触发，
    // dashboard 其他区域浏览器原生查找不受影响）。canvas 渲染下原生 Ctrl/⌘+F 对终端内容
    // 无法命中，preventDefault 抑制浏览器查找弹窗并转为打开终端内搜索。
    term.attachCustomKeyEventHandler((e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setSearch((s) => ({ ...s, open: true }))
        return false
      }
      return true
    })
    term.open(containerRef.current)
    fit.fit()
    xtermRef.current = term
    searchAddonRef.current = searchAddon
    if (!fontReady) {
      void document.fonts.load(font).then(
        () => {
          if (xtermRef.current !== term) return
          term.options.fontFamily = fontFamily
          fit.fit()
        },
        () => {
          // 字体资源不可用时保留可读的系统等宽字形。
        },
      )
    }

    const onResize = () => fit.fit()
    window.addEventListener('resize', onResize)
    // 容器尺寸变化同样要 refit：停止状态条显隐会挤压终端区高度而 window 不变，
    // 画布保持旧高度会溢出容器，绝对定位层盖住状态条（实测）
    const ro = new ResizeObserver(() => fit.fit())
    ro.observe(containerRef.current)

    return () => {
      window.removeEventListener('resize', onResize)
      ro.disconnect()
      // addon 随 term.dispose 一并释放；refs 同步置空避免悬垂
      term.dispose()
      xtermRef.current = null
      searchAddonRef.current = null
    }
  }, [visible])

  // 主题变化：重建 xterm 调色板
  useEffect(() => {
    const term = xtermRef.current
    if (!term) return
    term.options.theme = buildXtermTheme()
  }, [theme])

  // 直接订阅日志，避免每行重渲染整条工具栏；清空与首条新日志可能落在同一 React 批次。
  useEffect(() => {
    const term = xtermRef.current
    if (!visible) return
    const mirror = srLiveRef.current
    if (!term || !mirror) return
    let last: TerminalLogEntry | undefined
    const clear = () => {
      // xterm 异步消费 write，清屏必须排在旧日志之后、新日志之前。
      term.write('', () => {
        if (xtermRef.current === term) term.clear()
      })
      mirror.textContent = ''
      last = undefined
    }
    const sync = ({ instanceId: owner, buffer }: ReturnType<typeof useTerminalStore.getState>) => {
      if (owner !== instanceId) return
      // 满缓冲裁头会保留条目引用；从尾部找游标，单条追加只比较两次，同文也不去重。
      const start = last ? buffer.lastIndexOf(last) + 1 : 0
      if (last && !start) clear()
      if (start === buffer.length) return
      last = buffer.at(-1)
      const { viewportY, baseY } = term.buffer.active
      const follow = useUiStore.getState().terminalAutoScroll
      for (let i = start; i < buffer.length; i++) {
        const entry = buffer[i]!
        if (entry.jvmWarning && !showJvmWarnings) continue
        const ansi = LEVEL_ANSI[entry.level]
        term.write(`\x1b[${ansi}m${entry.text}\x1b[0m\r\n`)
      }
      if (viewportY === baseY) {
        if (follow) term.scrollToBottom()
        else
          term.write('', () => {
            if (xtermRef.current === term) term.scrollToLine(viewportY)
          })
      }
      const lines: string[] = []
      for (let i = buffer.length - 1; i >= 0 && lines.length < SR_LINE_COUNT; i--) {
        const entry = buffer[i]!
        if (!entry.jvmWarning || showJvmWarnings) lines.push(entry.text)
      }
      mirror.textContent = lines.reverse().join('\n')
    }
    sync(useTerminalStore.getState())
    const unsubscribe = useTerminalStore.subscribe(sync)
    return () => {
      unsubscribe()
      if (xtermRef.current === term) clear()
    }
  }, [instanceId, showJvmWarnings, visible])

  // 清空（工具栏按钮 + Ctrl/⌘+L 共用）
  const handleClear = useCallback(() => {
    clearTerminal()
    // 缓冲已清空，搜索高亮/计数随之失效
    searchAddonRef.current?.clearDecorations()
    setSearch((s) => ({ ...s, result: null }))
  }, [clearTerminal])

  // 复制终端内容（选中区域优先，无选中则复制全部缓冲）
  const handleCopy = useCallback(() => {
    const term = xtermRef.current
    if (!term) return
    const { instanceId: owner, buffer } = useTerminalStore.getState()
    if (owner !== instanceId) return
    const text = term.getSelection() || buffer.map((entry) => entry.text).join('\n')
    if (!text) {
      toast.info('暂无内容可复制', { duration: 1500 })
      return
    }
    // copyText 统一入口：内部降级 execCommand 且绝不抛异常（消除未捕获同步异常冒泡至 ErrorBoundary 的路径）
    void copyText(text).then((ok) => {
      if (ok) {
        setCopied(true)
        toast.success('已复制到剪贴板', { duration: 1500 })
        setTimeout(() => setCopied(false), 1500)
      } else {
        toast.error('复制失败，请手动复制')
      }
    })
  }, [instanceId])

  // Ctrl/⌘+L 清屏（P0 服主肌肉记忆；window capture 覆盖输入框焦点，dashboard 内任意位置生效）
  useEffect(() => {
    if (!visible) return
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        handleClear()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [handleClear, visible])

  // 终端内搜索：装饰高亮 + n/m 计数（onDidChangeResults 驱动）；Esc 关闭并清除恢复焦点
  const handleSearchNext = useCallback(() => {
    const addon = searchAddonRef.current
    const q = search.query.trim()
    if (!addon || !q) return
    addon.findNext(q, { decorations: buildSearchDecorations() })
  }, [search.query])

  const handleSearchPrev = useCallback(() => {
    const addon = searchAddonRef.current
    const q = search.query.trim()
    if (!addon || !q) return
    addon.findPrevious(q, { decorations: buildSearchDecorations() })
  }, [search.query])

  const handleSearchClose = useCallback(() => {
    setSearch((s) => ({ ...s, open: false, result: null }))
    searchAddonRef.current?.clearDecorations()
    xtermRef.current?.focus()
  }, [])

  // 下载日志
  const handleDownload = async () => {
    if (!instanceId) {
      toast.error('未连接服务器')
      return
    }
    if (downloading) return
    setDownloading(true)
    try {
      const logs = await apiGet<LogEntry[]>(
        `/api/v1/instances/${instanceId}/logs?lines=1000`,
        config,
      )
      if (logs.length === 0) {
        toast.info('暂无日志可下载')
        return
      }
      const header =
        `MC Commander - 服务器日志\n导出时间: ${new Date().toLocaleString()}\n服务器: ${instanceId}\n` +
        '='.repeat(60) +
        '\n'
      const body = logs.map((l) => `[${l.type}] ${l.text}`).join('\n')
      const blob = new Blob([header + body], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = formatLogFileName()
      a.click()
      URL.revokeObjectURL(url)
      toast.success('日志已保存到本地')
    } catch (err) {
      toast.error(`日志下载失败：${getFriendlyErrorText(err)}`)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <section
      data-testid="server-terminal"
      className="@container flex min-h-60 flex-1 flex-col overflow-hidden bg-mcs-terminal-bg @xl/dashboard:min-h-44 @3xl/dashboard:min-h-[max(17rem,45svh)] @5xl/dashboard:min-h-48"
    >
      <div
        data-testid="terminal-toolbar"
        className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-mcs-border-muted bg-mcs-bg-muted px-2.5 py-2 @xs:gap-x-2 @xs:px-3 @2xl:gap-x-3 @2xl:px-4 @2xl:py-2.5"
      >
        <CardTitle className="flex shrink-0 items-center gap-1.5">
          <TerminalSquare className="hidden size-4 text-mcs-accent-fg @xs:block" aria-hidden />
          终端
        </CardTitle>
        {headerNotice}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto px-1 @xs:px-2"
          disabled={!instanceId}
          onClick={() => useUiStore.getState().setPerfSheetInstanceId(instanceId)}
        >
          <Activity className="hidden size-3.5 @xs:block" aria-hidden />
          查卡顿
        </Button>
        <div
          role="group"
          aria-label="日志工具"
          className="flex shrink-0 items-center gap-0.5 text-mcs-text-muted @xs:gap-1"
        >
          <IconButton
            tooltip={`搜索终端内容（${primaryModifierLabel()}+F）`}
            tooltipSide="bottom"
            onClick={() => setSearch((s) => ({ ...s, open: !s.open }))}
            aria-label="搜索终端内容"
            aria-pressed={search.open}
          >
            <Search aria-hidden />
          </IconButton>
          {compact ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="secondary">
                  日志工具
                  <ChevronDown aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" collisionPadding={12}>
                <DropdownMenuItem
                  className="min-h-10"
                  onSelect={() => setShowJvmWarnings((v) => !v)}
                >
                  {showJvmWarnings ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                  {showJvmWarnings ? '隐藏 JVM 警告' : '显示 JVM 警告'}
                </DropdownMenuItem>
                <DropdownMenuItem className="min-h-10" onSelect={handleCopy}>
                  <Copy aria-hidden />
                  复制终端内容
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-10"
                  disabled={downloading}
                  onSelect={() => void handleDownload()}
                >
                  <Download aria-hidden />
                  下载日志
                </DropdownMenuItem>
                <DropdownMenuItem className="min-h-10" onSelect={handleClear}>
                  <Eraser aria-hidden />
                  清空终端
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              <IconButton
                tooltip={showJvmWarnings ? '隐藏 JVM 警告' : '显示 JVM 警告'}
                tooltipSide="bottom"
                onClick={() => setShowJvmWarnings((v) => !v)}
                aria-label={showJvmWarnings ? '隐藏 JVM 警告' : '显示 JVM 警告'}
              >
                {showJvmWarnings ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
              </IconButton>
              <IconButton
                tooltip="复制终端内容"
                tooltipSide="bottom"
                onClick={handleCopy}
                aria-label="复制终端内容"
              >
                {copied ? (
                  <Check className="text-mcs-success-fg" aria-hidden />
                ) : (
                  <Copy aria-hidden />
                )}
              </IconButton>
              <IconButton
                tooltip="清空终端"
                tooltipSide="bottom"
                onClick={handleClear}
                aria-label="清空终端"
              >
                <Eraser aria-hidden />
              </IconButton>
              <IconButton
                tooltip="下载日志"
                tooltipSide="bottom"
                onClick={() => void handleDownload()}
                disabled={downloading}
                aria-label="下载日志"
              >
                {downloading ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <Download aria-hidden />
                )}
              </IconButton>
            </>
          )}
        </div>
      </div>

      {logsFailed && (
        <NoticeBanner variant="error" className="shrink-0 rounded-none">
          <span className="flex flex-wrap items-center justify-between gap-1">
            <span>历史日志加载失败</span>
            <NoticeBannerAction
              onClick={() => void logsQuery.refetch()}
              disabled={logsQuery.isFetching}
            >
              重试读取日志
            </NoticeBannerAction>
          </span>
        </NoticeBanner>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {/* 搜索条（右上浮层）：Enter/下按钮向后、Shift+Enter/上按钮向前、Esc 关闭清除高亮回焦点终端 */}
        {search.open && (
          <div
            role="search"
            aria-label="终端内容搜索"
            className="absolute inset-x-2 top-2 z-(--mcs-z-local) flex items-center gap-1 rounded-mcs-md border border-mcs-border-container bg-popover p-1 shadow-mcs-raised @sm:left-auto"
          >
            <Input
              value={search.query}
              onChange={(e) => {
                const v = e.target.value
                setSearch((s) => ({ ...s, query: v, result: null }))
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (e.shiftKey) handleSearchPrev()
                  else handleSearchNext()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  handleSearchClose()
                }
              }}
              placeholder="搜索终端内容..."
              aria-label="搜索终端内容"
              className="h-7 flex-1 md:text-mcs-xs @sm:w-44 @sm:flex-none"
              autoFocus
            />
            <span
              className="min-w-12 text-center text-mcs-xs tabular-nums text-mcs-text-muted"
              aria-live="polite"
            >
              {search.result
                ? search.result.resultCount === 0
                  ? '无结果'
                  : search.result.resultIndex < 0
                    ? `${search.result.resultCount}+`
                    : `${search.result.resultIndex + 1}/${search.result.resultCount}`
                : search.query.trim()
                  ? '—'
                  : ''}
            </span>
            <IconButton onClick={handleSearchPrev} aria-label="上一个结果">
              <ChevronUp aria-hidden />
            </IconButton>
            <IconButton onClick={handleSearchNext} aria-label="下一个结果">
              <ChevronDown aria-hidden />
            </IconButton>
            <IconButton onClick={handleSearchClose} aria-label="关闭搜索">
              <X aria-hidden />
            </IconButton>
          </div>
        )}
        {/* 屏读镜像：aria-live 区域，屏幕阅读器可朗读最近 N 行终端输出 */}
        <div
          ref={srLiveRef}
          data-testid="sr-live-mirror"
          aria-live="polite"
          aria-atomic="false"
          aria-label="终端输出"
          className="sr-only"
        />
        {/* FitAddon 按父元素边框盒算列数；用 inset 留白，避免把内距算进画布。 */}
        <div
          ref={containerRef}
          className="absolute inset-3 @2xl:inset-x-4"
          data-testid="xterm-container"
        />
        {!logsFailed && logsQuery.isLoading && !hasLogs ? (
          <div
            className="pointer-events-none absolute inset-0 flex flex-col gap-2.5 p-4"
            role="status"
            aria-label="终端加载中"
          >
            {Array.from({ length: 8 }, (_, i) => (
              <Skeleton
                key={i}
                tone="terminal"
                className="h-3.5"
                style={{ width: `${38 + ((i * 17) % 55)}%` }}
              />
            ))}
          </div>
        ) : !logsFailed && !hasLogs ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-mcs-terminal-fg">
            <TerminalSquare className="size-4" aria-hidden />
            <span className="text-mcs-xs">等待服务器日志...</span>
          </div>
        ) : null}
      </div>
      {/* 日志与实例快照独立到达。只有明确停止才将缓冲标为最后日志。 */}
      {stopped && hasLogs && (
        <div
          className="shrink-0 border-t border-mcs-border-muted bg-mcs-bg-muted px-3 py-1.5 text-center text-mcs-xs text-mcs-text-muted"
          role="status"
        >
          —— 服务器已停止，以上为最后日志 ——
        </div>
      )}
    </section>
  )
}
