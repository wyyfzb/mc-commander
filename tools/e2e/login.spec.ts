import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

/**
 * 登录 E2E（安全主线；数据源：同目录 mock-server.mjs，凭据为结构占位虚构内容）
 * 验收：无凭据访问 → 重定向登录页 / 登录模式输错密码报错 / 正确密码登录进入面板 /
 *       会话持久化（刷新不掉线）/ 设密向导（?fresh=1）/ 顶栏用户菜单登出
 */

// 可选截图（调试用）：设 E2E_SHOT=1 时输出到 test-results/shots/，默认关闭
const SHOT_DIR = path.join(import.meta.dirname, 'test-results', 'shots')
function maybeShot(page: Page, name: string) {
  return process.env.E2E_SHOT ? page.screenshot({ path: path.join(SHOT_DIR, name) }) : undefined
}

/** 清空所有凭据（未登录场景；幂等一次性：sessionStorage 标记防 vite dep 优化 full-reload 后重复清空登录态） */
async function clearCredentials(page: Page) {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('__mcsCredsCleared')) return
    sessionStorage.setItem('__mcsCredsCleared', '1')
    localStorage.removeItem('mcs-connection')
    localStorage.removeItem('mcs-session')
  })
}

/** 模拟未设密后端（首访设密向导；page.route 拦截优先于代理，不依赖页面 URL 参数透传） */
async function mockFreshBackend(page: Page) {
  await page.route('**/api/v1/auth/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'ok',
        code: 0,
        message: 'Success',
        data: { hasPassword: false },
        timestamp: new Date().toISOString(),
      }),
    }),
  )
}

