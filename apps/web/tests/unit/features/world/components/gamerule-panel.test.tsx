/**
 * GamerulePanel —— 世界页「游戏规则」面板。
 *
 * 数据走 `GET /instances/:id/gamerules`（名单与当前值都由服务器自述），保存走
 * `PUT /instances/:id/gamerules/:name`（服务端按 MSMP 类型写入，不可用时退 RCON），
 * 请求计数走 react-query + msw；跨服用例单独控制 API 完成顺序，分开验证写回与读回。
 *
 * 夹具覆盖三态（current / missing / unreadable）与一条**文案表里没有**的规则：
 * 后者用来钉住「查不到中文名只影响文案，不影响该行是否出现、是否可编辑」。
 * 规则名与取值均为公开的游戏数据，不含真实服务器信息。
 */
import { StrictMode } from 'react'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { Toaster, toast as sonnerToast } from 'sonner'
import { GamerulePanel } from '@/features/world/components/gamerule-panel'
import { useConnectionStore } from '@/stores/connection'
import { useAuthStore } from '@/stores/auth'
import { queryKeys } from '@/api/queries'
import * as worldApi from '@/api/world'
import { applyGameruleChange } from '@/features/world/queries'
import type { GamerulesResponse } from '@/api/types'

function ok<T>(data: T) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

/** 三态齐备：两条有值、一条本版本没有、一条读取失败，外加一条文案表里没有的规则 */
const SNAPSHOT: GamerulesResponse = {
  source: 'rcon',
  rules: [
    { name: 'keepInventory', status: 'current', type: 'boolean', value: 'false' },
    { name: 'randomTickSpeed', status: 'current', type: 'integer', value: '3' },
    { name: 'spawnChunkRadius', status: 'current', type: 'integer', value: '2' },
    { name: 'doVillageSieges', status: 'missing', type: null, value: null },
    { name: 'announceAdvancements', status: 'unreadable', type: null, value: null },
  ],
}

let gameruleHits = 0
let snapshot: GamerulesResponse = SNAPSHOT
let writes: Array<{ name: string; value: string }> = []
let saveStatus = 200
let writeChannel: 'rcon' | 'msmp' = 'msmp'
let snapshotStatus = 200

const server = setupServer(
  http.get('*/api/v1/instances/inst-1/gamerules', () => {
    gameruleHits++
    if (snapshotStatus !== 200) {
      return HttpResponse.json(
        { status: 'error', code: 50300, message: 'rcon offline', details: null, timestamp: '' },
        { status: snapshotStatus },
      )
    }
    return ok(snapshot)
  }),
  http.put('*/api/v1/instances/inst-1/gamerules/:name', async ({ request, params }) => {
    if (saveStatus !== 200) {
      return HttpResponse.json(
        {
          status: 'error',
          code: 50304,
          message: 'MSMP 与 RCON 都不可用，规则未写入',
          details: null,
          timestamp: '',
        },
        { status: saveStatus },
      )
    }
    const body = (await request.json()) as { value?: string }
    const name = String(params.name)
    writes.push({ name, value: body.value ?? '' })
    return ok({ name, value: body.value, channel: writeChannel })
  }),
)

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

beforeEach(() => {
  // sonner toast 存于模块级 store，跨测试残留会导致同文案 toast 重复匹配
  sonnerToast.dismiss()
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  gameruleHits = 0
  snapshot = SNAPSHOT
  writes = []
  saveStatus = 200
  writeChannel = 'msmp'
  snapshotStatus = 200
})

function renderPanel(opts: { connected?: boolean; msmp?: boolean; mcVersion?: string } = {}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  // StrictMode：main.tsx 挂在它下面，开发期 effect 会双执行。不套它，测试里的「一次挂载」
  // 与真实浏览器就不是同一件事，请求次数断言会在真机上失守
  const panel = (id: string) => (
    <StrictMode>
      <QueryClientProvider client={qc}>
        <GamerulePanel
          key={id}
          instanceId={id}
          mcVersion={opts.mcVersion ?? '1.21.4'}
          isRconConnected={opts.connected ?? true}
          msmpAvailable={opts.msmp ?? false}
        />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>
  )
  const view = render(panel('inst-1'))
  return { qc, switchTo: (id: string) => view.rerender(panel(id)) }
}

