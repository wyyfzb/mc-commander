import { test, expect, type Page } from '@playwright/test'

/**
 * 移动端 E2E（viewport 375×812）
 * 验收：侧栏抽屉（汉堡开关/导航关闭）/ 顶栏搜索按钮窄屏可访问名 / 玩家表卡片态 / 桌面端响应式回归
 */

/** 注入连接配置（mock 假 key，mock server 不校验）——严禁真实服务器信息 */
async function setupConnection(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'mcs-connection',
      JSON.stringify({ baseUrl: '', apiKey: 'e2e-mock-key-0000000000' }),
    )
  })
}

test.describe('移动端侧栏抽屉', () => {
  test.use({ viewport: { width: 375, height: 812 } })
  test.beforeEach(async ({ page }) => {
    await page.route('https://mc-heads.net/**', (route) => route.abort())
  })

  test('汉堡按钮打开抽屉 → 点击导航项跳转并关闭', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 桌面折叠按钮隐藏（md 断点），汉堡可见
    await expect(page.getByRole('button', { name: '打开导航菜单' })).toBeVisible()
    await page.getByRole('button', { name: '打开导航菜单' }).click()
    await expect(page.getByRole('dialog', { name: '主导航（移动端）' })).toBeVisible()
    await page.getByRole('link', { name: '玩家' }).click()
    await expect(page).toHaveURL(/\/players/)
    // 导航后抽屉关闭
    await expect(page.getByRole('dialog', { name: '主导航（移动端）' })).toBeHidden()
  })

  test('遮罩点击关闭抽屉', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    await page.getByRole('button', { name: '打开导航菜单' }).click()
    await page.mouse.click(360, 400)
    await expect(page.getByRole('dialog', { name: '主导航（移动端）' })).toBeHidden()
  })

  test('320px：顶栏可搜索，账户菜单可点击', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 })
    await setupConnection(page)
    await page.goto('/dashboard')
    const banner = page.getByRole('banner')

    await banner.getByRole('button', { name: '查看游戏地址' }).click()
    const address = page.getByRole('dialog', { name: '游戏地址' })
    await expect(address.getByRole('button', { name: '复制服务器地址' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(banner.getByRole('button', { name: '查看游戏地址' })).toBeFocused()
    await banner.getByRole('button', { name: '更多面板操作' }).click()
    await expect(page.getByRole('menuitem', { name: '切换到亮色主题' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '登录与密码' })).toBeVisible()
    await page.getByRole('menuitem', { name: '搜索或执行命令' }).click()
    await expect(page.getByPlaceholder('输入页面名称或命令…')).toBeVisible()
    await page.keyboard.press('Escape')
  })

  test('顶栏搜索与仪表盘视图按各自容器实宽切档', async ({ page }) => {
    await setupConnection(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/dashboard')
    const bar = page.getByRole('banner')
    const dashboard = page.getByTestId('dashboard-page')
    const views = page.getByRole('radiogroup', { name: '仪表盘视图' })
    const title = page.getByRole('heading', { name: '仪表盘', exact: true })
    await expect(views).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    for (const target of [511, 512, 513]) {
      await page.setViewportSize({ width: target, height: 800 })
      await expect.poll(() => bar.evaluate((el) => el.clientWidth)).toBe(target)
      await expect(bar.getByRole('button', { name: '搜索或执行命令' })).toHaveCount(
        target >= 512 ? 1 : 0,
      )
    }
    const contentWidth = () =>
      dashboard.evaluate((el) => {
        const style = getComputedStyle(el)
        return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      })
    for (const target of [575, 576, 577]) {
      const initial = target + 32
      await page.setViewportSize({ width: initial, height: 800 })
      const delta = target - (await contentWidth())
      if (delta) await page.setViewportSize({ width: initial + delta, height: 800 })
      await expect.poll(contentWidth).toBe(target)
      const heading = (await title.boundingBox())!,
        switcher = (await views.boundingBox())!
      expect(switcher.y + switcher.height / 2 < heading.y + heading.height).toBe(target >= 576)
      expect(await dashboard.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    }
  })

  test('390px：满高抽屉圈住键盘焦点，Escape 归还焦点', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setupConnection(page)
    await page.goto('/dashboard')
    const trigger = page.getByRole('button', { name: '打开导航菜单' })
    await trigger.press('Enter')
    const drawer = page.getByRole('dialog', { name: '主导航（移动端）' })
    await expect(drawer).toHaveCSS('height', '844px')
    await page.keyboard.press('Shift+Tab')
    await expect(drawer.getByRole('link', { name: '设置' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
  })

  test('390px：地址与连接状态就绪后，实例名完整且可切换', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setupConnection(page)
    await page.route('**/api/v1/instances', async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      json.data.push({ ...json.data[0], id: 'demo-2', name: '北境探索服务器' })
      await route.fulfill({ response, json })
    })
    await page.route('**/api/v1/instances/demo-2**', (route) =>
      route.continue({ url: route.request().url().replace('/demo-2', '/e2e-demo') }),
    )
    await page.goto('/players')
    const banner = page.getByRole('banner')
    await banner.getByRole('button', { name: '查看游戏地址' }).waitFor()
    await banner.getByText('已连接', { exact: true }).waitFor({ state: 'attached' })
    await page.evaluate(() => document.fonts.ready)
    const name = banner.getByText('E2E 演示服务器', { exact: true })
    expect(
      await name.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth),
    ).toBe(true)
    await banner.getByRole('button', { name: 'E2E 演示服务器' }).click()
    await page.getByRole('menuitem', { name: '北境探索服务器' }).click()
    await expect(banner.getByRole('button', { name: '北境探索服务器' })).toBeVisible()
  })
})

