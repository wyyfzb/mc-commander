import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

/**
 * 任务页 E2E（数据源：同目录 mock-server.mjs，任务数据为结构占位虚构内容）
 * 验收：列表渲染 / 新建对话框（cron 描述+预置+可视化编辑器）/ 行内立即执行 / 删除确认 / 视觉截图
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

test.describe('任务页', () => {
  test('任务列表渲染：3 条任务 + 类型徽章 + cron + 时间行', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/tasks')
    // 任务名称
    for (const name of ['每日自动重启', '每日备份', '每半小时自动公告']) {
      await expect(
        page.getByRole('article', { name, exact: true }).getByText(name, { exact: true }),
      ).toBeVisible()
    }
    // 类型徽章。定时任务的备份类型标「自动备份」，与侧栏「备份」页（可恢复的存档点）分开：
    // 同一个词指两处，用户搜「备份」就分不清会落到哪
    await expect(page.getByText('重启', { exact: true })).toBeVisible()
    await expect(page.getByRole('main').getByText('自动备份', { exact: true })).toBeVisible()
    await expect(page.getByText('命令', { exact: true })).toBeVisible()
    // cron mono 与命令文本
    await expect(page.getByText('0 4 * * *')).toBeVisible()
    await expect(page.getByText('say 服务器每半小时自动公告')).toBeVisible()
    const restart = page.getByRole('article', { name: '每日自动重启' })
    await expect(restart.getByText('上次运行')).toContainText(/\d{2}-\d{2} \d{2}:\d{2}/)
    await expect(restart.getByText('下次运行')).toContainText(/\d{2}-\d{2} \d{2}:\d{2}/)
    await expect(restart.getByText('下次运行')).toContainText(/\d+小时(?:\d+分钟)?后/)
    await maybeShot(page, 'tasks-list-dark.png')
  })

  test('任务卡片按内容宽跨过 896px 后才横排，下一次时间完整可读', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/tasks')
    const row = page.getByRole('article', { name: '每日自动重启' })

    for (const [width, horizontal] of [
      [1137, false],
      [1138, true],
    ] as const) {
      await page.setViewportSize({ width, height: 844 })
      const geometry = await row.evaluate((article) => {
        const sections = [...article.children].slice(0, 3).map((node) => {
          const rect = node.getBoundingClientRect()
          return { left: rect.left, top: rect.top, width: rect.width }
        })
        const next = [...article.querySelectorAll('div')].find((node) =>
          node.textContent?.startsWith('下次运行'),
        )
        const date = next?.querySelector('.mcs-num')
        return {
          cardWidth: article.getBoundingClientRect().width,
          sections,
          nextDateClipped: date ? date.scrollWidth > date.clientWidth : true,
          nextText: next?.textContent,
        }
      })

      expect(geometry.cardWidth).toBeCloseTo(width - 242, 0)
      expect(geometry.cardWidth >= 896).toBe(horizontal)
      expect(geometry.sections).toHaveLength(3)
      expect(geometry.sections[1]!.left > geometry.sections[0]!.left).toBe(horizontal)
      expect(geometry.nextDateClipped).toBe(false)
      expect(geometry.nextText).toMatch(/下次运行\d{2}-\d{2} \d{2}:\d{2}\d+小时(?:\d+分钟)?后/)
    }
  })

  test('新建任务：预置 chip 回填 cron + 中文描述实时 + 创建成功', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/tasks')
    await page.getByRole('button', { name: '新建任务' }).click()
    // 对话框：名称输入 + 预置 chip「每天 4:00」→ cron 回填 + 描述出现
    await page.getByLabel('任务名称').fill('E2E 占位任务')
    await page.getByRole('button', { name: '每天 4:00' }).click()
    await expect(page.getByLabel('Cron 表达式')).toHaveValue('0 4 * * *')
    // 收窄到 dialog：任务列表行内也渲染 cronDescription（走查新增），全局 getByText 会 strict violation
    await expect(page.getByRole('dialog').getByText('04:00每天执行')).toBeVisible()
    // 创建 → 成功 toast
    await page.getByRole('button', { name: '创建' }).click()
    await expect(page.getByText('任务已创建')).toBeVisible()
    await maybeShot(page, 'tasks-create-dark.png')
  })

  test('可视化编辑器：四字段下拉 + 周字段 chip 联动回写表达式', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/tasks')
    await page.getByRole('button', { name: '新建任务' }).click()
    // 打开可视化编辑器
    await page.getByRole('button', { name: '可视化编辑' }).click()
    // 四字段 Select 可见（分/时/日/月）
    for (const label of ['分', '时', '日', '月']) {
      await expect(page.getByRole('combobox', { name: label })).toBeVisible()
    }
    // 周字段为 7 个星期 chip（日一二三四五六）
    for (const chip of ['周日', '周一', '周二', '周三', '周四', '周五', '周六']) {
      await expect(page.getByRole('button', { name: chip, exact: true })).toBeVisible()
    }
    // 选「每30分」→ cron 输入更新
    await page.getByRole('combobox', { name: '分' }).click()
    await page.getByRole('option', { name: '每30分' }).click()
    await expect(page.getByLabel('Cron 表达式')).toHaveValue('*/30 * * * *')
    // 收窄到 dialog：列表行内同文本（mock 任务 */30 * * * *）会致 strict violation
    await expect(page.getByRole('dialog').getByText('每30分钟每天执行')).toBeVisible()
    // 点选周一 chip → 表达式回写周字段，描述切换为每周一
    await page.getByRole('button', { name: '周一', exact: true }).click()
    await expect(page.getByLabel('Cron 表达式')).toHaveValue('*/30 * * * 1')
    await expect(page.getByRole('dialog').getByText('每30分钟每周一执行')).toBeVisible()
    await maybeShot(page, 'tasks-cron-editor-dark.png')
  })

  test('停用的公告仍可核对单次执行，短屏取消不发送', async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 375 })
    await setupConnection(page)
    let runs = 0
    page.on('request', (request) => {
      if (/\/tasks\/\d+\/run$/.test(request.url())) runs++
    })
    await page.goto('/tasks')
    const row = page.getByRole('article', { name: '每半小时自动公告' })
    await row.getByRole('button', { name: /立即执行/ }).click()
    const dialog = page.getByRole('dialog', { name: '确认执行任务' })
    await expect(dialog).toContainText('定时执行已关闭')
    await expect(dialog).toContainText('E2E 演示服务器')
    await expect(dialog.getByText('say 服务器每半小时自动公告')).toBeVisible()
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden()
    await expect(row.getByRole('switch')).not.toBeChecked()
    expect(runs).toBe(0)
  })

  test('行内操作：立即执行 + 按钮复位 + 删除确认', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/tasks')
    // 立即执行 → 确认对话框（命令预览仅命令类型任务显示）
    await page.getByRole('button', { name: '每日自动重启 立即执行' }).click()
    await expect(page.getByText('确认执行任务')).toBeVisible()
    const confirm = page.getByRole('dialog', { name: '确认执行任务' })
    await expect(confirm).toContainText('每日自动重启')
    await expect(confirm).toContainText('在线玩家将断开连接')
    await confirm.getByRole('button', { name: '立即执行' }).click()
    // mock 返回触发成功 → toast
    await expect(page.getByText(/已触发执行/)).toBeVisible()
    // 按钮复位：锁定 mutation 完成后按钮恢复可用（variables 残留会导致永久禁用）
    const runButton = page.getByRole('button', { name: '每日自动重启 立即执行' })
    await expect(runButton).toBeEnabled()
    // 删除确认 → 执行 → toast
    await page.getByRole('button', { name: '每日自动重启 删除' }).click()
    await expect(page.getByText('确定要删除任务 "每日自动重启" 吗？')).toBeVisible()
    await page.getByRole('button', { name: '删除' }).click()
    await expect(page.getByText('任务已删除')).toBeVisible()
  })
})
