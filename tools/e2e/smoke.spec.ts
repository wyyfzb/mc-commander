import path from 'node:path'
import { test, expect, type Locator, type Page } from '@playwright/test'

/**
 * 冒烟 E2E（基本可跑 / Cmd+K 可跳转 / 主题切换）
 */

// 可选截图（调试用）：设 E2E_SHOT=1 时输出到 test-results/shots/，默认关闭
const SHOT_DIR = path.join(import.meta.dirname, 'test-results', 'shots')
function maybeShot(page: Page, name: string) {
  return process.env.E2E_SHOT ? page.screenshot({ path: path.join(SHOT_DIR, name) }) : undefined
}

/** 注入连接配置（无配置会重定向 /onboarding）——mock 假 key，严禁真实服务器信息 */
async function setupConnection(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'mcs-connection',
      JSON.stringify({ baseUrl: '', apiKey: 'e2e-mock-key-0000000000' }),
    )
  })
}

async function controlContrast(
  control: Locator,
  part: 'border' | 'text' | 'outline' | 'fill' = 'border',
) {
  return control.evaluate(async (el, part) => {
    // reducedMotion 仍有一次样式过渡；在下一次绘制之后取合成色。
    const view = el.ownerDocument.defaultView!
    await new Promise<void>((resolve) =>
      view.requestAnimationFrame(() => view.requestAnimationFrame(() => resolve())),
    )
    const style = getComputedStyle(el)
    const surfaces: string[] = []
    for (let host = el.parentElement; host; host = host.parentElement) {
      surfaces.unshift(getComputedStyle(host).backgroundColor)
    }
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d')!
    const fill = (color: string) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
    }
    const luminance = () => {
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (channel) => {
        const value = channel / 255
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    surfaces.forEach(fill)
    if (ctx.getImageData(0, 0, 1, 1).data[3] !== 255) throw new Error('控件缺少实底宿主')
    // 负偏移的焦点环画在控件内，紧邻的是选中面，而非外层面板。
    if (part === 'text' || (part === 'outline' && parseFloat(style.outlineOffset) < 0)) {
      fill(style.backgroundColor)
    }
    const surface = luminance()
    if (part === 'border') {
      if (!parseFloat(style.borderTopWidth)) return 1
      if (style.backgroundClip === 'border-box') fill(style.backgroundColor)
      fill(style.borderTopColor)
    } else if (part === 'outline') {
      if (style.outlineStyle === 'none' || parseFloat(style.outlineWidth) < 2) return 1
      fill(style.outlineColor)
    } else {
      fill(part === 'text' ? style.color : style.backgroundColor)
    }
    const ink = luminance()
    return (Math.max(surface, ink) + 0.05) / (Math.min(surface, ink) + 0.05)
  }, part)
}

async function openControls(page: Page, theme: string, route: string) {
  await setupConnection(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript((theme) => {
    localStorage.setItem('mcs-ui-preferences', JSON.stringify({ state: { theme }, version: 0 }))
  }, theme)
  await page.goto(route)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
}

function targetSize(control: Locator) {
  return control.evaluate((el) => {
    const { width, height } = el.getBoundingClientRect()
    return Math.min(width, height)
  })
}

// 圆角会裁掉盒子的四角，伪元素则可在盒外接收点击；实测中心 24×24 的边缘像素。
async function expectHitArea(control: Locator, label: string) {
  // 表格重建列时节点会被替换；试点击会重新定位并等到目标可操作，不触发动作。
  await control.click({ trial: true })
  const misses = await control.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect()
    const offsets = [-11.5, 0, 11.5]
    return offsets.flatMap((dx) =>
      offsets
        .filter(
          (dy) => !el.contains(document.elementFromPoint(x + width / 2 + dx, y + height / 2 + dy)),
        )
        .map((dy) => [dx, dy]),
    )
  })
  expect.soft(misses, `${label}未命中偏移`).toEqual([])
}

async function expectKeyboardFocus(control: Locator, label: string) {
  await expect(control).toBeFocused()
  expect.soft(await controlContrast(control, 'outline'), `${label}焦点`).toBeGreaterThanOrEqual(3)
}