/**
 * 服务器级事实（数据刷新时机）的载体＝**服务器卡片**。
 *
 * 它曾挂在外壳上：md 以上由侧栏服务器迷你卡承担、md 以下换成顶栏那颗只读药丸——于是顶栏同一个
 * 视口槽位在两个属性之间切换（面板连接档位 / 数据新鲜度），用户无从从位置推断语义。
 * 现在外壳只报连接档位，刷新时机逐台注明在服务器卡片上：任何视口、任何侧栏状态都在屏上。
 * jsdom 既无布局引擎也不评估媒体查询，这层可见性只能在真实浏览器里锁（单测锁文案与门控）。
 */
test.describe('服务器事实载体：刷新时机在服务器卡片上', () => {
  for (const width of [375, 768, 1440]) {
    test(`${width}px：卡片说「轮询刷新」，外壳不承载刷新语义`, async ({ page }) => {
      await page.setViewportSize({ width, height: 812 })
      await setupConnection(page)
      await page.goto('/instances')

      // mock 的推送通道是关的（capabilities.msmpPush=false）⇒ 真值是「轮询刷新」，不是「实时推送」
      const pill = page.locator('[data-instance-id]').first().locator('[data-status-pill]', {
        hasText: '轮询刷新',
      })
      await expect(pill).toBeVisible()
      // 可见标签明说「推送」：光写「实时」会被读成运行状态的一部分
      await expect(pill).toHaveText('轮询刷新')
      await expect(pill).toHaveAttribute('title', '实时推送未连通，面板每 30 秒刷新一次状态')

      // 顶栏那一格只报面板连接档位：不再出现刷新语义（可见文本、title、药丸三条路都不许）
      const banner = page.getByRole('banner')
      await expect(banner.locator('[data-status]')).toHaveCount(1)
      await expect(banner.locator('[data-status-pill]')).toHaveCount(0)
      await expect(banner).not.toContainText('轮询')
      expect((await banner.locator('[data-status]').getAttribute('title')) ?? '').not.toMatch(
        /轮询|实时推送/,
      )
    })
  }
})

/**
 * 侧栏「收起」态跨断点回归：桌面 sidebarCollapsed 只属于桌面侧栏（w-14 图标态），
 * 抽屉是 256px 浮层、不占布局宽 ⇒ 没有收起语义，恒按展开态渲染。
 * 曾把 nav 片段的 collapsed 直接复用到抽屉：桌面收起后拖窄窗口再开抽屉，
 * 只剩图标 + 服务器迷你卡被条件卸载——窄屏下导航直接不可读。
 */
test.describe('侧栏收起态跨断点', () => {
  test('桌面收起侧栏后拖窄到移动端：抽屉仍按展开态渲染', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 桌面：收起侧栏（w-14 图标态）
    await page.getByRole('button', { name: '收起侧栏' }).click()
    await expect(page.getByRole('complementary', { name: '主导航' })).toHaveClass(/\bw-14\b/)

    // 拖窄到移动端 → 桌面侧栏退出布局，抽屉接管
    await page.setViewportSize({ width: 375, height: 812 })
    await page.getByRole('button', { name: '打开导航菜单' }).click()
    const drawer = page.getByRole('dialog', { name: '主导航（移动端）' })
    await expect(drawer).toBeVisible()

    // 展开态链接：带文字（非居中图标化）
    const link = drawer.getByRole('link', { name: '玩家' })
    await expect(link).not.toHaveCSS('justify-content', 'center')
    await expect(link).toHaveCSS('padding-left', '10px')
    const label = drawer.locator('a[href="/players"] > span')
    await expect(label).toBeVisible()
    await expect(label).toHaveCSS('opacity', '1')
    await expect(label).toHaveCSS('max-width', '112px')

    // 服务器迷你卡随展开态一并渲染（收起态会被条件卸载）
    await expect(drawer.getByText('E2E 演示服务器')).toBeVisible()
  })
})