/** 取某一行的容器（行根节点带 data-testid，未读取态没有值控件可当锚点） */
function row(name: string): HTMLElement {
  return screen.getByTestId(`gamerule-row-${name}`)
}

describe('GamerulePanel 三态渲染', () => {
  it('current：有值 ⇒ 渲染可编辑控件（布尔行是开关、整数行是输入框）', async () => {
    renderPanel()
    expect(await screen.findByText('keepInventory')).toBeInTheDocument()
    const sw = within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' })
    expect(sw).toHaveAttribute('data-state', 'unchecked') // 端点值 false
    const input = within(row('randomTickSpeed')).getByLabelText('randomTickSpeed 值')
    expect(input).toHaveValue('3')
    expect(input).not.toBeDisabled()
  })

  it('missing：灰标「未读取」+ 原因走可聚焦浮层 + 不渲染任何值控件', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('doVillageSieges')
    const r = row('doVillageSieges')
    expect(r).toHaveAttribute('data-rule-status', 'missing')
    expect(within(r).getByText('未读取')).toBeInTheDocument()
    // 关键：不能退化成「开关关着」或「数字是 0」——那会把「没读到」读成事实
    expect(within(r).queryByRole('switch')).not.toBeInTheDocument()
    expect(within(r).queryByRole('textbox')).not.toBeInTheDocument()
    // 解释必须键盘与触屏都拿得到（裸 title 两者都取不到）
    await user.click(within(r).getByRole('button', { name: 'doVillageSieges 未读取原因' }))
    expect(
      await screen.findByRole('dialog', { name: 'doVillageSieges 未读取原因' }),
    ).toHaveTextContent('当前服务器版本没有这条规则，无法读取或修改')
  })

  it('unreadable：同样灰标禁用，但原因文案与 missing 不同', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('announceAdvancements')
    const r = row('announceAdvancements')
    expect(r).toHaveAttribute('data-rule-status', 'unreadable')
    expect(within(r).getByText('未读取')).toBeInTheDocument()
    expect(within(r).queryByRole('switch')).not.toBeInTheDocument()
    expect(within(r).queryByRole('textbox')).not.toBeInTheDocument()
    await user.click(within(r).getByRole('button', { name: 'announceAdvancements 未读取原因' }))
    expect(
      await screen.findByRole('dialog', { name: 'announceAdvancements 未读取原因' }),
    ).toHaveTextContent('读取当前值失败，可点「刷新」重试')
  })
})

it('RCON 已受理但读回不符：展示实际值并提示差异，不把回执当生效', async () => {
  writeChannel = 'rcon'
  const user = userEvent.setup()
  renderPanel()
  await screen.findByText('keepInventory')
  await user.click(within(row('keepInventory')).getByRole('switch'))
  await user.click(screen.getByRole('button', { name: '保存' }))

  expect(await screen.findByText(/keepInventory.*当前值为 false.*提交值 true/)).toBeInTheDocument()
  expect(screen.queryByText(/已更新规则 keepInventory/)).not.toBeInTheDocument()
  expect(within(row('keepInventory')).getByRole('switch')).not.toBeChecked()
  expect(writes).toEqual([{ name: 'keepInventory', value: 'true' }])
  // 挂载 1 次 + 保存后重取 1 次
  await waitFor(() => expect(gameruleHits).toBe(2))
})

