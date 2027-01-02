import path from 'node:path'
import { test, expect, type Locator, type Page, type WebSocketRoute } from '@playwright/test'

/**
 * 仪表盘 E2E（数据源：同目录 mock-server.mjs）
 * 验收：统计卡渲染 / 启停确认交互 / 命令发送 / 通知抽屉 / 视觉截图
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
  // WS 连接分组：mock 的广播按分组投递，本 spec 声明自己的分组后，并行 spec 触发的
  // 构造端点广播打不进来——通知抽屉空态依赖「一条通知都没有」，而并行 spec 的
  // deploy/upgrade 终态广播会塞进一条未读通知（实测 dashboard 因此偶发变红）。
  // 注意：分组头只随页面请求走（含 WS 握手），page.request.* 不继承它
  await page.setExtraHTTPHeaders({ 'x-mock-ws-group': 'dashboard' })
}

// route 出现时可能还没完成首帧鉴权。在目标服订阅快照之后注入，保证消息顺序与游戏一致。
async function watchDashboardSubscription(page: Page) {
  let subscribed: WebSocketRoute | undefined
  await page.routeWebSocket('/ws', (route) => {
    const server = route.connectToServer()
    server.onMessage((raw) => {
      route.send(raw)
      const frame = JSON.parse(String(raw))
      if (frame.type === 'statusSnapshot' && frame.instanceId === 'e2e-demo') subscribed = route
    })
  })
  return async () => {
    await expect.poll(() => Boolean(subscribed)).toBe(true)
    if (!subscribed) throw new Error('仪表盘尚未订阅当前服务器')
    return subscribed
  }
}

/** 收件箱桩：抽屉/徽标的数据源是 REST，页面级用例用自己的事实集，不依赖 mock 全局态 */
async function mockInbox(page: Page, items: Array<Record<string, unknown>>) {
  await page.route('**/api/v1/notifications**', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    await route.fulfill({
      json: {
        status: 'ok',
        code: 0,
        message: 'Success',
        data: {
          items,
          unreadCount: items.filter((n) => n.remind && !n.readAt).length,
          unreadRecords: items.filter((n) => !n.readAt).length,
          hasMore: false,
        },
        timestamp: new Date().toISOString(),
      },
    })
  })
}

function inboxFact(overrides: Record<string, unknown>) {
  const ts = new Date().toISOString()
  return {
    id: 901,
    instanceId: null,
    category: 'ops',
    type: 'serverCrash',
    severity: 'critical',
    title: 'E2E 虚构通知',
    body: null,
    groupKey: 'e2e:ops',
    remind: true,
    anomaly: true,
    correlationId: null,
    actor: 'system',
    occurredAt: ts,
    createdAt: ts,
    readAt: null,
    ...overrides,
  }
}

