import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll, vi } from 'vitest'
import { render, fireEvent, waitFor, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers, mockInstanceStatus } from '@tests/support/handlers'
import { ServerTerminal } from '@/features/dashboard/components/server-terminal'
import { useTerminalStore } from '@/stores/terminal'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useUiStore } from '@/stores/ui'
import { MAX_BUFFER_ENTRIES } from '@/lib/terminal-log'

/**
 * 终端组件测试：Ctrl+L 清屏（xterm 在 jsdom 不可用，mock 掉；buffer 清空断言）/
 * 终端内搜索：搜索条开闭、Ctrl+F 拦截、Enter/上/下查找接线、n/m 计数、Esc 清理 /
 * JVM 眼睛切换：清屏全量重写（复现修复）
 */

/** 捕获 SearchAddon 与 xterm 内部注册物，供搜索/渲染交互断言（vi.hoisted 提升到 mock 工厂之前） */
const xtermStub = vi.hoisted(() => {
  type ResultCb = (r: { resultIndex: number; resultCount: number }) => void
  type TermEvent = { op: 'write'; text: string } | { op: 'clear' }
  return {
    customKeyHandlers: [] as ((e: {
      key: string
      ctrlKey?: boolean
      metaKey?: boolean
      preventDefault: () => void
    }) => boolean)[],
    searchAddonInstances: [] as {
      findNext: ReturnType<typeof vi.fn>
      findPrevious: ReturnType<typeof vi.fn>
      clearDecorations: ReturnType<typeof vi.fn>
      fireResults: (r: { resultIndex: number; resultCount: number }) => void
    }[],
    resultCb: null as ResultCb | null,
    /** Terminal 服务器（单渲染一个） */
    terminals: [] as {
      buffer: { active: { baseY: number; viewportY: number } }
      options: { theme?: unknown }
    }[],
    scrollToBottom: vi.fn(),
    scrollToLine: vi.fn(),
    /** 渲染事件序列：write/clear 依序记录（JVM 切换全量重写断言用） */
    events: [] as TermEvent[],
  }
})

// xterm 构造需要 canvas/测量，jsdom 不支持 → mock 最小面（ServerTerminal 用到的 API）
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: { theme?: unknown } = {}
    rows = 24
    buffer = { active: { baseY: 0, cursorY: 0, viewportY: 0 } }
    loadAddon() {}
    open() {}
    write(t: string, done?: () => void) {
      if (t) xtermStub.events.push({ op: 'write', text: t })
      done?.()
    }
    clear() {
      xtermStub.events.push({ op: 'clear' })
    }
    scrollToBottom = xtermStub.scrollToBottom
    scrollToLine = xtermStub.scrollToLine
    dispose() {}
    focus() {}
    onScroll() {
      return { dispose() {} }
    }
    attachCustomKeyEventHandler(
      h: (e: {
        key: string
        ctrlKey?: boolean
        metaKey?: boolean
        preventDefault: () => void
      }) => boolean,
    ) {
      xtermStub.customKeyHandlers.push(h)
    }
    constructor() {
      xtermStub.terminals.push(this)
    }
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}))
vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    findNext = vi.fn(() => true)
    findPrevious = vi.fn(() => true)
    clearDecorations = vi.fn()
    constructor() {
      xtermStub.searchAddonInstances.push(this)
    }
    // IEvent 形态：(cb) => IDisposable；捕获回调供测试手动驱动计数
    onDidChangeResults = (cb: (r: { resultIndex: number; resultCount: number }) => void) => {
      xtermStub.resultCb = cb
      return { dispose() {} }
    }
    fireResults(r: { resultIndex: number; resultCount: number }) {
      xtermStub.resultCb?.(r)
    }
  },
}))

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
// 用例中途断言失败时体内的还原语句不会执行，间谍会残留给后续用例——集中还原
afterEach(() => vi.restoreAllMocks())

beforeEach(() => {
  xtermStub.customKeyHandlers.length = 0
  xtermStub.searchAddonInstances.length = 0
  xtermStub.resultCb = null
  xtermStub.terminals.length = 0
  xtermStub.events.length = 0
  xtermStub.scrollToBottom.mockClear()
  xtermStub.scrollToLine.mockClear()
  useUiStore.setState({ theme: 'dark', terminalAutoScroll: true })
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  useServerStore.setState({
    status: mockInstanceStatus,
    systemStats: null,
    instanceId: 'demo',
    socketConnected: true,
    lastStatusEvent: null,
  })
  useTerminalStore.setState({ buffer: [], instanceId: 'demo', suppressBackfill: false })
})