describe('GamerulePanel 通道徽章', () => {
  it("source='msmp' ⇒ 徽章显示 MSMP，且规则行照常可编辑", async () => {
    snapshot = { source: 'msmp', rules: SNAPSHOT.rules }
    renderPanel()
    await screen.findByText('keepInventory')
    expect(screen.getByText('MSMP', { exact: true })).toBeInTheDocument()
    expect(screen.queryByText('RCON', { exact: true })).not.toBeInTheDocument()
    // 通道只解释「值从哪来」，不改变可编辑性
    expect(within(row('randomTickSpeed')).getByLabelText('randomTickSpeed 值')).not.toBeDisabled()
  })

  it("source='rcon' ⇒ 徽章显示 RCON", async () => {
    renderPanel()
    await screen.findByText('keepInventory')
    expect(screen.getByText('RCON', { exact: true })).toBeInTheDocument()
    expect(screen.queryByText('MSMP', { exact: true })).not.toBeInTheDocument()
  })

  it("source='none' ⇒ 不显示任何通道徽章（没有通道可交代）", async () => {
    snapshot = { source: 'none', rules: [] }
    renderPanel()
    await screen.findByText(/未能读取当前值/)
    expect(screen.queryByText('MSMP', { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByText('RCON', { exact: true })).not.toBeInTheDocument()
  })
})

describe('GamerulePanel 名单以服务器自述为准', () => {
  it('文案表里没有的规则照常出现且可编辑（只缺中文描述，不影响该行）', async () => {
    const user = userEvent.setup()
    renderPanel()

    // spawnChunkRadius 不在 1.21.4 的文案表里：显示原始名、没有描述，但控件齐全
    expect(await screen.findByText('spawnChunkRadius')).toBeInTheDocument()
    const input = within(row('spawnChunkRadius')).getByLabelText('spawnChunkRadius 值')
    expect(input).toHaveValue('2')
    expect(input).not.toBeDisabled()

    await user.clear(input)
    await user.type(input, '4')
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(writes).toEqual([{ name: 'spawnChunkRadius', value: '4' }]))
  })

  it('文案表没有的规则也不会被搜索藏掉（按原始名命中）', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('keepInventory')
    await user.type(screen.getByLabelText('搜索规则'), 'spawnChunk')
    expect(screen.getByText('spawnChunkRadius')).toBeInTheDocument()
    expect(screen.queryByText('keepInventory')).not.toBeInTheDocument()
  })
})

describe('GamerulePanel 读取失败', () => {
  it("source='none' ⇒ 整块「未能读取当前值」+ 重试，且不显示任何规则行", async () => {
    snapshot = { source: 'none', rules: [] }
    renderPanel()
    expect(await screen.findByText(/未能读取当前值/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重试/ })).toBeInTheDocument()
    // 不回退任何默认值：一条规则行都不画
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(screen.queryByText('未读取到任何规则')).not.toBeInTheDocument()
  })

  it('source=none 时点重试会重新请求，取到后恢复列表', async () => {
    snapshot = { source: 'none', rules: [] }
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText(/未能读取当前值/)
    expect(gameruleHits).toBe(1)

    snapshot = SNAPSHOT
    await user.click(screen.getByRole('button', { name: /重试/ }))
    expect(await screen.findByText('keepInventory')).toBeInTheDocument()
    expect(gameruleHits).toBe(2)
    expect(screen.queryByText(/未能读取当前值/)).not.toBeInTheDocument()
  })

  /* rosterFailed 与 source='none' 都是空 rules，但成因不同：前者通道通、只是名单那一问没答上来，
     用户该重试；后者是两条通道都不通，用户该去查连接。两种措辞各锁一条，且互相不许出现。 */
  it('rosterFailed ⇒ 「未能读取规则名单，可点重试」，不画规则行，也不说「通道都不可用」', async () => {
    snapshot = { source: 'rcon', rules: [], rosterFailed: true }
    renderPanel()
    expect(await screen.findByText('未能读取规则名单，可点重试')).toBeInTheDocument()
    expect(screen.queryByText(/命令通道与推送通道都不可用/)).not.toBeInTheDocument()
    expect(screen.queryByText(/未能读取当前值/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重试/ })).toBeInTheDocument()
    // 不画任何规则行（空 rules 不得被当成「一条规则都没有」的事实）
    expect(screen.queryByTestId(/^gamerule-row-/)).not.toBeInTheDocument()
    expect(screen.queryByText('未读取到任何规则')).not.toBeInTheDocument()
    // 通道是通的：徽章照常显示实际通道
    expect(screen.getByText('RCON', { exact: true })).toBeInTheDocument()
  })

  it("source='none' ⇒ 说「命令通道与推送通道都不可用」，不说「规则名单」", async () => {
    snapshot = { source: 'none', rules: [] }
    renderPanel()
    // 文案整句是「未能读取当前值：命令通道与推送通道都不可用」，故两条短语各断一次
    expect(await screen.findByText(/未能读取当前值/)).toBeInTheDocument()
    expect(screen.getByText(/命令通道与推送通道都不可用/)).toBeInTheDocument()
    expect(screen.queryByText(/未能读取规则名单/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重试/ })).toBeInTheDocument()
  })

  it('请求本身失败 ⇒ 同一出口提示「未能读取当前值」并说明原因', async () => {
    snapshotStatus = 503
    renderPanel()
    expect(await screen.findByText(/未能读取当前值/)).toBeInTheDocument()
    expect(screen.getByText(/rcon offline/)).toBeInTheDocument()
  })
})

