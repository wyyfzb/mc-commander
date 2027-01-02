/**
 * OnboardingPage 行为级补测
 * - 折叠类：部署方式区默认收起（入口 aria-expanded + 面板按需渲染），展开后内容完整
 * - 跳过类：「已有服务端」默认态——部署指南不渲染，直连表单就位
 * - 推进类：部署方式切换——指南块内容随选择渲染（Windows 手动步骤 / Linux 一键脚本+要点）
 * - 边界类：Docker 不占卡片位，只在卡片区下方一行说明（不提供镜像、不给跑不通的命令）
 * - 单选组类：三张卡是同一 radiogroup 下的 radio（aria-checked + roving tabindex + 方向键）
 * - 完成类：表单反馈保存结果，页面只负责进入仪表盘
 * - 部署后清单类：连接成功后三步（部署服务器 / 确认 RCON / 加首位白名单）——恰好三条、
 *   无「邀请」残留、且不是分步向导（不出现下一步/上一步导航）
 * - 附属：命令复制成功/失败反馈、ConnectionForm variant 透传
 * ConnectionForm 以轻量桩替代（其自身行为由 settings 域测试覆盖）；数据全虚构
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { OnboardingPage } from '@/features/onboarding/onboarding-page'

const { toastSuccess, toastError, copyTextMock, navigateSpy } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  copyTextMock: vi.fn<(text: string) => Promise<boolean>>(),
  navigateSpy: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))

// OnboardingPage 消费 useNavigate 与 Link（返回登录页）；Link 桩为纯锚点渲染，导出其余保留
vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>()
  return {
    ...actual,
    useNavigate: () => navigateSpy,
    Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  }
})

vi.mock('@/lib/clipboard', () => ({
  copyText: (text: string) => copyTextMock(text),
}))

vi.mock('@/features/settings/components/connection-form', () => ({
  ConnectionForm: (props: { variant: string; onSaved: () => void }) => (
    <div data-testid="connection-form" data-variant={props.variant}>
      <button type="button" onClick={props.onSaved}>
        保存并连接
      </button>
    </div>
  ),
}))

beforeEach(() => {
  vi.clearAllMocks()
  copyTextMock.mockResolvedValue(true)
})

/** 展开默认收起的部署方式区——引导页默认只把连接表单交给用户，三张部署卡要展开才在文档里 */
function expandDeploy() {
  fireEvent.click(screen.getByRole('button', { name: '还没有服务端？查看部署方式' }))
}

/** 渲染引导页并展开部署方式区（除「默认收起」的两条用例外，其余用例都走这条路径） */
function renderWithDeploy() {
  const view = render(<OnboardingPage />)
  expandDeploy()
  return view
}

describe('OnboardingPage · 默认态（跳过部署指南）', () => {
  it('部署方式区默认收起：入口 aria-expanded=false、面板与三张卡都不在文档里', () => {
    render(<OnboardingPage />)
    const toggle = screen.getByRole('button', { name: '还没有服务端？查看部署方式' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    // 收起时面板整体不渲染（内容不删只收）
    expect(screen.queryByRole('radiogroup', { name: '部署方式' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Docker 不在支持范围内/)).not.toBeInTheDocument()
    expect(screen.getByText(/自动测试.*只保存面板地址.*刷新.*重填 API Key/)).toBeVisible()
    // 首屏主内容仍是连接表单
    expect(screen.getByTestId('connection-form')).toBeInTheDocument()
  })

  it('展开/收起：aria-expanded 与面板同步，收起后三张卡再次离场', () => {
    render(<OnboardingPage />)
    const toggle = screen.getByRole('button', { name: '还没有服务端？查看部署方式' })

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('radiogroup', { name: '部署方式' })).toBeInTheDocument()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('radiogroup', { name: '部署方式' })).not.toBeInTheDocument()
  })

  it('渲染标题 + 三部署方式卡 + Docker 说明 + 连接表单 + 部署文档链接', () => {
    renderWithDeploy()
    expect(screen.getByRole('heading', { level: 1, name: '使用 API Key 直连' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /已有服务端/ })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Linux 一键部署/ })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Windows 手动部署/ })).toBeInTheDocument()
    // 不提供官方镜像 → 不占卡片位，只在卡片区下方如实说明
    expect(screen.queryByRole('button', { name: /Docker/ })).not.toBeInTheDocument()
    expect(screen.getByText(/Docker 不在支持范围内/)).toBeInTheDocument()
    expect(screen.getByTestId('connection-form')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '← 返回登录页' })).toHaveAttribute('href', '/login')
    expect(screen.getByRole('link', { name: '查看部署文档 →' })).toHaveAttribute(
      'href',
      'https://gitee.com/wyyfzb/mc-commander',
    )
  })

  it('默认选中「已有服务端」且部署指南不渲染（跳过路径）', () => {
    renderWithDeploy()
    const already = screen.getByRole('radio', { name: /已有服务端/ })
    expect(already).toHaveAttribute('aria-checked', 'true')
    // 两种指南均未出现
    expect(screen.queryByText('Windows 手动部署命令')).not.toBeInTheDocument()
    expect(screen.queryByText('Linux 一键部署命令')).not.toBeInTheDocument()
  })
})

