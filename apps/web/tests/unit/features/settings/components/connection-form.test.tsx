/**
 * ConnectionForm 测试（连接表单）：
 * - 表单初始化（store 有值回填）/ 校验（地址留空合法，API Key 按会话是否适用决定必填）
 * - 测试连接：结果跟随草稿、不写 store；测试、保存、轮换期间锁定草稿
 * - 本地存储失败：普通保存留在表单，服务端已生效的轮换保留新值
 * - 公网 http 明文警告：触发 ConfirmDialog、取消中止、确认后继续；内网 http 不打扰
 * - 保存：normalizeBaseUrl（无协议补 https）→ setConfig + toast + onSaved + 状态行变已连接
 * - API Key 掩码 + 明文切换
 * - onboarding 不重复渲染入口外壳的标题，无连接状态行
 * - 从其他设备访问：设置页显示当前站点地址并可复制；onboarding 不显示
 * mock 数据为结构占位（虚构地址/密钥），严禁真实服务器信息
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster, toast as sonnerToast } from 'sonner'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { handlers, mockOverview } from '@tests/support/handlers'
import { authCapabilitiesResponseSchema } from '@mc-commander/schemas'
import * as client from '@/api/client'
import { OnboardingPage } from '@/features/onboarding/onboarding-page'
import { useAuthStore, SESSION_EXPIRED_EVENT } from '@/stores/auth'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { ConnectionForm } from '@/features/settings/components/connection-form'

/**
 * copyText 的模块级桩：本文件只在「复制配置」用例里断言**调用方传了什么文本**。
 * 复制机制本身（安全上下文 → execCommand 降级）在 `lib/__tests__/clipboard` 覆盖，
 * 这里真跑只会得到 false（jsdom 两条例行路径都不可用），反而掩盖调用点缺陷。
 */
const copyTextMock = vi.fn<(text: string) => Promise<boolean>>(async () => true)
vi.mock('@/lib/clipboard', () => ({
  copyText: (text: string) => copyTextMock(text),
  hasAsyncClipboard: () => false,
}))

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
// 用例级 server.use 覆写必须在每例后回收：否则前一例的「挂起/401/403」应答会漏到后一例
afterEach(() => server.resetHandlers())

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function okEnvelope(data: unknown) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

/** 错误信封（code 用服务端错误码，如 40103 会话过期） */
function okEnvelopeError(code: number, message: string) {
  return HttpResponse.json(
    { status: 'error', code, message, details: null, timestamp: new Date().toISOString() },
    { status: 400 },
  )
}

/** 渲染表单；返回 QueryClient 供「探测真正落定」类断言使用（不靠固定睡眠等结果） */
function renderForm(props: { variant?: 'settings' | 'onboarding'; onSaved?: () => void } = {}) {
  const onSaved = props.onSaved ?? vi.fn()
  // useUnsavedGuard 依赖 data router 上下文（useBlocker）；能力探测查询需 QueryClient
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: <ConnectionForm variant={props.variant} onSaved={onSaved} />,
      },
    ],
    { initialEntries: ['/'] },
  )
  return { onSaved, queryClient: renderRouter(router) }
}

function renderRouter(router: ReturnType<typeof createMemoryRouter>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <Toaster />
    </QueryClientProvider>,
  )
  return queryClient
}

/** 只提供能力探测的关闭态（其余端点点默认 handler） */
function useDisabledApiKeyChannel() {
  server.use(http.get('*/api/v1/auth/capabilities', () => okEnvelope({ apiKeyEnabled: false })))
}

/**
 * 等能力探测**真正落定**（请求已发出且客户端已消费响应）。
 *
 * 为什么不用固定睡眠：睡眠只是「大概等到了」，响应未返回时也会通过，是假绿。
 * 判据取 QueryClient 里**该地址那条** query 的状态（缓存里可能同时存在空地址那条
 * 「未指明面板」的禁用条目），并顺带把消费到的 data 交回调用方，使断言能证明
 * 「落定的正是那条响应」。
 */
async function waitCapabilitiesSettled(
  queryClient: QueryClient,
  baseUrl: string,
): Promise<unknown> {
  await waitCapabilitiesStatus(queryClient, baseUrl, 'success')
  return capabilitiesQuery(queryClient, baseUrl)?.state.data
}

/** 等能力探测**已失败落定**（40103 等）：同样以 query 状态为判据 */
async function waitCapabilitiesRejected(queryClient: QueryClient, baseUrl: string): Promise<void> {
  await waitCapabilitiesStatus(queryClient, baseUrl, 'error')
}

function capabilitiesQuery(queryClient: QueryClient, baseUrl: string) {
  return queryClient
    .getQueryCache()
    .findAll()
    .find((q) => q.queryKey[1] === 'auth-capabilities' && q.queryKey[2] === baseUrl)
}

async function waitCapabilitiesStatus(
  queryClient: QueryClient,
  baseUrl: string,
  status: 'success' | 'error',
) {
  await vi.waitFor(
    () => {
      const current = capabilitiesQuery(queryClient, baseUrl)?.state.status
      if (current !== status) {
        throw new Error(
          `能力探测未落定（${baseUrl}，期望 ${status}，当前 ${current ?? 'no-query'}）`,
        )
      }
    },
    { timeout: 3000 },
  )
  // 等 React 把新状态渲染进 DOM（query 通知 → setState → 提交）
  await act(async () => {})
}

beforeEach(() => {
  localStorage.clear()
  sonnerToast.dismiss()
  useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'unconfigured' })
  // 会话是第二条款凭据：逐个用例显式设置，避免上一例的会话泄漏（内存态不随 localStorage.clear 复位）
  useAuthStore.setState({ session: null })
  // 实时通道是在线判据：不复位会把上一例的「已连接」漏进本例
  useServerStore.setState({ socketConnected: false })
})

/** 造一个未过期的登录会话（结构占位，非真实凭据）；不写签发面板 = 旧会话口径（按适用处理） */
function setSession(token = 'sess-token-abc') {
  useAuthStore.setState({
    session: {
      token,
      sessionId: 'sess-mock-1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  })
}

/**
 * 临时替换 window.location（jsdom 的 location 可配置）：换设备访问卡片按它算地址。
 * 返回恢复函数——不恢复会把后面的用例一起带到假地址上。
 */
function stubLocation(href: string): () => void {
  const url = new URL(href)
  const original = Object.getOwnPropertyDescriptor(window, 'location')
  Object.defineProperty(window, 'location', {
    value: { origin: url.origin, hostname: url.hostname, host: url.host, href: url.href },
    configurable: true,
    writable: true,
  })
  return () => {
    if (original) Object.defineProperty(window, 'location', original)
  }
}

/** 造一个绑定到指定面板的登录会话（结构占位，非真实凭据） */
function setBoundSession(issuedFor: string, token = 'sess-token-abc') {
  useAuthStore.setState({
    session: {
      token,
      sessionId: 'sess-mock-1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      issuedFor,
    },
  })
}

/** 打开 API Key 信息入口：正文已收进浮层，入口是按钮，点开即全文进入可访问性树 */
async function openApiKeyHint() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'API Key 说明' }))
  return screen.findByRole('dialog', { name: 'API Key 说明' })
}

