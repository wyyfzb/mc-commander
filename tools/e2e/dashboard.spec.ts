import path from 'node:path'
import { test, expect, type Locator, type Page } from '@playwright/test'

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

  test('统计卡渲染：顶部三卡 + 右栏面板三分区 + 健康标签 + 实时数据', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 顶部三卡 + 右栏三分区标题
    for (const title of [
      '在线玩家',
      '资源使用',
      '服务器信息',
      'MC 时钟 · 世界控制',
      '最近备份',
      '公告发送',
    ]) {
      await expect(page.getByText(title).first()).toBeVisible()
    }
    // 健康标签与实时数据
    await expect(page.getByText('健康')).toBeVisible()
    await expect(page.getByText('20.0')).toBeVisible()
    // v2 大数/小数分层：外层 span 完整文本为「在线/上限」整体，断言合并串
    await expect(page.getByText('3/20', { exact: true })).toBeVisible()
    await expect(page.getByText('OP 1/3')).toBeVisible()
    await expect(page.getByText('2h 0m')).toBeVisible()
    await expect(page.getByText('2d 0h')).toBeVisible()
    await expect(page.getByText('第 42 天')).toBeVisible()
  })

  test('标题层级与关键数字档：数据卡标签 14px/w500/muted、区块卡标题 18px/w600/default、卡级大数 30px', async ({
    page,
  }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    const styleOf = (locator: Locator, prop: string) =>
      locator.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop)
    const fontSizeOf = (locator: Locator) => styleOf(locator, 'font-size')
    // 同屏两级标题可辨：数据卡（KPI）标签行留正文档，真区块标题占标题档
    await expect(page.getByRole('heading', { name: '资源使用' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '最近备份' })).toBeVisible()
    const label = page.getByRole('heading', { name: '资源使用' })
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
    expect(await fontSizeOf(page.getByText('2h 0m'))).toBe('30px')
    expect(await fontSizeOf(page.getByText('TPS', { exact: true }))).toBe('18px')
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

  test('MC 时钟·世界控制：天气/时间按钮点击即发命令', async ({ page }) => {
    await setupConnection(page)
    await page.goto('/dashboard')
    // 天气/时间是互斥单选组（role=radio + aria-checked），非按钮
    await expect(page.getByRole('radio', { name: '晴天' })).toHaveAttribute('aria-checked', 'true')
    // 成功反馈已静默（终端回显为反馈源），以命令请求实际发出为断言信号
    const rainReq = page.waitForRequest(
      (r) =>
        r.url().includes('/command') && String(r.postDataJSON()?.command).includes('weather rain'),
    )
    await page.getByRole('radio', { name: '雨天' }).click()
    await rainReq
    await expect(page.getByRole('radio', { name: '雨天' })).toHaveAttribute('aria-checked', 'true')
    const nightReq = page.waitForRequest(
      (r) =>
        r.url().includes('/command') &&
        String(r.postDataJSON()?.command).includes('time set night'),
    )
    await page.getByRole('radio', { name: '夜晚' }).click()
    await nightReq
    await expect(page.getByRole('radio', { name: '夜晚' })).toHaveAttribute('aria-checked', 'true')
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

    const preset = 'tp @a 0 100 0'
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
    // 满档需要终端卡容器 ≥750px（窄容器下整条不渲染，见另一条用例）：这里显式给宽视口
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/dashboard')

    const pointer = page.getByText(/崩过一次/)
    await expect(pointer).toBeVisible()

    // 承重的是下面三条 CSS 断言：这句指引折在**固定 h-10、不换行**的工具条里，靠 `truncate`
    // （overflow hidden + text-overflow ellipsis + white-space nowrap）把「相对时间 + 崩溃报告
    // 类型 [+ 词条标题]」压成一行；去掉它，文案一变长就会换行并溢出到右侧图标按钮上（实测
    // 375/480 下点「看诊断」落到「显示 JVM 警告」就是这个形态），而工具条高度固定 ⇒ 首屏高度
    // 那条断言抓不到这类溢出。（变异已验证：去掉 truncate ⇒ 本条转红。）
    await expect(pointer).toHaveCSS('white-space', 'nowrap')
    await expect(pointer).toHaveCSS('text-overflow', 'ellipsis')
    await expect(pointer).toHaveCSS('overflow-x', 'hidden')
    // ⚠️ 以下三条几何断言是**防御性预留**：当前夹具的指引仅 13 字（`4天前崩过一次（崩溃报告）`，
    // diagnosis 未命中词条 ⇒ 不含标题），1440 视口下本来就不换行 ⇒ 去掉 truncate 也不会让它们转红
    // （独立审查静态核算所得，未实跑 e2e）。它们挡的是「文案变长后越界」这一未来形态，不要把它们
    // 当作「不越界已锁」的证据。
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

  // 工具条固定 h-10 且不换行：空间不够时内联提示会溢出到右侧图标按钮**底下**——实测
  // 375/480 下点「看诊断」落到「显示 JVM 警告」，静默切开了过滤器。故窄容器下整条不渲染
  // （见 crash-report-card.tsx 的 @[750px]；插槽侧 server-terminal.tsx 不替它定档），
  // 这条锁住「要么不渲染、要么真的点得到」
  for (const width of [375, 480, 768]) {
    test(`崩溃指引条：${width}px 下要么不渲染，要么「看诊断」真的点得到`, async ({ page }) => {
      await setupConnection(page)
      await page.setViewportSize({ width, height: 812 })
      await page.goto('/dashboard')
      await expect(page.getByTestId('server-terminal')).toBeVisible()

      const link = page.getByRole('link', { name: '看诊断' })
      if (await link.isVisible()) {
        // Playwright 的 click 自带命中检测：被别的元素盖住会失败，正是要拦的形态
        await link.click()
        await expect(page).toHaveURL(/\/help$/)
      } else {
        await expect(link).toBeHidden()
      }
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

    await expect(page.getByText('MC 时钟 · 世界控制').first()).toBeVisible()
    await expect(page.getByText(/崩过一次/)).toHaveCount(0)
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
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(1000) // 等统计卡数据渲染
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
    // 指引条在工具条里，满档需要终端卡容器 ≥750px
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

    // 窄屏下崩溃指引条整条不渲染（见另一组用例），改从服务器卡的操作菜单进入
    await page.goto('/instances')
    await page
      .getByRole('button', { name: /操作菜单/ })
      .first()
      .click()
    await page.getByRole('menuitem', { name: '性能体检' }).click()

    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    const box = (await sheet.boundingBox())!
    // 占满视口宽（基座 w-3/4 会把 375 压到 281px）
    expect(box.width).toBeGreaterThan(375 * 0.9)
  })
})