describe('OnboardingPage · 部署方式推进', () => {
  it('切换到 Windows 手动部署：卡片选中态迁移 + 步骤指南渲染', () => {
    renderWithDeploy()
    fireEvent.click(screen.getByRole('radio', { name: /Windows 手动部署/ }))
    expect(screen.getByRole('radio', { name: /Windows 手动部署/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.getByRole('radio', { name: /已有服务端/ })).toHaveAttribute(
      'aria-checked',
      'false',
    )
    const region = screen.getByRole('region', { name: 'Windows 手动部署命令' })
    const code = region.querySelector('code')!.textContent!
    expect(code).toMatch(
      /npm ci --ignore-scripts[\s\S]+better-sqlite3[\s\S]+npm run build -w apps\/schemas[\s\S]+npm run build -w apps\/web[\s\S]+Copy-Item apps\/web\/dist\/\* apps\/server\/public\/[\s\S]+npm start -w apps\/server/,
    )
    expect(screen.getByText(/localhost:25566/)).toBeInTheDocument()
    expect(screen.getByText(/未提供 Windows 安装包/)).toBeInTheDocument()
    expect(screen.getByText(/WSL2/)).toBeInTheDocument()
    const node = readFileSync(join(import.meta.dirname, '../../../../../../.nvmrc'), 'utf8').trim()
    expect(
      screen.getByText(new RegExp('Node.js ' + node.replaceAll('.', '\\.'))),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '复制 Windows 部署命令' }))
    expect(copyTextMock).toHaveBeenCalledWith(code)
  })

  it('切换到 Linux 一键部署：一键脚本 + 三条要点清单', () => {
    renderWithDeploy()
    fireEvent.click(screen.getByRole('radio', { name: /Linux 一键部署/ }))
    expect(screen.getByText('Linux 一键部署命令')).toBeInTheDocument()
    const code = screen.getByRole('region', { name: 'Linux 一键部署命令' }).querySelector('code')!
      .textContent!
    expect(code).toContain('releases/latest')
    expect(code).toContain('refs/tags/$tag/apps/server/scripts/deploy-mc-commander.sh')
    expect(code).toMatch(
      /wc -c < "\$installer"[\s\S]*bash -n "\$installer"[\s\S]*sudo VERSION="\$tag" bash "\$installer"/,
    )
    expect(screen.getByText(/自动安装/)).toHaveTextContent('Java 17/21/25')
    expect(screen.getByText(/一次性 SETUP_TOKEN/)).toBeInTheDocument()
    expect(screen.queryByText(/API Key.*妥善保存/)).not.toBeInTheDocument()
    expect(screen.getByText(/25566 端口/)).toBeInTheDocument()
  })

  it('指南块随选择互斥：切回「已有服务端」指南消失', () => {
    renderWithDeploy()
    fireEvent.click(screen.getByRole('radio', { name: /Linux 一键部署/ }))
    expect(screen.getByText('Linux 一键部署命令')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: /已有服务端/ }))
    expect(screen.queryByText('Linux 一键部署命令')).not.toBeInTheDocument()
  })
})

