/**
 * AboutPanel 测试（静态内容，无网络依赖）：
 * - 版本徽章随 package.json（vite define 注入）
 * - 开源声明 + 四行外链 href/target/rel + 标题副标题
 * - 版权与作者署名
 * - 静态块不负责版本更新：它由 AboutSettingsPage 组合在页面里
 */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { AboutPanel } from '@/features/settings/components/about-panel'

// 与组件同源（vite define 注入，随 package.json version 走），避免逐版本改断言
const APP_VERSION = __APP_VERSION__

const REPO_URL = 'https://github.com/wyyfzb/mc-commander'
const GITEE_REPO_URL = 'https://gitee.com/wyyfzb/mc-commander'
const AUTHOR_URL = 'https://github.com/wyyfzb'

function renderPanel() {
  render(<AboutPanel />)
}

describe('AboutPanel 应用信息与版本', () => {
  it('展示应用名、Java 版管理面板的短介绍与版本号', () => {
    renderPanel()
    expect(screen.getByRole('heading', { name: 'MC Commander', level: 3 })).toBeInTheDocument()
    expect(
      screen.getByText('在浏览器里了解游戏动态，管理玩家和世界，维护 Minecraft Java 版服务器。'),
    ).toBeVisible()
    expect(screen.getByText(`v${APP_VERSION}`)).toBeVisible()
  })
})

describe('AboutPanel 开源声明', () => {
  it('「开源项目」+「基于 AGPL-3.0 协议开源」', () => {
    renderPanel()
    expect(screen.getByText('开源项目')).toBeInTheDocument()
    expect(screen.getByText('基于 AGPL-3.0 协议开源')).toBeInTheDocument()
  })
})

describe('AboutPanel 相关链接', () => {
  it('四行外链：href 正确 + target=_blank + rel=noreferrer', () => {
    renderPanel()
    // 作者署名也是链接，先按 href 把「相关链接」的四行摘出来
    const links = screen.getAllByRole('link').filter((l) => l.getAttribute('href') !== AUTHOR_URL)
    expect(links).toHaveLength(4)
    const hrefs = links.map((l) => l.getAttribute('href'))
    expect(hrefs).toEqual([REPO_URL, GITEE_REPO_URL, `${REPO_URL}/releases`, `${REPO_URL}/issues`])
    for (const link of links) {
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noreferrer')
    }
  })

  it('四行标题/副标题文案', () => {
    renderPanel()
    const links = screen.getAllByRole('link').filter((l) => l.getAttribute('href') !== AUTHOR_URL)
    expect(within(links[0]!).getByText('GitHub 仓库')).toBeInTheDocument()
    expect(within(links[0]!).getByText('查看源代码与版本记录')).toBeInTheDocument()
    expect(within(links[1]!).getByText('Gitee 镜像仓库')).toBeInTheDocument()
    expect(within(links[1]!).getByText('国内访问 · 自动同步')).toBeInTheDocument()
    expect(within(links[2]!).getByText('项目 Releases')).toBeInTheDocument()
    expect(within(links[2]!).getByText('查看版本发布与更新日志')).toBeInTheDocument()
    expect(within(links[3]!).getByText('问题反馈')).toBeInTheDocument()
    expect(within(links[3]!).getByText('报告 Bug 或建议新功能')).toBeInTheDocument()
  })
})

describe('AboutPanel 作者与版权', () => {
  it('作者署名链接指向作者主页', () => {
    renderPanel()
    const author = screen.getByRole('link', { name: '@wyyfzb' })
    expect(author).toHaveAttribute('href', AUTHOR_URL)
    expect(author).toHaveAttribute('target', '_blank')
    expect(author).toHaveAttribute('rel', 'noreferrer')
  })

  it('版权文案（居中 subtle）', () => {
    renderPanel()
    const copyright = screen.getByText('© 2026 MC_Commander · 社区开源项目')
    expect(copyright.classList.contains('text-mcs-text-muted')).toBe(true)
    expect(copyright.parentElement?.classList.contains('text-center')).toBe(true)
  })
})

describe('AboutPanel 边界', () => {
  it('不渲染弹窗：关于是页面内容，不是浮层', () => {
    renderPanel()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
