import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers, mockInstanceStatus } from '@tests/support/handlers'
import { CommandInput } from '@/features/dashboard/components/command-input'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useCommandBus } from '@/stores/command-bus'
import { useTerminalStore } from '@/stores/terminal'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import { DEFAULT_COMMAND_PRESETS } from '@/lib/mc-command-presets'

/**
 * 命令输入组件测试：补全 / 发送（MSW 拦截）/ 快捷 chips
 */

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

function renderInput() {
  const qc = new QueryClient()
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <CommandInput />
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  // 偏好已拉回（写入被拒绝的边界另有专门用例覆盖）
  usePanelPreferencesStore.setState({ remote: {}, saving: false })
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  useServerStore.setState({
    status: mockInstanceStatus,
    systemStats: null,
    instanceId: 'demo',
    socketConnected: true,
    lastStatusEvent: null,
  })
  useTerminalStore.setState({ buffer: [], instanceId: 'demo', suppressBackfill: false })
  useCommandBus.setState({ baseRunner: null, overlayRunner: null })
})

describe('CommandInput', () => {
  it('输入 / 开头触发补全（命令名前缀）', () => {
    renderInput()
    const input = screen.getByLabelText('服务器命令输入')
    fireEvent.change(input, { target: { value: '/ga' } })
    expect(screen.getByRole('option', { name: /gamemode/ })).toBeInTheDocument()
  })

  it('回车选中补全后收起候选，下一次回车发送，不能重复选中同一项', async () => {
    renderInput()
    const input = screen.getByLabelText('服务器命令输入')
    fireEvent.change(input, { target: { value: '/lis' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('/list')
    expect(input).toHaveAttribute('aria-expanded', 'false')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('命令在途时不重复发送，回执不会抹掉新草稿', async () => {
    let resolvePending!: () => void
    const pending = new Promise<void>((resolve) => {
      resolvePending = resolve
    })
    const posted: string[] = []
    server.use(
      http.post('*/api/v1/instances/:id/command', async ({ request }) => {
        posted.push(((await request.json()) as { command: string }).command)
        await pending
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: 'done',
          timestamp: '',
        })
      }),
    )
    renderInput()
    const input = screen.getByLabelText('服务器命令输入')
    fireEvent.change(input, { target: { value: 'list' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'help' } })
    resolvePending()
    await waitFor(() => expect(screen.getByRole('button', { name: '发送命令' })).toBeEnabled())
    expect(posted).toEqual(['list'])
    expect(input).toHaveValue('help')
  })

  it('删除快捷指令失败时保留原目标，可在确认框重试', async () => {
    server.use(http.put('*/api/v1/preferences', () => HttpResponse.error(), { once: true }))
    renderInput()
    const target = DEFAULT_COMMAND_PRESETS[0]!
    fireEvent.click(screen.getByRole('button', { name: '编辑快捷指令' }))
    fireEvent.click(screen.getByRole('button', { name: `删除 ${target}` }))
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('删除快捷指令失败')
    expect(screen.getByRole('dialog')).toHaveTextContent(target)
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(usePanelPreferencesStore.getState().remote?.commandPresets).not.toContain(target)
  })

  it('回车发送命令（MSW 拦截 command 端点）', async () => {
    renderInput()
    const input = screen.getByLabelText('服务器命令输入')
    fireEvent.change(input, { target: { value: 'say hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // RCON 响应插入终端；成功不弹 toast（终端为反馈源），以输入框清空为完成信号
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('快捷 chips：默认值逐条渲染', () => {
    renderInput()
    // chip 主体按钮的名称即命令全文（文本内容），tooltip 全文由 Radix Tooltip 提供
    for (const preset of DEFAULT_COMMAND_PRESETS) {
      expect(screen.getByRole('button', { name: preset })).toBeInTheDocument()
    }
  })

  it('删除快捷指令：经二次确认后移除并写入面板偏好', async () => {
    renderInput()
    const target = DEFAULT_COMMAND_PRESETS[0]!
    fireEvent.click(screen.getByRole('button', { name: '编辑快捷指令' }))
    fireEvent.click(screen.getByRole('button', { name: `删除 ${target}` }))
    // 确认前不删除（Dialog modal 置背景 aria-hidden，role 查询不可用，用文本断言）
    expect(screen.getByText(target)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^删除$/ }))
    // 落点是服务端偏好（换设备一致），不是本机 localStorage
    await waitFor(() => {
      expect(usePanelPreferencesStore.getState().remote?.commandPresets).not.toContain(target)
      expect(screen.queryByText(target)).not.toBeInTheDocument()
    })
  })

  it('点击 chip 主体仅填充不发送；播放按钮立即发送', async () => {
    renderInput()
    const preset = DEFAULT_COMMAND_PRESETS[0]!
    fireEvent.click(screen.getByRole('button', { name: preset }))
    expect(screen.getByLabelText('服务器命令输入')).toHaveValue(preset)
    expect(screen.getByLabelText('服务器命令输入')).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: `发送 ${preset}` }))
    await waitFor(() => expect(screen.getByLabelText('服务器命令输入')).toHaveValue(''))
  })

  it('编辑模式：常态只有播放键，进入后换成编辑与删除', () => {
    renderInput()
    const preset = DEFAULT_COMMAND_PRESETS[0]!
    expect(screen.getByRole('button', { name: `发送 ${preset}` })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: `编辑 ${preset}` })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '编辑快捷指令' }))
    expect(screen.getByRole('button', { name: `编辑 ${preset}` })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: `删除 ${preset}` })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: `发送 ${preset}` })).not.toBeInTheDocument()
  })

  it('行内改写：点铅笔出输入框，回车保存并写入面板偏好', async () => {
    renderInput()
    const preset = DEFAULT_COMMAND_PRESETS[0]!
    fireEvent.click(screen.getByRole('button', { name: '编辑快捷指令' }))
    fireEvent.click(screen.getByRole('button', { name: `编辑 ${preset}` }))

    const editor = screen.getByLabelText(`编辑快捷指令 ${preset}`)
    fireEvent.change(editor, { target: { value: 'tp @a 0 64 0' } })
    fireEvent.keyDown(editor, { key: 'Enter' })

    await waitFor(() =>
      expect(usePanelPreferencesStore.getState().remote?.commandPresets?.[0]).toBe('tp @a 0 64 0'),
    )
    expect(screen.queryByLabelText(`编辑快捷指令 ${preset}`)).not.toBeInTheDocument()
  })

  it('行内改写：Esc 取消不写入', () => {
    renderInput()
    const preset = DEFAULT_COMMAND_PRESETS[0]!
    fireEvent.click(screen.getByRole('button', { name: '编辑快捷指令' }))
    fireEvent.click(screen.getByRole('button', { name: `编辑 ${preset}` }))

    const editor = screen.getByLabelText(`编辑快捷指令 ${preset}`)
    fireEvent.change(editor, { target: { value: '不该保存' } })
    fireEvent.keyDown(editor, { key: 'Escape' })

    expect(screen.queryByLabelText(`编辑快捷指令 ${preset}`)).not.toBeInTheDocument()
    expect(usePanelPreferencesStore.getState().remote?.commandPresets).toBeUndefined()
  })

  it('切换面板时不沿用上一台的命令草稿和快捷指令编辑态', () => {
    renderInput()
    const preset = DEFAULT_COMMAND_PRESETS[0]!
    fireEvent.change(screen.getByLabelText('服务器命令输入'), { target: { value: 'say Steve' } })
    fireEvent.click(screen.getByRole('button', { name: '编辑快捷指令' }))
    fireEvent.click(screen.getByRole('button', { name: `编辑 ${preset}` }))
    fireEvent.change(screen.getByLabelText(`编辑快捷指令 ${preset}`), {
      target: { value: 'say Alex' },
    })
    act(() => usePanelPreferencesStore.getState().reset())
    expect(screen.getByLabelText('服务器命令输入')).toHaveValue('')
    expect(screen.getByRole('button', { name: `发送 ${preset}` })).toBeVisible()
  })

  it('注册命令总线 runner（Cmd+K 命令域桥）', () => {
    renderInput()
    const runner = useCommandBus.getState().overlayRunner
    expect(runner).not.toBeNull()
  })

  it('启动中禁用各发送入口，就绪未知时可通过命令总线发送', async () => {
    const sent: string[] = []
    server.use(
      http.post('*/api/v1/instances/:id/command', async ({ request }) => {
        sent.push(((await request.json()) as { command: string }).command)
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: null,
          timestamp: new Date().toISOString(),
        })
      }),
    )
    renderInput()
    const input = screen.getByLabelText('服务器命令输入')
    fireEvent.change(input, { target: { value: 'say blocked' } })
    act(() =>
      useServerStore.setState({ status: { ...mockInstanceStatus, startupState: 'starting' } }),
    )
    const send = screen.getByRole('button', { name: '发送命令' })
    const play = screen.getByRole('button', { name: `发送 ${DEFAULT_COMMAND_PRESETS[0]}` })
    expect(input).toBeDisabled()
    expect(send).toBeDisabled()
    expect(play).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('服务器正在启动，就绪后可发送命令')
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.click(send)
      fireEvent.click(play)
      useCommandBus.getState().overlayRunner?.('say blocked from palette')
    })

    act(() =>
      useServerStore.setState({ status: { ...mockInstanceStatus, startupState: 'unknown' } }),
    )
    expect(input).toBeEnabled()
    act(() => useCommandBus.getState().overlayRunner?.('say unknown'))
    await waitFor(() => expect(sent).toEqual(['say unknown']))
    expect(input).toHaveValue('say blocked')
  })

  describe('命令历史（↑↓）', () => {
    /** 发送两条命令入历史 */
    const sendCommands = async (cmds: string[]) => {
      const input = screen.getByLabelText('服务器命令输入')
      for (const cmd of cmds) {
        fireEvent.change(input, { target: { value: cmd } })
        fireEvent.keyDown(input, { key: 'Enter' })
        await waitFor(() => expect(input).toHaveValue(''))
      }
    }

    it('↑ 恢复最近发送的命令，再次 ↑ 翻更早一条', async () => {
      renderInput()
      await sendCommands(['say one', 'say two'])
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say two')
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say one')
    })

    it('↓ 沿历史向下，越过最新恢复导航前草稿', async () => {
      renderInput()
      await sendCommands(['say one', 'say two'])
      const input = screen.getByLabelText('服务器命令输入')
      // 先输入未发送的草稿
      fireEvent.change(input, { target: { value: 'say draft' } })
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say two')
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(input).toHaveValue('say draft')
      // 再次 ↓ 无变化（已退出导航）
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(input).toHaveValue('say draft')
    })

    it('连续相同命令去重（shell 语义）', async () => {
      renderInput()
      await sendCommands(['say same', 'say same', 'say other'])
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say other')
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say same')
      // 只有一条 say same（不出现两次）
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say same')
    })

    it('IME 组合期 ↑ 不触发历史导航', async () => {
      renderInput()
      await sendCommands(['say one'])
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.keyDown(input, { key: 'ArrowUp', isComposing: true })
      expect(input).toHaveValue('')
    })

    it('导航态输入新内容退出导航', async () => {
      renderInput()
      await sendCommands(['say one'])
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say one')
      fireEvent.change(input, { target: { value: 'fresh' } })
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(input).toHaveValue('fresh')
    })
  })

  describe('RCON 降级横幅', () => {
    it('isRunning + !isRconConnected 时显示降级横幅', () => {
      useServerStore.setState({
        status: {
          ...mockInstanceStatus,
          capabilities: { rcon: false, msmp: false, msmpPush: false },
        },
      })
      renderInput()
      const banner = screen.getByRole('status')
      expect(banner).toBeInTheDocument()
      expect(banner).toHaveTextContent('RCON 未启用，无法查看命令响应')
    })

    it('isRunning + isRconConnected 时不显示横幅', () => {
      useServerStore.setState({
        status: mockInstanceStatus,
      })
      renderInput()
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })

    it('!isRunning 时不显示横幅', () => {
      useServerStore.setState({ status: null })
      renderInput()
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
  })

  describe('历史状态回显', () => {
    it.each([
      { response: null, label: '命令已投递，未确认游戏执行' },
      { response: '', label: '游戏已响应' },
    ])('回执为 $response 时，历史显示 $label', async ({ response, label }) => {
      server.use(
        http.post('*/api/v1/instances/:id/command', () =>
          HttpResponse.json({
            status: 'ok',
            code: 0,
            message: 'Success',
            data: response,
            timestamp: '',
          }),
        ),
      )
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      // 非导航态指示器不显示
      expect(screen.queryByText(label)).not.toBeInTheDocument()
      fireEvent.change(input, { target: { value: 'say ok' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input).toHaveValue(''))
      // ↑ 进入导航 → 指示器出现
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say ok')
      expect(screen.getByText(label)).toBeInTheDocument()
      // 编辑退出导航 → 指示器消失
      fireEvent.change(input, { target: { value: 'fresh' } })
      expect(screen.queryByText(label)).not.toBeInTheDocument()
    })

    it('失败命令入列含 error，↑ 导航显示「失败: 原因」', async () => {
      server.use(
        http.post('*/api/v1/instances/:id/command', () =>
          HttpResponse.json(
            {
              status: 'error',
              code: 99999,
              message: 'mock 命令失败原因',
              details: null,
              timestamp: new Date().toISOString(),
            },
            { status: 500 },
          ),
        ),
      )
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.change(input, { target: { value: 'say bad' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      // 失败 toast + 输入框不清空（失败保留输入）
      expect(await screen.findByText(/命令发送失败/)).toBeInTheDocument()
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(screen.getByText('失败: mock 命令失败原因')).toBeInTheDocument()
    })

    it('连续重复命令仅更新状态不重复入列（后态覆盖前态）', async () => {
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      // 第一次成功入列
      fireEvent.change(input, { target: { value: 'say dup' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input).toHaveValue(''))
      // 第二次失败（覆盖状态）
      server.use(
        http.post('*/api/v1/instances/:id/command', () =>
          HttpResponse.json(
            {
              status: 'error',
              code: 99999,
              message: 'mock 二次失败',
              details: null,
              timestamp: new Date().toISOString(),
            },
            { status: 500 },
          ),
        ),
      )
      fireEvent.change(input, { target: { value: 'say dup' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(await screen.findByText(/命令发送失败/)).toBeInTheDocument()
      // 历史仍只有一条（↑ 一次到它，再 ↑ 不移动）
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(screen.getByText('失败: mock 二次失败')).toBeInTheDocument()
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say dup')
    })
  })

  describe('偏好未拉回时的写入闸门', () => {
    it('未拉取完成时保存快捷指令 → 提示失败，且不发写请求', async () => {
      usePanelPreferencesStore.setState({ remote: null, saving: false })
      let putCalls = 0
      server.use(
        http.put('*/api/v1/preferences', () => {
          putCalls += 1
          return HttpResponse.json({
            status: 'ok',
            code: 0,
            message: 'Success',
            data: {},
            timestamp: new Date().toISOString(),
          })
        }),
      )
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.change(input, { target: { value: 'say new-preset' } })
      fireEvent.click(screen.getByRole('button', { name: '存为预设' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('保存快捷指令失败')
      expect(putCalls).toBe(0)
      expect(screen.getByRole('button', { name: /重试快捷指令/ })).toBeEnabled()
    })
  })

  describe('命令历史来源（服务端 command_history）', () => {
    it('打开时读取服务端历史，↑ 可翻到旧命令', async () => {
      server.use(
        http.get('*/api/v1/command-history', () =>
          HttpResponse.json({
            status: 'ok',
            code: 0,
            message: 'Success',
            data: [
              {
                id: 2,
                instanceId: 'demo',
                command: 'say newer',
                source: 'api',
                success: true,
                response: null,
                durationMs: 3,
                createdAt: '2026-01-01T00:00:02Z',
              },
              {
                id: 1,
                instanceId: 'demo',
                command: 'say older',
                source: 'api',
                success: true,
                response: null,
                durationMs: 3,
                createdAt: '2026-01-01T00:00:01Z',
              },
            ],
            pagination: { page: 1, pageSize: 50, total: 2, totalPages: 1 },
            timestamp: '2026-01-01T00:00:03Z',
          }),
        ),
      )
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      // 服务端按 id 倒序返回，导航须按时间正序：↑ 先到最新。
      // 历史未加载完时 ↑ 是空操作（不推进导航位），故可重试到加载完为止。
      await waitFor(() => {
        fireEvent.keyDown(input, { key: 'ArrowUp' })
        expect(input).toHaveValue('say newer')
      })
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say older')
    })

    it('不再写本地历史（跨设备一致性由服务端承担）', async () => {
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.change(input, { target: { value: 'say persist-test' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input).toHaveValue(''))
      expect(localStorage.getItem('mcs-command-history')).toBeNull()
    })

    it('发送后 ↑ 能翻到刚发的命令', async () => {
      renderInput()
      const input = screen.getByLabelText('服务器命令输入')
      fireEvent.change(input, { target: { value: 'say fresh' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input).toHaveValue(''))
      fireEvent.keyDown(input, { key: 'ArrowUp' })
      expect(input).toHaveValue('say fresh')
    })
  })
})