test.describe('桌面端回归（B1 响应式不改桌面）', () => {
  test('桌面端侧栏常显 + 无汉堡按钮', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByRole('complementary', { name: '主导航' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开导航菜单' })).toBeHidden()
  })
})

/**
 * 375 宽下仪表盘右栏必须可达。
 * 根因＝主栅格行 `min-h-0 flex-1` 在外层定高 flex 列里被收缩到 23.3px，行内
 * `flex-1` 的终端与 `<aside>` 一并塌陷（右栏只剩 3.6px、三个分区用户够不到）。
 *
 * 可达性判据用**视口相交**（三个分区 `toBeInViewport({ ratio: 0.5 })` + 与 `innerHeight`
 * 的相交高度 > 0）：它直接断言「用户看得见」这一真实意图，并配合滚动后的公告输入框
 * 可交互断言。下方的盒子高度断言（`aside` 成块）**同样承重、勿删**——回退修法时实测
 * `aside` 为 343×0，高度断言与 `toBeVisible` 都会红；两条断言互补而非互相替代。
 */
test.describe('仪表盘右栏面板窄屏可达', () => {
  test.use({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' })

  test('MC 时钟：内容宽 319/320px 切档时四个时段不挤压，宽景也保留天体轮廓', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    const card = page.getByRole('region', { name: 'MC 时钟' })
    const time = card.getByRole('radiogroup', { name: '时间' })
    await expect(time.getByRole('radio', { name: '正午' })).toBeChecked()
    await page.evaluate(() => document.fonts.ready)
    for (const width of [320, 353, 354, 1100, 1240]) {
      await page.setViewportSize({ width, height: 1080 })
      // 侧栏切换和容器重排分帧完成，按同一帧的卡片与轨道实宽判定。
      await expect
        .poll(
          () =>
            card.evaluate((el) => {
              const track = el.querySelector('[role="radiogroup"]')!
              return [el.clientWidth, el.clientWidth - track.getBoundingClientRect().width]
            }),
          { message: `视口 ${width}px 的时钟内距` },
        )
        .toEqual([width < 768 ? width - 34 : expect.any(Number), width < 354 ? 24 : 32])
      const sizes = await time.getByRole('radio').evaluateAll((items) =>
        items.map((item) => ({
          width: item.clientWidth,
          height: item.clientHeight,
          fits: item.scrollWidth <= item.clientWidth,
        })),
      )
      expect(sizes).toHaveLength(4)
      for (const size of sizes) {
        expect(size.fits).toBe(true)
        expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(24)
      }
      const inset = await card
        .locator('.mcs-landscape-sun')
        .evaluate(
          (sun) =>
            sun.getBoundingClientRect().top - sun.closest('svg')!.getBoundingClientRect().top,
        )
      expect(inset).toBeGreaterThanOrEqual(0)
    }
  })

  test('375px：右栏面板三个分区可达且公告区可交互', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 就绪门：本用例量的是盒子高度与视口相交（**不可重试**断言），须等外壳挂载、字体就位
    // 与异步内容落定——挂载未完成时主栅格高度还在变、字体回退会改字形盒与行高、右栏分区从
    // Skeleton 换数据时高度也会变，量早会读到未完成布局（同 dashboard.spec 的字体范式）。
    // 本 describe 关掉动效：`mcs-fade-up` 的 opacity/translate 会让盒子在动画期间偏移 10px，
    // 而 Playwright 的 visible 判定不排除 opacity:0；reduced-motion 是应用自身的降级路径
    // （index.css 全局归零 duration），不是伪造状态。
    await expect(page.getByRole('region', { name: '服务器概况' })).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0)

    const aside = page.getByTestId('dashboard-aside')
    await expect(aside).toBeVisible()
    // 右栏本体必须成块（塌陷时实测 343×3.6）
    const asideBox = await aside.boundingBox()
    expect(asideBox).not.toBeNull()
    expect(asideBox!.height).toBeGreaterThan(100)

    // 三个分区在 375 下各自成块
    const cards = [
      { label: 'MC 时钟', locator: page.getByRole('region', { name: 'MC 时钟' }) },
      {
        label: '最近备份',
        locator: page
          .getByRole('heading', { name: '最近备份' })
          .locator('xpath=ancestor::section[1]'),
      },
      {
        label: '公告发送',
        locator: page
          .getByRole('heading', { name: '公告发送' })
          .locator('xpath=ancestor::section[1]'),
      },
    ]
    const heights: number[] = []
    for (const { label, locator: card } of cards) {
      await expect(card).toBeVisible()
      const box = await card.boundingBox()
      expect(box, `${label} 分区无 box`).not.toBeNull()
      expect(box!.height, `${label} 分区高度`).toBeGreaterThan(0)
      heights.push(box!.height)
    }
    // 三个分区都成块（不只是最后一个把行撑开）
    for (const h of heights) expect(h).toBeGreaterThan(100)

    // 真正可达：逐区滚到视野内并断言与视口有实际相交面积（裁剪掉时相交≈0）
    for (const { label, locator: card } of cards) {
      await card.scrollIntoViewIfNeeded()
      await expect(card, `${label} 分区未进入视口`).toBeInViewport({ ratio: 0.5 })
      const visible = await card.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0)
      })
      expect(visible, `${label} 视口内可见高度`).toBeGreaterThan(0)
    }

    // 滚动到公告区：真正够得到并可用（塌陷时 #announcement-input 滚不出来）
    const input = page.getByLabel('公告内容')
    await input.scrollIntoViewIfNeeded()
    await expect(input).toBeVisible()
    await input.fill('窄屏可达性验证')
    await expect(page.getByRole('button', { name: '发送公告' })).toBeEnabled()

    // 页面不出现横向溢出（右栏 343 宽不把文档撑宽）
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth)

    // documentElement 拦不住 main 内部的横向溢出——`app-shell.tsx` 的 main 自带
    // `overflow-y-auto`，其 overflow-x 计算值为 auto ⇒ 内部溢出只体现在 main 自己身上
    const mainOverflow = await page
      .locator('#main-content')
      .evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(mainOverflow).toBeLessThanOrEqual(0)
  })
})