describe('ConnectionForm 渲染', () => {
  it('表单初始化：store 有值 → 地址与 API Key 回填', () => {
    useConnectionStore.setState({
      baseUrl: 'https://192.168.1.100:25566',
      apiKey: 'demo-key-123',
      status: 'ready',
    })
    renderForm()
    expect(screen.getByLabelText('面板地址')).toHaveValue('https://192.168.1.100:25566')
    expect(screen.getByLabelText('API Key')).toHaveValue('demo-key-123')
  })

  it('地址输入下方说明留空即当前地址', () => {
    renderForm()
    expect(screen.getByText(/留空即用当前地址/)).toBeInTheDocument()
  })

  it('settings variant：状态行三档——凭据存在不等于已连接', () => {
    useConnectionStore.setState({
      baseUrl: 'https://192.168.1.100:25566',
      apiKey: 'k',
      status: 'ready',
    })
    renderForm({ variant: 'settings' })
    // store 的 ready 只表示凭据在（服务端整体不可达时同样为 ready），
    // 所以它只能换来「凭据已配置」，换不来「已连接」
    expect(screen.getByText('凭据已配置')).toBeInTheDocument()
    expect(screen.queryByText('已连接')).not.toBeInTheDocument()

    // 实时通道在线才是已连接（与顶栏状态点同源）
    act(() => {
      useServerStore.setState({ socketConnected: true })
    })
    expect(screen.getByText('已连接')).toBeInTheDocument()

    act(() => {
      useServerStore.setState({ socketConnected: false })
      useConnectionStore.setState({ status: 'unconfigured' })
    })
    expect(screen.getByText('未连接')).toBeInTheDocument()
  })

  it('引导表单不重复页面标题和状态行，保存按钮说明去向', () => {
    useConnectionStore.setState({
      baseUrl: 'https://192.168.1.100:25566',
      apiKey: 'k',
      status: 'ready',
    })
    renderForm({ variant: 'onboarding' })
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    expect(screen.queryByText('已连接')).not.toBeInTheDocument()
    expect(screen.queryByText('未连接')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '连接并进入面板' })).toBeInTheDocument()
  })

  it('从其他设备访问：非环回地址下显示当前站点地址并可复制；onboarding 不显示', async () => {
    const restore = stubLocation('http://1.2.3.4:25566')
    try {
      const user = userEvent.setup()
      renderForm({ variant: 'settings' })
      expect(screen.getByText('http://1.2.3.4:25566')).toBeInTheDocument()

      copyTextMock.mockClear()
      await user.click(screen.getByRole('button', { name: '复制地址' }))
      expect(copyTextMock).toHaveBeenCalledWith('http://1.2.3.4:25566')

      cleanup()
      // 引导页是「首次连上」的流程，地址还没确定，给不了这一块
      renderForm({ variant: 'onboarding' })
      expect(screen.queryByText('从其他设备访问')).not.toBeInTheDocument()
    } finally {
      restore()
    }
  })

  it('从其他设备访问：本机地址（localhost/127.x）不给可复制地址，改为指路到服务器 IP', () => {
    const restore = stubLocation('http://localhost:25566')
    try {
      renderForm({ variant: 'settings' })
      // 环回地址在别的设备上打不开，给出它比不给更糟
      expect(screen.queryByText('http://localhost:25566')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '复制地址' })).not.toBeInTheDocument()
      expect(screen.getByText(/本机地址/)).toBeInTheDocument()
    } finally {
      restore()
    }
  })

  it('从其他设备访问：同源用户（地址留空 + 有会话）可保存，且地址不被写成绝对地址', async () => {
    setSession()
    const user = userEvent.setup()
    server.use(
      http.get('*/api/v1/overview', () => okEnvelope(mockOverview)),
      http.get('*/api/v1/auth/capabilities', () => okEnvelope({ apiKeyEnabled: true })),
    )
    renderForm({ variant: 'settings' })

    await user.click(screen.getByRole('button', { name: '保存连接' }))
    // 地址留空＝同源，请求走相对路径：钉成绝对地址会让用户换个地址访问时变成跨源
    await waitFor(() => expect(useConnectionStore.getState().status).toBe('ready'))
    expect(useConnectionStore.getState().baseUrl).toBe('')
  })

  it('API Key 默认掩码（password），眼睛按钮切换明文', async () => {
    const user = userEvent.setup()
    renderForm()
    const keyInput = screen.getByLabelText('API Key')
    expect(keyInput).toHaveAttribute('type', 'password')

    await user.click(screen.getByRole('button', { name: '显示 API Key' }))
    expect(keyInput).toHaveAttribute('type', 'text')

    await user.click(screen.getByRole('button', { name: '隐藏 API Key' }))
    expect(keyInput).toHaveAttribute('type', 'password')
  })
})

describe('ConnectionForm 校验', () => {
  it('地址留空（同源）不算空：只拦 API Key，不弹警告', async () => {
    let requested = 0
    server.use(
      http.get('*/api/v1/overview', () => {
        requested += 1
        return okEnvelope(mockOverview)
      }),
    )
    const user = userEvent.setup()
    renderForm()

    const key = screen.getByLabelText('API Key')
    expect(key).toBeRequired()
    await user.click(screen.getByRole('button', { name: '测试连接' }))
    expect(screen.queryByText('请填写服务器地址')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('请填写 API Key')
    expect(key).toBeInvalid()
    expect(key).toHaveAccessibleDescription('请填写 API Key')
    expect(requested).toBe(0)

    await user.click(screen.getByRole('button', { name: '保存连接' }))
    expect(screen.getByText('请填写 API Key')).toBeInTheDocument()
    expect(useConnectionStore.getState().apiKey).toBe('')
    await user.type(key, 'x')
    expect(key).not.toBeInvalid()
    expect(key).not.toHaveAccessibleDescription('请填写 API Key')
  })
})

describe('ConnectionForm 测试连接', () => {
  it('成功：GET /overview 用表单值临时构造 config（URL 与 X-API-Key 正确），不写 store', async () => {
    let capturedUrl = ''
    let capturedKey: string | null = null
    server.use(
      http.get('*/api/v1/overview', ({ request }) => {
        capturedUrl = request.url
        capturedKey = request.headers.get('X-API-Key')
        return okEnvelope(mockOverview)
      }),
    )
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')
    await user.click(screen.getByRole('button', { name: '测试连接' }))

    expect(await screen.findByText('连接成功')).toBeInTheDocument()
    expect(capturedUrl).toBe('https://192.168.1.100:25566/api/v1/overview')
    expect(capturedKey).toBe('test-key-abc')
    // 测试不持久化配置
    expect(useConnectionStore.getState().baseUrl).toBe('')
    expect(useConnectionStore.getState().apiKey).toBe('')
  })

  it('失败（服务端错误信封）：显示友好错误文案（getFriendlyErrorText）', async () => {
    server.use(
      http.get('*/api/v1/overview', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40101,
            message: 'Invalid or expired API Key',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 401 },
        ),
      ),
    )
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'wrong-key')
    await user.click(screen.getByRole('button', { name: '测试连接' }))

    expect(await screen.findByText(/API Key 无效或已过期/)).toBeInTheDocument()
  })

  it('失败（网络错误）：提示「连接失败，请检查配置」', async () => {
    server.use(http.get('*/api/v1/overview', () => HttpResponse.error()))
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')
    await user.click(screen.getByRole('button', { name: '测试连接' }))

    expect(await screen.findByText(/连接测试失败：连接失败，请检查配置/)).toBeInTheDocument()
  })

  it.each([
    ['测试连接', '测试中...', '连接成功'],
    ['保存连接', '保存中...', '面板地址已保存'],
    [
      '重新生成',
      '生成中...',
      '新 API Key 已生成并启用，旧 Key 已失效。请在刷新或关闭页面前备份新 Key',
    ],
  ])('%s 在途：已展开的导入区、草稿和其他操作一起锁定，完成后恢复', async (name, busy, done) => {
    const { promise: pending, resolve: release } = deferred<Response>()
    server.use(
      http.get('*/api/v1/overview', () => pending),
      http.post('*/api/v1/rotate-key', () => pending),
    )
    const user = userEvent.setup()
    renderForm()
    const url = screen.getByLabelText('面板地址')
    const key = screen.getByLabelText('API Key')
    await user.type(key, 'demo')
    const toggle = screen.getByRole('button', { name: '粘贴导入' })
    await user.click(toggle)
    const box = screen.getByLabelText('粘贴连接配置')
    await user.click(box)
    await user.paste('面板地址: https://panel-b.example.com\nAPI Key: fake-key-b')
    const controls = [
      url,
      key,
      toggle,
      box,
      ...['填入表单', '测试连接', '保存连接', '重新生成', '复制配置'].map((name) =>
        screen.getByRole('button', { name }),
      ),
    ]
    await user.click(screen.getByRole('button', { name }))
    try {
      expect(await screen.findByRole('button', { name: busy })).toBeDisabled()
      for (const control of controls) expect(control).toBeDisabled()
    } finally {
      await act(async () => {
        release(okEnvelope(name === '重新生成' ? { apiKey: 'fake-key-new' } : mockOverview))
      })
    }
    expect(await screen.findByText(done)).toBeInTheDocument()
    for (const control of controls) expect(control).toBeEnabled()
  })

  it('引导页的测试结果说明未保存，修改草稿后撤下', async () => {
    const user = userEvent.setup()
    renderForm({ variant: 'onboarding' })
    const key = screen.getByLabelText('API Key')
    await user.type(key, 'demo')
    await user.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText('连接成功')).toBeInTheDocument()
    expect(screen.getByText(/未保存/)).toHaveTextContent('连接并进入面板')
    await user.type(key, 'x')
    expect(screen.queryByText('连接成功')).not.toBeInTheDocument()
  })

  it('已存连接在线也不能给新草稿背书；改地址、改 Key、导入、复测失败均清除成功和延迟', async () => {
    useConnectionStore.setState({ apiKey: 'demo', status: 'ready' })
    useServerStore.setState({ socketConnected: true })
    const user = userEvent.setup()
    renderForm()
    const test = screen.getByRole('button', { name: '测试连接' })
    const verify = async () => {
      await user.click(test)
      expect(await screen.findByText('连接成功')).toBeInTheDocument()
      expect(screen.getByText(/延迟/)).toBeInTheDocument()
    }
    const expectCleared = () => {
      expect(screen.queryByText(/连接成功|已连接|延迟/)).not.toBeInTheDocument()
    }
    await verify()
    await user.type(screen.getByLabelText('面板地址'), 'example.com')
    expectCleared()
    expect(screen.getByLabelText('API Key')).toHaveValue('')
    await user.type(screen.getByLabelText('API Key'), 'demo')
    await verify()
    await user.type(screen.getByLabelText('API Key'), 'x')
    expectCleared()
    await verify()
    await user.click(screen.getByRole('button', { name: '粘贴导入' }))
    await user.click(screen.getByLabelText('粘贴连接配置'))
    await user.paste('面板地址: https://panel-b.example.com\nAPI Key: fake-key-b')
    await user.click(screen.getByRole('button', { name: '填入表单' }))
    expectCleared()
    await verify()
    server.use(http.get('*/api/v1/overview', () => HttpResponse.error()))
    await user.click(test)
    await screen.findByText(/连接测试失败/)
    expectCleared()
  })
})