test.describe('仪表盘', () => {
  test('手机概况：常看信息留在首屏，展开读明细，停服需要核对目标', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByRole('radio', { name: '概况' })).toBeChecked()
    const overview = page.getByRole('region', { name: '服务器概况' })
    await expect(overview.getByText('3/20')).toBeInViewport()
    await expect(overview.getByText('20.0', { exact: true })).toBeInViewport()
    await expect(overview.getByRole('button', { name: '查看 Alex 详情' })).toBeInViewport()
    await expect(page.getByTestId('server-terminal')).toBeHidden()
    await expect(page.getByRole('button', { name: '停止', exact: true })).toBeHidden()
    const details = overview.getByRole('button', { name: '运行详情' })
    await expect(overview.getByText('累计运行')).toBeHidden()
    await details.click()
    await expect(overview.getByText('累计运行')).toBeVisible()
    await expect(overview.getByText('Vanilla 1.21.4')).toBeVisible()
    await expect(overview.getByText(/OP 1\/3/)).toBeVisible()
    await details.click()
    const manage = page.getByRole('button', { name: '管理服务器' })
    await manage.click()
    await page.getByRole('menuitem', { name: '停止服务器' }).click()
    const dialog = page.getByRole('dialog', { name: '关闭服务器' })
    await expect(dialog).toContainText('E2E 演示服务器')
    await expect(dialog).toContainText('3 名玩家')
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(manage).toBeFocused()
  })

  test('手机终端：切换视图和宽度保留草稿，清屏与搜索只作用于可见终端', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setupConnection(page)
    await page.goto('/dashboard')
    const summary = page.getByRole('radio', { name: '概况' })
    const terminal = page.getByRole('radio', { name: '终端与命令' })
    await summary.press('ArrowRight')
    await expect(terminal).toBeChecked()
    const input = page.getByLabel('服务器命令输入')
    await expect(input).toBeInViewport()
    await input.fill('say Steve')
    const rows = page.getByTestId('xterm-container').locator('.xterm-rows')
    await expect(rows).toContainText('Server thread')
    await summary.click()
    await page.keyboard.press('Control+l')
    await terminal.click()
    await expect(rows).toContainText('Server thread')
    await expect(input).toHaveValue('say Steve')
    await page.getByRole('button', { name: '搜索终端内容' }).click()
    await expect(page.getByRole('textbox', { name: '搜索终端内容' })).toBeFocused()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '日志工具' }).click()
    await page.getByRole('menuitem', { name: '清空终端' }).click()
    await expect(page.getByText('等待服务器日志...')).toBeVisible()
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(page.getByRole('region', { name: '服务器概况' })).toBeVisible()
    await expect(input).toHaveValue('say Steve')
  })

  test('手机概况：卡顿与外网受阻分别到达性能快照与当前服的外网检测', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setupConnection(page)
    await page.setExtraHTTPHeaders({
      'x-mock-ws-group': 'dashboard',
      'x-mock-instance-performance': 'lag',
    })
    await page.goto('/dashboard')
    const overview = page.getByRole('region', { name: '服务器概况' })
    await expect(overview.getByText('严重卡顿')).toBeInViewport()
    await overview.getByRole('button', { name: '查卡顿' }).click()
    await expect(page.getByRole('heading', { name: '性能诊断' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: '检查外网连通' }).click()
    const target = page.getByRole('group', { name: 'E2E 演示服务器', exact: true })
    await expect(target).toBeFocused()
    await expect(target.getByRole('button', { name: '检测玩家能否连进来' })).toBeInViewport()
    await expect(target.getByText('安全组 / 防火墙', { exact: false })).toBeVisible()
  })

  test('手机横屏：终端输入和实际日志同时可见，快捷指令可展开', async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 375 })
    await setupConnection(page)
    await page.goto('/dashboard')
    await page.getByRole('radio', { name: '终端与命令' }).click()
    await expect(page.getByLabel('服务器命令输入')).toBeInViewport({ ratio: 0.99 })
    const rows = page.getByTestId('xterm-container').locator('.xterm-rows')
    await expect(rows).toContainText('fire_aspect')
    await expect(rows).toBeInViewport({ ratio: 0.9 })
    expect((await rows.boundingBox())!.height).toBeGreaterThanOrEqual(72)
    const presets = page.getByRole('button', { name: /^快捷指令 ·/ })
    await presets.click()
    await expect(page.getByRole('button', { name: '编辑快捷指令', exact: true })).toBeVisible()
  })

  test('只采到每刻耗时：手机和桌面均显示实测毫秒，不给出 TPS 健康结论', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 320, height: 568 })
    await page.setExtraHTTPHeaders({
      'x-mock-ws-group': 'dashboard',
      'x-mock-instance-performance': 'mspt-only',
    })
    await page.goto('/dashboard')
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 900 })
      await expect(page.getByRole('radiogroup', { name: '仪表盘视图' })).toHaveCount(
        width === 320 ? 1 : 0,
      )
      const summary = page.getByRole('region', { name: '服务器概况' })
      await expect(summary.getByText('每刻 0.4 ms')).toBeInViewport()
      await expect(summary.getByText('TPS 暂无读数')).toBeInViewport()
      await expect(summary.getByText('健康', { exact: true })).toHaveCount(0)
    }
  })

  test('手机停服：启动直达，读数不冒充在线', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await setupConnection(page)
    await page.setExtraHTTPHeaders({
      'x-mock-ws-group': 'dashboard',
      'x-mock-instance-running': 'false',
    })
    await page.goto('/dashboard')
    await expect(page.getByRole('button', { name: '启动', exact: true })).toBeEnabled()
    const overview = page.getByRole('region', { name: '服务器概况' })
    await expect(overview.getByText('TPS 暂无读数')).toBeInViewport()
    await expect(overview.getByText('服务器已停止，暂无玩家数据')).toBeInViewport()
    await expect(overview.getByText('0/20')).toHaveCount(0)
  })

  test('仪表盘内容区 768px 临界宽度两侧切换视图，桌面仍可同时读日志和三项指标', async ({
    page,
  }) => {
    await setupConnection(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/dashboard')
    const views = page.getByRole('radiogroup', { name: '仪表盘视图' })
    const overview = page.getByRole('region', { name: '服务器概况' })
    const width = () =>
      page.getByTestId('dashboard-page').evaluate((parent) => {
        const styles = getComputedStyle(parent)
        return parent.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight)
      })
    for (const target of [767, 768, 769, 767]) {
      await page.setViewportSize({ width: target + 240, height: 900 })
      const delta = target - (await width())
      if (delta) await page.setViewportSize({ width: target + 240 + delta, height: 900 })
      await expect.poll(width).toBe(target)
      await expect(views).toHaveCount(target < 768 ? 1 : 0)
      await expect(page.getByTestId('server-terminal')).toBeVisible({ visible: target >= 768 })
      if (target >= 768) {
        const tops = await overview
          .getByRole('heading')
          .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().y)))
        expect(tops).toHaveLength(3)
        expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(5)
      }
    }
  })

  for (const startupState of ['starting', 'unknown'] as const) {
    test(`排障自检按 ${startupState} 判定，不把 RCON 配置当成已连通`, async ({ page }) => {
      await setupConnection(page)
      await page.setExtraHTTPHeaders({
        'x-mock-ws-group': 'dashboard',
        'x-mock-instance-startup-state': startupState,
      })
      await page.route('**/api/v1/instances/e2e-demo', async (route) => {
        const response = await route.fetch()
        const body = await response.json()
        await route.fulfill({
          response,
          json: {
            ...body,
            data: {
              ...body.data,
              startupState,
              isRunning: true,
              mcVersion: '26.3',
              capabilities: { rcon: true, msmp: false, msmpPush: false },
            },
          },
        })
      })
      await page.goto('/help?instance=e2e-demo')
      const check = page.getByTestId('self-check')
      await expect(
        check.getByText(startupState === 'starting' ? '服务器启动中' : '服务器就绪状态未知'),
      ).toBeVisible()
      await expect(check.getByText('全部正常')).toHaveCount(0)
      if (startupState === 'starting') {
        await expect(check.getByText('等待服务器就绪')).toHaveCount(2)
      } else {
        await expect(check.getByText('已配置，连通性未验证')).toBeVisible()
        await expect(check.getByText('未确认推送可用')).toBeVisible()
      }
    })
  }

  test('服务器概况和右栏运维分区各自呈现就绪状态、读数与操作', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    for (const title of ['在线玩家', '整机资源', '运行状态', '最近备份', '公告发送']) {
      await expect(page.getByText(title).first()).toBeVisible()
    }
    await expect(page.getByRole('region', { name: 'MC 时钟' })).toBeVisible()
    const overview = page.getByRole('region', { name: '服务器概况' })
    await expect(page.getByRole('status', { name: '服务器就绪状态' })).toHaveText('已就绪')
    await expect(overview.getByRole('heading')).toHaveCount(3)
    await expect(overview.getByText('健康')).toBeVisible()
    await expect(page.getByText('20.0')).toBeVisible()
    // 在线人数和上限以不同字号呈现，断言完整读数。
    await expect(page.getByText('3/20', { exact: true })).toBeVisible()
    await expect(page.getByText('OP 1/3')).toBeVisible()
    await expect(page.getByText('2h 0m')).toBeVisible()
    await expect(page.getByText('2d 0h')).toBeVisible()
    await expect(page.getByText('第 42 天')).toBeVisible()
  })

  test('侧栏返回保留玩家筛选，仪表盘「查看全部玩家」明确清除筛选', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/players')
    const search = page.getByRole('textbox', { name: '搜索玩家' })
    const rows = page.getByRole('checkbox', { name: /^选择 / })
    const dashboard = page.getByRole('link', { name: '仪表盘' })
    await search.fill('charlie')
    await expect(rows).toHaveCount(1)
    await dashboard.click()
    await expect(page.getByRole('button', { name: '查看全部玩家' })).toBeVisible()
    await page.getByRole('link', { name: '玩家', exact: true }).click()
    await expect(search).toHaveValue('charlie')
    await dashboard.click()
    await page.getByRole('button', { name: '查看全部玩家' }).click()
    await expect(search).toHaveValue('')
    await expect(rows).toHaveCount(5)
  })

  test('数据卡标签、区块标题与关键数字层级可区分', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/dashboard')
    const styleOf = (locator: Locator, prop: string) =>
      locator.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop)
    const fontSizeOf = (locator: Locator) => styleOf(locator, 'font-size')
    // 同屏两级标题可辨：数据卡（KPI）标签行留正文档，真区块标题占标题档
    await expect(page.getByRole('heading', { name: '整机资源' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '最近备份' })).toBeVisible()
    const label = page.getByRole('heading', { name: '整机资源' })
    const heading = page.getByRole('heading', { name: '最近备份' })
    expect(await fontSizeOf(label)).toBe('14px')
    expect(await fontSizeOf(heading)).toBe('18px')
    // 配方不止字号：字重与文字色也算一档（body 文字色即 --mcs-text-default）
    const bodyColor = await styleOf(page.locator('body'), 'color')
    expect(await styleOf(heading, 'font-weight')).toBe('600')
    expect(await styleOf(heading, 'color')).toBe(bodyColor)
    // 数据卡标签必须弱于同卡数值：字重更轻、文字色走 muted 而非正文档
    expect(await styleOf(label, 'font-weight')).toBe('500')
    expect(await styleOf(label, 'color')).not.toBe(bodyColor)
    // 关键数字走数字档 display（30px），单位/后缀留在小档
    expect(await fontSizeOf(page.getByText('20.0'))).toBe('30px')
    expect(await fontSizeOf(page.getByText('3/20', { exact: true }))).toBe('30px')
    expect(await fontSizeOf(page.getByText('2h 0m'))).toBe('12px')
    expect(await fontSizeOf(page.getByText('TPS', { exact: true }))).toBe('18px')
  })

  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    test(`${width}px：字体迟到仍能阅读日志，终端留足首屏空间`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await setupConnection(page)
      const rows = page.getByTestId('xterm-container').locator('.xterm-rows')
      // xterm 在 open 时缓存字宽。固定字体晚于首次测量，才能复现慢加载时一行只用半屏的问题。
      await page.route(/JetBrainsMono-Regular[^/]*\.woff2/, async (route) => {
        await rows.waitFor({ state: 'attached' })
        await route.continue()
      })
      await page.goto('/dashboard')
      await expect(page.getByText('3/20', { exact: true })).toBeVisible()
      if (width === 390) await page.getByRole('radio', { name: '终端与命令' }).click()
      await expect(page.getByRole('link', { name: '看诊断' })).toBeVisible()
      await expect(page.getByLabel('服务器命令输入')).toBeEnabled()
      await expect(rows).toContainText('Server thread')
      await page.evaluate(() => document.fonts.ready)
      await expect(rows).toHaveCSS('font-family', /JetBrains Mono/)
      // 量 xterm 渲染行与裁剪面、视口的交集，不能只量带工具条的外盒。
      const visible = await rows.evaluate((el) => {
        const area = el.closest('[data-testid="xterm-container"]')!.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        const top = Math.max(0, box.top, area.top)
        return {
          top,
          height: Math.min(window.innerHeight, box.bottom, area.bottom) - top,
          columns: Math.max(...Array.from(el.children, (row) => row.textContent?.length ?? 0)),
        }
      })
      if (width === 1440) {
        expect(visible.height).toBeGreaterThanOrEqual(340)
      } else {
        expect(visible.top).toBeLessThanOrEqual(310)
        expect(visible.height).toBeGreaterThanOrEqual(340)
        // mock 的长英文日志足以铺满一行；fallback 字宽残留时实测只有 28 列。
        expect(visible.columns).toBeGreaterThanOrEqual(40)
      }
    })
  }

  test('390px：跨行告警全文可见，换行不能裁掉延迟数值', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await setupConnection(page)
    const warning =
      "[21:08:40] [Server thread/WARN]: Can't keep up! Is the server overloaded? Running 2240ms behind"
    await page.route('**/api/v1/instances/e2e-demo/logs?*', async (route) => {
      const response = await route.fetch()
      await route.fulfill({
        response,
        json: { ...(await response.json()), data: [{ text: warning, type: 'stdout' }] },
      })
    })
    await page.goto('/dashboard')
    await page.getByRole('radio', { name: '终端与命令' }).click()
    const rows = page.getByTestId('xterm-container').locator('.xterm-rows')
    await expect(rows).toContainText('2240ms')
    await page.evaluate(() => document.fonts.ready)
    const content = await rows.evaluate((el) => {
      const box = el.getBoundingClientRect()
      return [...el.children]
        .filter((row) => row.textContent?.trim())
        .map((row) => {
          const range = document.createRange()
          range.selectNodeContents(row)
          const text = range.getBoundingClientRect()
          return { text: row.textContent, overflow: Math.round(text.right - box.right) }
        })
    })
    expect(
      content
        .map((row) => row.text)
        .join('')
        .replace(/\s/g, ''),
    ).toBe(warning.replace(/\s/g, ''))
    for (const row of content) expect(row.overflow, JSON.stringify(content)).toBeLessThanOrEqual(1)
  })

  test('日志达到 2000 条后继续推送，终端和读屏同步更新，清屏后仅保留新日志', async ({ page }) => {
    await setupConnection(page)
    const subscription = await watchDashboardSubscription(page)
    // 一次预装满缓冲，避免每轮测试都通过浏览器协议逐条发送两千帧。
    await page.route('**/api/v1/instances/e2e-demo/logs?*', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      const data = Array.from({ length: 2000 }, (_, i) => ({
        text: `日志-${i + 1}`,
        type: 'stdout',
      }))
      await route.fulfill({ response, json: { ...body, data } })
    })
    await page.goto('/dashboard')
    const rows = page.getByTestId('xterm-container').locator('.xterm-rows')
    const mirror = page.getByTestId('sr-live-mirror')
    await expect(rows).toContainText('日志-2000')
    const socket = await subscription()
    const push = (text: string) => {
      socket.send(
        JSON.stringify({ type: 'log', instanceId: 'e2e-demo', data: { type: 'stdout', text } }),
      )
    }
    push('实时日志-2001')
    await expect(rows).toContainText('实时日志-2001')
    await expect(mirror).toContainText('实时日志-2001')
    await page.getByRole('button', { name: '清空终端' }).click()
    push('清屏后首条')
    await expect(rows).toContainText('清屏后首条')
    await expect(rows).not.toContainText('实时日志-2001')
    await expect(mirror).toHaveText('清屏后首条')
  })

  test('最近备份卡：渲染备份行与状态徽章，「全部」跳转备份页', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 精确匹配（非子串）：夹具名一旦重新内嵌日期，这里必须变红
    await expect(page.getByText('手动备份', { exact: true })).toBeVisible()
    await expect(page.getByText('失败的备份', { exact: true })).toBeVisible()
    const aside = page.getByTestId('dashboard-aside')
    await expect(aside.getByText('已就绪', { exact: true })).toBeVisible()
    await expect(aside.getByText('失败', { exact: true })).toBeVisible()
    // 入口落在侧栏一级的备份页（备份不再是设置子路由）
    await page.getByRole('button', { name: '查看全部备份' }).click()
    await expect(page).toHaveURL(/\/backups$/)
    await expect(page.getByRole('heading', { name: '备份', level: 2 })).toBeVisible()
  })

  test('MC 时钟：互斥选项组点击即发命令并联动场景', async ({ page }) => {
    await setupConnection(page)
    const commands: string[] = []
    const world = { weather: 'clear', worldTime: 6000 }
    await page.route('**/api/v1/instances/e2e-demo', async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      await route.fulfill({ response, json: { ...json, data: { ...json.data, ...world } } })
    })
    await page.route('**/api/v1/instances/e2e-demo/command', async (route) => {
      const { command, requireResponse } = route.request().postDataJSON()
      commands.push(command)
      expect(requireResponse).toBe(true)
      if (command === 'weather rain') world.weather = 'rain'
      if (command === 'weather thunder') world.weather = 'thunder'
      if (command === 'time set 12000') world.worldTime = 12000
      await route.continue()
    })
    await page.goto('/dashboard')
    // 天气/时间是互斥单选组（role=radio + aria-checked），始终可见
    await expect(page.getByRole('radiogroup', { name: '天气' })).toBeVisible()
    await expect(page.getByRole('radio', { name: '晴天' })).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByText('6000 tick', { exact: true })).toBeVisible()
    await expect(page.getByText('距日落 6000 tick')).toBeVisible()
    await page.getByRole('radio', { name: '正午' }).press('Enter')
    const rainReq = page.waitForRequest(
      (r) =>
        r.url().includes('/command') && String(r.postDataJSON()?.command).includes('weather rain'),
    )
    await page.getByRole('radio', { name: '雨天' }).click()
    await rainReq
    await expect(page.getByRole('radio', { name: '雨天' })).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('[data-world]')).toHaveAttribute('data-weather', 'rain')

    // 方向键只移动焦点；Enter 才执行，避免浏览选项时误发命令
    const noon = page.getByRole('radio', { name: '正午' })
    await noon.focus()
    await page.keyboard.press('ArrowRight')
    const sunset = page.getByRole('radio', { name: '日落' })
    await expect(sunset).toBeFocused()
    await expect(noon).toHaveAttribute('aria-checked', 'true')
    await expect(sunset).toHaveAttribute('aria-checked', 'false')
    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('radio', { name: '午夜' })).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(sunset).toBeFocused()
    const sunsetReq = page.waitForRequest(
      (r) =>
        r.url().includes('/command') &&
        String(r.postDataJSON()?.command).includes('time set 12000'),
    )
    await page.keyboard.press('Enter')
    await sunsetReq
    await expect(sunset).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('[data-world]')).toHaveAttribute('data-sky', 'evening')
    await expect(page.getByText('12000 tick')).toBeVisible()
    await expect(page.getByText('距午夜 6000 tick')).toBeVisible()
    await page.keyboard.press('Shift+Tab')
    await expect(page.getByRole('radio', { name: '雨天' })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('radio', { name: '雷暴' })).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.locator('[data-world]')).toHaveAttribute('data-weather', 'thunder')
    expect(commands).toEqual(['weather rain', 'time set 12000', 'weather thunder'])
  })

  test('MC 时钟：手机缺少时间时可独立调天气，回读不符可见并能排查当前服', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 375, height: 900 })
    let requests = 0
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    await page.route('**/api/v1/instances/e2e-demo', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({
        response,
        json: {
          ...body,
          data: {
            ...body.data,
            worldTime: null,
            weather: requests ? 'thunder' : 'clear',
          },
        },
      })
    })
    await page.route('**/api/v1/instances/e2e-demo/command', async (route) => {
      requests++
      await pending
      await route.continue()
    })
    await page.goto('/dashboard')
    const card = page.getByRole('region', { name: 'MC 时钟' })
    await expect(card.getByRole('radio', { name: '午夜' })).toBeDisabled()
    const rain = card.getByRole('radio', { name: '雨天' })
    await rain.click()
    try {
      await expect(card.getByText('正在切换天气…')).toBeVisible()
      await expect(rain).toBeDisabled()
      await page.keyboard.press('Enter')
      await expect(card.getByRole('radio', { name: '晴天' })).toBeChecked()
    } finally {
      finish()
    }
    await expect(card.getByRole('radio', { name: '雷暴' })).toBeChecked()
    await expect(card.getByText('未确认切换至雨天，请核对当前天气')).toBeVisible()
    expect(requests).toBe(1)
    await card.getByRole('link', { name: '检查 RCON' }).click()
    await expect(page).toHaveURL(/\/help\?instance=e2e-demo$/)
    await expect(page.getByTestId('self-check').getByText('命令通道（RCON）')).toBeVisible()
  })

  test('MC 时钟：天气和时间推送不被随后到达的在线名单快照回滚', async ({ page }) => {
    await setupConnection(page)
    const subscription = await watchDashboardSubscription(page)
    await page.goto('/dashboard')
    const card = page.getByRole('region', { name: 'MC 时钟' })
    await expect(card.getByText('6000 tick', { exact: true })).toBeVisible()
    const socket = await subscription()
    const push = (type: string, data: object) => {
      socket.send(JSON.stringify({ type, instanceId: 'e2e-demo', data }))
    }
    push('weatherUpdate', { weather: 'thunder' })
    push('performanceUpdate', {
      cpu: 12,
      memory: 2,
      tps: 20,
      mspt: 8,
      worldTime: 21000,
      worldDay: 43,
      sleepingPlayers: 0,
      sleepingPlayerNames: [],
      awakePlayerNames: ['Alex'],
    })
    await expect(card.getByText('21000 tick')).toBeVisible()
    await expect(card.getByRole('radio', { name: '雷暴' })).toBeChecked()
    push('statusSnapshot', {
      status: 'running',
      isRunning: true,
      startupState: 'ready',
      players: [{ name: 'Alex' }],
      tps: 20,
      msmpPush: true,
    })
    await expect(page.getByRole('region', { name: '服务器概况' }).getByText('1/20')).toBeVisible()
    await expect(card.getByText('第 43 天')).toBeVisible()
    await expect(card.getByRole('radio', { name: '午夜' })).toBeChecked()
    await expect(card.getByRole('radio', { name: '雷暴' })).toBeChecked()
  })

  test('公告发送：预设胶囊填充 → 发送 → 二次确认 → say → 清空', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 胶囊显示预设名（同名还有编辑/删除按钮，exact 避免子串匹配）
    await page.getByRole('button', { name: '重启预告', exact: true }).click()
    await expect(page.getByLabel('公告内容')).toHaveValue('服务器将在 5 分钟后重启，请及时停靠')
    const sayReq = page.waitForRequest(
      (r) =>
        r.url().includes('/command') &&
        String(r.postDataJSON()?.command).includes('say 服务器将在'),
    )
    await page.getByRole('button', { name: '发送公告' }).click()
    // 二次确认弹窗
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await sayReq
    await expect(page.getByLabel('公告内容')).toHaveValue('')
  })

  test('在线玩家卡「全部」跳转玩家页（列表钻入）', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    await page.getByRole('button', { name: '查看全部玩家' }).click()
    await expect(page).toHaveURL(/\/players/)
  })

  test('在线玩家卡整行可点直达玩家详情', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    await page.getByRole('button', { name: '查看 Steve 详情' }).click()
    await expect(page).toHaveURL(/\/players\?player=Steve/)
  })

  test('启停确认交互：停止需确认，确认后 toast', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    const stopBtn = page.getByRole('button', { name: '停止' })
    await expect(stopBtn).toBeEnabled()
    await stopBtn.click()
    await expect(page.getByRole('heading', { name: '关闭服务器' })).toBeVisible()
    // B8 停止确认动态文案：mock 有在线玩家 → 显示人数
    await expect(page.getByText(/名玩家当前在线/)).toBeVisible()
    await page.getByRole('button', { name: '停止', exact: true }).last().click()
    // 停止收敛共享 mutation：指令发送即 toast（服务端异步确认走 WS status 事件）
    await expect(page.getByText('停止指令已发送')).toBeVisible({ timeout: 10_000 })
  })

  test('命令输入：回车发送（成功静默，终端回显为反馈源）', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    const input = page.getByLabel('服务器命令输入')
    // 就绪门（冷启动竞态）：命令发送要求「服务器已选中 + 运行中」，两者未就绪时
    // use-send-command 的守卫会静默丢弃（无 toast 无请求），表现为「等不到 /command」超时。
    // 顶栏出现服务器名即 instanceId 已落定（单服务器降级分支要求 list[0].id === instanceId），
    // 输入框可用即 isRunning 为真
    await expect(input).toBeEnabled({ timeout: 10_000 })
    await expect(page.getByRole('banner').getByText('E2E 演示服务器').first()).toBeVisible()
    const cmdReq = page.waitForRequest(
      (r) =>
        r.url().includes('/command') && String(r.postDataJSON()?.command).includes('say hello'),
    )
    await input.fill('say hello')
    await input.press('Enter')
    await cmdReq
  })

  test('快捷指令：常态只有播放键，编辑态可行内改写', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByLabel('服务器命令输入')).toBeEnabled({ timeout: 15_000 })

    const preset = 'list'
    // 常态：chip 主体 + 播放键，没有编辑/删除
    await expect(page.getByRole('button', { name: preset, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: `发送 ${preset}` })).toBeVisible()
    await expect(page.getByRole('button', { name: `编辑 ${preset}` })).toHaveCount(0)

    // 编辑态：播放键换成编辑与删除
    await page.getByRole('button', { name: '编辑快捷指令' }).click()
    await expect(page.getByRole('button', { name: `编辑 ${preset}` })).toBeVisible()
    await expect(page.getByRole('button', { name: `发送 ${preset}` })).toHaveCount(0)

    // 行内改写：输入框原位展开，填新命令
    await page.getByRole('button', { name: `编辑 ${preset}` }).click()
    const editor = page.getByLabel(`编辑快捷指令 ${preset}`)
    await expect(editor).toBeVisible()
    await editor.fill('tp @a 0 64 0')
    await expect(editor).toHaveValue('tp @a 0 64 0')
  })

  test('命令补全：/ 开头出现下拉', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    const input = page.getByLabel('服务器命令输入')
    // 就绪门：输入框在服务器运行态就绪前是 disabled，冷启动下直接 fill 会
    // 一直等到用例超时（实测 30s 仍 disabled），先等可用再操作
    await expect(input).toBeEnabled({ timeout: 15_000 })
    await input.fill('/ga')
    await expect(page.getByRole('option', { name: /gamemode/ })).toBeVisible()
  })

  test('通知抽屉：铃铛打开空态', async ({ page }) => {
    await setupConnection(page)
    await mockInbox(page, [])
    await page.goto('/dashboard')
    await page.getByRole('button', { name: /通知/ }).click()
    await expect(page.getByRole('heading', { name: '通知' })).toBeVisible()
    await expect(page.getByRole('button', { name: /标记筛选为已读/ })).toBeDisabled()
  })

  test('通知抽屉：带服务器的条目把服务器色相点放在独立左列，不与 info 文字同排', async ({
    page,
  }) => {
    await setupConnection(page)
    // 服务端事实自带 instanceId；色相槽位由服务器 id 派生，数据全虚构
    await mockInbox(page, [
      inboxFact({ id: 902, instanceId: 'e2e-demo', title: 'E2E 虚构通知：服务器意外退出' }),
    ])
    await page.goto('/dashboard')
    await page.getByRole('button', { name: /通知/ }).click()
    await expect(page.getByRole('heading', { name: '通知' })).toBeVisible()
    // 等字体就位再量几何：字体回退会让字形盒宽窄变化，几何断言会抖（0.x px 级）
    await page.evaluate(() => document.fonts.ready)
    const entry = page.getByRole('button', { name: /E2E 虚构通知/ })
    await expect(entry).toBeVisible()
    const dot = entry.locator('[data-instance-hue]')
    // 字面量槽位：e2e-demo → slot 2（与顶栏/服务器卡同源）
    await expect(dot).toHaveClass(/bg-mcs-identity-2/)
    // 色点必须在独立左列，不在「查看服务器」那一行内（那行整体是 info 语义色）
    await expect(entry.getByText('查看服务器').locator('[data-instance-hue]')).toHaveCount(0)
    // 几何证据：① 色点在气泡内、贴左缘；② 色点整体位于 info 行**上方**（不同排）。
    // 左缘上界只是**粗检**：实测色点偏移在本机 13px、并行负载下 20px（字体度量漂移），
    // 而真实回归形态量到的是 13–29px——别指望这个上界兜回归，承载语义的是下面
    // 「info 行内不得有色点」（count 断言）与「色点底线在 info 行顶线之上」（y 带）两条。
    // 上界贴着实测值（曾写 <20）只会把亚像素抖动判成失败
    const LEFT_COLUMN_MAX_OFFSET_PX = 32
    const dotBox = (await dot.boundingBox())!
    const entryBox = (await entry.boundingBox())!
    const hintBox = (await entry.getByText('查看服务器').boundingBox())!
    expect(dotBox.x).toBeGreaterThanOrEqual(entryBox.x)
    expect(dotBox.x - entryBox.x).toBeLessThan(LEFT_COLUMN_MAX_OFFSET_PX)
    expect(dotBox.y + dotBox.height).toBeLessThanOrEqual(hintBox.y)
    await page.waitForTimeout(300) // 入场动画落定后再截（半透明中间态不是产品样式）
    await maybeShot(page, 'notification-drawer-instance-dark.png')
    // 亮色下同一槽位（审查点：slot5/slot2 在亮色里最贴近语义色）
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: /切换到亮色主题/ }).click()
    await page.getByRole('button', { name: /通知/ }).click()
    await expect(entry.locator('[data-instance-hue]')).toHaveClass(/bg-mcs-identity-2/)
    await page.waitForTimeout(300)
    await maybeShot(page, 'notification-drawer-instance-light.png')
  })

  // 崩溃诊断已收进帮助页，仪表盘只留一句指引：这里锁「崩过就有指引 + 指得对」，
  // 并顺带验证点进去落在帮助页的排障标签上（帮助页自身暂无 spec，这条是它唯一的 e2e 覆盖）
  test('崩溃指引条：崩过时给一句指引，点「看诊断」落在帮助页排障', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/dashboard')

    const pointer = page.getByText(/前 · 崩溃报告/)
    await expect(pointer).toBeVisible()

    // 动态词条标题可能很长，单行截断不能遮住相邻入口。
    await expect(pointer).toHaveCSS('white-space', 'nowrap')
    await expect(pointer).toHaveCSS('text-overflow', 'ellipsis')
    await expect(pointer).toHaveCSS('overflow-x', 'hidden')
    const toolbarBox = (await page.getByTestId('terminal-toolbar').boundingBox())!
    const pointerBox = (await pointer.boundingBox())!
    const linkBox = (await page.getByRole('link', { name: '看诊断' }).boundingBox())!
    // 不越出工具条上下边（溢出会盖住终端首行）
    expect(pointerBox.y).toBeGreaterThanOrEqual(toolbarBox.y)
    expect(pointerBox.y + pointerBox.height).toBeLessThanOrEqual(toolbarBox.y + toolbarBox.height)
    // 不压到「看诊断」上（截断正是为了让两者共存）
    expect(pointerBox.x + pointerBox.width).toBeLessThanOrEqual(linkBox.x)

    await page.getByRole('link', { name: '看诊断' }).click()

    await expect(page).toHaveURL(/\/help$/)
    await expect(page.getByRole('heading', { name: '帮助中心' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '自检' })).toBeVisible()
  })

  for (const width of [375, 480, 768]) {
    test(`崩溃指引条：${width}px 下「看诊断」可点且不误触日志工具`, async ({ page }) => {
      await setupConnection(page)
      await page.setViewportSize({ width, height: 812 })
      await page.goto('/dashboard')
      await page.getByRole('radio', { name: '终端与命令' }).click()
      await page.getByRole('link', { name: '看诊断' }).click()
      await expect(page).toHaveURL(/\/help$/)
    })
  }

  test('崩溃指引条：没有产物时整条不出现', async ({ page }) => {
    await setupConnection(page)
    await page.route('**/api/v1/instances/*/crash-report*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          code: 0,
          message: 'ok',
          timestamp: new Date().toISOString(),
          data: null,
        }),
      }),
    )
    await page.goto('/dashboard')

    await expect(page.getByRole('region', { name: 'MC 时钟' })).toBeVisible()
    await expect(page.getByText(/前 · 崩溃报告/)).toHaveCount(0)
  })

  test('顶栏状态点：WS 连接后显示已连接', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // mock server 提供 /ws 端点（握手鉴权 + 订阅快照）→ 状态点应为已连接
    await expect(page.getByText('已连接').first()).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('E2E 演示服务器').first()).toBeVisible()
  })

  test('系统资源查询失败：横幅可见，重试后恢复（真实终端子树下的失败渲染路径）', async ({
    page,
  }) => {
    await setupConnection(page)
    // 拦截优先于代理：让 /system-stats 先 500，再放行真实 mock 后端
    let failing = true
    await page.route('**/api/v1/system-stats', (route) => {
      if (!failing) return route.continue()
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'error',
          code: 50000,
          message: 'Internal error',
          data: null,
          timestamp: new Date().toISOString(),
        }),
      })
    })
    await page.goto('/dashboard')

    // 出口可见且点名失败来源（失败若静默，资源卡只会停在「暂无数据」）
    await expect(page.getByText('系统资源获取失败')).toBeVisible()
    await expect(page.getByText('服务器状态获取失败')).toHaveCount(0)

    failing = false
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.getByText(/获取失败/)).toHaveCount(0)
    // 正向断言：资源行真的回填了数据（只看横幅消失，别的渲染分支调整也能蒙对）
    await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
  })

  test('视觉截图：仪表盘暗色/命令面板/通知抽屉/亮色', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await setupConnection(page)
    await page.goto('/dashboard')
    await expect(page.getByRole('status', { name: '服务器就绪状态' })).toHaveText('已就绪')
    await expect(page.getByLabel('服务器命令输入')).toBeEnabled()
    await maybeShot(page, 'dashboard-dark.png')

    await page.keyboard.press('Control+k')
    await expect(page.getByPlaceholder('输入页面名称或命令…')).toBeVisible()
    await maybeShot(page, 'command-palette-dark.png')
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /通知/ }).click()
    await expect(page.getByRole('heading', { name: '通知' })).toBeVisible()
    // 抽屉有入场动画：不等它落定就截图，会拍到半透明中间态（看起来像没有实底）
    await page.waitForTimeout(300)
    await maybeShot(page, 'notification-drawer-dark.png')
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /切换到亮色主题/ }).click()
    await expect(page.locator('html')).toHaveClass(/light/)
    await page.waitForTimeout(500)
    await maybeShot(page, 'dashboard-light.png')
  })
  test('性能诊断 Sheet：从崩溃指引条的「查卡顿」打开，出一句结论', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/dashboard')

    await page.getByRole('button', { name: '查卡顿' }).click()

    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    // 标题与「这是一次取样」的说明都在首屏
    await expect(sheet.getByRole('heading', { name: '性能诊断' })).toBeVisible()

    await sheet.getByRole('button', { name: /取一次快照/ }).click()

    // 结论是一句人话，而不是让用户自己读数据表
    await expect(sheet.getByRole('heading', { name: /没发现瓶颈/ })).toBeVisible()
    // 取样口径必须诚实标注：不能让人以为是持续监控
    await expect(sheet.getByTestId('perf-window')).toContainText('不会自动更新')
    // 佐证区与原始产物都在
    await expect(sheet.getByTestId('perf-verdict')).toBeVisible()
    await expect(sheet.getByRole('button', { name: /下载产物/ })).toBeVisible()
  })

  test('性能诊断 Sheet：Esc 关闭后重开仍可再取一次', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/dashboard')

    await page.getByRole('button', { name: '查卡顿' }).click()
    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toBeHidden()

    // 入口仍可用（关闭只清 store，不留残态）
    await page.getByRole('button', { name: '查卡顿' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByRole('button', { name: /取一次快照/ })).toBeEnabled()
  })

  // Sheet 覆盖基座的 sm:max-w-sm（384px）：三列表格与结论正文在这个宽度下会挤成
  // 每列几个字符。锁住窄视口下它仍占满可用宽（w-full）
  test('性能诊断 Sheet：375px 视口下占满宽度而不是被压到 384px 上限', async ({ page }) => {
    await setupConnection(page)
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('/dashboard')
    await page.getByRole('radio', { name: '终端与命令' }).click()
    await page.getByRole('button', { name: '查卡顿' }).click()

    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    const box = (await sheet.boundingBox())!
    // 占满视口宽（基座 w-3/4 会把 375 压到 281px）
    expect(box.width).toBeGreaterThan(375 * 0.9)
  })
})