test('1440×600：滚轮能在仪表盘右栏滚到公告输入', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await setupConnection(page)
  await page.goto('/dashboard')
  const aside = page.getByTestId('dashboard-aside')
  const clock = aside.getByRole('region', { name: 'MC 时钟' })
  const input = aside.getByLabel('公告内容')
  await expect(clock).toBeInViewport()
  await expect(aside.getByRole('heading', { name: '最近备份' })).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  await expect(input).not.toBeInViewport()

  await clock.hover()
  await page.mouse.wheel(0, 1200)
  await expect(input).toBeInViewport({ ratio: 1 })
  await input.fill('右栏滚轮可达性验证')
  await expect(aside.getByRole('button', { name: '发送公告' })).toBeEnabled()
})

test.describe('仪表盘首屏高度预算（1440×900）', () => {
  test('页头单行 + 终端可见高度 ≥ 400px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByTestId('server-terminal')).toBeVisible()
    // 量几何前等字体就位：字体回退会让字形盒与行高变化，终端高度会读到未完成布局的假值
    await page.evaluate(() => document.fonts.ready)

    const header = await page
      .locator('main header')
      .first()
      .evaluate((el) => {
        const h2 = el.querySelector('h2')
        return {
          height: el.getBoundingClientRect().height,
          titleLineHeight: h2 ? parseFloat(getComputedStyle(h2).lineHeight) : 0,
        }
      })
    expect(header.titleLineHeight).toBeGreaterThan(0)
    expect(header.height).toBeLessThanOrEqual(header.titleLineHeight * 1.2 + 2)

    // 终端可见高度（页头/顶排卡占位偏高时会掉到 388px 附近）
    const terminal = await page.getByTestId('server-terminal').boundingBox()
    expect(terminal).not.toBeNull()
    expect(terminal!.height).toBeGreaterThanOrEqual(400)
  })

  /**
   * 断点口径回归锁：仪表盘栅格按**容器内容宽**切档（`@container` + `@3xl`/`@5xl`），
   * 不是视口断点。jsdom 不评估容器查询，这层只能在这里锁——1280/1366 是笔记本常见尺寸，
   * 且侧栏默认展开（容器 = 视口 − 208 − 32 = 1040/1126，均 ≥ @5xl=1024）。
   * 退回视口断点（`xl`=1280）会让 1280–1391 带内丢掉三列与分栏。
   */
  test('1280×800：顶卡三列同行 + 终端与右栏并排（容器查询档位不回退）', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByTestId('server-terminal')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)

    // 列数读计算后的 grid-template-columns（不受顶卡 animate-mcs-fade-up 的位移影响，
    // 用 getBoundingClientRect().top 去重会在入场动画期间抖出假值）
    const topCols = await page
      .getByRole('region', { name: '服务器概况' })
      .evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).length)
    expect(topCols).toBe(3)

    // 右栏在终端右侧而非其下方（x 轴不受入场动画影响）
    const terminal = await page.getByTestId('server-terminal').boundingBox()
    const aside = await page.getByTestId('dashboard-aside').boundingBox()
    expect(terminal).not.toBeNull()
    expect(aside).not.toBeNull()
    expect(aside!.x).toBeGreaterThanOrEqual(terminal!.x + terminal!.width)
  })
})