describe('ConnectionForm 明文传输警告', () => {
  it('公网 http 测试：触发确认 → 取消中止（无请求）；再次确认后继续', async () => {
    let requested = 0
    server.use(
      http.get('*/api/v1/overview', () => {
        requested += 1
        return okEnvelope(mockOverview)
      }),
    )
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('面板地址'), 'http://example.com:25566')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')

    await user.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText('明文传输警告')).toBeInTheDocument()
    expect(screen.getByText(/您正在通过 HTTP（非加密）连接公网服务器/)).toBeInTheDocument()

    // 取消 → 中止：弹窗关闭、无请求、无 toast
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByText('明文传输警告')).not.toBeInTheDocument()
    expect(requested).toBe(0)

    // 再次触发 → 仍然继续 → 请求放行
    await user.click(screen.getByRole('button', { name: '测试连接' }))
    await user.click(await screen.findByRole('button', { name: '仍然继续' }))
    expect(await screen.findByText('连接成功')).toBeInTheDocument()
    expect(requested).toBe(1)
  })

  it('公网 http 保存：取消不写 store；确认后仍保存 + onSaved', async () => {
    const user = userEvent.setup()
    const { onSaved } = renderForm({ variant: 'settings' })
    await user.type(screen.getByLabelText('面板地址'), 'http://example.com:25566')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')

    await user.click(screen.getByRole('button', { name: '保存连接' }))
    expect(await screen.findByText('明文传输警告')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(useConnectionStore.getState().baseUrl).toBe('')
    expect(onSaved).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '保存连接' }))
    await user.click(await screen.findByRole('button', { name: '仍然继续' }))
    expect(await screen.findByText('面板地址已保存')).toBeInTheDocument()
    expect(useConnectionStore.getState().baseUrl).toBe('http://example.com:25566')
    expect(useConnectionStore.getState().apiKey).toBe('test-key-abc')
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('内网 http 不触发警告：直接测试', async () => {
    let requested = 0
    server.use(
      http.get('*/api/v1/overview', () => {
        requested += 1
        return okEnvelope(mockOverview)
      }),
    )
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('面板地址'), 'http://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')
    await user.click(screen.getByRole('button', { name: '测试连接' }))

    expect(await screen.findByText('连接成功')).toBeInTheDocument()
    expect(requested).toBe(1)
    expect(screen.queryByText('明文传输警告')).not.toBeInTheDocument()
  })
})

function blockConfigStorage() {
  const write = Storage.prototype.setItem
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === 'mcs-connection') throw new DOMException('模拟写入失败', 'QuotaExceededError')
    write.call(this, key, value)
  })
}

function hasUnsavedGuard() {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
}

