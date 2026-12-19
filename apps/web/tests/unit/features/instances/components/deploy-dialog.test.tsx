/**
 * DeployDialog 测试（部署向导）：
 * - 三步流程：类型选择 → 版本自动出现 → 下一步 → 名称校验 → 确认摘要 → 部署成功 onDeployed → 完成关闭
 * - fabric 加载器下拉（自动回填首个 loader）
 * - 部署中：进度条（useDeployStore.setState 注入 progress）+ stage 中文标签 + 传输字节 MB + 可关闭（进度转常驻条）
 * - 部署失败：error 块 + 重试回到步骤①
 * - 取消部署：确认后按服务器 id 调服务端取消端点；cancelled 终态走「已取消」视图（非失败）
 * - dirty 关闭拦截（继续编辑 / 放弃配置）；未修改直接关闭
 * mock 数据为结构占位（虚构版本/服务器），严禁真实服务器信息
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { Toaster, toast } from 'sonner'
import {
  handlers,
  deployMock,
  deployCancelMock,
  deployStatusMock,
  startMock,
  eulaMock,
  overviewMock,
} from '@tests/support/handlers'
import { queryKeys } from '@/api/queries'
import { DeployDialog } from '@/features/instances/components/deploy-dialog'
import { useDeployStore } from '@/stores/deploy'
import { useConnectionStore } from '@/stores/connection'
import type { DeployResult } from '@/api/types'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

// radix Select/下拉依赖 Pointer Capture API（jsdom 未实现，缺失会崩溃）
if (typeof Element.prototype.hasPointerCapture !== 'function') {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
}

function renderDialog() {
  const qc = new QueryClient()
  const onDeployed = vi.fn<(result: DeployResult) => void>()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  render(
    <QueryClientProvider client={qc}>
      <DeployDialog open onOpenChange={onOpenChange} onDeployed={onDeployed} />
    </QueryClientProvider>,
  )
  return { onDeployed, onOpenChange, qc }
}

/** 带 Toaster 的渲染（仅断言 toast 文案的用例需要；其余用例不挂以避免 toast 文本混入查询面） */
function renderDialogWithToaster() {
  const qc = new QueryClient()
  render(
    <QueryClientProvider client={qc}>
      <Toaster />
      <DeployDialog open onOpenChange={vi.fn()} onDeployed={vi.fn()} />
    </QueryClientProvider>,
  )
}

/** 等待版本列表就绪并自动回填（fabric 默认 mock 首个版本 1.21.4） */
async function waitVersion() {
  await screen.findByText('1.21.4')
}

/** 走到步骤③并勾选 EULA（弹既有用例公共前置） */
async function gotoStep3AndAgreeEula(user: ReturnType<typeof userEvent.setup>) {
  await waitVersion()
  await user.click(screen.getByRole('button', { name: '下一步' }))
  await user.type(screen.getByLabelText('服务器名称'), '我的生存服')
  await user.click(screen.getByRole('button', { name: '下一步' }))
  await user.click(screen.getByRole('checkbox', { name: /Minecraft EULA/ }))
}

beforeEach(() => {
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  // sonner toast store 是模块级：清残留防跨用例泄漏（反向断言「无失败提示」会被上一条污染）
  toast.dismiss()
  useDeployStore.setState({ progress: null, deploying: false, lastResult: null, cancelling: false })
  deployMock.shouldFail = false
  deployMock.cancelEcho = false
  deployMock.cancelEchoDetails = null
  deployMock.lastBody = null
  deployMock.started = true
  deployMock.warnings = []
  deployCancelMock.notInFlight = false
  deployCancelMock.lastBody = null
  deployStatusMock.active = false
  startMock.eulaRequired = false
  startMock.shouldFail = false
  startMock.calls = 0
  eulaMock.shouldFail = false
  eulaMock.calls = 0
  // 概览载荷按用例覆盖，残留会让后续用例读到上一轮的「已占内存」
  overviewMock.instances = null
})