/**
 * 玩家表响应式（形态由表格区实宽决定：全列阈值为 1016px，装不下就裁到核心四列；
 * <640px 视口转卡片）。判据取表格区实宽而非视口——侧栏折叠使同视口下内容宽差 152px。
 * jsdom 不评估布局，故这些阈值只能在这里锁（几何断言）
 */
async function playerTableOverflow(page: Page) {
  // 详情是模态弹窗时表格在 aria-modal 后面，角色查询取不到 → 一律走 CSS 定位。
  // 必须等行真正挂载：骨架行与真实行列宽不同，量早了会拿到瞬态值
  await page.locator('main table tbody tr').first().waitFor({ state: 'attached' })
  return page.locator('main table').evaluate((el) => {
    const scroller = el.parentElement!
    return { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth }
  })
}

test.describe('玩家表中窄屏：裁到核心列', () => {
  for (const width of [1024, 768]) {
    test(`${width}px：核心列齐全、次级列不渲染、无横向滚动`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await setupConnection(page)
      await page.goto('/players')

      await expect(page.getByRole('columnheader', { name: '玩家' })).toBeVisible()
      await expect(page.getByRole('columnheader', { name: '当前状态' })).toBeVisible()
      for (const label of ['模式', '所在位置', '延迟', '本次在线', '累计游戏']) {
        await expect(page.getByRole('columnheader', { name: label })).toHaveCount(0)
      }

      // 勾选框与玩家名在视口内（不需要横向滚动才够得着）
      // 行数据是异步的：表头随骨架先挂载，行要等查询返回。先等目标行可见再取盒——
      // 全量并行 8 worker 争抢时会落进「表头可见、行未挂载」的窗口，直接取盒会拿到 null
      await expect(page.getByRole('checkbox', { name: '选择 Steve' })).toBeVisible()

      // 溢出量也必须在行挂载后量：骨架行的列宽与真实行不同，行未到位时量到的
      // scrollWidth 会瞬态超出 clientWidth（并行争抢下实测 812 vs 782 的假红）
      const { scrollWidth, clientWidth } = await playerTableOverflow(page)
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth)

      const checkbox = await page.getByRole('checkbox', { name: '选择 Steve' }).boundingBox()
      expect(checkbox).not.toBeNull()
      expect(checkbox!.x).toBeGreaterThanOrEqual(0)
      expect(checkbox!.x + checkbox!.width).toBeLessThanOrEqual(width)
      await expect(page.getByRole('button', { name: '查看 Steve 详情' })).toBeVisible()
    })
  }

  test('1280px：有延迟读数时显示完整九列', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    for (const label of ['玩家', '模式', '所在位置', '当前状态', '延迟', '本次在线', '累计游戏']) {
      await expect(page.getByRole('columnheader', { name: label })).toBeVisible()
    }
  })

  /**
   * 阈值 FULL_COLUMNS_MIN_WIDTH=1016 的下方括号：1240 视口展开侧栏 ⇒ 表格区
   * 1240−208−32=1000px，差 16px 不到全列线，必须仍是核心列。
   * 与上方括号（1280 ⇒ 1040px 全列）合起来把 1016 夹住——阈值往下漂到
   * (860, 1016) 区间时，只有溢出断言兜底、且要等表格真溢出才红；
   * 这条在阈值越界的当口就红，不必等布局烂掉。
   */
  test('1240px + 展开侧栏：表格区 1000px 仍裁到核心列（阈值下方括号）', async ({ page }) => {
    await page.setViewportSize({ width: 1240, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await expect(page.getByRole('columnheader', { name: '玩家' })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: '当前状态' })).toBeVisible()
    for (const label of ['模式', '所在位置', '延迟', '本次在线', '累计游戏']) {
      await expect(page.getByRole('columnheader', { name: label })).toHaveCount(0)
    }
    await expect(page.getByRole('checkbox', { name: '选择 Steve' })).toBeVisible()
    const { scrollWidth, clientWidth } = await playerTableOverflow(page)
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
  })

  // 同一视口收起侧栏可多出 152px，判据是表格可用宽度。
  test('1200px + 折叠侧栏：实宽足够时保留完整信息', async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await expect(page.getByRole('columnheader', { name: '玩家' })).toBeVisible()

    await page.getByRole('button', { name: '收起侧栏' }).click()
    await expect(page.getByRole('button', { name: '展开侧栏' })).toBeVisible()

    for (const label of ['玩家', '模式', '所在位置', '当前状态', '延迟', '本次在线', '累计游戏']) {
      await expect(page.getByRole('columnheader', { name: label })).toBeVisible()
    }
    const { scrollWidth, clientWidth } = await playerTableOverflow(page)
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
  })

  test('1280px：居中详情弹窗不挤压全列名单', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await expect(page.getByRole('checkbox', { name: '选择 Steve' })).toBeVisible()
    for (const label of ['模式', '所在位置', '延迟', '本次在线', '累计游戏']) {
      await expect(page.getByRole('columnheader', { name: label })).toBeVisible()
    }
    const before = await playerTableOverflow(page)

    await page.getByRole('button', { name: '查看 Steve 详情' }).first().click()
    const dialog = page.getByRole('dialog', { name: /Steve 详情/ })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveCSS('width', '960px')

    // 表格在弹窗背后被 aria-modal 置为 inert，角色查询不可见 ⇒ 用 CSS 定位量几何。
    // 列数与宽度都不受影响，正是「弹窗不借宽」的全部主张
    const after = await playerTableOverflow(page)
    expect(after.clientWidth).toBe(before.clientWidth)
    expect(after.scrollWidth).toBeLessThanOrEqual(after.clientWidth)
  })

  /**
   * 窄视口（1100 ⇒ 内容 860px）详情仍是同一个居中弹窗（不再分内联/Sheet 两套形态）。
   * 弹窗是 `position: fixed`，宽度按**视口**受限（100% − 2rem = 1068px），故 1100 视口下
   * 仍取上限 960px；不按内容列宽收缩——模态浮层压在页面上，不需要待在表格列里。
   */
  test('1100px：详情仍为同一居中弹窗，宽度取 960 上限', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await expect(page.getByRole('checkbox', { name: '选择 Steve' })).toBeVisible()
    const before = await playerTableOverflow(page)
    await page.getByRole('button', { name: '查看 Steve 详情' }).first().click()

    const dialog = page.getByRole('dialog', { name: /Steve 详情/ })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveCSS('width', '960px')

    const after = await playerTableOverflow(page)
    expect(after.clientWidth).toBe(before.clientWidth)
    expect(after.scrollWidth).toBeLessThanOrEqual(after.clientWidth)
  })
})