describe('ConnectionForm 在途离开', () => {
  afterEach(() => vi.restoreAllMocks())

  function holdResponse(method: 'apiRequest' | 'apiPost') {
    const request = vi.spyOn(client, method)
    const response = deferred<Response>()
    server.use(
      http.get('*/api/v1/overview', () => response.promise),
      http.post('*/api/v1/rotate-key', () => response.promise),
    )
    return async () => {
      expect(request).toHaveBeenCalledTimes(1)
      await act(async () => {
        response.resolve(okEnvelope(method === 'apiPost' ? { apiKey: 'demo-new' } : mockOverview))
        // 等客户端消费成功回执，避免在保存续延运行前就断言「没有写入」。
        await request.mock.results[0]!.value
      })
    }
  }

  it.each([
    ['放弃修改并离开', '登录页已显示'],
    ['放弃修改并离开', '登录页加载中'],
    ['放弃修改并离开', '确认框打开时'],
    ['留下', '确认框打开时'],
    ['留下', '确认框关闭后'],
  ])('引导页%s，%s收到成功回执', async (choice, timing) => {
    const user = userEvent.setup()
    const reply = holdResponse('apiRequest')
    const login = deferred<null>()
    const router = createMemoryRouter(
      [
        { path: '/onboarding', Component: OnboardingPage },
        { path: '/login', loader: () => login.promise, element: <div>登录页</div> },
        { path: '/dashboard', element: <div>仪表盘</div> },
      ],
      { initialEntries: ['/onboarding'] },
    )
    renderRouter(router)
    const before = sonnerToast.getHistory().length
    const outcome = () => ({
      path: router.state.location.pathname,
      key: useConnectionStore.getState().apiKey,
      stored: localStorage.getItem('mcs-connection'),
      successes: sonnerToast
        .getHistory()
        .slice(before)
        .filter((t) => 'type' in t && t.type === 'success').length,
    })
    const unsaved = { key: '', stored: null, successes: 0 }
    await user.type(screen.getByLabelText('API Key'), 'demo')
    await user.click(screen.getByRole('button', { name: '连接并进入面板' }))
    await user.click(screen.getByRole('link', { name: /返回登录页/ }))
    const button = await screen.findByRole('button', { name: choice })
    if (timing === '确认框打开时') {
      await reply()
      expect(outcome()).toEqual({ ...unsaved, path: '/onboarding' })
    }
    await user.click(button)
    if (timing === '登录页加载中') {
      expect(router.state.navigation.location?.pathname).toBe('/login')
      await reply()
    }
    await act(async () => login.resolve(null))
    if (timing === '登录页已显示') await screen.findByText('登录页')
    if (timing === '登录页已显示' || timing === '确认框关闭后') await reply()
    if (choice === '留下') {
      expect(outcome()).toEqual({
        path: '/dashboard',
        key: 'demo',
        stored: JSON.stringify({ baseUrl: '' }),
        successes: 1,
      })
    } else {
      expect(outcome()).toEqual({ ...unsaved, path: '/login' })
    }
  })

  it('设置页未改草稿直接卸载，晚到的普通保存不覆盖新配置', async () => {
    useConnectionStore.setState({ apiKey: 'demo', status: 'ready' })
    const reply = holdResponse('apiRequest')
    const { onSaved } = renderForm()
    await userEvent.setup().click(screen.getByRole('button', { name: '保存连接' }))
    cleanup()
    useConnectionStore.getState().setConfig({ apiKey: 'demo-other' })
    await reply()
    expect(useConnectionStore.getState().apiKey).toBe('demo-other')
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('设置页卸载后收到已生效的轮换，仅在内存保留新 Key', async () => {
    useConnectionStore.setState({ apiKey: 'demo', status: 'ready' })
    const reply = holdResponse('apiPost')
    renderForm()
    await userEvent.setup().click(screen.getByRole('button', { name: '重新生成' }))
    cleanup()
    await reply()
    expect(useConnectionStore.getState().apiKey).toBe('demo-new')
    expect(JSON.parse(localStorage.getItem('mcs-connection')!)).toEqual({ baseUrl: '' })
  })
})

describe('ConnectionForm 保存', () => {
  it.each([
    ['onboarding', '连接并进入面板'],
    ['settings', '保存连接'],
  ] as const)(
    '%s 存储写入失败：不切配置、不报成功、不导航，保留原始草稿可重试',
    async (variant, label) => {
      const user = userEvent.setup()
      const { onSaved } = renderForm({ variant })
      const url = screen.getByLabelText('面板地址')
      const key = screen.getByLabelText('API Key')
      await user.click(url)
      await user.paste('panel-b.example.com/')
      await user.type(key, 'demo')
      const save = screen.getByRole('button', { name: label })
      const spy = blockConfigStorage()
      const before = sonnerToast.getHistory().length
      try {
        await user.click(save)
        await waitFor(() => expect(spy).toHaveBeenCalledWith('mcs-connection', expect.any(String)))
        expect(onSaved).not.toHaveBeenCalled()
        expect(sonnerToast.getHistory().slice(before)).not.toContainEqual(
          expect.objectContaining({ type: 'success' }),
        )
        expect(useConnectionStore.getState()).toMatchObject({
          baseUrl: '',
          apiKey: '',
          status: 'unconfigured',
        })
        expect(url).toHaveValue('panel-b.example.com/')
        expect(key).toHaveValue('demo')
        expect(hasUnsavedGuard()).toBe(true)
        expect(screen.getByRole('alert')).toHaveTextContent('面板地址未能保存到此浏览器')
        expect(screen.getByRole('alert')).toHaveTextContent(label)
      } finally {
        spy.mockRestore()
      }
      await user.click(save)
      await screen.findByText('面板地址已保存')
      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hasUnsavedGuard()).toBe(false)
      expect(JSON.parse(localStorage.getItem('mcs-connection')!)).toEqual({
        baseUrl: 'https://panel-b.example.com',
      })
      expect(useConnectionStore.getState().apiKey).toBe('demo')
    },
  )

  it('保存：normalizeBaseUrl（无协议补 https + 去尾斜杠）→ 先测试通过 → setConfig + toast + onSaved + 状态行已连接', async () => {
    const user = userEvent.setup()
    const { onSaved } = renderForm({ variant: 'settings' })
    expect(screen.getByText('未连接')).toBeInTheDocument()

    await user.type(screen.getByLabelText('面板地址'), '192.168.1.100:25566/')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')
    await user.click(screen.getByRole('button', { name: '保存连接' }))

    expect(await screen.findByText('面板地址已保存')).toBeInTheDocument()
    const s = useConnectionStore.getState()
    expect(s.baseUrl).toBe('https://192.168.1.100:25566')
    expect(s.apiKey).toBe('test-key-abc')
    expect(s.status).toBe('ready')
    expect(onSaved).toHaveBeenCalledTimes(1)
    // 状态行联动：保存后 store ready → 已连接
    expect(screen.getByText('已连接')).toBeInTheDocument()
  })

  it('保存前强制测试：连接失败 → 提示具体原因且不写 store、不 onSaved', async () => {
    server.use(http.get('*/api/v1/overview', () => HttpResponse.error()))
    const user = userEvent.setup()
    const { onSaved } = renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'test-key-abc')
    await user.click(screen.getByRole('button', { name: '保存连接' }))

    expect(await screen.findByText(/保存失败：连接失败，请检查配置/)).toBeInTheDocument()
    // 未写入：store 保持未配置，onSaved 未调用（杜绝「告知失败但已生效」）
    const s = useConnectionStore.getState()
    expect(s.baseUrl).toBe('')
    expect(s.apiKey).toBe('')
    expect(onSaved).not.toHaveBeenCalled()
    expect(screen.getByText('未连接')).toBeInTheDocument()
  })
})

