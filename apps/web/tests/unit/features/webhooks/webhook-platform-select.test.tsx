/**
 * Webhook 渠道预设的单选组语义
 * 该处已是 role=radiogroup + role=radio + aria-checked，但 roving tabindex 与
 * 方向键缺一不可——否则读屏宣告了「单选组」，键盘操作却不符合模型（三个按钮各占一个 Tab 停靠点、
 * 方向键无响应）。本用例锁定补齐后的完整 APG 模型。
 * MSW 拦截列表与事件类型端点（结构占位虚构数据，严禁真实服务器信息）
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { Toaster } from 'sonner'
import { handlers } from '@tests/support/handlers'
import WebhookPage from '@/features/webhooks/webhook-page'
import { useConnectionStore } from '@/stores/connection'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
afterEach(() => server.resetHandlers())

function ok<T>(data: T) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <WebhookPage />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** 打开「新建 Webhook」对话框并返回渠道预设单选组 */
async function openPresetGroup(user: ReturnType<typeof userEvent.setup>) {
  renderPage()
  // 空态 CTA 与顶栏按钮同名「新建 Webhook」：取顶栏那个（列表为空时两个都在页面里）
  const triggers = await screen.findAllByRole('button', { name: /新建 Webhook/ })
  await user.click(triggers[0]!)
  return screen.getByRole('radiogroup', { name: 'Webhook 渠道预设' })
}

/** 一条 platform 为清单外值的 webhook（版本错配/旧数据；前端不做运行时校验） */
const legacyPlatformWebhook = {
  id: 1,
  name: '旧版通道',
  url: 'https://example.com/hook',
  secret: '',
  platform: 'discord',
  events: [] as string[],
  isEnabled: true,
}

beforeEach(() => {
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  server.use(
    http.get('*/api/v1/webhooks', () => ok([])),
    http.get('*/api/v1/webhooks/event-types', () => ok([])),
  )
})