test.describe('玩家表窄屏：行式卡片', () => {
  test.use({ viewport: { width: 375, height: 812 } })

  test('卡片以视口 640px 为界，切换时保留同一玩家的勾选', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    const steve = page.getByRole('checkbox', { name: '选择 Steve' })
    await steve.check()
    for (const width of [639, 640, 641, 639]) {
      await page.setViewportSize({ width, height: 812 })
      await expect(page.getByRole('main').getByRole(width < 640 ? 'list' : 'table')).toBeVisible()
      await expect(steve).toBeChecked()
    }
  })

  test('375px：表格转卡片，勾选/全选/操作菜单可用且页面无横向溢出', async ({ page }) => {
    // 头像取自 mc-heads 外链：取不到时组件回退成 span，下面按 img 量中线会拿到 null。
    // 用一张本地 1x1 PNG 顶替，几何断言就不受外网可达性支配
    await page.route('https://mc-heads.net/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ),
      }),
    )
    await setupConnection(page)
    await page.goto('/players')

    await expect(page.getByRole('table')).toHaveCount(0)
    const card = page.getByRole('listitem').filter({ hasText: 'Steve' }).first()
    await expect(card).toBeVisible()
    await expect(card.getByRole('checkbox', { name: '选择 Steve' })).toBeVisible()
    // 勾选框与 36px 头像共享中线（修复前实测差 6px）；表格态靠单元格 align-middle
    // 天然对齐，卡片态没有这层，故中线只能在浏览器里量（jsdom 无布局引擎）
    const avatarLine = await card.evaluate((li) => {
      const cb = li.querySelector('[role="checkbox"]')!.getBoundingClientRect()
      const avatar = li.querySelector('img')!.getBoundingClientRect()
      return {
        checkbox: cb.top + cb.height / 2,
        avatar: avatar.top + avatar.height / 2,
      }
    })
    expect(Math.abs(avatarLine.checkbox - avatarLine.avatar)).toBeLessThanOrEqual(1)
    // 表头消失后全选入口仍在（与表格表头同标签）
    await expect(page.getByRole('checkbox', { name: '全选当前页' })).toBeVisible()
    // 小字标签：封禁剩余时间等长文本在卡片里完整可读
    await expect(page.getByText(/封禁·剩/)).toBeVisible()

    // 封禁时效是操作依据，实测单行卡片高度须与虚拟滚动估值一致。
    const charlie = page.getByRole('listitem').filter({ hasText: 'Charlie' }).first()
    await expect(charlie.getByRole('button', { name: '查看 Charlie 详情' })).toHaveCSS(
      'font-size',
      '14px',
    )
    await expect(charlie.getByRole('button', { name: '查看 Charlie 详情' })).toHaveCSS(
      'font-weight',
      '600',
    )
    await expect(charlie.getByText(/^最后在线/)).toHaveCSS('font-size', '12px')
    await expect(charlie.getByText(/封禁·剩/)).toHaveCSS('font-size', '12px')
    const singleLineCardH = await charlie.evaluate((li) =>
      Math.round(li.getBoundingClientRect().height),
    )
    expect(singleLineCardH).toBe(80)

    // 卡片态与表格共用同一套操作菜单
    await page.getByRole('button', { name: 'Steve 操作菜单' }).click()
    await expect(page.getByRole('menuitem', { name: '详情' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '取消 OP' })).toBeVisible()

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth)
  })

  /**
   * 375 下筛选条计数「5 / 5 名玩家」曾被压成逐字竖排（CJK 断行点落在任意字符间）。
   * 修法是 `whitespace-nowrap` **且**容器 `flex-wrap`——只锁 nowrap 会让筛选条的
   * min-content 变成「计数 + 三个按钮」之和，把主区撑出横向溢出。
   */
  test('375px：筛选条计数不折成竖排，筛选条与主区均无横向溢出', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')

    const count = page.getByText(/\d+ \/ \d+ 名玩家/)
    await expect(count).toBeVisible()
    const metrics = await count.evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        height: el.getBoundingClientRect().height,
        lineHeight: parseFloat(cs.lineHeight),
        whiteSpace: cs.whiteSpace,
      }
    })
    // 竖排时实测为 6 行高；单行必须 ≤ 1.5 倍行高（先断症状，再断机制）
    expect(metrics.height).toBeLessThanOrEqual(metrics.lineHeight * 1.5)
    expect(metrics.whiteSpace).toBe('nowrap')

    const barOverflow = await page
      .getByRole('search', { name: '筛选玩家' })
      .evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(barOverflow).toBeLessThanOrEqual(0)

    const mainOverflow = await page
      .locator('#main-content')
      .evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(mainOverflow).toBeLessThanOrEqual(0)
  })
})