describe('ConnectionForm 登录会话凭据（有会话时 API Key 可空）', () => {
  it('无会话：Key 必填约束不常驻，点开信息入口读到全文', async () => {
    renderForm()
    // 正文不常驻（否则「收进浮层」没发生）
    expect(
      screen.queryByText('当前地址没有可用的登录会话：必须填写 API Key 才能连接。'),
    ).not.toBeInTheDocument()
    const hint = await openApiKeyHint()
    expect(hint).toHaveTextContent('当前地址没有可用的登录会话：必须填写 API Key 才能连接。')
  })

  it('有会话：入口读到「可留空」（会话优先于 Key）+ 机器凭据定位说明', async () => {
    setSession()
    renderForm()
    const hint = await openApiKeyHint()
    // 定位说明与代码实际行为逐条对应：单例全局 / 无过期 / 权限等同管理员 / 可整体关闭
    expect(hint).toHaveTextContent('已登录：浏览器用登录会话鉴权，此处可留空。')
    expect(screen.getByLabelText('API Key')).not.toBeRequired()
    expect(hint).toHaveTextContent('单例全局')
    expect(hint).toHaveTextContent('无过期')
    expect(hint).toHaveTextContent('权限等同于管理员（可访问全部接口）')
    expect(hint).toHaveTextContent('API_KEY_ENABLED=false 可整体关闭该通道')
  })

  it('有会话 + Key 留空：保存放行，请求走 Bearer 且不带 X-API-Key，写入地址且不误存空 Key', async () => {
    setSession()
    let capturedAuth: string | null = null
    let capturedKey: string | null = null
    server.use(
      http.get('*/api/v1/overview', ({ request }) => {
        capturedAuth = request.headers.get('Authorization')
        capturedKey = request.headers.get('X-API-Key')
        return okEnvelope(mockOverview)
      }),
    )
    const user = userEvent.setup()
    const { onSaved } = renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.click(screen.getByRole('button', { name: '保存连接' }))

    expect(await screen.findByText('面板地址已保存')).toBeInTheDocument()
    expect(screen.queryByText('请填写 API Key')).not.toBeInTheDocument()
    expect(capturedAuth).toBe('Bearer sess-token-abc')
    expect(capturedKey).toBeNull()
    const s = useConnectionStore.getState()
    expect(s.baseUrl).toBe('https://192.168.1.100:25566')
    expect(s.apiKey).toBe('')
    expect(JSON.parse(localStorage.getItem('mcs-connection')!)).toEqual({ baseUrl: s.baseUrl })
    // 会话即凭据：状态行进位到已连接
    expect(s.status).toBe('ready')
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('无会话 + Key 留空：仍拦截（回归防线，空 Key 不得放行）', async () => {
    let requested = 0
    server.use(
      http.get('*/api/v1/overview', () => {
        requested += 1
        return okEnvelope(mockOverview)
      }),
    )
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.click(screen.getByRole('button', { name: '保存连接' }))

    expect(screen.getByText('请填写 API Key')).toBeInTheDocument()
    expect(requested).toBe(0)
    expect(useConnectionStore.getState().baseUrl).toBe('')
  })

  it('测试连接命中 40103：提示可兑现的出路且不拆本机会话（会话保留、无全局登出）', async () => {
    setSession()
    server.use(
      http.get('*/api/v1/overview', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40103,
            message: '会话不存在或已登出，请重新登录',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 401 },
        ),
      ),
    )
    const expiredListener = vi.fn()
    window.addEventListener(SESSION_EXPIRED_EVENT, expiredListener)
    try {
      const user = userEvent.setup()
      renderForm()
      await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
      await user.click(screen.getByRole('button', { name: '测试连接' }))

      expect(await screen.findByText(/当前地址的登录会话已过期/)).toBeInTheDocument()
      // 会话适用于本地址时才可能收到 40103；此时填 Key 也没用（有可用会话时只发 Bearer），
      // 故提示里不得出现「填 API Key / 清空 Key」这类本界面做不到的动作
      expect(screen.getByText(/退出登录后重新登录该面板/)).toBeInTheDocument()
      expect(screen.queryByText(/(填写|清空|清除).*API Key/)).not.toBeInTheDocument()
      expect(expiredListener).not.toHaveBeenCalled()
      expect(useAuthStore.getState().session?.token).toBe('sess-token-abc')
    } finally {
      window.removeEventListener(SESSION_EXPIRED_EVENT, expiredListener)
    }
  })

  it('会话属于别的面板：地址下方提示本地址将改用 API Key（并给出退出登录后重新登录的出路）', async () => {
    setBoundSession('https://panel-a.example.com')
    renderForm()
    expect(screen.getByText(/当前登录会话属于/)).toBeInTheDocument()
    expect(screen.getByText('https://panel-a.example.com')).toBeInTheDocument()
    // 本地址没有可用会话 → Key 必填（约束收进信息入口，正文不常驻）
    const hint = await openApiKeyHint()
    expect(hint).toHaveTextContent('当前地址没有可用的登录会话：必须填写 API Key 才能连接。')
  })

  it('会话属于本地址（含旧会话）：不显示异面板提示', async () => {
    setBoundSession(window.location.origin)
    renderForm()
    expect(screen.queryByText(/当前登录会话属于/)).not.toBeInTheDocument()
    const hint = await openApiKeyHint()
    expect(hint).toHaveTextContent('已登录：浏览器用登录会话鉴权，此处可留空。')
  })

  it('会话属于别的面板：测试连接改用本地址的 X-API-Key，不拿 A 的令牌换 40103（也不被踢下线）', async () => {
    setBoundSession('https://panel-a.example.com')
    let capturedAuth: string | null = null
    let capturedKey: string | null = null
    server.use(
      http.get('*/api/v1/overview', ({ request }) => {
        capturedAuth = request.headers.get('Authorization')
        capturedKey = request.headers.get('X-API-Key')
        return okEnvelope(mockOverview)
      }),
    )
    const expiredListener = vi.fn()
    window.addEventListener(SESSION_EXPIRED_EVENT, expiredListener)
    try {
      const user = userEvent.setup()
      renderForm()
      await user.type(screen.getByLabelText('面板地址'), 'https://panel-b.example.com')
      await user.type(screen.getByLabelText('API Key'), 'key-b')
      await user.click(screen.getByRole('button', { name: '测试连接' }))

      expect(await screen.findByText('连接成功')).toBeInTheDocument()
      expect(capturedAuth).toBeNull()
      expect(capturedKey).toBe('key-b')
      expect(expiredListener).not.toHaveBeenCalled()
      expect(useAuthStore.getState().session?.token).toBe('sess-token-abc')
    } finally {
      window.removeEventListener(SESSION_EXPIRED_EVENT, expiredListener)
    }
  })
})

describe('ConnectionForm 重新生成 API Key', () => {
  it('轮换已生效但存储失败：不丢新值，提示先备份；重试保存不再轮换', async () => {
    const user = userEvent.setup()
    const rotate = vi.fn(() => okEnvelope({ apiKey: 'demo-new' }))
    server.use(http.post('*/api/v1/rotate-key', rotate))
    useConnectionStore.getState().setConfig({ apiKey: 'demo-old' })
    renderForm()
    const spy = blockConfigStorage()
    const before = sonnerToast.getHistory().length
    try {
      await user.click(screen.getByRole('button', { name: '重新生成' }))
      await waitFor(() => expect(spy).toHaveBeenCalledWith('mcs-connection', expect.any(String)))
      expect(screen.getByLabelText('API Key')).toHaveValue('demo-new')
      expect(useConnectionStore.getState()).toMatchObject({ apiKey: 'demo-new', status: 'ready' })
      expect(sonnerToast.getHistory().slice(before)).not.toContainEqual(
        expect.objectContaining({ type: 'success' }),
      )
      expect(screen.getByRole('alert')).toHaveTextContent(
        /新 API Key 已生效.*旧 Key 已失效.*面板地址未能保存到此浏览器.*备份.*保存连接/,
      )
      expect(hasUnsavedGuard()).toBe(true)
      await user.type(screen.getByLabelText('API Key'), 'x')
      await user.click(screen.getByRole('button', { name: '恢复新 Key 和地址' }))
      expect(screen.getByLabelText('API Key')).toHaveValue('demo-new')
      await user.click(screen.getByRole('button', { name: '保存连接' }))
      await screen.findByText(/重试保存仍未成功/)
      expect(screen.getByRole('alert')).toHaveTextContent(/新 API Key 已生效.*备份/)
    } finally {
      spy.mockRestore()
    }
    await user.click(screen.getByRole('button', { name: '保存连接' }))
    await screen.findByText('面板地址已保存')
    expect(rotate).toHaveBeenCalledTimes(1)
    expect(JSON.parse(localStorage.getItem('mcs-connection')!)).toEqual({ baseUrl: '' })
    expect(useConnectionStore.getState().apiKey).toBe('demo-new')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(hasUnsavedGuard()).toBe(false)
  })

  it('轮换成功：调 rotate-key → 表单值/状态行更新 + 立即写入 store（新 key 生效）', async () => {
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'old-key-abc')
    await user.click(screen.getByRole('button', { name: '重新生成' }))

    expect(
      await screen.findByText(
        '新 API Key 已生成并启用，旧 Key 已失效。请在刷新或关闭页面前备份新 Key',
      ),
    ).toBeInTheDocument()
    // 输入框回填新 key
    expect(screen.getByLabelText('API Key')).toHaveValue('mcck-mock-0000-0000-0000-0001')
    // store 立即更新（旧 key 已失效，必须同步否则后续请求 401）
    const s = useConnectionStore.getState()
    expect(s.apiKey).toBe('mcck-mock-0000-0000-0000-0001')
    expect(s.status).toBe('ready')
  })

  it('轮换失败（401）：错误 toast + 表单与 store 不变', async () => {
    server.use(
      http.post('*/api/v1/rotate-key', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40101,
            message: 'Invalid API Key',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 401 },
        ),
      ),
    )
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'bad-key')
    await user.click(screen.getByRole('button', { name: '重新生成' }))

    expect(await screen.findByText(/API Key 无效/)).toBeInTheDocument()
    expect(screen.getByLabelText('API Key')).toHaveValue('bad-key')
    expect(useConnectionStore.getState().apiKey).toBe('')
  })

  /**
   * 40303 的兜底：能力查询已经把入口藏掉了，但「未知态保持可见」策略下入口仍可能
   * 被点到（查询失败/超时）——那时必须点名原因，且不写 store。
   * 用「能力探测不可达」构造未知态（不是关闭态），才是这条路径的真实形态。
   */
  it('能力未知（探测失败）+ 轮换 40303：错误文案点名通道已关闭，且不写 store', async () => {
    server.use(
      http.get('*/api/v1/auth/capabilities', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 50000,
            message: '服务器内部错误',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 500 },
        ),
      ),
      http.post('*/api/v1/rotate-key', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40303,
            message: 'API Key 通道已关闭，无法轮换；如需自动化凭据请先启用该通道',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 403 },
        ),
      ),
    )
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://192.168.1.100:25566')
    await user.type(screen.getByLabelText('API Key'), 'old-key-abc')
    // 未知态（探测失败）不隐藏入口：隐藏是不可自证的，误隐藏无从恢复
    const rotate = await screen.findByRole('button', { name: '重新生成' })
    expect(rotate).toBeEnabled()

    await user.click(rotate)

    expect(await screen.findByText(/API Key 通道已关闭/)).toBeInTheDocument()
    expect(screen.getByLabelText('API Key')).toHaveValue('old-key-abc')
    expect(useConnectionStore.getState().apiKey).toBe('')
  })
})