test.describe('登录页', () => {
  test('无凭据访问仪表盘 → 重定向登录页（登录模式，mock 默认已设密）', async ({ page }) => {
    await clearCredentials(page)
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/login/)
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
    await maybeShot(page, 'login-mode.png')
  })

  test('密码错误 → 服务端 40102 友好文案，停留在登录页', async ({ page }) => {
    await clearCredentials(page)
    await page.goto('/login')
    const passwordInput = page.getByLabel('管理员密码')
    await expect(passwordInput).toBeVisible()
    await passwordInput.fill('totally-wrong')
    await page.getByRole('button', { name: /登录/ }).click()
    await expect(page.getByRole('alert')).toContainText('密码错误')
    await expect(page).toHaveURL(/\/login/)
  })

  test('正确密码登录 → 进入仪表盘 + 会话持久化（刷新不掉线）', async ({ page }) => {
    await clearCredentials(page)
    await page.goto('/login')
    await page.getByLabel('管理员密码').fill('e2e-correct-pass')
    await page.getByRole('button', { name: /登录/ }).click()
    await expect(page).toHaveURL(/\/dashboard/)
    // 顶栏用户菜单显示管理员身份
    await expect(page.getByRole('button', { name: '管理员菜单' })).toBeVisible()
    await maybeShot(page, 'login-success.png')

    // 刷新：会话从 localStorage 恢复，不再回登录页
    await page.reload()
    await expect(page).toHaveURL(/\/dashboard/)
    await expect(page.getByRole('button', { name: '管理员菜单' })).toBeVisible()
  })

  for (const [endpoint, label] of [
    ['login', '登录'],
    ['setup', '设密'],
  ] as const) {
    test(`${label}接口：非法请求体返回 40000`, async ({ request }) => {
      const invalidBodies: [string, unknown][] = [
        ['空请求体', undefined],
        ['无效 JSON', Buffer.from('{')],
        ['JSON null', Buffer.from('null')],
        ['缺少 password', {}],
        ['password 非字符串', { password: 123 }],
      ]
      if (endpoint === 'login') {
        invalidBodies.push(['totpCode 非字符串', { password: 'e2e-correct-pass', totpCode: 123 }])
      }

      for (const [name, data] of invalidBodies) {
        await test.step(name, async () => {
          const res = await request.post(`/api/v1/auth/${endpoint}`, {
            headers: { 'Content-Type': 'application/json' },
            data,
          })
          expect.soft(res.status()).toBe(400)
          expect.soft(await res.json()).toMatchObject({ status: 'error', code: 40000 })
        })
      }
    })
  }

  test('首访设密向导：输入两次密码 → 登录成功', async ({ page }) => {
    await clearCredentials(page)
    await mockFreshBackend(page)
    await page.goto('/login')
    await expect(page.getByRole('heading', { name: '设置管理员密码' })).toBeVisible()
    await maybeShot(page, 'login-setup.png')
    await page.getByLabel('管理员密码', { exact: true }).fill('e2e-correct-pass')
    // 输入非空后强度条渲染
    await expect(page.getByText(/密码强度/)).toBeVisible()
    await page.getByLabel('确认密码').fill('e2e-correct-pass')
    await page.getByRole('button', { name: /设置密码并登录/ }).click()
    await expect(page).toHaveURL(/\/dashboard/)
  })

  test('入口分栏边界：岛体与任务错开，登录操作保持在首屏', async ({ page }) => {
    await clearCredentials(page)
    await page.setViewportSize({ width: 928, height: 800 })
    await page.goto('/login')
    const panel = page.getByRole('region', { name: '管理员登录' })
    const submit = page.getByRole('button', { name: '登录', exact: true })
    const scene = page.locator('main svg.access-scene')
    await expect(panel).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    for (const width of [928, 927]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(scene).toBeInViewport({ ratio: 1 })
      await expect(submit).toBeInViewport({ ratio: 1 })
      const island = (await scene.boundingBox())!
      const task = (await panel.boundingBox())!
      if (width === 928) expect(island.x + island.width).toBeLessThan(task.x)
      else expect(island.y + island.height).toBeLessThan(task.y)
    }
  })

  test('手机长地址完整换行，复制按实际结果反馈', async ({ page }) => {
    const address = 'https://north-realm.example.test/Management/LongPanelNameWithoutSpaces'
    await page.setViewportSize({ width: 320, height: 568 })
    await page.addInitScript((baseUrl) => {
      localStorage.setItem('mcs-connection', JSON.stringify({ baseUrl }))
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (value: string) => sessionStorage.setItem('copied', value) },
      })
    }, address)
    await page.route('https://north-realm.example.test/**', (route) =>
      route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: {
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { hasPassword: true },
          timestamp: new Date().toISOString(),
        },
      }),
    )
    await page.goto('/login')
    const target = page.getByText(address, { exact: true })
    await expect(target).toBeInViewport({ ratio: 1 })
    await page.evaluate(() => document.fonts.ready)
    expect(await target.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    const copy = page.getByRole('button', { name: '复制面板地址' })
    await copy.click()
    await expect(page.getByText('已复制', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe(address)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined })
      document.execCommand = () => false
    })
    await copy.click()
    await expect(page.getByText('复制失败，请手动选择面板地址复制')).toBeVisible()
    await expect(page.getByText('已复制', { exact: true })).toBeHidden()
  })

  test('首次设密需要部署令牌时优先聚焦，切换主题不清空表单', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await clearCredentials(page)
    await page.route('**/api/v1/auth/status', (route) =>
      route.fulfill({
        json: {
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { hasPassword: false, setupTokenRequired: true },
          timestamp: new Date().toISOString(),
        },
      }),
    )
    await page.goto('/login')
    const token = page.getByLabel(/SETUP_TOKEN/)
    await expect(token).toBeFocused()
    await token.fill('demo-setup')
    await page.getByRole('button', { name: '显示部署令牌' }).click()
    await expect(token).toHaveAttribute('type', 'text')
    await page.getByRole('button', { name: '隐藏部署令牌' }).click()
    await page.getByRole('button', { name: '切换到亮色主题' }).click()
    await expect(page.getByRole('button', { name: '切换到暗色主题' })).toBeVisible()
    await expect(token).toHaveValue('demo-setup')
    await page.getByRole('button', { name: '设置密码并登录' }).click({ trial: true })
  })

  test('断连时标明失败目标，收起另址草稿后仍重试告警中的面板', async ({ page }) => {
    await clearCredentials(page)
    await page.setViewportSize({ width: 320, height: 568 })
    const status = '**/api/v1/auth/status'
    await page.route(status, (route) => route.abort())
    await page.goto('/login')
    const origin = new URL(page.url()).origin
    const error = page.getByRole('alert')
    await expect(error).toContainText(origin)
    const toggle = page.getByRole('button', { name: '尝试连接其他面板地址' })
    await toggle.click()
    await page.getByLabel(/面板服务端地址/).fill('https://new-panel.example.test')
    await toggle.click()
    await expect(error).toContainText(origin)
    const retry = page.waitForRequest(status)
    await page.getByRole('button', { name: '重新探测' }).click()
    expect((await retry).url()).toBe(`${origin}/api/v1/auth/status`)
  })

  test('断连后回车连接另址：省略协议时按 HTTPS 探测，保留面板路径的大小写', async ({ page }) => {
    await clearCredentials(page)
    const status = '**/api/v1/auth/status'
    let offline = true
    await page.route(status, (route) =>
      offline
        ? route.abort()
        : route.fulfill({
            headers: { 'access-control-allow-origin': '*' },
            json: {
              status: 'ok',
              code: 0,
              message: 'Success',
              data: { hasPassword: true },
              timestamp: new Date().toISOString(),
            },
          }),
    )
    await page.goto('/login')
    await page.getByRole('button', { name: '尝试连接其他面板地址' }).click()
    const address = page.getByLabel(/面板服务端地址/)
    await address.fill('new-panel.example.test/MyRealm/')
    offline = false
    const next = page.waitForRequest(status)
    await address.press('Enter')
    const target = 'https://new-panel.example.test/MyRealm'
    expect((await next).url()).toBe(`${target}/api/v1/auth/status`)
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
    await expect(page.getByText(target, { exact: true })).toBeVisible()
  })

  test('横屏仍显示登录目标，帮助可用键盘开关', async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 375 })
    await clearCredentials(page)
    await page.goto('/login')
    await expect(page.getByRole('heading', { level: 1, name: '管理员登录' })).toBeVisible()
    await expect(page.getByText(new URL(page.url()).origin, { exact: true })).toBeVisible()
    const help = page.getByRole('button', { name: '忘记密码？' })
    await help.press('Enter')
    await expect(page.getByRole('dialog', { name: '忘记密码？' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(help).toBeFocused()
    await page.getByRole('button', { name: '登录', exact: true }).click({ trial: true })
  })

  test('顶栏用户菜单：登出 → 回登录页（凭据清除）', async ({ page }) => {
    await clearCredentials(page)
    await page.goto('/login')
    await page.getByLabel('管理员密码').fill('e2e-correct-pass')
    await page.getByRole('button', { name: /登录/ }).click()
    await expect(page).toHaveURL(/\/dashboard/)

    await page.getByRole('button', { name: '管理员菜单' }).click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await expect(page).toHaveURL(/\/login/)
  })

  test('顶栏登出：本机残留 API Key 时也能真正退出（会话 + Key 一并清除）', async ({ page }) => {
    await clearCredentials(page)
    await page.goto('/login')
    await page.getByLabel('管理员密码').fill('e2e-correct-pass')
    await page.getByRole('button', { name: /登录/ }).click()
    await expect(page).toHaveURL(/\/dashboard/)

    // 造「会话 + 残留 API Key」的双凭据浏览器（只清会话时凭据仍在 → /login 被守卫弹回、人留在面板里）
    await page.evaluate(() => {
      const raw = localStorage.getItem('mcs-connection')
      const cfg = raw ? (JSON.parse(raw) as { baseUrl?: string }) : {}
      localStorage.setItem(
        'mcs-connection',
        JSON.stringify({ baseUrl: cfg.baseUrl ?? '', apiKey: 'e2e-mock-key-0000000000' }),
      )
    })
    await page.reload()
    await expect(page).toHaveURL(/\/dashboard/)

    await page.getByRole('button', { name: '管理员菜单' }).click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    // 凭据全清 → requireUnconfigured 放行，真正落在登录页而不是被弹回仪表盘
    await expect(page).toHaveURL(/\/login/)
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('mcs-connection'))).not.toContain(
      'e2e-mock-key',
    )
  })

  test('账号与安全面板：会话列表 + 本机徽章 + 提交改密', async ({ page }) => {
    await clearCredentials(page)
    await page.goto('/login')
    await page.getByLabel('管理员密码').fill('e2e-correct-pass')
    await page.getByRole('button', { name: /登录/ }).click()
    await expect(page).toHaveURL(/\/dashboard/)

    await page.goto('/settings/account')
    await expect(page.getByRole('heading', { name: '登录与密码', level: 2 })).toBeVisible()
    // 会话徽章 + 会话列表（mock UA 无浏览器指纹 → describeUserAgent 显示「未知浏览器」+ 本机徽章）
    await expect(page.getByText('管理员会话').first()).toBeVisible()
    await expect(page.getByText('未知浏览器')).toBeVisible()
    // exact 是必要的：同页「传输加密」区块还有一句「本机未启用加密访问」，
    // 模糊匹配会同时命中它（strict mode violation）
    await expect(page.getByText('本机', { exact: true })).toBeVisible()
    await expect(page.getByLabel('当前密码')).toBeVisible()
    await maybeShot(page, 'account-panel.png')

    const newPassword = 'new-pass-5678'
    await page.getByLabel('当前密码').fill('e2e-correct-pass')
    await page.getByLabel('新密码（8–128 位）', { exact: true }).fill(newPassword)
    await page.getByLabel('确认新密码').fill(newPassword)
    await page.getByRole('button', { name: '更新密码' }).click()
    await expect(page.getByText('密码已更新，已下线其他 1 个会话')).toBeVisible()
  })

  test('改密接口：非法请求体返回 40000', async ({ request }) => {
    const oldPassword = 'e2e-correct-pass'
    const newPassword = 'new-pass-5678'
    const invalidBodies = [
      ['空请求体', undefined],
      ['无效 JSON', Buffer.from('{')],
      ['缺少 oldPassword', { newPassword }],
      ['缺少 newPassword', { oldPassword }],
      ['oldPassword 非字符串', { oldPassword: 123, newPassword }],
      ['newPassword 非字符串', { oldPassword, newPassword: 123 }],
    ] as const

    for (const [label, data] of invalidBodies) {
      await test.step(label, async () => {
        const res = await request.put('/api/v1/auth/password', {
          headers: { 'Content-Type': 'application/json', 'X-API-Key': 'e2e-mock-key' },
          data,
        })
        expect.soft(res.status()).toBe(400)
        expect.soft(await res.json()).toMatchObject({ status: 'error', code: 40000 })
      })
    }
  })
})