/**
 * 插件页窄屏（实测报「页头布局混乱 + 批量选择框在行内没有居中」）。
 *
 * 页头：操作区四个按钮合计 349px 且不可收缩，与标题同排时把标题列挤到 40px——
 * 「插件管理」逐字竖排四行。判据同玩家页筛选条那条：单行高度 ≤ 1.5 倍行高（先断症状），
 * 再加标题宽度下界（被挤扁时实测 40px，正常约 88px）。
 * 说明句虽已移入浮层，仍断言它不常驻可见行、且入口能读到全文（信息不丢）。
 *
 * 选择框：与行首 36px 图标块共享中线（修复前实测相差 8px），中线用真实 rect 计算——
 * jsdom 无布局引擎，这条只能在浏览器里量。
 */
test.describe('插件页窄屏：页头不挤压 + 选择框中线', () => {
  test.use({ viewport: { width: 375, height: 812 } })

  test('窄屏插件名和文件名可读，操作按内容区 448px 切换到下一行', async ({ page }) => {
    await setupConnection(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/plugins')
    const row = page.getByRole('button', { name: '查看插件 EssentialsX 详情' })
    const name = row.getByText('EssentialsX', { exact: true })
    const filename = row.getByText('EssentialsX-2.20.1.jar', { exact: true })
    const toggle = row.getByRole('button', { name: '禁用 EssentialsX' })
    for (const width of [320, 479, 480, 481]) {
      await page.setViewportSize({ width, height: 812 })
      await expect(name).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      for (const label of [name, filename])
        expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      const titleBox = (await name.boundingBox())!,
        actionBox = (await toggle.boundingBox())!
      expect(actionBox.y > titleBox.y + titleBox.height).toBe(width < 480)
    }
  })

  test('375px：标题单行、说明入浮层、选择框与图标同中线、无横向溢出', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/plugins')

    const title = page.getByRole('heading', { name: '插件管理' })
    await expect(title).toBeVisible()
    const titleMetrics = await title.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return {
        width: rect.width,
        height: rect.height,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      }
    })
    expect(titleMetrics.lineHeight).toBeGreaterThan(0)
    expect(titleMetrics.height).toBeLessThanOrEqual(titleMetrics.lineHeight * 1.5)
    expect(titleMetrics.width).toBeGreaterThan(80)

    // 计数留在描述行，且不折成竖排
    const count = page.getByText(/共 \d+ 个（启用 \d+ \/ 禁用 \d+）/)
    await expect(count).toBeVisible()
    const countMetrics = await count.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(el).lineHeight),
    }))
    expect(countMetrics.height).toBeLessThanOrEqual(countMetrics.lineHeight * 1.5)

    // 说明句不常驻；点信息入口才读到全文
    await expect(page.getByText('启停与增删在重启服务器后生效')).toHaveCount(0)
    await page.getByRole('button', { name: '插件管理说明' }).click()
    await expect(page.getByRole('dialog', { name: '插件管理说明' })).toContainText(
      '启停与增删在重启服务器后生效',
    )
    await page.keyboard.press('Escape')

    // 选择框与行首图标块共享中线
    await expect(page.getByRole('checkbox', { name: '选择 EssentialsX' })).toBeVisible()
    const centers = await page
      .getByRole('checkbox', { name: '选择 EssentialsX' })
      .evaluate((checkbox) => {
        const icon = checkbox.closest('li')!.querySelector('div.size-9')!
        const c = checkbox.getBoundingClientRect()
        const i = icon.getBoundingClientRect()
        return { checkbox: c.top + c.height / 2, icon: i.top + i.height / 2 }
      })
    expect(Math.abs(centers.checkbox - centers.icon)).toBeLessThanOrEqual(1)

    // 四个按钮在 375 下换行而不是把页面撑宽
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth)

    const mainOverflow = await page
      .locator('#main-content')
      .evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(mainOverflow).toBeLessThanOrEqual(0)
  })
})

