import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { setupConnection } from './connection'

/**
 * 连接引导 E2E
 * 验收：重定向守卫 / 部署方式三选一（Docker 仅一行说明）/ 手动部署命令展示 / 连接成功后三步清单 / 连接表单保存 → 进入面板
 *      / 页面级唯一 h1
 */

// 可选截图（调试用）：设 E2E_SHOT=1 时输出到 test-results/shots/，默认关闭
const SHOT_DIR = path.join(import.meta.dirname, 'test-results', 'shots')
function maybeShot(page: Page, name: string) {
  return process.env.E2E_SHOT ? page.screenshot({ path: path.join(SHOT_DIR, name) }) : undefined
}

/** 清空连接配置（unconfigured 场景）——严禁真实服务器信息 */
async function clearConnection(page: Page) {
  await page.addInitScript(() => {
    localStorage.removeItem('mcs-connection')
  })
}

/** 展开默认收起的部署方式区（引导页默认只给连接表单，三张部署卡要展开才在文档里） */
async function expandDeploy(page: Page) {
  const toggle = page.getByRole('button', { name: '还没有服务端？查看部署方式' })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
}

test.describe('onboarding', () => {
  test('无配置：/dashboard 重定向 /login（安全主线：登录页为首访入口）', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/login/)
    await page.getByRole('link', { name: '使用 API Key 直连' }).click()
    await expect(page).toHaveURL(/\/onboarding/)
    await expect(page.getByRole('heading', { level: 1, name: '使用 API Key 直连' })).toBeVisible()
  })

  test('已配置：/onboarding 重定向 /dashboard', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/onboarding')
    await expect(page).toHaveURL(/\/dashboard/)
  })

  test('页面唯一主标题指明连接方式，清单为子标题', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/onboarding')
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('使用 API Key 直连')
    await expect(page.getByRole('heading', { level: 2, name: '连接成功后的三步' })).toBeVisible()
  })

  test('引导页不提供 API Key 轮换入口（与设置页可见形成对仗）', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/onboarding')
    // 轮换会立即作废当前 Key，凭据管理只放在已连接的设置页。
    await expect(page.getByRole('textbox', { name: 'API Key' })).toBeVisible()
    await expect(page.getByRole('button', { name: '重新生成' })).toHaveCount(0)
  })

  test('部署方式切换（三选一）：Windows 步骤 / Linux 命令 + 要点', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/onboarding')
    // 部署方式区默认收起：入口在，三张卡与 Docker 说明都不在文档里
    await expect(page.getByRole('radiogroup', { name: '部署方式' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '还没有服务端？查看部署方式' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    await expandDeploy(page)
    // 三张卡片：已有服务端 / Linux 一键部署 / Windows 手动部署；Docker 只占一行说明
    await expect(page.getByRole('button', { name: 'Docker' })).toHaveCount(0)
    await expect(page.getByText(/Docker 不在支持范围内/)).toBeVisible()
    await page.getByRole('radio', { name: 'Windows 手动部署' }).click()
    const windows = page.getByRole('region', { name: 'Windows 手动部署命令' })
    await expect(windows).toContainText('npm ci --ignore-scripts')
    await expect(windows).toContainText('npm run build -w apps/schemas')
    await expect(windows).toContainText('npm run build -w apps/web')
    await expect(windows.getByRole('button', { name: '复制 Windows 部署命令' })).toBeVisible()
    await maybeShot(page, 'onboarding-windows-dark.png')
    // Linux 一键部署：命令与要点
    await page.getByRole('radio', { name: 'Linux 一键部署' }).click()
    await expect(page.getByText('Linux 一键部署命令')).toBeVisible()
    const linux = page.getByRole('region', { name: 'Linux 一键部署命令' })
    await expect(linux).toContainText('releases/latest')
    await expect(linux).toContainText('bash -n "$installer"')
    await expect(linux).toContainText('sudo VERSION="$tag" bash "$installer"')
    await expect(page.getByText(/脚本会自动安装/)).toBeVisible()
    await expect(page.getByText(/一次性 SETUP_TOKEN/)).toBeVisible()
    const docLink = page.getByRole('link', { name: '查看部署文档' })
    await expect(docLink).toHaveAttribute('href', 'https://gitee.com/wyyfzb/mc-commander')
    await expect(docLink).toHaveAttribute('target', '_blank')
    await maybeShot(page, 'onboarding-manual-dark.png')
  })

  test('部署方式是可键盘操作的单选组：方向键移动并即时选中', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/onboarding')
    await expandDeploy(page)
    // jsdom 模拟不出真实的 Tab 顺序与焦点，roving tabindex 必须在真实浏览器里验
    const group = page.getByRole('radiogroup', { name: '部署方式' })
    await expect(group.getByRole('radio')).toHaveCount(3)
    const already = group.getByRole('radio', { name: '已有服务端' })
    await expect(already).toBeChecked()
    // roving tabindex：组内恰好一个 Tab 停靠点，且落在选中项上
    await expect(group.locator('[role="radio"][tabindex="0"]')).toHaveCount(1)
    await expect(already).toHaveAttribute('tabindex', '0')

    await already.focus()
    await page.keyboard.press('ArrowRight')
    await expect(group.getByRole('radio', { name: 'Linux 一键部署' })).toBeChecked()
    await expect(page.getByText('Linux 一键部署命令')).toBeVisible()
    // 焦点随选中移动：不移动的话下一次方向键仍从原项出发，键盘用户会「原地打转」
    const linux = group.getByRole('radio', { name: 'Linux 一键部署' })
    await expect(linux).toBeFocused()
    // 停靠点随选中迁移：组内仍只有一个 tabindex=0，且在 Linux 上
    await expect(group.locator('[role="radio"][tabindex="0"]')).toHaveCount(1)
    await expect(linux).toHaveAttribute('tabindex', '0')

    await page.keyboard.press('Home')
    await expect(already).toBeChecked()
  })

  test('连接成功后的三步清单：恰好三条、无「邀请」、非分步向导', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/onboarding')
    const steps = page.getByRole('list', { name: '连接成功后的三步' })
    await expect(steps.getByRole('listitem')).toHaveCount(3)
    await expect(steps).toContainText('部署服务器')
    await expect(steps).toContainText('确认 RCON')
    await expect(steps).toContainText('加首位白名单')
    await expect(page.getByText(/邀请/)).toHaveCount(0)
    // 不做分步向导：默认路径（已有服务端）下连接表单与清单同屏，无步骤导航
    await expect(page.getByRole('button', { name: '连接并进入面板' })).toBeVisible()
    await expect(page.getByRole('button', { name: /下一步|上一步|跳过/ })).toHaveCount(0)
    await maybeShot(page, 'onboarding-post-connect-dark.png')
  })

  test('表单内容宽跨过 320px 时，连接操作由堆叠变为同行', async ({ page }) => {
    await clearConnection(page)
    await page.setViewportSize({ width: 393, height: 844 })
    await page.goto('/onboarding')
    const testButton = page.getByRole('button', { name: '测试连接', exact: true })
    const enter = page.getByRole('button', { name: '连接并进入面板' })
    await expect(enter).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    // 非覆盖式滚动条会吃掉视口宽度，切档依据是按钮组的实宽。
    const gutter = await page.evaluate(
      () => window.innerWidth - document.documentElement.clientWidth,
    )
    for (const width of [393, 394]) {
      await page.setViewportSize({ width: width + gutter, height: 844 })
      const groupWidth = await enter.evaluate(
        (el) => el.parentElement!.getBoundingClientRect().width,
      )
      const testBox = (await testButton.boundingBox())!
      const enterBox = (await enter.boundingBox())!
      if (width === 393) {
        expect(groupWidth).toBeLessThan(320)
        expect(enterBox.y).toBeGreaterThanOrEqual(testBox.y + testBox.height)
      } else {
        expect(groupWidth).toBeGreaterThanOrEqual(320)
        expect(enterBox.y).toBe(testBox.y)
      }
    }
  })

  test('短屏引导：顶部完整，连接和返回入口可达，展开部署说明不横向溢出', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await clearConnection(page)
    await page.goto('/onboarding')
    const heading = page.getByRole('heading', { level: 1 })
    await expect(heading).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await expect(page.getByRole('img', { name: 'MC Commander Logo' })).toBeInViewport({ ratio: 1 })
    await expect(heading).toBeInViewport({ ratio: 1 })
    await page.getByRole('button', { name: '连接并进入面板' }).click({ trial: true })
    await expandDeploy(page)
    await page.getByRole('radio', { name: 'Windows 手动部署' }).click()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    await page.getByRole('link', { name: /返回登录页/ }).click()
    await expect(page).toHaveURL(/\/login/)
  })

  test('直连测试不等于保存：浏览器拒绝写入时保留草稿，恢复后可重试进入面板', async ({ page }) => {
    await clearConnection(page)
    await page.goto('/onboarding')
    const origin = new URL(page.url()).origin
    const address = page.getByRole('textbox', { name: '面板地址' })
    const key = page.getByRole('textbox', { name: 'API Key' })
    const enter = page.getByRole('button', { name: '连接并进入面板' })
    await address.fill(origin)
    await key.fill('e2e-mock-key-0000000000')
    await page.getByRole('button', { name: '测试连接', exact: true }).click()
    await expect(page.getByText(/连接成功，尚未保存/)).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('mcs-connection'))).toBeNull()
    await page.evaluate(() => {
      const save = Storage.prototype.setItem
      Storage.prototype.setItem = function (name, value) {
        if (this === localStorage && name === 'mcs-connection') {
          Storage.prototype.setItem = save
          throw new DOMException('模拟存储空间不足', 'QuotaExceededError')
        }
        save.call(this, name, value)
      }
    })
    await enter.click()
    await expect(page.getByRole('alert')).toContainText(
      /面板地址未能保存到此浏览器.*连接并进入面板/,
    )
    await expect(page).toHaveURL(/\/onboarding/)
    await expect(page.getByText('面板地址已保存')).toHaveCount(0)
    await expect(address).toHaveValue(origin)
    await expect(key).toHaveValue('e2e-mock-key-0000000000')
    await enter.click()
    await expect(page.getByText('面板地址已保存')).toHaveCount(1)
    await expect(page).toHaveURL(/\/dashboard/)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('mcs-connection')!))).toEqual({
      baseUrl: origin,
    })
  })

  test('直连进入面板，刷新仅保留面板地址，重新直连需重填 Key', async ({ page }) => {
    await page.goto('/onboarding')
    await expect(page.getByText(/只保存面板地址.*刷新.*重填 API Key/)).toBeVisible()
    // 已有服务端（默认选中）→ 填表单
    // 地址取当前页 origin（= dev server，端口随 MOCK_PORT/DEV_PORT 泳道变化），经其 proxy
    // 转发到 mock：保存前强制测试连接会带 X-API-Key 头直连目标，直连 mock 端口会因
    // mock-server 无 CORS Allow-Headers 头触发 preflight 失败；真实部署服务端同源托管
    // （无跨域），开发/E2E 场景经 proxy 转发为既定模式
    const devOrigin = new URL(page.url()).origin
    await page.getByRole('textbox', { name: '面板地址' }).fill(devOrigin)
    await page.getByRole('textbox', { name: 'API Key' }).fill('e2e-mock-key-0000000000')
    await page.getByRole('button', { name: '连接并进入面板' }).click()
    await expect(page.getByText('面板地址已保存')).toBeVisible()
    // 跳转面板（桌面侧栏 + 移动抽屉双渲染，取任一）
    await expect(page).toHaveURL(/\/dashboard/)
    await expect(page.getByRole('link', { name: '仪表盘' }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: 'API Key 直连状态' })).toBeVisible()
    await page.reload()
    await expect(page).toHaveURL(/\/login/)
    await page.getByRole('link', { name: '使用 API Key 直连' }).click()
    await expect(page.getByRole('textbox', { name: '面板地址' })).toHaveValue(devOrigin)
    await expect(page.getByRole('textbox', { name: 'API Key' })).toHaveValue('')
  })
})
