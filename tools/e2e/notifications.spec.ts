import { test, expect, type Page } from '@playwright/test'

/**
 * 通知收件箱 E2E（数据源：同目录 mock-server.mjs 的虚构事实）
 * 验收：徽标只计未读提醒 / 默认异常视图 / 全部记录含普通事件 / 水位标读不删记录 / 跨浏览器收敛
 */

/** 注入连接配置（mock 假 key，mock server 不校验）——严禁真实服务器信息 */
async function setupConnection(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'mcs-connection',
      JSON.stringify({ baseUrl: '', apiKey: 'e2e-mock-key-0000000000' }),
    )
  })
  // mock 按分组隔离构造端点写入的事实：本 spec 只应看到自己的基线数据
  await page.setExtraHTTPHeaders({ 'x-mock-ws-group': 'notifications' })
}

test.describe('通知收件箱', () => {
  // mock 是进程级共享的：标读会改模块态，逐用例复位到「全部未读」再断言徽标
  test.beforeEach(async ({ page }) => {
    await page.request.post('/api/v1/mock/reset', { data: { only: 'notifications' } })
  })

  test('徽标报未读提醒数；异常与全部记录分别显示故障和普通事件', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')

    const bell = page.getByRole('button', { name: /^通知，2 条未读提醒$/ })
    await expect(bell).toBeVisible()

    await bell.click()
    const drawer = page.getByRole('dialog', { name: '通知' })
    await expect(drawer).toBeVisible()

    // 默认「异常」：事故与新告警跃迁在列，普通记录不在
    await expect(drawer.getByText('备份失败')).toBeVisible()
    await expect(drawer.getByText('TPS 过低: 12.4')).toBeVisible()
    await expect(drawer.getByText('Steve 加入了游戏')).toHaveCount(0)
    await expect(drawer.getByText('备份完成', { exact: true })).toHaveCount(0)

    await drawer.getByRole('button', { name: '全部记录' }).click()
    await expect(drawer.getByText('Steve 加入了游戏')).toBeVisible()
    await expect(drawer.getByText('备份完成', { exact: true })).toBeVisible()
  })

  test('手机从游戏动态直达同服玩家，游戏记录不混入故障', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setupConnection(page)
    await page.goto('/dashboard')
    await page.getByRole('button', { name: /^通知，2 条未读提醒/ }).click()
    const drawer = page.getByRole('dialog', { name: '通知' })
    await drawer.getByRole('button', { name: '游戏动态' }).click()
    const row = drawer.getByRole('button', { name: /Steve 加入了游戏.*查看玩家/ })
    await expect(row).toBeVisible()
    await expect(drawer.getByText('备份失败')).toHaveCount(0)
    await row.click()
    await expect(page.getByRole('dialog', { name: /Steve 详情/ })).toBeVisible()
  })

  test('标记当前筛选为已读清空徽标，记录本身保留', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')

    await page.getByRole('button', { name: /^通知，2 条未读提醒$/ }).click()
    const drawer = page.getByRole('dialog', { name: '通知' })
    await drawer.getByRole('button', { name: /标记筛选为已读/ }).click()

    // 弹层是模态的：顶栏在 aria-hidden 子树里，先关抽屉再断言徽标
    await drawer.getByRole('button', { name: '关闭通知' }).click()
    const bell = page.getByRole('button', { name: '通知', exact: true })
    await expect(bell).toBeVisible()
    // 关闭后焦点回到触发元素，键盘用户不会掉到 body
    await expect(bell).toBeFocused()

    // 记录只是标读、没有删除：重新打开仍在
    await bell.click()
    await expect(page.getByRole('dialog', { name: '通知' }).getByText('备份失败')).toBeVisible()
  })

  test('撤销批量标读：徽标回到未读提醒数', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')

    await page.getByRole('button', { name: /^通知，2 条未读提醒$/ }).click()
    const drawer = page.getByRole('dialog', { name: '通知' })
    await drawer.getByRole('button', { name: /标记筛选为已读/ }).click()
    await expect(drawer.getByText(/已将当前筛选中的 \d+ 条记录标为已读/)).toBeVisible()
    await drawer.getByRole('button', { name: '撤销' }).click()

    await drawer.getByRole('button', { name: '关闭通知' }).click()
    await expect(page.getByRole('button', { name: /^通知，2 条未读提醒$/ })).toBeVisible()
  })

  test('双浏览器已读收敛：一侧标读，另一侧徽标自行消失', async ({ page, context }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByRole('button', { name: /^通知，2 条未读提醒$/ })).toBeVisible()

    const second = await context.newPage()
    await setupConnection(second)
    await second.goto('/dashboard')
    await expect(second.getByRole('button', { name: /^通知，2 条未读提醒$/ })).toBeVisible()

    await page.getByRole('button', { name: /^通知，2 条未读提醒$/ }).click()
    await page
      .getByRole('dialog', { name: '通知' })
      .getByRole('button', { name: /标记筛选为已读/ })
      .click()

    // 标读也走失效帧：另一侧不需要刷新页面，徽标随重取收敛
    await expect(second.getByRole('button', { name: '通知', exact: true })).toBeVisible({
      timeout: 15_000,
    })
  })

  test('点带服务器的记录：关抽屉并跳到该服务器', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')

    await page.getByRole('button', { name: /^通知，2 条未读提醒$/ }).click()
    const drawer = page.getByRole('dialog', { name: '通知' })
    await drawer.getByRole('button', { name: /TPS 过低/ }).click()

    // ?focus= 由实例页消费后立即从 URL 清除，地址栏只是过路状态；断终点：抽屉关闭、目标卡片可见。
    await expect(page).toHaveURL(/\/instances$/)
    await expect(page.getByRole('dialog', { name: '通知' })).toHaveCount(0)
    await expect(page.getByRole('group', { name: 'E2E 演示服务器' })).toBeVisible()
  })
})