function renderTerminal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <ServerTerminal />
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

describe('ServerTerminal', () => {
  it('没有崩溃记录也能从终端主动取样，目标是当前实例', () => {
    useUiStore.getState().setPerfSheetInstanceId(null)
    renderTerminal()
    fireEvent.click(screen.getByRole('button', { name: '查卡顿' }))
    expect(useUiStore.getState().perfSheetInstanceId).toBe('demo')
  })

  it('历史日志读取失败时可重试，实时日志仍可阅读', async () => {
    server.use(http.get('*/api/v1/instances/:id/logs', () => HttpResponse.error(), { once: true }))
    renderTerminal()
    const retry = await screen.findByRole('button', { name: '重试读取日志' })
    expect(screen.queryByText(/等待服务器日志/)).not.toBeInTheDocument()
    act(() => useTerminalStore.getState().pushEntry('demo', '实时行', 'stdout'))
    expect(screen.getByTestId('sr-live-mirror')).toHaveTextContent('实时行')
    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByText('历史日志加载失败')).not.toBeInTheDocument())
    expect(screen.getByTestId('sr-live-mirror')).toHaveTextContent('实时行')
  })

  it('缓冲裁头仍只追加新行，同文日志不合并，配色切换不重放', () => {
    const { pushEntry } = useTerminalStore.getState()
    for (let i = 1; i <= MAX_BUFFER_ENTRIES; i++) pushEntry('demo', `line-${i}`, 'stdout')
    renderTerminal()
    const terminal = xtermStub.terminals[0]!
    const theme = terminal.options.theme
    xtermStub.events.length = 0
    act(() => useUiStore.getState().setTheme('light'))
    expect(terminal.options.theme).not.toBe(theme)
    act(() => {
      pushEntry('demo', '下一条', 'stdout')
      pushEntry('demo', '下一条', 'stdout')
      pushEntry('other', '其他实例', 'stdout')
      pushEntry('demo', '末条', 'stderr')
    })
    expect(xtermStub.events).toEqual([
      { op: 'write', text: expect.stringContaining('下一条') },
      { op: 'write', text: expect.stringContaining('下一条') },
      { op: 'write', text: expect.stringContaining('末条') },
    ])
    const mirror = screen.getByTestId('sr-live-mirror')
    expect(mirror.textContent?.split('\n')).toEqual([
      ...Array.from({ length: 17 }, (_, i) => `line-${MAX_BUFFER_ENTRIES - 16 + i}`),
      '下一条',
      '下一条',
      '末条',
    ])
  })

  it('重启与首条日志同批到达，清屏后画布和读屏都不残留', () => {
    const { pushEntry, resetForRestart } = useTerminalStore.getState()
    pushEntry('demo', '旧进程', 'stdout')
    renderTerminal()
    const mirror = screen.getByTestId('sr-live-mirror')
    xtermStub.events.length = 0
    act(() => {
      resetForRestart()
      pushEntry('demo', '新进程', 'stdout')
    })
    expect(xtermStub.events).toEqual([
      { op: 'clear' },
      { op: 'write', text: expect.stringContaining('新进程') },
    ])
    expect(mirror.textContent).toBe('新进程')
    fireEvent.click(screen.getByRole('button', { name: '清空终端' }))
    expect(mirror).toBeEmptyDOMElement()
    act(() => pushEntry('demo', '继续', 'stdout'))
    expect(mirror.textContent).toBe('继续')
  })

  it('从其他实例切回时不向画布写入旧缓冲', () => {
    const { setInstance, pushEntry } = useTerminalStore.getState()
    setInstance('other')
    pushEntry('other', '别服日志', 'stdout')
    renderTerminal()
    act(() => pushEntry('demo', '本服日志', 'stdout'))
    expect(xtermStub.events.filter((e) => e.op === 'write')).toEqual([
      { op: 'write', text: expect.stringContaining('本服日志') },
    ])
  })

  it('上滚时仍写日志但不抢回底部，返回底部才跟随', () => {
    const { pushEntry } = useTerminalStore.getState()
    renderTerminal()
    const active = xtermStub.terminals[0]!.buffer.active
    active.baseY = 40
    active.viewportY = 30
    xtermStub.scrollToBottom.mockClear()
    act(() => pushEntry('demo', '上滚期间', 'stdout'))
    expect(xtermStub.scrollToBottom).not.toHaveBeenCalled()
    expect(screen.getByTestId('sr-live-mirror')).toHaveTextContent('上滚期间')
    active.viewportY = active.baseY
    act(() => pushEntry('demo', '回到底部', 'stdout'))
    expect(xtermStub.scrollToBottom).toHaveBeenCalledTimes(1)
  })

  it('禁用自动滚动时即使位于底部也保留阅读位置', () => {
    useUiStore.setState({ terminalAutoScroll: false })
    renderTerminal()
    const active = xtermStub.terminals[0]!.buffer.active
    active.baseY = active.viewportY = 8
    act(() => useTerminalStore.getState().pushEntry('demo', '新日志', 'stdout'))
    expect(xtermStub.scrollToLine).toHaveBeenCalledWith(8)
    expect(xtermStub.scrollToBottom).not.toHaveBeenCalled()
  })

  it('Ctrl+L 清空终端缓冲（window 捕获，P0 快捷键）', async () => {
    renderTerminal()
    // 等历史日志回填（MSW logs 端点）后塞入缓冲，再验证清屏
    await waitFor(() => expect(useTerminalStore.getState().buffer.length).toBeGreaterThan(0))
    fireEvent.keyDown(window, { key: 'l', ctrlKey: true })
    expect(useTerminalStore.getState().buffer).toHaveLength(0)
  })

  it('Cmd+L 同样清屏（macOS 习惯）', async () => {
    renderTerminal()
    await waitFor(() => expect(useTerminalStore.getState().buffer.length).toBeGreaterThan(0))
    fireEvent.keyDown(window, { key: 'L', metaKey: true })
    expect(useTerminalStore.getState().buffer).toHaveLength(0)
  })

  it('服务器切换同步清空 xterm——占位不再浮在旧服务器日志上（重叠回归）', async () => {
    renderTerminal()
    await waitFor(() => expect(useTerminalStore.getState().buffer.length).toBeGreaterThan(0))
    const clearCountBefore = xtermStub.events.filter((e) => e.op === 'clear').length
    act(() => {
      useServerStore.setState({ instanceId: 'other' })
    })
    // store 缓冲随 setInstance 归零，xterm 必须出现新的 clear 事件（旧日志不得残留）
    await waitFor(() => expect(useTerminalStore.getState().instanceId).toBe('other'))
    expect(xtermStub.events.filter((e) => e.op === 'clear').length).toBeGreaterThan(
      clearCountBefore,
    )
  })

  it('不带修饰键的 L 不清屏', async () => {
    renderTerminal()
    await waitFor(() => expect(useTerminalStore.getState().buffer.length).toBeGreaterThan(0))
    fireEvent.keyDown(window, { key: 'l' })
    expect(useTerminalStore.getState().buffer.length).toBeGreaterThan(0)
  })

  it('aria-live 屏读镜像区域存在且含终端文本', async () => {
    renderTerminal()
    const srMirror = await waitFor(() => document.querySelector('[data-testid="sr-live-mirror"]'))
    expect(srMirror).toBeTruthy()
    expect(srMirror?.getAttribute('aria-live')).toBe('polite')
    expect(srMirror?.getAttribute('aria-label')).toBe('终端输出')
    // 等日志回填后，屏读镜像应包含文本
    await waitFor(() => {
      expect(srMirror?.textContent).toBeTruthy()
    })
  })
})