async function expectSelectedHover(control: Locator, label: string) {
  const border = await controlContrast(control)
  const surface = await control.evaluate((el) => getComputedStyle(el).backgroundColor)
  expect.soft(border, `${label}选中边界`).toBeGreaterThanOrEqual(3)
  await control.hover()
  expect.soft(await controlContrast(control), `${label}悬停加强边界`).toBeGreaterThan(border)
  expect
    .soft(await controlContrast(control, 'text'), `${label}悬停文字`)
    .toBeGreaterThanOrEqual(4.5)
  expect
    .soft(
      await control.evaluate((el) => getComputedStyle(el).backgroundColor),
      `${label}保留选中底色`,
    )
    .toBe(surface)
}

test.describe('冒烟', () => {
  test('暗色控件：输入框、下拉框、多行输入和命令搜索的外边界至少 3:1', async ({ page }) => {
    await setupConnection(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/settings/device')
    await expect(page.locator('html')).toHaveClass(/dark/)
    const input = page.getByLabel('面板地址')
    const select = page.getByRole('combobox', { name: '界面主题' })
    await expect(input).toBeVisible()
    await expect.soft(await controlContrast(input), '面板地址').toBeGreaterThanOrEqual(3)
    await expect.soft(await controlContrast(select), '界面主题').toBeGreaterThanOrEqual(3)

    await page.goto('/dashboard')
    const textarea = page.getByLabel('公告内容')
    await expect(textarea).toBeVisible()
    await expect.soft(await controlContrast(textarea), '公告内容').toBeGreaterThanOrEqual(3)

    await page.keyboard.press('Control+k')
    const search = page.getByPlaceholder('输入页面名称或命令…')
    await expect(search).toBeFocused()
    // 命令面板把键盘焦点留在输入框；单独测量无焦点时的外边界。
    await search.blur()
    const group = search.locator('xpath=ancestor::*[@data-slot="input-group"]')
    await expect(search).not.toBeFocused()
    await expect.soft(await controlContrast(group), '命令搜索').toBeGreaterThanOrEqual(3)
  })
  for (const theme of ['dark', 'light']) {
    test(`控件状态（${theme}）：备份入口、日期错误与审计筛选`, async ({ page }) => {
      // 仅清空当前实例的备份列表，显示空态里的配置入口。
      await page.route('**/api/v1/instances/*/backups?*', async (route) => {
        const response = await route.fetch()
        await route.fulfill({ response, json: { ...(await response.json()), data: [] } })
      })
      await openControls(page, theme, '/backups')
      const outline = page.getByRole('button', { name: '立即备份' })
      await outline.hover()
      expect.soft(await controlContrast(outline), '悬停描边').toBeGreaterThanOrEqual(3)
      const link = page.getByRole('button', { name: '配置定时备份' })
      expect.soft(await controlContrast(link, 'text'), '空态链接').toBeGreaterThanOrEqual(4.5)

      await page.goto('/audit')
      const date = page.getByLabel('开始日期')
      await date.fill('20260231')
      await expect(date).toHaveAttribute('aria-invalid', 'true')
      expect
        .soft(await controlContrast(date, 'outline'), '非法日期的焦点')
        .toBeGreaterThanOrEqual(3)
      const tab = page.getByRole('tab', { name: '命令历史' })
      expect.soft(await controlContrast(tab, 'text'), '未选中的标签').toBeGreaterThanOrEqual(4.5)
      expect.soft(await targetSize(tab), '标签命中区').toBeGreaterThanOrEqual(24)
      await expectHitArea(tab, '标签')
      const order = page.getByRole('radio', { name: '最新优先', checked: true })
      await expectSelectedHover(order, '排序')
      const current = page.getByRole('tab', { name: '审计日志', selected: true })
      expect.soft(await controlContrast(current), '选中标签边界').toBeGreaterThanOrEqual(3)
      await current.press('ArrowRight')
      await expectKeyboardFocus(tab, '标签')
    })

    test(`控件状态（${theme}）：卡面悬停、开关和终端复制`, async ({ page }) => {
      await openControls(page, theme, '/tasks')
      const ghost = page.getByRole('button', { name: '每日自动重启 编辑' })
      await ghost.hover()
      expect.soft(await controlContrast(ghost, 'fill'), '卡面上的悬停反馈').toBeGreaterThan(1.1)
      const toggle = page.getByRole('switch', { name: '每日自动重启 启用开关' })
      const thumb = toggle.locator('[data-slot="switch-thumb"]')
      expect.soft(await controlContrast(thumb, 'fill'), '开关柄与轨道').toBeGreaterThanOrEqual(3)
      await expectHitArea(toggle, '开关')
      await page.getByRole('button', { name: '每半小时自动公告 立即执行' }).click()
      const copy = page.getByRole('button', { name: '复制命令' })
      await copy.hover()
      expect.soft(await controlContrast(copy, 'text'), '终端复制图标').toBeGreaterThanOrEqual(3)
      expect.soft(await targetSize(copy), '复制命令命中区').toBeGreaterThanOrEqual(24)
      await expectHitArea(copy, '复制命令')
      await page.getByRole('button', { name: '取消', exact: true }).press('Shift+Tab')
      await expectKeyboardFocus(copy, '终端复制')
    })

    test(`控件状态（${theme}）：选中与键盘焦点互不覆盖`, async ({ page }) => {
      await openControls(page, theme, '/settings/device')
      const select = page.getByRole('combobox', { name: '界面主题' })
      await select.press('Enter')
      const selected = page.getByRole('option', { name: theme === 'light' ? '亮色' : '暗色' })
      await expectKeyboardFocus(selected, '下拉选中项')
      const focusedFill = await selected.evaluate((el) => getComputedStyle(el).backgroundColor)
      await page.keyboard.press('Home')
      await expectKeyboardFocus(page.getByRole('option', { name: '跟随系统' }), '下拉未选项')
      expect
        .soft(await selected.evaluate((el) => getComputedStyle(el).backgroundColor), '下拉选中底色')
        .toBe(focusedFill)

      await page.goto('/world')
      await expectSelectedHover(
        page.getByRole('button', { name: '全部', exact: true, pressed: true }),
        '分类',
      )
      const search = page.getByRole('textbox', { name: '搜索属性' })
      await search.fill('level')
      await search.press('Tab')
      const clear = page.getByRole('button', { name: '清空搜索' })
      await expectKeyboardFocus(clear, '紧凑清空')
      await expectHitArea(clear, '紧凑清空')

      await page.goto('/settings/notifications')
      const radio = page.getByRole('radio', { name: /仅故障/ })
      await expect(radio).toBeEnabled()
      await expectHitArea(radio, '单选')
      await radio.click()
      await expect(radio).toBeChecked()
      const dot = radio.locator('[data-slot="radio-group-indicator"]')
      expect.soft(await controlContrast(dot, 'fill'), '单选标记').toBeGreaterThanOrEqual(3)
    })

    test(`控件状态（${theme}）：玩家勾选、附魔开关和发放预览`, async ({ page }) => {
      await openControls(page, theme, '/players')
      await page.getByPlaceholder('搜索玩家名或 UUID…').fill('Steve')
      const clear = page.getByRole('button', { name: '清空搜索' })
      expect.soft(await targetSize(clear), '清空搜索命中区').toBeGreaterThanOrEqual(24)
      await expectHitArea(clear, '清空搜索')
      await clear.click()
      // 筛选后表格会随实宽重建列；等另一名玩家返回、目标可操作再取命中点。
      await expect(page.getByRole('checkbox', { name: '选择 Alex', exact: true })).toBeVisible()
      const checkbox = page.getByRole('checkbox', { name: '选择 Steve', exact: true })
      await checkbox.hover()
      await expectHitArea(checkbox, '复选')
      await checkbox.check()
      const all = page.getByRole('checkbox', { name: '全选当前页' })
      await expect(all).toHaveAttribute('aria-checked', 'mixed')
      expect.soft(await controlContrast(all, 'text'), '半选标记').toBeGreaterThanOrEqual(3)
      await checkbox.uncheck()
      await page.getByRole('button', { name: '查看 Steve 详情' }).click()
      await page.getByRole('tab', { name: '给予物品' }).click()
      await page.getByTestId('item-cell-diamond').click()
      await page.getByPlaceholder(/搜索物品/).fill('钻石剑')
      await page.getByTestId('item-cell-diamond_sword').click()
      await page.getByRole('button', { name: '钻石剑 附魔设置' }).click()
      const enchant = page.getByRole('switch', { name: '锋利 附魔开关' })
      await enchant.click()
      await expect(enchant).toBeChecked()
      await page.mouse.move(0, 0)
      expect.soft(await controlContrast(enchant), '附魔开关边界').toBeGreaterThanOrEqual(3)
      await enchant.hover()
      const thumb = enchant.locator('[data-slot="switch-thumb"]')
      expect.soft(await controlContrast(thumb, 'fill'), '附魔开关悬停').toBeGreaterThanOrEqual(3)
      const expand = page.getByRole('button', { name: '等 2 条' })
      await expand.hover()
      expect.soft(await controlContrast(expand, 'text'), '展开命令文字').toBeGreaterThanOrEqual(4.5)
      await expand.click()
      const collapse = page.getByRole('button', { name: '收起', exact: true })
      expect
        .soft(await controlContrast(collapse, 'text'), '收起命令文字')
        .toBeGreaterThanOrEqual(4.5)
      await collapse.press('Tab')
      const copy = page.getByRole('button', { name: '复制命令' })
      await expectKeyboardFocus(copy, '清单复制')
      await expectHitArea(copy, '清单复制')
    })

    test(`控件状态（${theme}）：卡片单选的焦点与滑块命中`, async ({ page }) => {
      await openControls(page, theme, '/instances?tab=deploy')
      const vanilla = page.getByRole('radio', { name: /^原版/ })
      await vanilla.press('Tab')
      await page.keyboard.press('Shift+Tab')
      await expect(vanilla).toBeFocused()
      const card = vanilla.locator('xpath=ancestor::label')
      expect.soft(await controlContrast(card, 'outline'), '单选卡片焦点').toBeGreaterThanOrEqual(3)
      await page.goto('/instances')
      await page.getByRole('button', { name: 'E2E 演示服务器 操作菜单' }).click()
      await page.getByRole('menuitem', { name: '服务器设置' }).click()
      await expectHitArea(page.getByRole('slider', { name: '内存分配' }), '滑块')
    })
  }

  test('强制颜色：Tab 聚焦表单与命令搜索时仍有轮廓', async ({ page }) => {
    await setupConnection(page)
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' })
    await page.goto('/settings/device')
    const expectOutline = async (locator: Locator, label: string) => {
      const outline = await locator.evaluate((el) => getComputedStyle(el).outlineStyle)
      expect.soft(outline, label).toBe('solid')
    }
    const address = page.getByLabel('面板地址')
    await address.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(address).toBeFocused()
    await expectOutline(address, '面板地址')

    const theme = page.getByRole('combobox', { name: '界面主题' })
    await theme.focus()
    await expectOutline(theme, '界面主题')

    await page.goto('/dashboard')
    const announcement = page.getByLabel('公告内容')
    await announcement.focus()
    await expectOutline(announcement, '公告内容')
    await page.keyboard.press('Control+k')
    const search = page.getByPlaceholder('输入页面名称或命令…')
    await expect(search).toBeFocused()
    await expectOutline(search.locator('xpath=ancestor::*[@data-slot="input-group"]'), '命令搜索')
  })

  /* 字体子集覆盖（中文标点等）**不在 e2e 锁**：量宽与 `document.fonts.check()` 都
     证不了「某码位在不在字体里」——前者对着一串字符求和时，子集里只要留任意一枚字形就通过
     （实测：只含 `…` 的字体仍绿）；后者对子集外字符也返回 true。码位级覆盖由
     `tests/unit/font-subset.test.ts` 承担（自带 WOFF2 cmap 解析，无第三方依赖）。 */
  test('页面加载：品牌、侧栏、顶栏元素可见', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/')
    // index 路由重定向到 /dashboard
    await expect(page).toHaveURL(/\/dashboard/)
    await expect(page.getByText('MC Commander').first()).toBeVisible()
    /* 侧栏主序列全部要可达：只断言其中几项时，其余项被删掉照样绿，
       而用户看不到入口就不会知道那个页面还在 */
    const primaryNav = page.getByRole('navigation', { name: '页面导航' })
    for (const label of [
      '仪表盘',
      '玩家',
      '世界',
      '文件',
      '插件',
      '定时任务',
      '备份',
      '服务器',
      '服务器总览',
    ]) {
      // exact：按角色匹配名称默认是子串，「服务器」会同时命中「服务器总览」
      await expect(primaryNav.getByRole('link', { name: label, exact: true })).toBeVisible()
    }
    // 分组按对象范围：当前服务器 / 全局
    await expect(primaryNav.getByText('当前服务器', { exact: true })).toBeVisible()
    await expect(primaryNav.getByText('全局', { exact: true })).toBeVisible()
    // 底部辅助区（操作记录 / 帮助 / 设置）与主序列分开
    const auxNav = page.getByRole('navigation', { name: '辅助导航' })
    for (const label of ['操作记录', '帮助', '设置']) {
      await expect(auxNav.getByRole('link', { name: label, exact: true })).toBeVisible()
    }
    await expect(auxNav.getByRole('link', { name: '操作记录' })).toHaveAttribute('href', '/audit')
    await expect(page.getByRole('button', { name: /搜索或执行命令/ })).toBeVisible()
    // 顶栏服务器标识（mock 无 WS，状态点文案动态不稳，用服务器名断言）。
    // mock 的服务器列表恰好一个 ⇒ 选择器降级为纯展示：服务器名不该挂在可点的按钮上
    // （mock 若增到多服务器，这里会红——那正是「该恢复下拉」的信号，不是脆断言）
    await expect(page.getByText('E2E 演示服务器').first()).toBeVisible()
    await expect(page.getByRole('button', { name: 'E2E 演示服务器' })).toHaveCount(0)
  })

  test('导航跳转：点击侧栏玩家进入占位页', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/')
    await page.getByRole('link', { name: /玩家/ }).click()
    await expect(page).toHaveURL(/\/players/)
    // 玩家页：搜索框可见
    await expect(page.getByPlaceholder('搜索玩家名或 UUID…')).toBeVisible()
  })

  test('Cmd+K：打开命令面板并跳转页面', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/')
    // lazy chunk 首次编译期间键盘事件可能被吞：先等页面就绪再按键
    await expect(page.getByText('E2E 演示服务器').first()).toBeVisible()
    await page.keyboard.press('Control+k')
    await expect(page.getByPlaceholder('输入页面名称或命令…')).toBeVisible()
    await page.getByRole('option', { name: /世界/ }).click()
    await expect(page).toHaveURL(/\/world/)
  })

  test('主题切换：从顶栏按钮和设置下拉框中心圆形扩散', async ({ page }) => {
    await setupConnection(page)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.goto('/settings/device')
    const root = page.locator('html')
    const theme = page.getByRole('combobox', { name: '界面主题' })
    const topbar = page.getByRole('button', { name: '切换到亮色主题' })
    await expect(root).toHaveClass(/dark/)
    await expect(topbar).toBeVisible()

    await page.evaluate(() => {
      const start = document.startViewTransition.bind(document)
      document.startViewTransition = (update) => {
        const root = document.documentElement
        const listClosed = !document.querySelector('[role=listbox]')
        const activeRole = document.activeElement?.getAttribute('role') ?? ''
        const transition = start(update)
        void transition.ready.then(() => {
          const animation = document
            .getAnimations()
            .find((item) => 'animationName' in item && item.animationName === 'mcs-theme-reveal')
          if (animation) {
            animation.pause()
            animation.currentTime = 50
          }
          const style = getComputedStyle(root, '::view-transition-new(root)')
          root.dataset.testReveal = JSON.stringify({
            clip: style.clipPath,
            duration: style.animationDuration,
            listClosed,
            activeRole,
          })
        })
        return transition
      }
    })

    const assertReveal = async (origin: {
      x: number
      y: number
      width: number
      height: number
    }) => {
      await expect(root).toHaveAttribute('data-test-reveal', /"clip":"circle\(/)
      const { clip, duration, listClosed, activeRole } = JSON.parse(
        (await root.getAttribute('data-test-reveal'))!,
      )
      const match = /circle\(([\d.]+)px at ([\d.]+)px ([\d.]+)px\)/.exec(clip)
      expect(match).not.toBeNull()
      const [radius, x, y] = match!.slice(1).map(Number)
      expect(radius).toBeGreaterThan(0)
      expect(x).toBeCloseTo(origin.x + origin.width / 2, 0)
      expect(y).toBeCloseTo(origin.y + origin.height / 2, 0)
      expect(duration).toBe('0.3s')
      await maybeShot(page, `theme-reveal-${activeRole || 'button'}.png`)
      await page.evaluate(() => {
        delete document.documentElement.dataset.testReveal
        for (const animation of document.getAnimations()) {
          if ('animationName' in animation && animation.animationName === 'mcs-theme-reveal') {
            animation.finish()
          }
        }
      })
      await expect(root).not.toHaveAttribute('data-theme-reveal')
      return { listClosed, activeRole }
    }

    const buttonBounds = (await topbar.boundingBox())!
    await topbar.click()
    await assertReveal(buttonBounds)
    await expect(root).toHaveClass(/light/)

    await theme.scrollIntoViewIfNeeded()
    const selectBounds = (await theme.boundingBox())!
    await theme.click()
    await page.getByRole('option', { name: '暗色' }).press('Enter')
    expect(await assertReveal(selectBounds)).toEqual({ listClosed: true, activeRole: 'combobox' })
    await expect(root).toHaveClass(/dark/)
    await expect(theme).toBeFocused()

    await topbar.click()
    await expect(root).toHaveAttribute('data-test-reveal', /"clip":"circle\(/)
    await expect(root).toHaveClass(/light/)
    // 快照播放时仍可用键盘激活焦点控件。
    await page.keyboard.press('Enter')
    await expect(root).toHaveClass(/dark/)
  })

  for (const fallback of ['减少动态', '不支持 API'] as const) {
    test(`主题切换降级：${fallback}时直接换色`, async ({ page }) => {
      await setupConnection(page)
      if (fallback === '减少动态') {
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await page.addInitScript(() => {
          document.startViewTransition = () => {
            document.documentElement.dataset.testUnexpectedTransition = ''
            throw new Error('减少动态时不应请求快照')
          }
        })
      } else {
        await page.addInitScript(() => {
          Object.defineProperty(document, 'startViewTransition', { value: undefined })
        })
      }
      await page.goto('/')
      const root = page.locator('html')
      await page.getByRole('button', { name: '切换到亮色主题' }).click()
      await expect(root).toHaveClass(/light/)
      await expect(root).not.toHaveAttribute('data-test-unexpected-transition', '')
      await expect(root).not.toHaveAttribute('data-theme-reveal')
    })
  }

  /* 跟随系统：偏好存 'system' 时配色由 prefers-color-scheme 决定，且系统切换后要即时换档
     （只读一次会让面板停在旧配色）。jsdom 的 matchMedia 是常量桩，这条只有真浏览器能锁。 */
  test('主题跟随系统：按 prefers-color-scheme 定色，系统切换后即时换档', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.addInitScript(() => {
      localStorage.setItem(
        'mcs-ui-preferences',
        JSON.stringify({ state: { theme: 'system' }, version: 0 }),
      )
    })
    await setupConnection(page)
    await page.goto('/')
    await expect(page.locator('html')).toHaveClass(/light/)

    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.locator('html')).toHaveClass(/dark/)
  })

  test('视觉截图：暗色仪表盘 / 命令面板 / 亮色仪表盘', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await page.waitForLoadState('networkidle')
    // 就绪门：networkidle 只代表网络静默，不保证 React 已挂载——Ctrl+K 若早于
    // CommandPalette 注册 window keydown 监听就会丢键（空按），并行 worker 冷启动下偶发
    await expect(page.locator('#main-content')).toBeVisible({ timeout: 30_000 })
    await maybeShot(page, 'dashboard-dark.png')

    // 可重试的按键：Ctrl+K 是**切换**语义，丢键（早于监听注册）时重按即开——用 toPass
    // 与「监听何时注册」解耦，不再依赖某个前置可见信号恰好覆盖它
    await expect(async () => {
      await page.keyboard.press('Control+k')
      await expect(page.getByPlaceholder('输入页面名称或命令…')).toBeVisible({ timeout: 3_000 })
    }).toPass()
    await maybeShot(page, 'command-palette-dark.png')
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /切换到亮色主题/ }).click()
    await expect(page.locator('html')).toHaveClass(/light/)
    await expect(page.locator('html')).not.toHaveAttribute('data-theme-reveal')
    await maybeShot(page, 'dashboard-light.png')

    // 亮色命令面板 + 键盘选中态（设计审查必须修项复审：选中态可见性）
    await page.keyboard.press('Control+k')
    await expect(page.getByPlaceholder('输入页面名称或命令…')).toBeVisible()
    await page.keyboard.press('ArrowDown') // 从默认首项移到第二项，验证选中态可见
    await maybeShot(page, 'command-palette-light.png')
  })
})