describe('GamerulePanel 请求次数', () => {
  /* 这一条锁的是「一次挂载 = 一次取数」的接线（不轮询、StrictMode 下不翻倍）。
     jsdom 里 msw 是立即 resolve 的，抓不到「在途请求被中止后重取」那条路径——
     实际浏览器有代理延迟，StrictMode 卸载会中止在途请求并让第二次挂载重取一发，
     那份证据由 e2e 的请求计数持有，不在这里重复。 */
  it('一次挂载只发一次请求（StrictMode 下 effect 双执行也不得翻倍；不轮询）', async () => {
    renderPanel()
    await screen.findByText('keepInventory')
    // 给可能的二次请求留出落地时间：多打一次就会在下面被数到
    await new Promise((r) => setTimeout(r, 50))
    expect(gameruleHits).toBe(1)
  })

  it('同 key 重挂载（切走再切回本 Tab）在 staleTime 内复用缓存，不重打', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const view = (key: string) => (
      <StrictMode>
        <QueryClientProvider client={qc}>
          <GamerulePanel
            key={key}
            instanceId="inst-1"
            mcVersion="1.21.4"
            isRconConnected
            msmpAvailable={false}
          />
        </QueryClientProvider>
      </StrictMode>
    )
    const first = render(view('a'))
    await screen.findByText('keepInventory')
    await new Promise((r) => setTimeout(r, 50))
    expect(gameruleHits).toBe(1)

    first.unmount()
    render(view('b'))
    await screen.findByText('keepInventory')
    await new Promise((r) => setTimeout(r, 50))
    // staleTime 挡的是「刚取过又立刻重取」：整份快照背后是几十条串行命令
    expect(gameruleHits).toBe(1)
  })

  it('两条通道都不可用：不发请求 + 提示需要 RCON 或 MSMP + 控件与刷新禁用', async () => {
    renderPanel({ connected: false, msmp: false })
    expect(screen.getByText('gamerule 修改需要 RCON 或 MSMP 连接')).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 50))
    expect(gameruleHits).toBe(0)
    expect(screen.getByRole('button', { name: '刷新规则' })).toBeDisabled()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('仅 MSMP 可用（RCON 未连接）也照常取数并可编辑', async () => {
    snapshot = { source: 'msmp', rules: SNAPSHOT.rules }
    renderPanel({ connected: false, msmp: true })
    await screen.findByText('keepInventory')
    expect(screen.queryByText(/命令通道与推送通道都不可用/)).not.toBeInTheDocument()
    expect(screen.getByText('MSMP', { exact: true })).toBeInTheDocument()
    expect(within(row('randomTickSpeed')).getByLabelText('randomTickSpeed 值')).not.toBeDisabled()
  })
})