describe('ServerTerminal 终端内搜索', () => {
  function lastAddon() {
    return xtermStub.searchAddonInstances.at(-1)
  }

  it('搜索按钮打开搜索条（role=search + input 可聚焦）→ 关闭按钮收起', async () => {
    const user = userEvent.setup()
    renderTerminal()
    await user.click(screen.getByRole('button', { name: '搜索终端内容' }))
    expect(screen.getByRole('search', { name: '终端内容搜索' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '搜索终端内容' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: '关闭搜索' }))
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
  })

  it('搜索按钮 tooltip 的快捷键按平台取词（macOS 是 ⌘，其余是 Ctrl）', async () => {
    const user = userEvent.setup()
    const { unmount } = renderTerminal()
    // jsdom 平台为 Linux：提示须与 handler 接受的修饰键（ctrl||meta）一致，
    // 也不能给 mac 用户按不出来的键
    await user.hover(screen.getByRole('button', { name: '搜索终端内容' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('搜索终端内容（Ctrl+F）')

    unmount()
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    renderTerminal()
    await user.hover(screen.getByRole('button', { name: '搜索终端内容' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('搜索终端内容（⌘+F）')
  })

  it('Ctrl+F 经 attachCustomKeyEventHandler 拦截：preventDefault + 打开搜索条（返回 false 阻断 xterm 处理）', () => {
    renderTerminal()
    expect(xtermStub.customKeyHandlers).toHaveLength(1)
    const pd = vi.fn()
    let handled: boolean | undefined
    act(() => {
      handled = xtermStub.customKeyHandlers[0]!({ key: 'f', ctrlKey: true, preventDefault: pd })
    })
    expect(pd).toHaveBeenCalledTimes(1)
    expect(handled).toBe(false)
    expect(screen.getByRole('search', { name: '终端内容搜索' })).toBeInTheDocument()
    // 非 Ctrl+F 按键放行
    expect(xtermStub.customKeyHandlers[0]!({ key: 'a', preventDefault: vi.fn() })).toBe(true)
  })

  it('输入 + Enter → findNext 接线（含装饰配置）；计数区域渲染 n/m', async () => {
    const user = userEvent.setup()
    renderTerminal()
    await user.click(screen.getByRole('button', { name: '搜索终端内容' }))
    const input = screen.getByRole('textbox', { name: '搜索终端内容' })
    await user.type(input, 'ERROR')
    await user.keyboard('{Enter}')
    const addon = lastAddon()!
    expect(addon.findNext).toHaveBeenCalledWith(
      'ERROR',
      expect.objectContaining({ decorations: expect.any(Object) }),
    )
    // addon 上报结果 → n/m 计数（resultIndex 0 起 → 显示 3/17）
    addon.fireResults({ resultIndex: 2, resultCount: 17 })
    expect(await screen.findByText('3/17')).toBeInTheDocument()
    // 再次 Enter：继续向后
    await user.keyboard('{Enter}')
    expect(addon.findNext).toHaveBeenCalledTimes(2)
  })

  it('上/下按钮 → findPrevious/findNext；Shift+Enter 向前；无结果时显示「无结果」', async () => {
    const user = userEvent.setup()
    renderTerminal()
    await user.click(screen.getByRole('button', { name: '搜索终端内容' }))
    const input = screen.getByRole('textbox', { name: '搜索终端内容' })
    await user.type(input, 'Exception')
    const addon = lastAddon()!
    await user.click(screen.getByRole('button', { name: '上一个结果' }))
    expect(addon.findPrevious).toHaveBeenCalledWith('Exception', expect.anything())
    await user.click(screen.getByRole('button', { name: '下一个结果' }))
    expect(addon.findNext).toHaveBeenCalledWith('Exception', expect.anything())
    await user.type(input, '{Shift>}{Enter}{/Shift}')
    expect(addon.findPrevious).toHaveBeenCalledTimes(2)
    // 无结果文案
    addon.fireResults({ resultIndex: 0, resultCount: 0 })
    expect(await screen.findByText('无结果')).toBeInTheDocument()
  })

  it('Esc 关闭搜索条：clearDecorations 清除高亮 + 计数清零', async () => {
    const user = userEvent.setup()
    renderTerminal()
    await user.click(screen.getByRole('button', { name: '搜索终端内容' }))
    const addon = lastAddon()!
    const input = screen.getByRole('textbox', { name: '搜索终端内容' })
    await user.type(input, 'ERROR')
    addon.fireResults({ resultIndex: 1, resultCount: 5 })
    expect(await screen.findByText('2/5')).toBeInTheDocument()
    await user.type(input, '{Escape}')
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
    expect(addon.clearDecorations).toHaveBeenCalled()
    // 重开后旧计数不残留
    await user.click(screen.getByRole('button', { name: '搜索终端内容' }))
    expect(screen.queryByText('2/5')).not.toBeInTheDocument()
  })

  it('关闭按钮与 Esc 同效：清除高亮；输入变化清计数等待下次查找', async () => {
    const user = userEvent.setup()
    renderTerminal()
    await user.click(screen.getByRole('button', { name: '搜索终端内容' }))
    const addon = lastAddon()!
    const input = screen.getByRole('textbox', { name: '搜索终端内容' })
    await user.type(input, 'WARN')
    addon.fireResults({ resultIndex: 0, resultCount: 3 })
    expect(await screen.findByText('1/3')).toBeInTheDocument()
    // 输入变化 → 旧计数失真清零
    await user.type(input, '2')
    expect(screen.queryByText('1/3')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '关闭搜索' }))
    expect(addon.clearDecorations).toHaveBeenCalled()
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
  })
})

describe('ServerTerminal JVM 眼睛切换（复现修复）', () => {
  const JVM_LINE = 'WARNING: A restricted method in java.lang.System.invoke has been called'

  /** 最近一次 clear 之后写入的行（全量重写断言窗口） */
  function writesAfterLastClear(): string[] {
    const ops = xtermStub.events
    const lastClear = ops.map((e) => e.op).lastIndexOf('clear')
    return ops
      .slice(lastClear + 1)
      .filter((e) => e.op === 'write')
      .map((e) => (e as { op: 'write'; text: string }).text)
  }

  it('切换「显示 JVM 警告」→ 清屏 + 历史行含 JVM 警告全量重写（修复前：只 clear 不重写，终端空白）', async () => {
    const user = userEvent.setup()
    // 覆盖 logs 端点：INFO + JVM 警告（stderr）+ INFO（envelope 结构与 apiGet 解包一致）
    server.use(
      http.get('*/api/v1/instances/:id/logs', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: [
            { text: '[00:00:01] [Server thread/INFO]: Starting minecraft server', type: 'stdout' },
            { text: JVM_LINE, type: 'stderr' },
            { text: '[00:00:05] [Server thread/INFO]: Done (1.2s)!', type: 'stdout' },
          ],
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    renderTerminal()
    await waitFor(() => expect(useTerminalStore.getState().buffer).toHaveLength(3))

    // 初始态（默认隐藏 JVM 警告）：2 行可见，无 clear，不含 JVM 行
    expect(xtermStub.events.filter((e) => e.op === 'write')).toHaveLength(2)
    expect(xtermStub.events.some((e) => e.op === 'clear')).toBe(false)
    expect(
      xtermStub.events.some((e) => e.op === 'write' && e.text.includes('restricted method')),
    ).toBe(false)

    // 切换显示：clear + 3 行全量重写（含 JVM 警告行）→ 历史行回填
    await user.click(screen.getByRole('button', { name: '显示 JVM 警告' }))
    await waitFor(() => expect(xtermStub.events.some((e) => e.op === 'clear')).toBe(true))
    await waitFor(() => expect(writesAfterLastClear()).toHaveLength(3))
    const rewritten = writesAfterLastClear()
    expect(rewritten.some((t) => t.includes('restricted method'))).toBe(true)

    // 切回隐藏：再次 clear + 2 行重写（JVM 行被过滤）
    await user.click(screen.getByRole('button', { name: '隐藏 JVM 警告' }))
    await waitFor(() => expect(writesAfterLastClear()).toHaveLength(2))
    const rewrittenBack = writesAfterLastClear()
    expect(rewrittenBack.some((t) => t.includes('restricted method'))).toBe(false)
  })

  it('日志先于状态到达时不报停止，只有当前实例明确停止时才标为最后日志', () => {
    useServerStore.setState({ status: null })
    useTerminalStore.setState({
      buffer: [{ text: '[19:37:44] Stopping server', level: 'INFO', jvmWarning: false }],
    })
    renderTerminal()
    expect(screen.queryByText(/服务器已停止/)).not.toBeInTheDocument()
    const stopped = { ...mockInstanceStatus, isRunning: false, startupState: 'stopped' as const }
    act(() => useServerStore.setState({ status: { ...stopped, id: 'other' } }))
    expect(screen.queryByText(/服务器已停止/)).not.toBeInTheDocument()
    act(() => useServerStore.setState({ status: stopped }))
    expect(screen.getByRole('status')).toHaveTextContent('服务器已停止')
    act(() => useServerStore.setState({ status: mockInstanceStatus }))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