describe('DeployDialog', () => {
  it('三步流程：类型选择 → 版本出现 → 下一步 → 名称校验 → 确认摘要 → 部署成功 onDeployed → 完成关闭', async () => {
    const { onDeployed, onOpenChange } = renderDialog()
    const user = userEvent.setup()

    // 步骤①：5 张类型卡（默认 vanilla 选中）+ 版本列表自动回填
    // （注意 purpur 说明「Paper 分支」含 Paper，需 ^ 锚定精确匹配；
    //   默认值取原版而非 Paper——预选 Paper 会让没注意的用户装错类型）
    expect(screen.getAllByRole('radio')).toHaveLength(5)
    expect(screen.getByRole('radio', { name: /^原版 \(Vanilla\)/ })).toBeChecked()
    await waitVersion()
    expect(screen.getByRole('combobox', { name: '选择 Minecraft 版本' })).toHaveTextContent(
      '1.21.4',
    )
    // Java 推荐提示
    expect(screen.getByText(/推荐 Java 版本：21/)).toBeInTheDocument()

    // 切换类型 → 版本随类型重新拉取（仍自动回填）
    await user.click(screen.getByRole('radio', { name: /fabric/i }))
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '选择 Minecraft 版本' })).toHaveTextContent(
        '1.21.4',
      ),
    )

    // 下一步 → 步骤②
    await user.click(screen.getByRole('button', { name: '下一步' }))
    expect(screen.getByRole('button', { name: '上一步' })).toBeInTheDocument()

    // 名称校验：空名点下一步 → 错误文案且不前进
    await user.click(screen.getByRole('button', { name: '下一步' }))
    expect(screen.getByText('请填写服务器名称')).toBeInTheDocument()
    const nameInput = screen.getByLabelText('服务器名称')
    // 焦点必须落到该填的框里：只显示一行小字时用户看不出哪里没填
    expect(nameInput).toHaveFocus()
    // 错误与输入框的关联不能只靠视觉相邻，读屏要能读出「这个框为什么错」
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(nameInput).toHaveAttribute('aria-describedby', 'deploy-instance-name-error')

    // 填写名称后错误消失，可前进
    await user.type(screen.getByLabelText('服务器名称'), '我的生存服')
    expect(screen.queryByText('请填写服务器名称')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '下一步' }))

    // 步骤③：确认摘要（类型/版本/名称/内存/Java 推荐）+ EULA 同意勾选
    // mock overview totalMemory=16 → 推荐值 8G（50% 推荐覆盖逻辑）
    expect(screen.getByText('确认部署')).toBeInTheDocument()
    expect(screen.getByText('Fabric')).toBeInTheDocument()
    expect(screen.getByText('我的生存服')).toBeInTheDocument()
    expect(screen.getByText('8G')).toBeInTheDocument()
    expect(screen.getByText('推荐 Java')).toBeInTheDocument()
    expect(screen.getByText('21')).toBeInTheDocument()

    // EULA 不再阻断部署：未同意时主操作为「部署（暂不启动）」（可点），同意后变「部署并启动」。
    // 文案说后果而非流程模式——「仅部署」曾与「部署并启动」并列，读起来像平级选项，
    // 而前者实际通向「服务器起不来」。
    expect(screen.getByRole('button', { name: '部署（暂不启动）' })).toBeEnabled()
    // 未同意时**先说后果**（服务器无法启动）再给出路，不把「仍可部署」放在前面
    expect(
      screen.getByText(
        '未同意：服务器无法启动（Mojang 要求）。仍可先部署，稍后在服务器页点「启动」按提示同意即可运行。',
      ),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: /Minecraft EULA/ }))
    expect(screen.getByRole('button', { name: '部署并启动' })).toBeEnabled()

    // 部署并启动 → 成功结果块（含服务端/推荐 Java 信息行 + 自动启动状态）
    await user.click(screen.getByRole('button', { name: '部署并启动' }))
    expect(await screen.findByText('部署成功')).toBeInTheDocument()
    expect(screen.getByText('服务器 ID：inst-deploy-001')).toBeInTheDocument()
    expect(screen.getByText('名称：我的生存服')).toBeInTheDocument()
    expect(screen.getByText('服务端：Fabric 1.21.4')).toBeInTheDocument()
    expect(screen.getByText('推荐 Java 版本：21')).toBeInTheDocument()
    // 首启闭环：EULA 同意随部署请求下发（服务端据此写 eula.txt），随后只发启动指令
    expect(
      await screen.findByText('服务器进程已启动，是否就绪请在服务器卡片上查看。'),
    ).toBeInTheDocument()
    // 进程已拉起不能当作 Minecraft 就绪的成功信号。
    const autoStartBanner = screen
      .getByText('服务器进程已启动，是否就绪请在服务器卡片上查看。')
      .closest('[role="status"]') as HTMLElement
    expect(autoStartBanner.className).toContain('bg-mcs-bg-muted')
    expect(autoStartBanner.className).not.toContain('border-l-mcs-success-fg')
    expect(autoStartBanner.className).not.toContain('border-l-mcs-info-fg')
    expect(deployMock.lastBody?.eula).toBe(true)
    expect(eulaMock.calls).toBe(0)
    // 启动由服务端在部署收尾时完成，前端不得再发一次：
    // 服务端此时已置 isRunning，第二个请求必然撞「already running」→ 假失败提示
    expect(startMock.calls).toBe(0)

    // 完成 → onDeployed(result) + 关闭
    await user.click(screen.getByRole('button', { name: '完成' }))
    expect(onDeployed).toHaveBeenCalledTimes(1)
    const result = onDeployed.mock.calls[0]?.[0]
    expect(result?.id).toBe('inst-deploy-001')
    expect(result?.name).toBe('我的生存服')
    expect(result?.mcVersion).toBe('1.21.4')
    expect(result?.maxMemory).toBe('8G')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('fabric 类型显示加载器下拉（loaders 自动回填首个）', async () => {
    renderDialog()
    const user = userEvent.setup()
    await waitVersion()
    expect(screen.queryByRole('combobox', { name: '选择加载器版本' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: /fabric/i }))
    expect(await screen.findByRole('combobox', { name: '选择加载器版本' })).toHaveTextContent(
      '0.16.9',
    )
  })

  it('部署中：进度条 + stage 中文标签 + 传输字节 MB 格式化 + 允许关闭', () => {
    renderDialog()
    // 注入部署进度（挂载后注入：打开时组件会 resetDeploy 清态）
    act(() => {
      useDeployStore.setState({
        deploying: true,
        progress: { stage: 'download', percent: 0.45, transferred: 52_428_800, total: 104_857_600 },
      })
    })

    const bar = screen.getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '45')
    expect(screen.getByText('正在下载服务端核心…')).toBeInTheDocument()
    expect(screen.getByText('45%')).toBeInTheDocument()
    // 52428800B = 50.0 MB；104857600B = 100 MB
    expect(screen.getByText('已下载 50.0 / 100 MB')).toBeInTheDocument()
    // 部署中可关：服务端执行体独立于弹窗，关窗后进度由常驻条承接
    expect(screen.getByRole('button', { name: '关闭弹窗' })).toBeInTheDocument()
    // 无步骤导航
    expect(screen.queryByRole('button', { name: '上一步' })).not.toBeInTheDocument()
  })

  it('准备 Java 阶段：detail 带目标主版本且优先于固定阶段标签', () => {
    renderDialog()
    act(() => {
      useDeployStore.setState({
        deploying: true,
        progress: {
          stage: 'prepare_java',
          percent: 0.3,
          transferred: 0,
          total: 0,
          detail: '正在准备 Java 25…',
        },
      })
    })

    expect(screen.getByText('正在准备 Java 25…')).toBeInTheDocument()
    // 固定标签会丢掉目标主版本，用户无从知道在等哪个 Java
    expect(screen.queryByText('正在准备 Java 运行时…')).not.toBeInTheDocument()
    expect(screen.getByText('30%')).toBeInTheDocument()
  })

  it('部署中（progress 为 null）：不确定进度占位文案', () => {
    renderDialog()
    act(() => {
      useDeployStore.setState({ deploying: true, progress: null })
    })
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    expect(screen.getByText('正在部署…')).toBeInTheDocument()
  })

  it('恢复场景：打开时保留进行中的部署进度（页面刷新后 WS 补发恢复态不被 reset）', () => {
    // 预置恢复态（模拟刷新后 WS 连接补发已写入 store）
    act(() => {
      useDeployStore.setState({
        deploying: true,
        progress: {
          stage: 'forge_install',
          percent: 0,
          transferred: 0,
          total: 0,
          instanceId: 'forge-abc1',
          instanceName: 'Forge 服',
        },
        lastResult: null,
      })
    })
    renderDialog()

    // 直接显示部署视图且进度保留（Forge 安装中）
    expect(screen.getByText('正在安装 Forge…')).toBeInTheDocument()
    expect(useDeployStore.getState().progress?.stage).toBe('forge_install')
    expect(useDeployStore.getState().deploying).toBe(true)
  })

  it('无进行中部署时打开照常重置（终态残留不进入部署视图）', () => {
    act(() => {
      useDeployStore.setState({
        deploying: false,
        progress: { stage: 'complete', percent: 1, transferred: 0, total: 0 },
        lastResult: { ok: true, instanceId: 'vanilla-x' },
      })
    })
    renderDialog()

    // 表单视图（步骤①）而非部署进度视图，store 已重置
    expect(screen.getAllByRole('radio')).toHaveLength(5)
    expect(useDeployStore.getState().progress).toBeNull()
    expect(useDeployStore.getState().deploying).toBe(false)
  })

  it('部署失败：error 块 + 重试回到步骤①', async () => {
    deployMock.shouldFail = true
    const { onDeployed } = renderDialog()
    const user = userEvent.setup()

    await gotoStep3AndAgreeEula(user)
    await user.click(screen.getByRole('button', { name: '部署并启动' }))

    // 失败 error 块（错误码 50000 → 友好文案）
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('服务器内部错误，请稍后重试')).toBeInTheDocument()
    expect(onDeployed).not.toHaveBeenCalled()

    // 重试 → 回到步骤①（类型卡可见）
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.getAllByRole('radio')).toHaveLength(5)
    expect(screen.getByRole('button', { name: '下一步' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('未收到 WebSocket 终态时，仍显示部署失败响应里的清理明细', async () => {
    server.use(
      http.post('*/api/v1/instances/deploy', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 50000,
            message: 'Deployment failed',
            details: { cleanup: '服务器目录未能删除' },
            timestamp: new Date().toISOString(),
          },
          { status: 502 },
        ),
      ),
    )
    try {
      renderDialog()
      const user = userEvent.setup()
      await gotoStep3AndAgreeEula(user)
      await user.click(screen.getByRole('button', { name: '部署并启动' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('服务器目录未能删除')
    } finally {
      server.resetHandlers()
    }
  })

  it('dirty 关闭拦截：修改后关闭弹确认；继续编辑保留；放弃配置后关闭并 resetDeploy', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    await waitVersion()
    await user.click(screen.getByRole('button', { name: '下一步' }))
    await user.type(screen.getByLabelText('服务器名称'), 'x')

    // 点关闭 → 确认框
    await user.click(screen.getByRole('button', { name: '关闭弹窗' }))
    expect(screen.getByText('放弃部署配置？')).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()

    // 继续编辑 → 留在对话框
    await user.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(screen.queryByText('放弃部署配置？')).not.toBeInTheDocument()

    // 再关 → 放弃配置 → 关闭 + 部署状态重置
    await user.click(screen.getByRole('button', { name: '关闭弹窗' }))
    await user.click(screen.getByRole('button', { name: '放弃配置' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(useDeployStore.getState().lastResult).toBeNull()
  })

  it('未修改配置时取消直接关闭（无确认）', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()
    await waitVersion()

    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(useDeployStore.getState().lastResult).toBeNull()
  })

  it('进入确认步骤后刷新版本清单，不替换已经核对的部署版本', async () => {
    const { qc } = renderDialog()
    const user = userEvent.setup()
    await gotoStep3AndAgreeEula(user)
    await act(async () => {
      qc.setQueryData([...queryKeys.all, 'versions', 'vanilla'], { versions: ['26.3', '1.21.4'] })
    })
    await user.click(screen.getByRole('button', { name: '部署并启动' }))
    await waitFor(() => expect(deployMock.lastBody?.mcVersion).toBe('1.21.4'))
  })

  it('上一步返回步骤①再前进：表单值保留（拆分后主流程回归，组件层状态提升验证）', async () => {
    renderDialog()
    const user = userEvent.setup()
    await waitVersion()

    // 步骤②填写名称 → 上一步回步骤① → 再前进
    await user.click(screen.getByRole('button', { name: '下一步' }))
    await user.type(screen.getByLabelText('服务器名称'), '我的生存服')
    await user.click(screen.getByRole('button', { name: '上一步' }))
    expect(screen.getAllByRole('radio')).toHaveLength(5)

    await user.click(screen.getByRole('button', { name: '下一步' }))
    expect(screen.getByLabelText('服务器名称')).toHaveValue('我的生存服')
    // 步骤②无名称错误残留（前进时校验已清空）
    expect(screen.queryByText('请填写服务器名称')).not.toBeInTheDocument()
  })

  it('EULA 同意随请求下发；服务端回报未启动时展示降级提示', async () => {
    deployMock.started = false // 服务端已尝试启动但失败，结果随响应回来
    renderDialog()
    const user = userEvent.setup()

    await gotoStep3AndAgreeEula(user)
    await user.click(screen.getByRole('button', { name: '部署并启动' }))
    expect(await screen.findByText('部署成功')).toBeInTheDocument()
    // 自动启动失败：结果块降级提示（部署本身仍成功）
    expect(await screen.findByText('自动启动失败，可稍后在服务器页手动启动')).toBeInTheDocument()
    expect(deployMock.lastBody?.eula).toBe(true)
    expect(eulaMock.calls).toBe(0)
    expect(startMock.calls).toBe(0)
  })

  it('服务端回报的收尾未完成项逐条呈现，不被「部署成功」盖过去', async () => {
    deployMock.warnings = ['服务器未能写入数据库（disk I/O error）：重启面板后该服务器会从列表消失']
    renderDialog()
    const user = userEvent.setup()

    await gotoStep3AndAgreeEula(user)
    await user.click(screen.getByRole('button', { name: '部署并启动' }))
    expect(await screen.findByText('部署成功')).toBeInTheDocument()
    // 收尾有未完成项时仍报「部署成功」是事实，但必须让用户看见还有事没做完。
    // 断言结果块而非 toast：toast 会自动消失，这些后果需要可回看。
    expect(await screen.findByText('部署已完成，但有以下未完成项')).toBeInTheDocument()
    expect(await screen.findByText(/未能写入数据库/)).toBeInTheDocument()
  })

  it('未勾选 EULA 仍可部署：eula=false 下发且不自动启动', async () => {
    renderDialog()
    const user = userEvent.setup()

    await waitVersion()
    await user.click(screen.getByRole('button', { name: '下一步' }))
    await user.type(screen.getByLabelText('服务器名称'), '我的生存服')
    await user.click(screen.getByRole('button', { name: '下一步' }))
    // 不勾选 EULA：主操作退化为「部署（暂不启动）」，不再被禁用（不同意的用户也能完成部署）
    await user.click(screen.getByRole('button', { name: '部署（暂不启动）' }))
    expect(await screen.findByText('部署成功')).toBeInTheDocument()
    expect(deployMock.lastBody?.eula).toBe(false)
    expect(startMock.calls).toBe(0)
    expect(eulaMock.calls).toBe(0)
    // 承重断言：未同意 EULA 时**必须交代「尚未启动」**。
    // 这一支若不渲染状态块，用户只看到「部署成功」、无从知道服务器还起不来，
    // 直到点「启动」才被拦下——而那一刻被呈现成「启动失败」。
    expect(screen.getByText(/服务器尚未启动/)).toBeInTheDocument()
    // 且不得出现启动类文案（未尝试启动就不该暗示正在启动）
    expect(screen.queryByText(/正在启动服务器/)).not.toBeInTheDocument()
  })
})

describe('DeployDialog 取消部署', () => {
  /**
   * 在途快照与注入的进度必须同源：兜底查询（挂载即问服务端真值）会覆盖 store，
   * 若两边 instanceId 不同，取消请求带的是快照那个 id，断言就不再承重。
   * 故这里直接吃 mock 快照的 id（真实场景下刷新恢复的 id 也来自该快照）。
   */
  const IN_FLIGHT = {
    stage: 'forge_install',
    percent: 0,
    transferred: 0,
    total: 0,
    instanceId: 'paper-a1b2c3d4',
    instanceName: '演示服务器',
  }

  it('部署中：进度视图提供「取消部署」入口（点开前不显示确认框）', () => {
    renderDialog()
    act(() => {
      useDeployStore.setState({ deploying: true, progress: { ...IN_FLIGHT } })
    })
    expect(screen.getByRole('button', { name: '取消部署' })).toBeEnabled()
    expect(screen.queryByText('取消部署？')).not.toBeInTheDocument()
  })

  it('部署进入启动阶段后隐藏取消入口，仍显示部署进度', async () => {
    deployStatusMock.active = true
    renderDialog()
    expect(await screen.findByRole('button', { name: '取消部署' })).toBeEnabled()

    act(() => {
      useDeployStore.getState().applyDeployProgress({ ...IN_FLIGHT, stage: 'starting' })
    })

    expect(screen.getByText('正在启动服务器…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取消部署' })).not.toBeInTheDocument()
  })

  it.each([
    { boundary: '同一服务器进入启动阶段', progress: { ...IN_FLIGHT, stage: 'starting' } },
    { boundary: '另一台服务器开始部署', progress: { ...IN_FLIGHT, instanceId: 'paper-b2c3d4e5' } },
  ])('关闭已打开的取消确认：$boundary', async ({ progress }) => {
    deployStatusMock.active = true
    renderDialog()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '取消部署' }))
    expect(screen.getByRole('dialog', { name: '取消部署？' })).toBeVisible()

    act(() => {
      useDeployStore.getState().applyDeployProgress(progress)
    })

    expect(screen.queryByRole('dialog', { name: '取消部署？' })).not.toBeInTheDocument()
  })

  it('确认取消：按服务器 id 调服务端取消端点，按钮转「正在取消…」并禁用', async () => {
    deployStatusMock.active = true
    const user = userEvent.setup()
    renderDialog()
    act(() => {
      useDeployStore.setState({ deploying: true, progress: { ...IN_FLIGHT } })
    })

    await user.click(screen.getByRole('button', { name: '取消部署' }))
    // 二次确认：中断会清理已下载内容，误触代价高
    expect(await screen.findByText('取消部署？')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '中断并清理' }))

    await waitFor(() => expect(deployCancelMock.lastBody).toEqual({ instanceId: 'paper-a1b2c3d4' }))
    expect(useDeployStore.getState().cancelling).toBe(true)
    expect(screen.getByRole('button', { name: '正在取消部署' })).toBeDisabled()
  })

  it('服务端回「无可取消对象」（40906）：失败可见且解除取消中状态，可重试', async () => {
    deployStatusMock.active = true
    deployCancelMock.notInFlight = true
    renderDialogWithToaster()
    const user = userEvent.setup()
    act(() => {
      useDeployStore.setState({ deploying: true, progress: { ...IN_FLIGHT } })
    })

    await user.click(screen.getByRole('button', { name: '取消部署' }))
    await user.click(await screen.findByRole('button', { name: '中断并清理' }))

    expect(await screen.findByText(/取消部署失败：该部署已结束或不在进行中/)).toBeInTheDocument()
    await waitFor(() => expect(useDeployStore.getState().cancelling).toBe(false))
    expect(screen.getByRole('button', { name: '取消部署' })).toBeEnabled()
  })

  it('取消终态：显示已取消视图（不是失败视图），「重新部署」回到步骤①', async () => {
    const user = userEvent.setup()
    renderDialog()
    act(() => {
      useDeployStore.setState({ deploying: true, progress: { ...IN_FLIGHT } })
      // 服务端终态事件（WS deployProgress stage=cancelled）
      useDeployStore.getState().applyDeployProgress({
        stage: 'cancelled',
        percent: 0,
        transferred: 0,
        total: 0,
        instanceId: 'paper-cancel01',
      })
    })

    expect(screen.getByText('部署已取消，未完成的服务器目录已清理。')).toBeInTheDocument()
    expect(screen.queryByText(/部署失败/)).not.toBeInTheDocument()
    // 取消后服务器未创建：主操作是重新部署，而不是「完成」
    expect(screen.queryByRole('button', { name: '完成' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '重新部署' }))
    expect(screen.getByRole('button', { name: '下一步' })).toBeInTheDocument()
  })

  it('部署请求以 409 TASK_CANCELLED 结束：走已取消视图而不是「部署失败」', async () => {
    deployMock.cancelEcho = true
    renderDialog()
    const user = userEvent.setup()

    await gotoStep3AndAgreeEula(user)
    await user.click(screen.getByRole('button', { name: '部署并启动' }))

    expect(await screen.findByText('部署已取消，未完成的服务器目录已清理。')).toBeInTheDocument()
    expect(screen.queryByText(/部署失败/)).not.toBeInTheDocument()
    // 自动启动只跟成功路径走：取消后不得再发启动指令
    expect(startMock.calls).toBe(0)
  })

  it('仅靠 POST 回声（WS 未送达）时据实显示收尾明细：不回落到「已清理」', async () => {
    deployMock.cancelEcho = true
    deployMock.cancelEchoDetails = { cleanup: '服务器目录未能删除（EBUSY: resource busy）' }
    renderDialog()
    const user = userEvent.setup()

    await gotoStep3AndAgreeEula(user)
    await user.click(screen.getByRole('button', { name: '部署并启动' }))

    expect(await screen.findByText(/收尾未完成：服务器目录未能删除（EBUSY/)).toBeInTheDocument()
    expect(screen.queryByText(/服务器目录已清理/)).not.toBeInTheDocument()
  })

  it('内存吃紧：滑块上限就是「还能分配」的量，分母不是整机内存', async () => {
    // 16 GB 机器上已有一个 8G 服务器 ⇒ 可分配 14 − 8 = 6 GB
    overviewMock.instances = [
      {
        id: 'demo',
        name: '演示服务器',
        isRunning: true,
        startupState: 'ready',
        playerCount: 0,
        maxMemory: '8G',
      },
    ]
    renderDialog()
    const user = userEvent.setup()

    await waitVersion()
    await user.click(screen.getByRole('button', { name: '下一步' }))

    // 上限钳到可用量（6 GB）：滑块拖不到的地方就是不存在的余量，
    // 允许拖上去等于允许用户配一个必然抢内存的量
    const slider = screen.getByRole('slider', { name: '内存分配' })
    expect(slider).toHaveAttribute('aria-valuemax', '6')
    expect(slider).toHaveAttribute('aria-valuemin', '1')

    expect(screen.getByText('/ 还能分配 6.0 GB')).toBeInTheDocument()
    // 只报「谁占的」：整机与系统保留不再复述，上面的「/ 还能分配 6.0 GB」已经是结论
    expect(screen.getByText('已有 1 个服务器分配了 8 GB')).toBeInTheDocument()
    expect(screen.queryByText(/系统保留 2 GB/)).not.toBeInTheDocument()
    /* 推荐语只给「该不该改小」的判据。不写算法解释：推荐值已预填在下方下拉框里，
       用户看得见那个数，缺的是「什么时候该动它」 */
    expect(screen.getByText(/推荐 4 GB；这台机器还要再开别的服，就选小一点/)).toBeInTheDocument()
  })

  it('拖动内存滑块后提交带单位的 JVM 串：裸数字会变成非法堆参数', async () => {
    renderDialog()
    const user = userEvent.setup()

    await waitVersion()
    await user.click(screen.getByRole('button', { name: '下一步' }))
    const slider = screen.getByRole('slider', { name: '内存分配' })
    slider.focus()
    await user.keyboard('{ArrowRight}')
    // 推荐 8G 上移半档：显示与提交都必须带单位（-Xmx8.5 不是合法堆参数）
    expect(screen.getByText('8.5 GB')).toBeInTheDocument()

    await user.type(screen.getByLabelText('服务器名称'), '我的生存服')
    await user.click(screen.getByRole('button', { name: '下一步' }))
    await user.click(screen.getByRole('checkbox', { name: /Minecraft EULA/ }))
    await user.click(screen.getByRole('button', { name: '部署并启动' }))

    expect(await screen.findByText('部署成功')).toBeInTheDocument()
    expect(deployMock.lastBody?.maxMemory).toBe('8704M')
  })

  it('内存已分完：给出超卖警示并阻断「下一步」', async () => {
    overviewMock.instances = [
      {
        id: 'a',
        name: '甲服',
        isRunning: true,
        startupState: 'ready',
        playerCount: 0,
        maxMemory: '8G',
      },
      {
        id: 'b',
        name: '乙服',
        isRunning: false,
        startupState: 'stopped',
        playerCount: 0,
        maxMemory: '8G',
      },
    ]
    renderDialog()
    const user = userEvent.setup()

    await waitVersion()
    await user.click(screen.getByRole('button', { name: '下一步' }))
    await user.type(screen.getByLabelText('服务器名称'), '我的生存服')

    expect(
      screen.getByText(
        '内存已分完：整机 16.0 GB，2 个服务器已分配 16 GB，还要留 2 GB 给面板与系统。再开一台会和已有服务器抢内存，轻则卡顿、重则被系统杀掉——建议先卸载不用的服务器，或把某个服务器的内存调小。',
      ),
    ).toBeInTheDocument()

    // 阻断：放过去就是一个必然抢内存的服务器，症状要到运行期才出现
    await user.click(screen.getByRole('button', { name: '下一步' }))
    expect(screen.getByText('这台机器已没有可分配的内存，请先卸载不用的服务器')).toBeInTheDocument()
    // 仍停在步骤②：EULA 勾选只在步骤③出现
    expect(screen.queryByRole('checkbox', { name: /Minecraft EULA/ })).not.toBeInTheDocument()
  })

  it('收尾未完成（服务端带清理明细）：取消视图如实说明，不谎报已清理', () => {
    renderDialog()
    act(() => {
      useDeployStore.setState({ deploying: true, progress: { ...IN_FLIGHT } })
      useDeployStore.getState().applyDeployProgress({
        stage: 'cancelled',
        percent: 0,
        transferred: 0,
        total: 0,
        instanceId: 'paper-a1b2c3d4',
        error: '服务器目录未能删除（EBUSY: resource busy）',
      })
    })

    expect(screen.getByText('部署已取消。')).toBeInTheDocument()
    expect(screen.getByText(/收尾未完成：服务器目录未能删除（EBUSY/)).toBeInTheDocument()
    // 反向断言：不得同时出现「已清理」的说法（两种口径同屏即自相矛盾）
    expect(screen.queryByText(/服务器目录已清理/)).not.toBeInTheDocument()
  })
  /* 服务端类型 5 卡是 sr-only 单选钮 + 兄弟文本的形态：不给 aria-label 时
     可访问名只能从 label 的文本节点取，而本结构把文本放在兄弟 span 里，
     读屏会读出一个没有名字的单选钮——完全无法选择服务端类型 */
  it('服务端类型每个选项都有可访问名称', () => {
    renderDialog()
    // 服务端类型在第①步，进入向导即可见
    // 步骤① 的 5 个单选钮
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(5)
    for (const radio of radios) {
      const name = radio.getAttribute('aria-label')
      expect(name).toBeTruthy()
      // 名称要能说清「是哪个服务端」，不能是空串或纯类型 id
      expect(name).toMatch(/原版|Paper|Fabric|Forge|Purpur/)
    }
  })
})