describe('GamerulePanel 保存归属', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    useAuthStore.setState({ session: null })
  })

  async function saving(waitAt: 'write' | 'read' | 'error') {
    const user = userEvent.setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const read = vi.spyOn(worldApi, 'apiGetGamerules').mockResolvedValue(SNAPSHOT)
    const write = vi.spyOn(worldApi, 'apiSetGamerule').mockImplementation(async () => {
      if (waitAt !== 'read') await gate
      if (waitAt === 'error') throw new Error('未收到回执')
      return { name: 'keepInventory', value: 'true', channel: 'msmp' as const }
    })
    const toasts = [
      vi.spyOn(sonnerToast, 'success'),
      vi.spyOn(sonnerToast, 'warning'),
      vi.spyOn(sonnerToast, 'error'),
    ]
    const view = renderPanel()
    await user.click(await screen.findByRole('switch', { name: 'keepInventory 开关' }))
    if (waitAt === 'read')
      read.mockImplementationOnce(async () => {
        await gate
        return SNAPSHOT
      })
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(write).toHaveBeenCalledTimes(1)
    if (waitAt === 'read') expect(read).toHaveBeenCalledTimes(2)
    return {
      ...view,
      read,
      write,
      release: async () => {
        await act(async () => {
          release()
          await gate
        })
        for (const toast of toasts) expect.soft(toast).not.toHaveBeenCalled()
      },
    }
  }

  it.each(['write', 'read', 'error'] as const)(
    '切服后不播旧服回执、不追加读取或让旧缓存变新鲜：%s',
    async (stage) => {
      const { qc, switchTo, release, read } = await saving(stage)
      const key = queryKeys.gamerules('inst-1')
      switchTo('inst-2')
      await act(async () => {
        await qc.invalidateQueries({ queryKey: key, refetchType: 'none' })
      })
      const calls = read.mock.calls.length
      await release()
      expect.soft(read).toHaveBeenCalledTimes(calls)
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true)
    },
  )

  it('切回同名服务器不能复活前一次保存', async () => {
    const { switchTo, release, read } = await saving('write')
    switchTo('inst-2')
    switchTo('inst-1')
    const input = await screen.findByLabelText('randomTickSpeed 值')
    const user = userEvent.setup()
    await user.clear(input)
    await user.type(input, '17')
    const calls = read.mock.calls.length
    await release()
    expect(read).toHaveBeenCalledTimes(calls)
    expect(input).toHaveValue('17')
  })

  it('更换连接后旧写入结束不能解除新保存的在途状态', async () => {
    const { release, write, qc } = await saving('write')
    act(() => useConnectionStore.setState({ apiKey: 'new-example' }))
    expect(qc.getQueryState(queryKeys.gamerules('inst-1'))?.isInvalidated).toBe(true)
    const user = userEvent.setup()
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    write.mockImplementationOnce(async () => {
      await gate
      return { name: 'keepInventory', value: 'true', channel: 'msmp' as const }
    })
    const field = screen.getByRole('switch', { name: 'keepInventory 开关' })
    await user.click(field)
    await user.click(screen.getByRole('button', { name: '保存' }))
    try {
      await release()
      expect(field).toBeDisabled()
    } finally {
      await act(async () => finish())
    }
    await waitFor(() => expect(field).toBeEnabled())
  })

  it.each(['地址', '密钥', '会话'])(
    '同名实例更换%s后可继续编辑，旧保存不再读回或提示',
    async (kind) => {
      const { release, read } = await saving('write')
      act(() => {
        if (kind === '地址') useConnectionStore.setState({ baseUrl: 'https://other.invalid' })
        if (kind === '密钥') useConnectionStore.setState({ apiKey: 'example-new-key' })
        if (kind === '会话')
          useAuthStore.setState({
            session: { token: 'demo-new', sessionId: 'demo-2', expiresAt: '2030-01-01T00:00:00Z' },
          })
      })
      const calls = read.mock.calls.length
      await release()
      expect(read).toHaveBeenCalledTimes(calls)
      expect(screen.getByRole('switch', { name: 'keepInventory 开关' })).toBeEnabled()
    },
  )
})