describe('Webhook 渠道预设单选组', () => {
  it('是完整的单选组：radiogroup + 每项 radio/aria-checked + roving tabindex', async () => {
    const user = userEvent.setup()
    const group = await openPresetGroup(user)

    const radios = within(group).getAllByRole('radio')
    expect(radios).toHaveLength(6)
    // 默认选中「通用」：它是唯一可 Tab 进入的项
    const generic = within(group).getByRole('radio', { name: '通用' })
    expect(generic).toHaveAttribute('aria-checked', 'true')
    expect(generic).toHaveAttribute('tabindex', '0')
    expect(within(group).getByRole('radio', { name: '飞书' })).toHaveAttribute(
      'aria-checked',
      'false',
    )
    expect(within(group).getByRole('radio', { name: '飞书' })).toHaveAttribute('tabindex', '-1')
  })

  it('方向键移动并即时选中、焦点跟随；Home/End 跳首尾、首尾回绕', async () => {
    const user = userEvent.setup()
    const group = await openPresetGroup(user)
    const generic = within(group).getByRole('radio', { name: '通用' })
    generic.focus()

    fireEvent.keyDown(generic, { key: 'ArrowRight' })
    const feishu = within(group).getByRole('radio', { name: '飞书' })
    expect(feishu).toHaveAttribute('aria-checked', 'true')
    expect(feishu).toHaveFocus()

    fireEvent.keyDown(feishu, { key: 'End' })
    const pushplus = within(group).getByRole('radio', { name: 'PushPlus' })
    expect(pushplus).toHaveAttribute('aria-checked', 'true')
    expect(pushplus).toHaveFocus()

    // 末项右移回绕到首项（焦点同样跟随）
    fireEvent.keyDown(pushplus, { key: 'ArrowRight' })
    expect(generic).toHaveAttribute('aria-checked', 'true')
    expect(generic).toHaveFocus()

    fireEvent.keyDown(generic, { key: 'End' })
    fireEvent.keyDown(pushplus, { key: 'Home' })
    expect(generic).toHaveAttribute('aria-checked', 'true')
    expect(generic).toHaveFocus()
  })

  it('点击非选中项后停靠点迁移（组内恒好一个 tabindex=0）', async () => {
    const user = userEvent.setup()
    const group = await openPresetGroup(user)

    await user.click(within(group).getByRole('radio', { name: '钉钉' }))
    const stops = within(group)
      .getAllByRole('radio')
      .filter((el) => el.getAttribute('tabindex') === '0')
    expect(stops).toHaveLength(1)
    expect(stops[0]).toHaveAccessibleName('钉钉')
  })

  it('platform 为清单外值时组内仍有且仅有一个 Tab 停靠点（异常数据不得让键盘进不了组）', async () => {
    server.use(http.get('*/api/v1/webhooks', () => ok([legacyPlatformWebhook])))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: '设置 旧版通道' }))
    const group = screen.getByRole('radiogroup', { name: 'Webhook 渠道预设' })

    // findIndex 为 -1 时若直接拿它算 tabindex，六项会全为 -1：键盘按 Tab 直接跳过整组
    const stops = within(group)
      .getAllByRole('radio')
      .filter((el) => el.getAttribute('tabindex') === '0')
    expect(stops).toHaveLength(1)
    expect(stops[0]).toHaveAccessibleName('通用')
    // 且不谎报选中：当前值不在清单里，没有哪一项能代表它
    expect(within(group).queryAllByRole('radio', { checked: true })).toHaveLength(0)

    // 停靠点可用：无选中态下首次方向键落在首项本身（不跳到第 2 项）
    fireEvent.keyDown(stops[0]!, { key: 'ArrowRight' })
    expect(within(group).getByRole('radio', { name: '通用' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.keyDown(stops[0]!, { key: 'ArrowRight' })
    expect(within(group).getByRole('radio', { name: '飞书' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('方向键之外的按键不抢，也不吞掉默认行为', async () => {
    const user = userEvent.setup()
    const group = await openPresetGroup(user)
    const generic = within(group).getByRole('radio', { name: '通用' })
    generic.focus()

    fireEvent.keyDown(generic, { key: 'a' })
    expect(generic).toHaveAttribute('aria-checked', 'true')
    // preventDefault 只对已识别的方向键触发；误吞 Tab 会让键盘用户出不了组
    expect(fireEvent.keyDown(generic, { key: 'Tab' })).toBe(true)
  })
})

describe('Webhook 事件过滤「已选 N」计数', () => {
  const EVENT_TYPES = ['player.join', 'player.leave', 'player.death', 'instance.save']

  beforeEach(() => {
    localStorage.clear()
    useConnectionStore.setState({ status: 'ready', baseUrl: '', apiKey: 'test-key' })
    // 既有用例把 event-types mock 为空（chips 不渲染）；本组需要真实 chip 列表
    server.use(
      http.get('*/api/v1/webhooks', () => ok([])),
      http.get('*/api/v1/webhooks/event-types', () => ok(EVENT_TYPES)),
    )
  })

  it('指定事件模式未选时给出「至少选择一个事件」提示，不显示计数', async () => {
    const user = userEvent.setup()
    await openPresetGroup(user)
    const dialog = screen.getByRole('dialog')

    expect(within(dialog).getByText('请至少选择一个事件。')).toBeInTheDocument()
    expect(within(dialog).queryByText(/^已选 /)).not.toBeInTheDocument()
  })

  it('勾选事件后显示已选数量，随勾选/取消联动', async () => {
    const user = userEvent.setup()
    await openPresetGroup(user)
    const dialog = screen.getByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: '玩家加入' }))
    expect(within(dialog).getByText('已选 1')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: '玩家离开' }))
    expect(within(dialog).getByText('已选 2')).toBeInTheDocument()

    // 取消一个 → 计数回落
    await user.click(within(dialog).getByRole('button', { name: '玩家加入' }))
    expect(within(dialog).getByText('已选 1')).toBeInTheDocument()
  })

  it('「订阅全部可用事件」写入全部事件并隐藏逐项勾选，可切回指定事件', async () => {
    const user = userEvent.setup()
    await openPresetGroup(user)
    const dialog = screen.getByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: '订阅全部可用事件' }))

    expect(within(dialog).getByRole('button', { name: '订阅全部可用事件' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(dialog).getByText(`已选 ${EVENT_TYPES.length}`)).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '玩家加入' })).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: '指定事件' }))
    expect(within(dialog).getByRole('button', { name: '玩家加入' })).toBeInTheDocument()
  })

  it('「全部」模式按白名单派生提交集，而不是沿用旧数组', async () => {
    let posted: Record<string, unknown> | null = null
    server.use(
      http.post('*/api/v1/webhooks', async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>
        return ok({ id: 9, ...posted, createdAt: '', updatedAt: '', instanceId: null })
      }),
    )
    const user = userEvent.setup()
    await openPresetGroup(user)
    const dialog = screen.getByRole('dialog')

    await user.type(within(dialog).getByLabelText(/名称/), '演示通道')
    await user.type(within(dialog).getByLabelText(/URL/), 'https://example.com/hook')
    await user.click(within(dialog).getByRole('button', { name: '订阅全部可用事件' }))
    await user.click(within(dialog).getByRole('button', { name: '创建' }))

    await waitFor(() => expect(posted?.events).toEqual(EVENT_TYPES))
  })
})
