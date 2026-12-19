import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

/**
 * 玩家页 E2E（数据源：同目录 mock-server.mjs，玩家数据为结构占位虚构名）
 * 验收：表格渲染 / 搜索筛选 / 详情面板 / 行内操作 / 给予对话框命令预览 / 批量操作 / 深链接 / 视觉截图
 */

// 可选截图（调试用）：设 E2E_SHOT=1 时输出到 test-results/shots/，默认关闭
const SHOT_DIR = path.join(import.meta.dirname, 'test-results', 'shots')
function maybeShot(page: Page, name: string) {
  return process.env.E2E_SHOT ? page.screenshot({ path: path.join(SHOT_DIR, name) }) : undefined
}

/** 注入连接配置（mock 假 key，mock server 不校验）——严禁真实服务器信息 */
async function setupConnection(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'mcs-connection',
      JSON.stringify({ baseUrl: '', apiKey: 'e2e-mock-key-0000000000' }),
    )
  })
}

test.describe('玩家页', () => {
  test('玩家列表渲染：在线优先排序 + 徽章 + 封禁标记', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    // 5 名占位玩家全部可见
    for (const name of ['Steve', 'Alex', 'Bob', 'Charlie', 'TestBot']) {
      await expect(page.getByText(name).first()).toBeVisible()
    }
    // 封禁徽章（Charlie 临时封禁剩 1 天）
    await expect(page.getByText(/封禁·剩/)).toBeVisible()
    // 白名单徽章（Bob）
    await expect(page.getByText('白名单').first()).toBeVisible()
    // 筛选栏与计数
    await expect(page.getByPlaceholder('搜索玩家名或 UUID…')).toBeVisible()
    await expect(page.getByText('5 / 5 名玩家')).toBeVisible()
    await maybeShot(page, 'players-table-dark.png')
  })

  test('页头动作同行，搜索与筛选按内容宽排布，短名单的分页紧随结果', async ({ page }) => {
    await setupConnection(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/players')
    await expect(page.getByRole('button', { name: '重置筛选' })).toHaveCount(0)
    await page.getByRole('combobox', { name: '玩家状态' }).click()
    await page.getByRole('option', { name: '白名单' }).click()
    await expect(page.getByRole('button', { name: '重置筛选' })).toBeVisible()
    const main = page.getByRole('main')
    const last = main.getByRole('button', { name: '查看 Bob 详情' })
    await last.waitFor()
    await page.evaluate(() => document.fonts.ready)
    // 365 / 367 / 369：筛选区实宽跨过 336px；544 / 552：512 / 520px；1007 / 1008：767 / 768px。
    for (const width of [320, 365, 367, 369, 390, 544, 552, 768, 1007, 1008, 1440]) {
      await page.setViewportSize({ width, height: 844 })
      await main.getByRole(width < 640 ? 'list' : 'table').waitFor()
      const layout = await main.evaluate((el) => {
        const actions = [...el.querySelectorAll('header button')]
        const search = el.querySelector('input')!.getBoundingClientRect()
        const filters = [...el.querySelectorAll('button[role="combobox"]')]
        const controls = [search, ...filters.map((f) => f.getBoundingClientRect())]
        const box = el.querySelector('table, ul')!.parentElement!.getBoundingClientRect()
        const pager = el.querySelector('select')!.getBoundingClientRect()
        return {
          actions: actions.map((a) => a.getBoundingClientRect().height),
          actionLines: new Set(actions.map((a) => a.getBoundingClientRect().top)).size,
          filterLines: new Set(controls.map((r) => r.top)).size,
          filterWidth: el.querySelector('[aria-label="筛选玩家"]')!.getBoundingClientRect().width,
          searchWidth: search.width,
          firstFilterSameRow: Math.abs(search.top - filters[0]!.getBoundingClientRect().top) < 1,
          resetVisible: [...el.querySelectorAll('button[aria-label="重置筛选"]')].some(
            (button) => button.getClientRects().length > 0,
          ),
          clipped: filters.some(
            (f) => f.firstElementChild!.scrollWidth > f.firstElementChild!.clientWidth,
          ),
          overflow: el.scrollWidth - el.clientWidth,
          footerGap: Math.round(pager.top - box.bottom),
        }
      })
      expect.soft(layout, `${width}px`).toMatchObject({
        actions: [28, 28, 28],
        actionLines: 1,
        clipped: false,
        overflow: 0,
      })
      const expectedFilterLines = layout.filterWidth >= 768 ? 1 : layout.filterWidth >= 336 ? 2 : 3
      expect
        .soft(layout.filterLines, `${width}px 筛选区 ${layout.filterWidth}px`)
        .toBe(expectedFilterLines)
      expect
        .soft(layout.searchWidth, `${width}px 搜索框宽度`)
        .toBeGreaterThanOrEqual(layout.filterWidth < 336 ? 240 : 168)
      const stateSharesSearchRow =
        (layout.filterWidth >= 336 && layout.filterWidth < 520) || layout.filterWidth >= 768
      expect
        .soft(layout.firstFilterSameRow, `${width}px 搜索与状态筛选同行`)
        .toBe(stateSharesSearchRow)
      if ([320, 390, 544, 552, 768, 1007, 1008, 1440].includes(width)) {
        expect.soft(layout.resetVisible, `${width}px 激活筛选时显示重置`).toBe(true)
      }
      expect.soft(layout.footerGap, `${width}px 分页间距`).toBeLessThanOrEqual(24)
    }
  })

  test('短横屏和窄屏批量选择后仍可操作其他行、清除选择和翻页', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    for (const [width, height] of [
      [320, 568],
      [667, 375],
      [812, 375],
    ]) {
      await page.setViewportSize({ width, height })
      await page.getByRole('checkbox', { name: '选择 Steve' }).check()
      await page.getByRole('checkbox', { name: '选择 Alex' }).check()
      await page.getByRole('button', { name: '更多操作', exact: true }).click()
      await page.getByRole('button', { name: '清空背包', exact: true }).click()
      await page.getByRole('button', { name: '取消', exact: true }).click()
      await page.getByRole('button', { name: '清除选择' }).click()
      await page.getByLabel('每页行数').selectOption('10')
      await expect(page.getByRole('checkbox', { name: '选择 Steve' })).not.toBeChecked()
    }
  })

  test('搜索筛选：名字过滤 + 计数联动 + 无匹配空态', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    const search = page.getByPlaceholder('搜索玩家名或 UUID…')
    await search.fill('charlie')
    await expect(page.getByText('1 / 5 名玩家')).toBeVisible()
    await expect(page.getByText('Steve').first()).toBeHidden()
    await search.fill('zzz-not-exist')
    await expect(page.getByText('没有匹配的玩家')).toBeVisible()
    // 重置按钮恢复
    await page.getByRole('button', { name: '重置' }).click()
    await expect(page.getByText('5 / 5 名玩家')).toBeVisible()
  })

  test('空态清空筛选同时复位搜索、状态、游戏模式与维度', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players?q=Alex&mode=online')
    await page.getByRole('combobox', { name: '游戏模式' }).click()
    await page.getByRole('option', { name: '创造' }).click()
    await page.getByRole('combobox', { name: '维度' }).click()
    await page.getByRole('option', { name: '下界' }).click()
    await page.getByRole('button', { name: '清空筛选' }).click()
    // Bob 离线、生存、主世界，四项中任一项未复位都不会出现在结果中。
    await expect(page.getByRole('button', { name: '查看 Bob 详情' })).toBeVisible()
  })

  test('点击行打开详情弹窗：概览操作组 + 玩家档案 + ‹ › 换人 + 关闭', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    await page.getByText('Steve').first().click()
    const dialog = page.getByRole('dialog', { name: /Steve 详情/ })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('玩家档案', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: '治疗', exact: true })).toBeVisible()
    await dialog.getByText('更多资料与封禁记录').click()
    await expect(dialog.getByRole('heading', { name: '封禁记录' })).toBeVisible()
    await dialog.getByRole('button', { name: '权限与处置' }).click()
    await expect(dialog.getByRole('button', { name: /取消 OP/ })).toBeVisible()
    // ‹ › 换人：按表格排序换到下一位，仍是同一个弹窗
    await page.getByRole('button', { name: '下一个玩家' }).click()
    await expect(page.getByRole('dialog', { name: /Alex 详情/ })).toBeVisible()
    // 关闭面板
    await page.getByRole('button', { name: '关闭详情面板' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('玩家档案', { exact: true })).toBeHidden()
    await maybeShot(page, 'detail-overview-dark.png')
  })

  for (const [name, action, receipt] of [
    ['Steve', '踢出', '已踢出 Steve'],
    ['Alex', '设为 OP', '已设置 Alex 为 OP'],
  ] as const) {
    test(`行内菜单：${action}前核对玩家，完成后不提供反向命令`, async ({ page }) => {
      await setupConnection(page)
      await page.goto('/players')
      await page.getByRole('button', { name: `${name} 操作菜单` }).click()
      await page.getByRole('menuitem', { name: action }).click()
      const confirm = page.getByRole('dialog', { name: `确认${action}` })
      await expect(confirm).toContainText(name)
      await confirm.getByRole('button', { name: action, exact: true }).click()
      await expect(page.getByText(receipt)).toBeVisible()
      await expect(page.getByRole('button', { name: '撤销' })).toHaveCount(0)
    })
  }

  /**
   * 目录按服务器 mcVersion（mock 为 1.21.4）过滤：26.x 物品不进货架，搜索也只给出版本原因。
   * 这条锁的是「面板知道版本就替用户判掉」，而不是把判断留到点击后的 toast。
   */
  test('给予目录按服务器版本过滤：1.21.4 下 26.x 物品不出现、搜索给出版本原因', async ({
    page,
  }) => {
    await setupConnection(page)
    await page.goto('/players')
    await page.getByText('Steve').first().click()
    await page.getByRole('tab', { name: '给予物品' }).click()
    await expect(page.getByTestId('item-cell-diamond')).toBeVisible()
    await expect(page.getByTestId('item-cell-sulfur')).toHaveCount(0)
    await expect(page.getByTestId('item-cell-golden_dandelion')).toHaveCount(0)
    // 结果行说明被版本挡掉的件数（不是静默少 20 件）
    await expect(page.getByText(/件（\d+ 件需更高版本）/)).toBeVisible()
    // 搜索 26.x 物品名：空态说明原因，而不是「没有找到匹配的物品」
    await page.getByPlaceholder(/搜索物品/).fill('硫磺')
    await expect(page.getByText('该版本没有匹配的物品')).toBeVisible()
    await expect(page.getByText(/需要比 MC 1\.21\.4 更新的版本/)).toBeVisible()
  })

  test('给予物品：选择物品 → 清单行 + 命令预览实时生成（NBT 1.21.4 直接映射）', async ({
    page,
  }) => {
    await setupConnection(page)
    await page.goto('/players')
    await page.getByText('Steve').first().click()
    await page.getByRole('tab', { name: '给予物品' }).click()
    // 搜索钻石剑 → 点目录格子
    await page.getByPlaceholder(/搜索物品/).fill('钻石剑')
    await page.getByTestId('item-cell-diamond_sword').click()
    // 清单出一行 + 命令预览（mock mcVersion 1.21.4）
    await expect(page.getByTestId('give-line-diamond_sword')).toBeVisible()
    await expect(page.getByTestId('give-command-preview')).toHaveText(
      /give Steve minecraft:diamond_sword 1/,
    )
    // 数量调整 +1 → 命令更新
    await page.getByRole('button', { name: '增加 钻石剑 数量' }).click()
    await expect(page.getByTestId('give-command-preview')).toHaveText(
      /give Steve minecraft:diamond_sword 2/,
    )
    // 行内附魔面板
    await page.getByRole('button', { name: '钻石剑 附魔设置' }).click()
    await expect(page.getByText('附魔 · 钻石剑')).toBeVisible()
    await expect(page.getByText('锋利')).toBeVisible()
    await maybeShot(page, 'give-dialog-dark.png')
  })

  test('给予工作台按容器实宽切档：实宽 760 双栏，759 收成抽屉', async ({ page }) => {
    await setupConnection(page)

    // 1440 视口 ⇒ 详情弹窗 960px ⇒ 双栏：目录栅格 6 列（每格 ≥88px）
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/players')
    await page.getByText('Steve').first().click()
    await page.getByRole('tab', { name: '给予物品' }).click()
    const grid = page.getByTestId('give-item-grid')
    await expect(grid).toBeVisible()
    const wide = await grid.evaluate((el) => ({
      cols: getComputedStyle(el).gridTemplateColumns.split(' ').length,
      cellW: Math.round(el.firstElementChild!.getBoundingClientRect().width),
      panelW: Math.round(el.closest('[role="dialog"]')!.getBoundingClientRect().width),
    }))
    expect(wide.panelW).toBe(960)
    expect(wide.cols).toBe(6)
    expect(wide.cellW).toBeGreaterThanOrEqual(88)
    // 双栏：清单与目录同屏
    await expect(page.getByTestId('give-ticket')).toBeVisible()
    await expect(page.getByRole('button', { name: '查看清单' })).toHaveCount(0)

    const workbench = page.getByRole('region', { name: '物品工作台' })
    for (const target of [761, 760, 759]) {
      await page.setViewportSize({ width: target + 32, height: 900 })
      const diff = target - (await workbench.evaluate((el) => el.clientWidth))
      if (diff) await page.setViewportSize({ width: target + 32 + diff, height: 900 })
      await expect.poll(() => workbench.evaluate((el) => el.clientWidth)).toBe(target)
      await expect(page.getByTestId('give-ticket')).toHaveCount(target >= 760 ? 1 : 0)
      await expect(page.getByRole('button', { name: '查看清单' })).toHaveCount(
        target >= 760 ? 0 : 1,
      )
    }
    // 抽屉未打开时清单行不在 DOM；打开后可见
    await page.getByTestId('item-cell-diamond_sword').click()
    await page.getByRole('button', { name: '查看清单' }).click()
    await expect(page.getByTestId('give-line-diamond_sword')).toBeVisible()
  })

  /**
   * Tab 条按**容器实宽**在「3 列网格（2 行）」与「单行 flex」之间切档，阈值 420px。
   * 弹窗宽随视口与滚动条变化，故不钉死某个视口，而是扫几档视口、按量到的容器宽
   * 两侧各取一头：<420 必两行、≥420 必单行。jsdom 不评估容器查询，只能在这里锁。
   */
  test('详情 Tab 条按弹窗实宽切档：<420 两行、≥420 单行', async ({ page }) => {
    await setupConnection(page)
    /** 行数 = 各 tab 顶边去重后的数量（折行时 3 列排成 2 行） */
    const measure = async () =>
      page.getByTestId('player-detail-shell').evaluate((el) => {
        const tabs = [...el.querySelectorAll('[role="tab"]')] as HTMLElement[]
        return {
          rows: new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().top))).size,
          // 容器查询以布局宽度为准，不含弹窗入场缩放。
          container: el.clientWidth,
        }
      })

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 440, height: 900 })
    await page.goto('/players')
    await page.getByText('Steve').first().click()
    await expect(page.getByRole('tablist')).toBeVisible()

    for (const target of [419, 420, 421]) {
      const width = target + 20
      await page.setViewportSize({ width, height: 900 })
      const diff = target - (await measure()).container
      if (diff) await page.setViewportSize({ width: width + Math.round(diff), height: 900 })
      await expect.poll(measure).toEqual({ container: target, rows: target < 420 ? 2 : 1 })
    }
  })

  test('批量操作：筛选不会缩小选中范围，执行前明确告知有多少人不在结果中', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await page.getByRole('checkbox', { name: '选择 Steve' }).check()
    await page.getByRole('checkbox', { name: '选择 Alex' }).check()
    await page.getByRole('textbox', { name: '搜索玩家' }).fill('Steve')
    await expect(page.getByText('已选择 2 名玩家')).toBeVisible()
    await expect(page.getByText('含 1 名筛选外玩家')).toBeVisible()
    await page.getByRole('button', { name: '清空背包', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '批量清空背包' })
    await expect(dialog).toContainText('含 1 名筛选外玩家')
    await expect(dialog.getByRole('group', { name: '将处理' })).toContainText('Steve')
    await expect(dialog.getByRole('group', { name: '将处理' })).toContainText('Alex')
  })

  test('全选五人后筛选：清单、完整预览与确认只发给三位在线玩家', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await expect(page.getByRole('checkbox', { name: '选择 TestBot' })).toBeVisible()
    await page.getByRole('checkbox', { name: '全选当前页' }).check()
    await page.getByRole('textbox', { name: '搜索玩家' }).fill('Steve')
    await page.getByRole('button', { name: '给予物品', exact: true }).click()
    await page.getByTestId('item-cell-diamond').click()
    const ticket = page.getByTestId('give-ticket')
    await expect(ticket).toContainText('已选 5 人 · 发给 3 人')
    await expect(ticket).toContainText('离线跳过 2 人')
    await expect(ticket.getByTestId('give-summary')).toHaveText(
      /每人\s*1\s*个.*共\s*3\s*个.*3\s*条/,
    )
    await ticket.getByRole('button', { name: '等 3 条' }).click()
    for (const name of ['Steve', 'Alex', 'TestBot']) {
      await expect(ticket).toContainText(`give ${name} minecraft:diamond 1`)
    }
    await expect(ticket).not.toContainText(/give (Bob|Charlie) /)
    await ticket.getByRole('button', { name: '给予 3 名玩家' }).click()
    const confirm = page.getByRole('dialog', { name: '确认批量给予' })
    await expect(confirm).toContainText(/3 名在线玩家/)
    await expect(confirm).toContainText(/3 条命令/)
    await confirm.getByRole('button', { name: '取消' }).click()
    await expect(ticket.getByTestId('give-line-diamond')).toBeVisible()
  })

  test('批量选择：批量传送走详情批量模式', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    await page.getByRole('checkbox', { name: '选择 Steve' }).check()
    await page.getByRole('checkbox', { name: '选择 Alex' }).check()
    await expect(page.getByText('已选择 2 名玩家')).toBeVisible()
    // 批量传送 → 详情批量模式（弹窗内隐藏概览等 Tab，仅传送/给予/操作）
    await page.getByRole('button', { name: '传送' }).click()
    const dialog = page.getByRole('dialog', { name: /批量操作 2 名玩家/ })
    await expect(dialog).toBeVisible()
    await expect(page.getByText('已选择 2 名玩家').first()).toBeVisible()
    await expect(page.getByRole('tab', { name: '概览' })).toHaveCount(0)
    await maybeShot(page, 'batch-bar-dark.png')
  })

  test('667×375 横屏首屏能完整看到坐标和治疗动作', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 667, height: 375 })
    await setupConnection(page)
    await page.goto('/players?player=Steve')
    const dialog = page.getByRole('dialog', { name: /Steve 详情/ })
    await expect(dialog.getByRole('group', { name: '当前位置' })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('button', { name: '治疗', exact: true })).toBeInViewport({
      ratio: 1,
    })
  })

  test('深链接：?player=Steve 直达详情弹窗', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players?player=Steve')
    await expect(page.getByRole('dialog', { name: /Steve 详情/ })).toBeVisible()
    await expect(page.getByText('玩家档案', { exact: true })).toBeVisible()
    // URL 含 player 参数
    expect(page.url()).toContain('player=Steve')
  })

  test('封禁记录弹窗：全量列表 + 解封确认', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/players')
    // 筛选栏入口打开弹窗
    await page.getByRole('button', { name: '封禁记录' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Charlie')).toBeVisible()
    await expect(dialog.getByText('Ghost')).toBeVisible()
    // 生效中记录解封（确认 → 成功 toast）
    await dialog.getByRole('button', { name: '解封' }).click()
    await expect(page.getByText('确定要解封 Charlie 吗？解封后对方可重新连接。')).toBeVisible()
    await page.getByRole('button', { name: '确认解封' }).click()
    await expect(page.getByText('已解封 Charlie')).toBeVisible({ timeout: 10_000 })
  })

  test('视觉截图：玩家页暗色/亮色/详情/给予', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 1440, height: 900 })
    await setupConnection(page)
    await page.goto('/players')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(1000) // 等玩家数据渲染
    const root = page.locator('html')
    const darkCanvas = await root.evaluate((el) =>
      getComputedStyle(el).getPropertyValue('--mcs-bg-default'),
    )
    expect(darkCanvas.trim()).not.toBe('')
    await maybeShot(page, 'players-full-dark.png')

    // 详情面板
    await page.getByText('Steve').first().click()
    await page.waitForTimeout(400)
    await maybeShot(page, 'detail-full-dark.png')

    // 给予 Tab
    await page.getByRole('tab', { name: '给予物品' }).click()
    await page.waitForTimeout(400)
    await maybeShot(page, 'give-full-dark.png')

    // 亮色主题（详情已改模态弹窗，背景 inert ⇒ 先关闭再切主题）
    await page.getByRole('button', { name: '关闭详情面板' }).click()
    await page.getByRole('button', { name: /切换到亮色主题/ }).click()
    await expect(root).toHaveClass(/light/)
    await expect
      .poll(() => root.evaluate((el) => getComputedStyle(el).getPropertyValue('--mcs-bg-default')))
      .not.toBe(darkCanvas)
    await maybeShot(page, 'players-full-light.png')
    await page.getByText('Steve').first().click()
    await page.waitForTimeout(300)
    await maybeShot(page, 'detail-full-light.png')
  })
})