describe('GamerulePanel 行级编辑', () => {
  it('外部变更不盖编辑稿，取消按最新值恢复，不发写入或重读', async () => {
    const user = userEvent.setup()
    const { qc } = renderPanel()
    const input = await screen.findByLabelText('randomTickSpeed 值')
    await user.clear(input)
    await user.type(input, '11')
    await act(async () => {
      applyGameruleChange(qc, 'inst-1', { key: 'randomTickSpeed', value: 8 })
      applyGameruleChange(qc, 'inst-1', { key: 'keepInventory', value: true })
    })
    await waitFor(() => expect(within(row('keepInventory')).getByRole('switch')).toBeChecked())
    expect(input).toHaveValue('11')
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(input).toHaveValue('8')
    expect(writes).toEqual([])
    expect(gameruleHits).toBe(1)
  })

  it('保存后的读回尚未返回时，控件不以提交值盖住新推送', async () => {
    const user = userEvent.setup()
    const { qc } = renderPanel()
    const input = await screen.findByLabelText('randomTickSpeed 值')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get(
        '*/api/v1/instances/inst-1/gamerules',
        async () => {
          gameruleHits++
          await gate
          return ok(SNAPSHOT)
        },
        { once: true },
      ),
    )
    try {
      await user.clear(input)
      await user.type(input, '11')
      await user.click(screen.getByRole('button', { name: '保存' }))
      await waitFor(() => expect(gameruleHits).toBe(2))
      await waitFor(() => expect(input).toHaveValue('11'))
      await act(async () => {
        applyGameruleChange(qc, 'inst-1', { key: 'randomTickSpeed', value: 8 })
      })
      await waitFor(() => expect(input).toHaveValue('8'))
    } finally {
      release()
    }
    expect(await screen.findByText(/randomTickSpeed.*当前值为 8.*提交值 11/)).toBeInTheDocument()
    expect(input).toHaveValue('8')
  })

  it('bool：点开关 → 保存/取消出现 → 保存后刷新一次并确认当前值', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('keepInventory')

    await user.click(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    )
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument()
    snapshot = {
      source: 'rcon',
      rules: SNAPSHOT.rules.map((r) => (r.name === 'keepInventory' ? { ...r, value: 'true' } : r)),
    }
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(writes).toEqual([{ name: 'keepInventory', value: 'true' }]))
    expect(await screen.findByText('已更新规则 keepInventory = true')).toBeInTheDocument()
    // 保存后重取一次当前值（挂载 1 次 + 保存后 1 次）
    await waitFor(() => expect(gameruleHits).toBe(2))
    await waitFor(() =>
      expect(
        within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
      ).toHaveAttribute('data-state', 'checked'),
    )
    expect(screen.queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
  })

  it('保存后读取失败：不宣称生效，点重试取到后显示服务端值', async () => {
    writeChannel = 'rcon'
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('keepInventory')

    await user.click(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    )
    snapshotStatus = 503
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText(/未能读取当前值/)).toBeInTheDocument()
    expect(await screen.findByText(/keepInventory.*未能确认当前值/)).toBeInTheDocument()
    expect(screen.queryByText(/已更新规则 keepInventory/)).not.toBeInTheDocument()

    snapshotStatus = 200
    snapshot = SNAPSHOT
    await user.click(screen.getByRole('button', { name: /重试/ }))
    await screen.findByText('keepInventory')
    await waitFor(() =>
      expect(
        within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
      ).toHaveAttribute('data-state', 'unchecked'),
    )
  })

  it('保存后读取失败：其它途径触发的重新取数以实况为准', async () => {
    const user = userEvent.setup()
    const { qc } = renderPanel()
    await screen.findByText('keepInventory')

    await user.click(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    )
    // 保存成功后端点转红：这一轮重取失败
    snapshotStatus = 503
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText(/未能读取当前值/)).toBeInTheDocument()

    // 端点恢复，但**服务端仍说 false**（写命令没生效 / 这期间被别人改回去）
    snapshotStatus = 200
    snapshot = SNAPSHOT
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['mcs', 'gamerules', 'inst-1'] })
    })
    await screen.findByText('keepInventory')
    await waitFor(() =>
      expect(
        within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
      ).toHaveAttribute('data-state', 'unchecked'),
    )
  })

  it('int：输入新值 → 保存走 PUT', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('randomTickSpeed')
    const input = within(row('randomTickSpeed')).getByLabelText('randomTickSpeed 值')
    await user.clear(input)
    await user.type(input, '5')
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(writes).toEqual([{ name: 'randomTickSpeed', value: '5' }]))
  })

  it('取消 → 回滚草稿（开关回到已提交值，且不发写请求）', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('keepInventory')
    await user.click(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    )
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
    expect(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    ).toHaveAttribute('data-state', 'unchecked')
    expect(writes).toEqual([])
  })

  it('保存失败：toast 友好错误 + 退出编辑态（不回写本地值）', async () => {
    const user = userEvent.setup()
    saveStatus = 503
    renderPanel()
    await screen.findByText('keepInventory')
    await user.click(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    )
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText(/规则更新未确认：/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
    expect(
      within(row('keepInventory')).getByRole('switch', { name: 'keepInventory 开关' }),
    ).toHaveAttribute('data-state', 'unchecked')
  })

  it('越界值就地拦下并给出原因（该回包在服务端是静默成功，不拦就会「界面说改了、服务器没改」）', async () => {
    const user = userEvent.setup()
    // 区间表只覆盖 1.21.11+ 的 snake_case 名；旧命名体系实测不设规则级边界，一律不拦
    snapshot = {
      source: 'rcon',
      rules: [{ name: 'random_tick_speed', status: 'current', type: 'integer', value: '3' }],
    }
    renderPanel({ mcVersion: '26.3' })
    await screen.findByText('random_tick_speed')
    const input = within(row('random_tick_speed')).getByLabelText('random_tick_speed 值')
    await user.clear(input)
    await user.type(input, '-1')
    // 下界 0 由真实回包反推（-1 → Integer must not be less than 0），而该文本不在失败短语表里
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('不得小于 0：-1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    await user.clear(input)
    await user.type(input, '0')
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled()
  })

  /* 错误文案是**顶替**描述行而不是另起一行：它必须继承描述格那条「可压缩」的轨道，
     否则一条长原因（实测最长「不得大于 2147483647：2147483648」25 字）在窄屏下
     会把同一行的规则名与控件挤出去。jsdom 量不到宽度，故锁的是承担该性质的三个类：
     `min-w-0`（允许被压到内容宽以下）、`flex-1`（占满剩余）、`truncate`（超出省略）。
     这三个是一个整体，缺任一条性质就变——`min-w-0` 是其中唯一不可省的
     （flex 子项默认 min-width:auto，去掉它 truncate 永不生效，flex-1 也压不动）。 */
  it('错误格与描述格共用可压缩轨道（min-w-0 + flex-1 + truncate 一起承担「不撑破行、不挤走规则名」）', async () => {
    const user = userEvent.setup()
    snapshot = {
      source: 'rcon',
      rules: [{ name: 'random_tick_speed', status: 'current', type: 'integer', value: '3' }],
    }
    renderPanel({ mcVersion: '26.3' })
    await screen.findByText('random_tick_speed')

    // 先在描述态取锚点：两态的类名必须一致，否则「顶替」在几何上不成立
    const descCell = within(row('random_tick_speed')).getByTitle(
      '每游戏刻每区段中随机的方块刻发生的频率（例如植物生长，树叶腐烂等）。为0时禁用随机刻，较高的数字将增大随机刻频率。',
    )

    const input = within(row('random_tick_speed')).getByLabelText('random_tick_speed 值')
    await user.clear(input)
    await user.type(input, '-1')

    const errorCell = screen.getByRole('alert')
    expect(errorCell).toHaveTextContent('不得小于 0：-1')
    // 两态同一个轨道：任一态被单独改掉（例如错误格忘了写 truncate）就会红
    expect(errorCell.className).toBe(descCell.className)
    expect(errorCell).toHaveClass('min-w-0', 'flex-1', 'truncate')
  })
})