describe('OnboardingPage · 部署方式单选组语义', () => {
  it('三张卡同属一个 radiogroup，选中态用 aria-checked 表达（不是各按各的开关）', () => {
    renderWithDeploy()
    const group = screen.getByRole('radiogroup', { name: '部署方式' })
    expect(within(group).getAllByRole('radio')).toHaveLength(3)
    expect(within(group).getByRole('radio', { name: /已有服务端/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(within(group).getByRole('radio', { name: /Linux 一键部署/ })).toHaveAttribute(
      'aria-checked',
      'false',
    )
    // 组外没有游离的 radio
    expect(within(group).getAllByRole('radio')).toHaveLength(screen.getAllByRole('radio').length)
  })

  it('roving tabindex：组内只有选中项可 Tab 进入', () => {
    renderWithDeploy()
    expect(screen.getByRole('radio', { name: /已有服务端/ })).toHaveAttribute('tabindex', '0')
    expect(screen.getByRole('radio', { name: /Linux 一键部署/ })).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('radio', { name: /Windows 手动部署/ })).toHaveAttribute(
      'tabindex',
      '-1',
    )
  })

  it('方向键在组内移动并即时选中（右移 / 左移回绕 / Home），焦点跟随', () => {
    renderWithDeploy()
    const already = screen.getByRole('radio', { name: /已有服务端/ })
    already.focus()

    fireEvent.keyDown(already, { key: 'ArrowRight' })
    const linux = screen.getByRole('radio', { name: /Linux 一键部署/ })
    expect(linux).toHaveAttribute('aria-checked', 'true')
    expect(linux).toHaveFocus()
    // 选中即换指南（键盘用户与鼠标用户看到同一结果）
    expect(screen.getByText('Linux 一键部署命令')).toBeInTheDocument()

    // 左移回绕：首项左移落到末项
    fireEvent.keyDown(linux, { key: 'ArrowLeft' })
    expect(already).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(already, { key: 'ArrowLeft' })
    const windows = screen.getByRole('radio', { name: /Windows 手动部署/ })
    expect(windows).toHaveAttribute('aria-checked', 'true')
    expect(windows).toHaveFocus()

    fireEvent.keyDown(windows, { key: 'Home' })
    expect(already).toHaveAttribute('aria-checked', 'true')
    expect(already).toHaveFocus()
  })

  it('上下键与 End 同样按单选组模型工作', () => {
    renderWithDeploy()
    const already = screen.getByRole('radio', { name: /已有服务端/ })
    already.focus()

    fireEvent.keyDown(already, { key: 'ArrowDown' })
    expect(screen.getByRole('radio', { name: /Linux 一键部署/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.keyDown(screen.getByRole('radio', { name: /Linux 一键部署/ }), { key: 'ArrowUp' })
    expect(already).toHaveAttribute('aria-checked', 'true')
    // End 跳末项
    fireEvent.keyDown(already, { key: 'End' })
    expect(screen.getByRole('radio', { name: /Windows 手动部署/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('点击非选中项后 roving tabindex 随之迁移（组内恒好一个 Tab 停靠点）', () => {
    renderWithDeploy()
    const group = screen.getByRole('radiogroup', { name: '部署方式' })
    fireEvent.click(screen.getByRole('radio', { name: /Windows 手动部署/ }))

    const stops = within(group)
      .getAllByRole('radio')
      .filter((el) => el.getAttribute('tabindex') === '0')
    expect(stops).toHaveLength(1)
    expect(stops[0]).toHaveAccessibleName(/Windows 手动部署/)
  })

  it('方向键之外的按键不抢：选中态不动，且不吞掉默认行为', () => {
    renderWithDeploy()
    const already = screen.getByRole('radio', { name: /已有服务端/ })
    already.focus()
    fireEvent.keyDown(already, { key: 'a' })
    expect(already).toHaveAttribute('aria-checked', 'true')
    // preventDefault 只对已识别的方向键触发；误吞 Tab 会让键盘用户出不了组
    expect(fireEvent.keyDown(already, { key: 'Tab' })).toBe(true)
  })
})

describe('OnboardingPage · 命令复制反馈', () => {
  it('复制成功 → toast.success', async () => {
    copyTextMock.mockResolvedValue(true)
    renderWithDeploy()
    fireEvent.click(screen.getByRole('radio', { name: /Linux 一键部署/ }))
    fireEvent.click(screen.getByRole('button', { name: '复制部署命令' }))
    await vi.waitFor(
      () => expect(toastSuccess).toHaveBeenCalledWith('命令已复制', { duration: 1500 }),
      {
        // vi.waitFor 自带上限、不读 RTL 的 asyncUtilTimeout，故这里显式给 timeout
        timeout: 5000,
      },
    )
    expect(copyTextMock).toHaveBeenCalledWith(
      screen.getByRole('region', { name: 'Linux 一键部署命令' }).querySelector('code')!.textContent,
    )
    expect(toastError).not.toHaveBeenCalled()
  })

  it('复制失败 → toast.error 引导手动复制', async () => {
    copyTextMock.mockResolvedValue(false)
    renderWithDeploy()
    fireEvent.click(screen.getByRole('radio', { name: /Linux 一键部署/ }))
    fireEvent.click(screen.getByRole('button', { name: '复制部署命令' }))
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('复制失败，请手动复制'), {
      // 同上：vi.waitFor 不吃全局 RTL 上限
      timeout: 5000,
    })
    expect(toastSuccess).not.toHaveBeenCalled()
  })
})

describe('OnboardingPage · 连接成功后的三步清单', () => {
  it('恰好三步：部署服务器 / 确认 RCON / 加首位白名单', () => {
    renderWithDeploy()
    expect(screen.getByRole('heading', { name: '连接成功后的三步' })).toBeInTheDocument()
    const steps = within(screen.getByRole('list', { name: '连接成功后的三步' })).getAllByRole(
      'listitem',
    )
    expect(steps).toHaveLength(3)
    expect(steps[0]).toHaveTextContent('部署服务器')
    expect(steps[1]).toHaveTextContent('确认 RCON')
    expect(steps[2]).toHaveTextContent('加首位白名单')
  })

  it('RCON 一步写全处置口径：enable-rcon + rcon.password + 重启服务器', () => {
    renderWithDeploy()
    // 面板可连但实时数据/命令回显依赖 RCON；只说「确认 RCON」用户无从下手
    expect(screen.getByText(/enable-rcon/)).toBeInTheDocument()
    expect(screen.getByText(/rcon\.password/)).toBeInTheDocument()
    expect(screen.getByText(/重启服务器/)).toBeInTheDocument()
  })

  it('「邀请」步骤已砍：全页无该词（原四步口径的残留）', () => {
    renderWithDeploy()
    expect(screen.queryByText(/邀请/)).not.toBeInTheDocument()
  })

  it('默认路径不是分步向导：无下一步/上一步导航，连接表单始终在同屏', () => {
    renderWithDeploy()
    expect(screen.queryByRole('button', { name: /下一步|上一步|跳过/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('connection-form')).toBeInTheDocument()
  })
})

describe('OnboardingPage · 完成路径（连接保存）', () => {
  it('ConnectionForm 以 onboarding variant 挂载', () => {
    renderWithDeploy()
    expect(screen.getByTestId('connection-form')).toHaveAttribute('data-variant', 'onboarding')
  })

  it('表单反馈保存结果后只跳转，不重复提示', () => {
    renderWithDeploy()
    fireEvent.click(screen.getByRole('button', { name: '保存并连接' }))
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(navigateSpy).toHaveBeenCalledWith('/dashboard')
  })
})