/**
 * 轮换入口的可见性由服务端能力探测（GET /auth/capabilities）驱动。
 *
 * 为什么不能省掉这次探测：API_KEY_ENABLED 只存在于服务端部署配置，客户端无法推断。
 * 曾被考虑的替代信号是「用 API Key 握手成功」，但通道关闭时 fail-closed 只拒绝
 * **携带 Key** 的请求（不携带 Key 的公开端点照常 200），它证明的只是「地址可达」，
 * 据此隐藏会得到一个在真实部署里随机消失的入口——那是把不确定当确定。
 */
describe('ConnectionForm API Key 轮换入口的可见性', () => {
  it('能力开启（默认）：入口可见可点', async () => {
    useConnectionStore.setState({
      baseUrl: 'https://192.168.1.100:25566',
      apiKey: 'demo-key-123',
      status: 'ready',
    })
    renderForm({ variant: 'settings' })

    expect(await screen.findByRole('button', { name: '重新生成' })).toBeEnabled()
    // 开启态保留凭据定位说明（机器凭据 / 无过期 / 等同管理员），已收进信息入口
    const hint = await openApiKeyHint()
    expect(hint).toHaveTextContent('权限等同于管理员')
  })

  it('能力关闭（apiKeyEnabled=false）：入口不可见，且给出关闭原因；凭据输入框仍在', async () => {
    const user = userEvent.setup()
    useDisabledApiKeyChannel()
    useConnectionStore.setState({
      baseUrl: 'https://192.168.1.100:25566',
      apiKey: 'demo-key-123',
      status: 'ready',
    })
    renderForm({ variant: 'settings' })

    expect(await screen.findByText(/部署配置已关闭 API Key 通道/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新生成' })).not.toBeInTheDocument()
    // 通道关闭不妨碍编辑草稿，只隐藏轮换入口。
    expect(screen.getByLabelText('API Key')).toBeInTheDocument()
    // 关闭原因与恢复路径收进信息入口：正文只留状态与后果（「填了也没用」的直接解释）
    expect(screen.queryByText(/值仍保留在服务端/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'API Key 通道关闭说明' }))
    expect(await screen.findByRole('dialog', { name: 'API Key 通道关闭说明' })).toHaveTextContent(
      '值仍保留在服务端',
    )
  })

  it('能力未知（探测挂起）：入口保持可见（不隐藏是不可自证的保守选择）', async () => {
    server.use(http.get('*/api/v1/auth/capabilities', () => new Promise<never>(() => {})))
    // 用会话（而非 Key）让探测起飞：beforeEach 会清空 Key，会话是本文件的第二条款凭据
    useConnectionStore.setState({ baseUrl: 'https://192.168.1.100:25566', status: 'ready' })
    setSession()

    const { queryClient } = renderForm({ variant: 'settings' })

    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled()
    expect(screen.queryByText(/部署配置已关闭 API Key 通道/)).not.toBeInTheDocument()
    // 把「未知态来自挂起的探测」变成可证事实：只看按钮可见会连「探测根本没起飞」也放过
    expect(capabilitiesQuery(queryClient, 'https://192.168.1.100:25566')?.state.fetchStatus).toBe(
      'fetching',
    )
  })

  it('onboarding 语境：入口不出现（与粘贴一次性 Key 的流程相邻，误触即作废）', async () => {
    // 不种凭据：无凭据时探测不可能起飞，而未知态一律保持可见（同一规则，见上一例的结论）——
    // 故本例里入口缺席只可能来自语境门，而非能力态
    renderForm({ variant: 'onboarding' })

    expect(await screen.findByLabelText('API Key')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新生成' })).not.toBeInTheDocument()
  })

  it('切换面板地址：按新面板能力重新判定（能力属于面板，不属于本机）', async () => {
    server.use(
      http.get('*/api/v1/auth/capabilities', ({ request }) => {
        const host = new URL(request.url).host
        return okEnvelope({ apiKeyEnabled: host !== 'panel-b.example.com' })
      }),
    )
    useConnectionStore.setState({
      baseUrl: 'https://panel-a.example.com',
      apiKey: 'demo-key-123',
      status: 'ready',
    })
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })

    // A 面板：入口可见
    expect(await screen.findByRole('button', { name: '重新生成' })).toBeEnabled()

    // 改到关闭了通道的 B 面板 → 入口随之隐藏
    const urlInput = screen.getByLabelText('面板地址')
    await user.clear(urlInput)
    await user.type(urlInput, 'https://panel-b.example.com')
    expect(screen.getByLabelText('API Key')).toHaveValue('')
    await user.click(screen.getByLabelText('API Key'))
    await user.paste('demo')
    expect(await screen.findByText(/部署配置已关闭 API Key 通道/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新生成' })).not.toBeInTheDocument()
  })

  it('粘贴导入切换地址时，防抖期间不把新 Key 送到原面板', async () => {
    const panelA = 'https://panel-a.example.com'
    const panelB = 'https://panel-b.example.com'
    const targets: string[] = []
    server.use(
      http.get('*/api/v1/auth/capabilities', ({ request }) => {
        if (request.headers.has('X-API-Key')) targets.push(new URL(request.url).origin)
        return okEnvelope({ apiKeyEnabled: false })
      }),
    )
    useConnectionStore.setState({ baseUrl: panelA, apiKey: '' })
    const user = userEvent.setup()
    const { queryClient } = renderForm()
    await user.click(screen.getByRole('button', { name: '粘贴导入' }))
    await user.click(screen.getByLabelText('粘贴连接配置'))
    await user.paste(`面板地址: ${panelB}\nAPI Key: demo`)
    await user.click(screen.getByRole('button', { name: '填入表单' }))
    await waitCapabilitiesSettled(queryClient, panelB)
    expect(targets).toEqual([panelB])
  })

  /**
   * 「成功但不可判读」这一档：200 且 status=ok，但 data 读不出布尔值。
   * 判定必须是 `=== false`，不能是「探测成功即视为关闭」，也不能把 `!== false` 当真值校验。
   * 三档形状一起锁，防「信任成功状态」与「拿非布尔当真值」两类实现。
   */
  it.each([
    ['data 为 null', null],
    ['data 缺字段', {}],
    ['apiKeyEnabled 非布尔', { apiKeyEnabled: 'yes' }],
  ])('能力响应畸形成功（%s）：不判为关闭，入口保持可见可操作', async (_label, data) => {
    // 「何为畸形」的判据来自契约本身而非本用例的臆断：这三档都过不了
    // authCapabilitiesResponseSchema，故客户端只能按「不可判读」保守处理
    expect(authCapabilitiesResponseSchema.safeParse(data).success).toBe(false)
    server.use(http.get('*/api/v1/auth/capabilities', () => okEnvelope(data)))
    useConnectionStore.setState({
      baseUrl: 'https://192.168.1.100:25566',
      apiKey: 'demo-key-123',
      status: 'ready',
    })
    const user = userEvent.setup()
    const { queryClient } = renderForm({ variant: 'settings' })

    // 等探测真正落定，并确认落定的就是那条畸形响应（睡眠等待会对「未返回」假绿）
    expect(await waitCapabilitiesSettled(queryClient, 'https://192.168.1.100:25566')).toEqual(data)

    expect(screen.queryByText(/部署配置已关闭 API Key 通道/)).not.toBeInTheDocument()
    const rotate = screen.getByRole('button', { name: '重新生成' })
    expect(rotate).toBeEnabled()
    // 「可操作」：入口不只是画出来，点下去仍走真实轮换链路
    await user.click(rotate)
    expect(
      await screen.findByText(
        '新 API Key 已生成并启用，旧 Key 已失效。请在刷新或关闭页面前备份新 Key',
      ),
    ).toBeInTheDocument()
  })
})

/**
 * 能力探测与登录态的关系（探测地址是用户**刚输入、尚未验证**的面板）。
 *
 * 探测沿用双通道凭据注入，因此它同时是一次「凭据归属判定」：命中 40103 时若不显式豁免，
 * `client.ts` 的默认处置是**全局登出**——用户只是改了个地址填 Key，就被从连接表单弹到登录页。
 * 连接测试早已为同一形态传 `ignoreSessionExpiry`；探测必须同取舍。
 */
describe('ConnectionForm 能力探测不得改变本机登录态', () => {
  /** 记录探测请求实际携带的凭据头，并按给定应答返回（同一 handler，避免相互覆盖） */
  function mockCapabilities(response: () => Response) {
    const captured: { auth: string | null; key: string | null } = { auth: null, key: null }
    server.use(
      http.get('*/api/v1/auth/capabilities', ({ request }) => {
        captured.auth = request.headers.get('Authorization')
        captured.key = request.headers.get('X-API-Key')
        return response()
      }),
    )
    return captured
  }

  const okCapabilities = () => okEnvelope({ apiKeyEnabled: true })
  const sessionExpired = () => okEnvelopeError(40103, '会话不存在或已登出，请重新登录')

  it('旧会话（无签发面板）+ 改到别的地址 + 目标回 40103：本机会话必须保留、不得出现登出事件', async () => {
    // 旧会话口径：令牌未记签发面板 ⇒ 对任何地址都按适用处理，Bearer 会发到刚输入的地址
    setSession()
    const captured = mockCapabilities(sessionExpired)
    const expiredListener = vi.fn()
    window.addEventListener(SESSION_EXPIRED_EVENT, expiredListener)
    try {
      const user = userEvent.setup()
      const { queryClient } = renderForm({ variant: 'settings' })
      await user.type(screen.getByLabelText('面板地址'), 'https://panel-b.example.com')
      await waitCapabilitiesRejected(queryClient, 'https://panel-b.example.com')

      expect(captured.auth).toBe('Bearer sess-token-abc')
      expect(expiredListener).not.toHaveBeenCalled()
      expect(useAuthStore.getState().session?.token).toBe('sess-token-abc')
      // 探测失败属未知态：入口保持可见（不得因失败把能力判成关闭）
      expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled()
    } finally {
      window.removeEventListener(SESSION_EXPIRED_EVENT, expiredListener)
    }
  })

  it('会话绑定到 A 面板 + 探测 B 面板：不发 Bearer（规则在探测路径上同样成立）', async () => {
    setBoundSession('https://panel-a.example.com')
    const captured = mockCapabilities(okCapabilities)
    const user = userEvent.setup()
    const { queryClient } = renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://panel-b.example.com')
    await waitCapabilitiesSettled(queryClient, 'https://panel-b.example.com')

    // 令牌只发签发它的面板：异地址回落 API Key 通道（此处无 Key ⇒ 不带认证头）
    expect(captured.auth).toBeNull()
    expect(captured.key).toBeNull()
    expect(useAuthStore.getState().session?.token).toBe('sess-token-abc')
  })

  it('会话绑定到本地址 + 探测本地址：发 Bearer（合法路径）', async () => {
    setBoundSession('https://panel-a.example.com')
    const captured = mockCapabilities(okCapabilities)
    const user = userEvent.setup()
    const { queryClient } = renderForm({ variant: 'settings' })

    await user.type(screen.getByLabelText('面板地址'), 'https://panel-a.example.com')
    await waitCapabilitiesSettled(queryClient, 'https://panel-a.example.com')

    expect(captured.auth).toBe('Bearer sess-token-abc')
    expect(useAuthStore.getState().session?.token).toBe('sess-token-abc')
  })
})

/**
 * 复制 / 粘贴导入连接配置。
 *
 * 锁的是**表单值**而非 store：复制要给出用户眼前所见的那份（改完未保存时读 store
 * 会复制出旧配置）；导入只填入、不自动保存（仍走「测试连接 → 保存」）。
 * 文本格式的往返与宽容面由 lib 层用例锁定。
 */
describe('ConnectionForm 复制 / 粘贴导入', () => {
  /** 本 describe 专用：按给定应答挂上能力探测（各 describe 作用域独立，不共享上文的 helper） */
  function mockCapabilitiesHere(response: () => Response) {
    server.use(http.get('*/api/v1/auth/capabilities', () => response()))
  }

  /**
   * 记录 copyText 实际写出的文本。
   * 直接 mock `@/lib/clipboard` 而不用真实剪贴板路径：jsdom 两条例行路径都不可用
   * （无 navigator.clipboard，execCommand 未实现），真跑只会拿到 false，
   * 而这里要断言的是**调用方传了什么文本**，不是复制机制本身（后者由 lib 自测覆盖）。
   */
  function captureClipboard() {
    const written: string[] = []
    copyTextMock.mockImplementation(async (text: string) => {
      written.push(text)
      return true
    })
    return written
  }

  it('复制配置：写出「面板地址 + API Key」两行文本', async () => {
    useConnectionStore.setState({
      baseUrl: 'https://panel-a.example.com',
      apiKey: 'fake-key-abcdef',
      status: 'ready',
    })
    const written = captureClipboard()
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })
    await user.click(screen.getByRole('button', { name: '复制配置' }))

    await waitFor(() => expect(written).toHaveLength(1))
    expect(written[0]).toBe('面板地址: https://panel-a.example.com\nAPI Key: fake-key-abcdef')
    expect(await screen.findByText('连接配置已复制')).toBeInTheDocument()
  })

  it('复制配置：地址留空（同源）时写出当前站点地址——别的设备解析不出空地址', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'fake-key-abcdef', status: 'ready' })
    const written = captureClipboard()
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })
    await user.click(screen.getByRole('button', { name: '复制配置' }))

    await waitFor(() => expect(written).toHaveLength(1))
    expect(written[0]).toBe(`面板地址: ${window.location.origin}\nAPI Key: fake-key-abcdef`)
  })

  /**
   * **改完未保存时复制的是表单值**，不是 store 里的旧配置。
   * 这是「复制」这件事的全部意义：用户要的是他眼前所见的那份。
   * （变异验证：把实现改成读 store，本条即红——其余两条复制用例都发现不了。）
   */
  it('复制配置：改完未保存时复制表单当前值（不读 store 的旧值）', async () => {
    setBoundSession('https://panel-a.example.com')
    useConnectionStore.setState({
      baseUrl: 'https://panel-a.example.com',
      apiKey: 'old-key',
      status: 'ready',
    })
    const written = captureClipboard()
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })

    // 改地址与 Key，但**不点保存**
    const urlInput = screen.getByLabelText('面板地址')
    await user.clear(urlInput)
    await user.type(urlInput, 'https://panel-b.example.com')
    const keyInput = screen.getByLabelText('API Key')
    await user.clear(keyInput)
    await user.type(keyInput, 'new-key')
    await user.click(screen.getByRole('button', { name: '复制配置' }))

    await waitFor(() => expect(written).toHaveLength(1))
    expect(written[0]).toBe('面板地址: https://panel-b.example.com\nAPI Key: new-key')
    // 确实没保存：store 仍是旧值
    expect(useConnectionStore.getState().baseUrl).toBe('https://panel-a.example.com')
    expect(useConnectionStore.getState().apiKey).toBe('old-key')
  })

  it('复制配置：无 API Key 时只写地址一行（登录会话用户没有 Key）', async () => {
    // 有会话时 API Key 才不是必填——否则「复制」会被空值校验拦下（那是另一条路径）
    setBoundSession('https://panel-a.example.com')
    useConnectionStore.setState({
      baseUrl: 'https://panel-a.example.com',
      apiKey: '',
      status: 'ready',
    })
    const written = captureClipboard()
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })
    await user.click(screen.getByRole('button', { name: '复制配置' }))

    await waitFor(() => expect(written).toHaveLength(1))
    expect(written[0]).toBe('面板地址: https://panel-a.example.com')
    expect(screen.getByText('仅复制了面板地址，不含登录凭据。')).toBeInTheDocument()
  })

  it.each([
    ['settings', '保存连接'],
    ['onboarding', '连接并进入面板'],
  ] as const)('%s 粘贴导入：不保存，提示实际按钮会自动测试', async (variant, label) => {
    const user = userEvent.setup()
    renderForm({ variant })
    await user.click(screen.getByRole('button', { name: '粘贴导入' }))
    const box = screen.getByLabelText('粘贴连接配置')
    await user.click(box)
    await user.paste('面板地址: https://panel-b.example.com\nAPI Key: {{SECRET_yxv206zh}}')
    await user.click(screen.getByRole('button', { name: '填入表单' }))

    expect(screen.getByLabelText('面板地址')).toHaveValue('https://panel-b.example.com')
    expect(await screen.findByText('已填入面板地址与 API Key')).toBeInTheDocument()
    expect(screen.getByText(/自动测试/)).toHaveTextContent(`「${label}」`)
    expect(useConnectionStore.getState().baseUrl).toBe('')
    expect(useConnectionStore.getState().apiKey).toBe('')
  })

  it('粘贴内容没有地址：行内报错，不填表单', async () => {
    const user = userEvent.setup()
    renderForm({ variant: 'settings' })
    await user.click(screen.getByRole('button', { name: '粘贴导入' }))
    const box = screen.getByLabelText('粘贴连接配置')
    await user.click(box)
    await user.paste('API Key: fake-key-no-url')
    await user.click(screen.getByRole('button', { name: '填入表单' }))

    expect(screen.getByRole('alert')).toHaveTextContent(/没找到面板地址/)
    expect(box).toBeInvalid()
    expect(box).toHaveAccessibleDescription(/没找到面板地址/)
    expect(screen.getByLabelText('面板地址')).toHaveValue('')
    await user.clear(box)
    expect(box).not.toBeInvalid()
    expect(box).not.toHaveAccessibleDescription(/没找到面板地址/)
  })

  /**
   * 导入一把**被禁用的** Key：服务端会拒它，且失败表现与「Key 打错了」无法区分。
   * 能力探测已知通道关闭时据实说明，省得用户反复核对是不是自己抄错了。
   */
  it('导入的 Key 遇上「本面板已关闭 API Key 通道」：给出可解释提示', async () => {
    // 无会话 ⇒ API Key 必填，故先给 store 一个 Key 让表单处于「可提交」态；
    // 本用例只关心导入时的提示，不关心这条 Key 的来历
    useConnectionStore.setState({
      baseUrl: 'https://panel-a.example.com',
      apiKey: 'existing-key',
      status: 'ready',
    })
    // 三字段全是契约必填：缺一个会被 schema 拒，探测落 error 而非 success（实测踩过）
    mockCapabilitiesHere(() =>
      okEnvelope({
        apiKeyEnabled: false,
        readonlyApiKeyEnabled: false,
        readonlyApiKeyConfigured: false,
      }),
    )
    const user = userEvent.setup()
    const { queryClient } = renderForm({ variant: 'settings' })
    /*
     * 地址**不要重打**：store 里已经是这个地址，表单挂载时就带着它，能力探测随即按它起飞。
     *
     * 重打会改掉 `url`——`{selectall}` 之后再打字并不保证是「替换」；探测的 query key 随之换成
     * 新值，而新 key 在响应回来之前 `data` 是 `undefined` ⇒ `apiKeyChannelDisabled` 退化成
     * false ⇒ handleImport 走**成功分支**，警告提示不出现。此时「等关闭态」也救不了：换 key 会
     * 把已渲染的那一行抹掉，等待与点击之间隔着一次渲染。
     */
    await waitCapabilitiesSettled(queryClient, 'https://panel-a.example.com')
    // 前置等**渲染出来的**关闭态：它才是 handleImport 那条 if 的取值来源
    expect(await screen.findByText(/Key 在 HTTP 与 WebSocket 上一律被拒绝/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '粘贴导入' }))
    // 这一段用**粘贴**而不是逐键输入：该面板本行就是「粘贴导入」，粘贴是一次原子的
    // 默认行为（一个 input 事件），逐键输入则把 70 余个字符摊在几十次事件里。
    const importBox = screen.getByLabelText('粘贴连接配置')
    await user.click(importBox)
    await user.paste('面板地址: https://panel-a.example.com\nAPI Key: fake-key-abcdef')
    const toastCountBefore = sonnerToast.getHistory().length
    await user.click(screen.getByRole('button', { name: '填入表单' }))

    // 先证「导入确实生效」：若这里红，问题在导入交互层，与下面的 toast 无关
    expect(await screen.findByLabelText('API Key')).toHaveValue('fake-key-abcdef')

    /*
     * 断言「按这条标题**派发过**」，而不是「此刻 DOM 里能查到它」：toast 是门户里的瞬态渲染，
     * 本仓测试 setup 已记过这类断言在满负载下会超时抖动；派发是同步记录，不随渲染
     * 时机漂移。
     * 另：不能用 RTL 失败时的 DOM 转储推断「toast 没渲染」——那是 prettyDOM 输出、有长度上限，
     * portal 挂在 body 末尾 ⇒ 转储里没有 ≠ DOM 里没有。
     */
    const dispatched = sonnerToast
      .getHistory()
      .slice(toastCountBefore)
      // 历史是「已挂载条目 + 已撤销条目」的联合类型，取标题前先收窄
      .map((t) => ('title' in t ? String(t.title) : ''))
    expect(dispatched, `导入后派发的 toast 标题：${JSON.stringify(dispatched)}`).toContain(
      '已填入，但当前面板已关闭 API Key 通道',
    )
  })
})