describe('GamerulePanel 搜索与分类', () => {
  it('搜索按名字过滤（无文案的行同样可被搜到）', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('keepInventory')
    await user.type(screen.getByLabelText('搜索规则'), 'keep')
    expect(screen.getByText('keepInventory')).toBeInTheDocument()
    expect(screen.queryByText('randomTickSpeed')).not.toBeInTheDocument()
  })

  it('分类 chip 来自当前名单与文案表（无文案的规则落「其他」，仍可单独筛出）', async () => {
    const user = userEvent.setup()
    snapshot = {
      source: 'rcon',
      rules: [
        { name: 'keep_inventory', status: 'current', type: 'boolean', value: 'false' },
        { name: 'random_tick_speed', status: 'current', type: 'integer', value: '3' },
        { name: 'spawn_chunk_radius', status: 'current', type: 'integer', value: '2' },
      ],
    }
    renderPanel({ mcVersion: '26.3' })
    await screen.findByText('keep_inventory')
    expect(screen.getByRole('button', { name: '玩家' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '世界更新' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '其他' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '生物' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '玩家' }))
    expect(screen.getByText('keep_inventory')).toBeInTheDocument()
    expect(screen.queryByText('random_tick_speed')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '其他' }))
    expect(screen.getByText('spawn_chunk_radius')).toBeInTheDocument()
  })

  it('搜索无匹配显示空态', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('keepInventory')
    await user.type(screen.getByLabelText('搜索规则'), '不存在的规则xyz')
    expect(screen.getByText('无匹配规则')).toBeInTheDocument()
  })
})