test.describe('手机横屏（短视口）', () => {
  /**
   * 短视口下页面下部控件必须仍可点。
   *
   * 缺口由来：表格外壳的收缩下限先写成固定 `min-h-40`（160px），可用高不足时不肯退让，
   * 卡片溢出父级并盖住其后的兄弟节点——「显示全部列」开关实测在 667x375 与 812x375
   * 由可点变**点击超时**（Playwright 非 force 点击会因元素被遮挡而失败）。
   * 下限改 `min()` 后恢复；本用例锁的就是这个可点性。
   * 横屏短高度必须单独锁（既有移动用例都是 375x812 竖屏，可用高远大于 160px）。
   */
  test('667x375 与 812x375：表格下方的「显示全部列」开关可点', async ({ page }) => {
    await setupConnection(page)
    for (const vp of [
      { width: 667, height: 375 },
      { width: 812, height: 375 },
    ]) {
      await page.setViewportSize(vp)
      await page.goto('/players')
      await page.getByRole('button', { name: '查看 Steve 详情' }).waitFor()

      const toggle = page.getByRole('button', { name: /显示全部列|收起次要列/ })
      await expect(toggle, `${vp.width}x${vp.height} 未见列开关`).toBeVisible()
      // 非 force 点击：被遮挡时 Playwright 会等待到超时并抛错——正是要拦的回归
      await toggle.click({ timeout: 5000 })
      // 点完确实生效（开关本身有状态变化，不是空过）
      await expect(page.getByRole('button', { name: /收起次要列/ })).toBeVisible()
    }
  })
})
