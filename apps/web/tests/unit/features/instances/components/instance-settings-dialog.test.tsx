/**
 * InstanceSettingsDialog 测试
 * - 预填：结构化字段（maxMemory/jvmArgs/javaPath）与旧 startCommand 解析（含 aikars 开关判定）
 * - 交互：滑块 0.5G 步进联动预览 / Aikar 开关生成与移除 / 高级参数展开
 * - 保存：PUT /instances/:id 载荷校验（maxMemory/minMemory/jvmArgs/javaPath 白名单）
 *   + 成功 toast + 关闭 + 服务器详情失效重拉；失败 toast 且不关闭
 * - 两处设置开关行共用同一容器配方：逐类等集 + 行外无额外包裹锁定外观
 * mock 数据为结构占位虚构（虚构服务器名/版本），严禁真实服务器信息
 */
import { describe, expect, it, vi, beforeEach, afterEach, afterAll, beforeAll } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { Toaster, toast as sonnerToast } from 'sonner'
import { apiGet } from '@/api/client'
import { queryKeys } from '@/api/queries'
import { handlers, mockInstanceStatus } from '@tests/support/handlers'
import { useConnectionStore } from '@/stores/connection'
import { useRestartPendingStore } from '@/stores/restart-pending'
import {
  InstanceSettingsDialog,
  generateAikarFlags,
} from '@/features/instances/components/instance-settings-dialog'
import type { InstanceStatus, InstanceSummary } from '@/api/types'

// ── 虚构占位数据 ────────────────────────────────────────────────

const alpha: InstanceSummary = {
  id: 'alpha',
  name: '虚构甲服',
  isRunning: true,
  startupState: 'unknown',
  playerCount: 3,
}

function detailWith(overrides: Partial<InstanceStatus> = {}): InstanceStatus {
  return {
    ...mockInstanceStatus,
    id: 'alpha',
    name: '虚构甲服',
    startCommand: null,
    jvmArgs: null,
    javaPath: 'java',
    maxMemory: '2G',
    minMemory: '1G',
    totalMemory: 16,
    ...overrides,
  }
}

// ── MSW：PUT 捕获 + 详情请求计数（失效断言）──────────────────────

let putBodies: Record<string, unknown>[]
let putShouldFail: boolean
let detailFetches: number

const putCapture = http.put('*/api/v1/instances/:id', async ({ request }) => {
  const body = (await request.json()) as Record<string, unknown>
  if (putShouldFail) {
    return HttpResponse.json(
      {
        status: 'error',
        code: 40000,
        message: '不支持的启动参数',
        details: null,
        timestamp: new Date().toISOString(),
      },
      { status: 400 },
    )
  }
  putBodies.push(body)
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data: { ...mockInstanceStatus, ...body },
    timestamp: new Date().toISOString(),
  })
})

const detailCounter = http.get('*/api/v1/instances/:id', () => {
  detailFetches += 1
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data: mockInstanceStatus,
    timestamp: new Date().toISOString(),
  })
})

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
// 运行时 use() 覆盖同名端点（优先级高于 setupServer 列表；afterEach 恢复基座）
beforeEach(() => {
  server.use(putCapture, detailCounter)
})
afterEach(() => {
  server.resetHandlers()
})

// radix Slider/Select 依赖 Pointer Capture API（jsdom 未实现，缺失会崩溃）
if (typeof Element.prototype.hasPointerCapture !== 'function') {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
}

/** 详情查询探针：让 queryKeys.instance 处于活跃订阅状态，使保存后失效可被观测（重拉计数） */
function DetailProbe() {
  const config = useConnectionStore()
  const { data } = useQuery({
    queryKey: queryKeys.instance('alpha'),
    queryFn: () => apiGet<InstanceStatus>('/api/v1/instances/alpha', config),
  })
  return <span data-testid="detail-probe">{data ? 'loaded' : 'loading'}</span>
}

function renderDialog(detail?: InstanceStatus, othersMemory?: string[]) {
  // 显式传 undefined = 详情未就绪场景；省略参数 = 默认详情（默认参数机制会把
  // 显式 undefined 替换成默认值，需用 arguments.length 区分）
  const d = arguments.length === 0 ? detailWith() : detail
  const qc = new QueryClient()
  const onOpenChange = vi.fn()
  render(
    <QueryClientProvider client={qc}>
      <InstanceSettingsDialog
        instance={alpha}
        detail={d}
        othersMemory={othersMemory}
        onOpenChange={onOpenChange}
      />
      <DetailProbe />
      <Toaster />
    </QueryClientProvider>,
  )
  return { onOpenChange }
}

beforeEach(() => {
  putBodies = []
  putShouldFail = false
  detailFetches = 0
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  // 「待重启」集合按服务器 id 记且跨用例残留，会污染「未改动就不置位」的判定
  useRestartPendingStore.setState({ pending: {} })
  // sonner toast 存于模块级 store，跨测试残留会导致同文案 toast 重复匹配
  sonnerToast.dismiss()
})

describe('InstanceSettingsDialog', () => {
  it('结构化字段预填：内存 2G / 滑块上限扣系统保留 / Aikar 默认关 / 高级参数默认折叠', () => {
    renderDialog()

    expect(screen.getByRole('heading', { name: '服务器设置' })).toBeInTheDocument()
    expect(screen.getByText('虚构甲服')).toBeInTheDocument()
    expect(screen.getByText('2.0 GB')).toBeInTheDocument()
    // 分母是「这台最多能给多少」：16 GB 机器扣掉 2 GB 系统保留，不是整机 16
    expect(screen.getByText('/ 最多 14.0 GB')).toBeInTheDocument()
    expect(screen.getByRole('slider', { name: '内存分配' })).toHaveAttribute('aria-valuenow', '2')
    // 默认不开 JVM 调优：官方口径是现代 JVM 先不加 flag 试运行
    expect(screen.getByRole('switch', { name: "JVM 优化 (Aikar's Flags)" })).not.toBeChecked()
    /* 触发条件必须是用户看得见的东西：GC 停顿只能靠 -Xlog 才输出，而面板启动参数里
       没有它（实测 latest.log 中 GC 停顿行数为 0）⇒ 拿「日志里的 GC 停顿」当判据
       等于指路到一个空文件。换成 TPS 与「玩家说卡」这两个真实可观测的信号 */
    const desc = screen.getByText(/玩家说卡、面板上 TPS 长期偏低时再打开/)
    expect(desc).toBeInTheDocument()
    expect(desc.textContent).not.toContain('GC 停顿')

    // 高级参数默认折叠：启动命令与 Java 路径都不可见（常驻会把弹窗变成调优手册）
    expect(screen.queryByText('实际启动命令')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Java 路径（可选）')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /高级参数/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
  })

  it('高级参数展开：启动命令 + Java 路径 + JVM 参数多行 + 参数说明', async () => {
    renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: /高级参数/ }))

    // 启动命令 = java + -Xms1G -Xmx2G + -jar server.jar nogui（Aikar 默认关 ⇒ 无生成行）
    const preview = screen.getByText(/java -Xms1G -Xmx2G/)
    expect(preview).toHaveTextContent('-jar server.jar nogui')
    expect(preview).not.toHaveTextContent('-XX:+UseG1GC')

    const javaPath = screen.getByLabelText('Java 路径（可选）')
    expect(javaPath).toHaveValue('java')
    const jvmArgs = screen.getByLabelText('JVM 参数（每行一个）') as HTMLTextAreaElement
    expect(jvmArgs.value).toBe('')
    // 参数说明：系统参数行（自定义参数为空 ⇒ 无「自定义 JVM 参数」行）
    expect(screen.getByText('-Xmx2G')).toBeInTheDocument()
    expect(screen.getByText('初始堆内存（自动设为最大值的一半）')).toBeInTheDocument()
    expect(screen.queryByText('自定义 JVM 参数')).not.toBeInTheDocument()
  })

  it('其他服务器已占内存时滑块上限随之收缩（不再按整机内存给）', () => {
    renderDialog(detailWith({ totalMemory: 16 }), ['4G', '2G'])

    // 16 − 2（系统保留）− 6（其他服务器）= 8
    expect(screen.getByText('/ 最多 8.0 GB')).toBeInTheDocument()
    expect(screen.getByRole('slider', { name: '内存分配' })).toHaveAttribute('aria-valuemax', '8')
    // 只说「为什么拖不上去」，不复述整机与系统保留（上面的「/ 最多 8.0 GB」已是结论）
    expect(
      screen.getByText('这台最多只能分到 8.0 GB：其他 2 个服务器已分配 6 GB'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/系统保留 2 GB/)).not.toBeInTheDocument()
  })

  it('其他服务器已占满整机时给出超卖警示（而不是让用户继续拖大）', () => {
    renderDialog(detailWith({ totalMemory: 16 }), ['8G', '8G'])

    expect(screen.getByText('/ 已无余量可分')).toBeInTheDocument()
    expect(
      screen.getByText(
        '这台机器已经没有余量可分了。再把内存调大会和已有服务器抢内存，轻则卡顿、重则被系统杀掉——建议先把不用的服务器卸载，或把它的内存调小。',
      ),
    ).toBeInTheDocument()
  })

  it('旧 startCommand 解析（无 aikars 标记）：内存 -Xmx3G + 附加参数保留、Aikar 开关关闭', async () => {
    renderDialog(detailWith({ startCommand: 'java -Xmx3G -XX:+UseG1GC -jar server.jar nogui' }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))

    expect(screen.getByText('3.0 GB')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: "JVM 优化 (Aikar's Flags)" })).not.toBeChecked()
    // 开关关闭：解析出的附加参数原样保留，且不生成 Aikar 标志
    // 初始堆 = 3/2 = 1.5G → 1536M
    const preview = screen.getByText(/java -Xms1536M -Xmx3G/)
    expect(preview).toHaveTextContent('-XX:+UseG1GC')
    expect(preview).not.toHaveTextContent('-XX:SurvivorRatio=32')
  })

  it('旧 startCommand 解析（含 aikars）：开关开启并生成完整 Aikar 标志', async () => {
    renderDialog(
      detailWith({
        startCommand:
          'java -Xms1G -Xmx4G -Dusing.aikars.flags=https://mcflags.emc.gs -jar server.jar nogui',
      }),
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))

    expect(screen.getByText('4.0 GB')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: "JVM 优化 (Aikar's Flags)" })).toBeChecked()
    const preview = screen.getByText(/java -Xms2G -Xmx4G/)
    expect(preview).toHaveTextContent('-XX:MaxGCPauseMillis=200')
    expect(preview).toHaveTextContent('-Daikars.new.flags=true')
  })

  /* 逐值锁两个分支：这 5 个值决定新生代占比与回收时机，改错不会让任何界面变红，
     只会让开了「优化」的服务器 GC 更频繁——症状出现在用户那边，不在这里 */
  it('Aikar 取值：≤12G 用原文基准档，>12G 切到三值齐变的大堆档', () => {
    expect(generateAikarFlags(8)).toEqual(
      expect.arrayContaining([
        '-XX:G1NewSizePercent=30',
        '-XX:G1MaxNewSizePercent=40',
        '-XX:G1HeapRegionSize=8M',
        '-XX:G1ReservePercent=20',
        '-XX:InitiatingHeapOccupancyPercent=15',
      ]),
    )
    expect(generateAikarFlags(16)).toEqual(
      expect.arrayContaining([
        '-XX:G1NewSizePercent=40',
        '-XX:G1MaxNewSizePercent=50',
        '-XX:G1HeapRegionSize=16M',
        '-XX:G1ReservePercent=15',
        '-XX:InitiatingHeapOccupancyPercent=20',
      ]),
    )
    // 12 是分界点本身：走基准档（原文「12GB or less 不要调整」）
    expect(generateAikarFlags(12)).toContain('-XX:G1NewSizePercent=30')
  })

  it('结构化 jvmArgs 预填：maxMemory 数值(MB) 解析 + 自定义行保留（Aikar 关）', async () => {
    renderDialog(detailWith({ maxMemory: 4096, jvmArgs: ['-Dcustom=1'] }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))

    expect(screen.getByText('4.0 GB')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: "JVM 优化 (Aikar's Flags)" })).not.toBeChecked()
    const preview = screen.getByText(/java -Xms2G -Xmx4G/)
    expect(preview).toHaveTextContent('-Dcustom=1')
    expect(preview).not.toHaveTextContent('-XX:SurvivorRatio=32')
  })

  it('滑块 0.5G 步进：数值与命令预览实时联动（非整数 G → M 后缀）', async () => {
    renderDialog()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))

    const slider = screen.getByRole('slider', { name: '内存分配' })
    slider.focus()
    await user.keyboard('{ArrowRight}')

    expect(screen.getByText('2.5 GB')).toBeInTheDocument()
    // 2.5G → 2560M；初始堆 = 1.25G → 1280M
    expect(screen.getByText(/java -Xms1280M -Xmx2560M/)).toBeInTheDocument()
  })

  it('Aikar 开关默认关闭；开启后生成行进入启动命令，再关闭即移除', async () => {
    renderDialog()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))

    const toggle = screen.getByRole('switch', { name: "JVM 优化 (Aikar's Flags)" })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    expect(screen.getByText(/java -Xms1G -Xmx2G/)).toHaveTextContent('-XX:SurvivorRatio=32')

    await user.click(toggle)
    const preview = screen.getByText(/java -Xms1G -Xmx2G/)
    expect(preview).not.toHaveTextContent('-XX:SurvivorRatio=32')
    expect(preview).not.toHaveTextContent('-Daikars.new.flags=true')
  })

  it('两处设置行同形：容器逐类等集 + 行外无额外包裹', () => {
    renderDialog()

    /** 行容器配方；groupClass = 行所属分组容器，用来判「行外无额外包裹」 */
    const cases = [
      { title: "JVM 优化 (Aikar's Flags)", groupClass: 'flex flex-col gap-4' },
      { title: '意外停止后自动重启', groupClass: 'flex flex-col gap-4' },
    ]
    const recipe =
      'flex items-center gap-3 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-default px-3 py-2'
    const classTokens = (el: Element) => el.className.split(/\s+/).filter(Boolean).sort()

    for (const { title, groupClass } of cases) {
      const titleEl = screen.getByText(title)
      // 行容器 = 标题 <p> 的祖父节点（p → 文本块 → 行）
      const row = titleEl.closest('div.rounded-mcs-sm')
      expect(row).not.toBeNull()
      // 逐类「等集」而非「包含」：多压一个类（如再写一个圆角档）同样转红
      expect(classTokens(row!)).toEqual(recipe.split(' ').sort())
      // 分组容器同样是等集：行外多包一层（带不带类）都会在这里转红
      expect(classTokens(row!.parentElement!)).toEqual(groupClass.split(' ').sort())
      // 三列结构：图标 svg / 文本块 / 控件本体。任何一层多余包裹都会改变行高与图标对齐
      expect(row!.children[0]?.tagName.toLowerCase()).toBe('svg')
      expect(row!.children[1]).toBe(titleEl.parentElement)
      expect(row!.children[2]).toBe(screen.getByRole('switch', { name: title }))
    }
  })

  it('保存成功：PUT 载荷（maxMemory/minMemory/jvmArgs，javaPath 默认不携带）+ toast + 关闭 + 详情失效重拉', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    // 内存 2G → 4G（4 次 0.5G 步进）
    const slider = screen.getByRole('slider', { name: '内存分配' })
    slider.focus()
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}')
    await user.click(screen.getByRole('button', { name: '保存配置' }))

    expect(await screen.findByText('启动配置已保存，重启服务器后生效')).toBeInTheDocument()
    expect(putBodies).toHaveLength(1)
    // 默认不开 JVM 调优 ⇒ jvmArgs 为空数组：保存不得凭空写入用户没要的参数
    expect(putBodies[0]).toEqual({ maxMemory: '4G', minMemory: '2G', jvmArgs: [] })
    expect(putBodies[0]).not.toHaveProperty('javaPath')
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    // 保存后详情查询被失效 → 重拉一次（初始渲染 1 次 + 失效 1 次）
    await waitForDetailRefetch()
  })

  it('清空已指定的 Java 路径时显式恢复系统默认，未改动时不重复提交', async () => {
    renderDialog(detailWith({ javaPath: '/opt/jdk/bin/java' }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))
    await user.clear(screen.getByLabelText('Java 路径（可选）'))
    await user.click(screen.getByRole('button', { name: '保存配置' }))
    await screen.findByText('启动配置已保存，重启服务器后生效')
    expect(putBodies[0]?.javaPath).toBe('')
  })

  it.each([
    ['java', ''],
    ['/opt/jdk/bin/java', '/opt/jdk/bin/java  '],
  ])('等效 Java 设置不上传也不提示重启：%s', async (before, after) => {
    renderDialog(detailWith({ javaPath: before }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /高级参数/ }))
    const path = screen.getByLabelText('Java 路径（可选）')
    await user.clear(path)
    if (after) await user.type(path, after)
    await user.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() => expect(putBodies).toHaveLength(1))
    expect.soft(putBodies[0]).not.toHaveProperty('javaPath')
    expect.soft(useRestartPendingStore.getState().pending.alpha).toBeUndefined()
    expect(await screen.findByText('设置已保存（与之前一致，无需重启）')).toBeInTheDocument()
  })

  it('自定义 javaPath 保存时随载荷提交', async () => {
    renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: /高级参数/ }))
    await user.clear(screen.getByLabelText('Java 路径（可选）'))
    await user.type(screen.getByLabelText('Java 路径（可选）'), '/usr/lib/jvm/java-21/bin/java')
    await user.click(screen.getByRole('button', { name: '保存配置' }))

    expect(await screen.findByText('启动配置已保存，重启服务器后生效')).toBeInTheDocument()
    expect(putBodies[0]?.javaPath).toBe('/usr/lib/jvm/java-21/bin/java')
  })

  it('保存失败：错误 toast + 弹窗不关闭 + 按钮恢复可点', async () => {
    putShouldFail = true
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: '保存配置' }))
    expect(await screen.findByText(/保存失败：/)).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(putBodies).toHaveLength(0)
    expect(screen.getByRole('button', { name: '保存配置' })).not.toBeDisabled()
  })

  it('遗留 startCommand 服务器：保存载荷含 startCommand:null（清除旧命令）', async () => {
    const user = userEvent.setup()
    renderDialog(detailWith({ startCommand: 'java -Xmx3G -jar server.jar nogui' }))

    await user.click(screen.getByRole('button', { name: '保存配置' }))
    // 本用例未改动任何可见项 ⇒ 走「无需重启」文案，且**不得**置「待重启」：
    // 否则常驻横幅宣称「启动配置已修改」而实际逐字未变，诱导一次无必要重启。
    expect(await screen.findByText('设置已保存（与之前一致，无需重启）')).toBeInTheDocument()
    expect(useRestartPendingStore.getState().pending['alpha']).toBeUndefined()
    // 清除旧命令：否则 jvmArgs 空数组时 start() 回退 startCommand 静默覆盖新配置。
    // 这一项属内部归一（可见配置没变），故不影响上面「无需重启」的判定
    expect(putBodies[0]).toMatchObject({ startCommand: null })
  })

  it('改动了配置才置「待重启」并提示重启后生效（常驻指示器的唯一数据源）', async () => {
    useRestartPendingStore.setState({ pending: {} })
    const user = userEvent.setup()
    renderDialog()

    const slider = screen.getByRole('slider', { name: '内存分配' })
    slider.focus()
    await user.keyboard('{ArrowRight}')
    await user.click(screen.getByRole('button', { name: '保存配置' }))

    expect(await screen.findByText('启动配置已保存，重启服务器后生效')).toBeInTheDocument()
    // 漏了置位，服务器页横幅就永不出现（它只读这个集合）
    expect(useRestartPendingStore.getState().pending['alpha']).toBeTypeOf('number')
  })

  it('详情未就绪（undefined）：保存按钮禁用，防止默认值覆盖真实配置', () => {
    renderDialog(undefined)
    expect(screen.getByRole('button', { name: '保存配置' })).toBeDisabled()
  })

  it('关闭确认框：列出未保存的改动', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('switch', { name: '意外停止后自动重启' }))
    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(
      await screen.findByText('上面有未保存的更改，关闭后这些改动将丢失。'),
    ).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('取消：直接关闭弹窗', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('InstanceSettingsDialog 自动重启（服务器级配置）', () => {
  it('按服务端值渲染，并写明「默认开启」——不说这句，用户不知道自己从没设过它', () => {
    renderDialog()

    const toggle = screen.getByRole('switch', { name: '意外停止后自动重启' })
    expect(toggle).toBeChecked()
    // 「默认开启」是这段说明的主体：开关躺着就是开的，读不出「这是可以关的」
    const desc = screen.getByText(/新建服务器默认开启/)
    expect(desc).toHaveClass('text-mcs-xs')
    expect(desc).toHaveTextContent(
      '服务器意外退出后自动重启，新建服务器默认开启。手动停止不会触发。',
    )
  })

  it('服务端已关（autoRestart=false）：开关如实为关', () => {
    renderDialog(detailWith({ autoRestart: false }))

    expect(screen.getByRole('switch', { name: '意外停止后自动重启' })).not.toBeChecked()
  })

  it('自动重启暂停期间可保存偏好，回执说明仍暂停', async () => {
    const tripped = detailWith({ autoRestart: false, circuitBreakerTripped: true })
    server.use(
      http.put('*/api/v1/instances/alpha', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        putBodies.push(body)
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { ...tripped, ...body },
          timestamp: new Date().toISOString(),
        })
      }),
    )
    renderDialog(tripped)
    const user = userEvent.setup()

    expect(screen.getByText('服务器反复退出，自动重启已暂停。')).toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: '意外停止后自动重启' }))
    await user.click(screen.getByRole('button', { name: '保存配置' }))

    expect(await screen.findByText('已保存设置，自动重启仍暂停')).toBeInTheDocument()
    expect(putBodies[0]).toHaveProperty('autoRestart', true)
    expect(putBodies[0]).not.toHaveProperty('resetCircuitBreaker')
  })

  /* 读不到详情 ≠ 已开启：`?? true` 会把「不知道」显示成「已开启」，用户会以为崩溃后
     真会自动重启——那是肯定式假信息。与推送开关同一口径：不知道就说不知道 */
  it('详情未就绪：显示「状态未知」，不渲染开关', () => {
    renderDialog(undefined)

    expect(screen.getByText('状态未知')).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '意外停止后自动重启' })).toBeNull()
  })

  it('拨动只改草稿：不落库、不关弹窗（取消退得回来）', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('switch', { name: '意外停止后自动重启' }))

    expect(screen.getByRole('switch', { name: '意外停止后自动重启' })).not.toBeChecked()
    expect(putBodies).toHaveLength(0)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('保存才落库：PUT 载荷只带 autoRestart=false + 启动配置字段，回执说「立即生效」', async () => {
    const { onOpenChange } = renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('switch', { name: '意外停止后自动重启' }))
    await user.click(screen.getByRole('button', { name: '保存配置' }))

    await waitFor(() =>
      expect(putBodies[0]).toMatchObject({ maxMemory: '2G', minMemory: '1G', jvmArgs: [] }),
    )
    expect(putBodies[0]?.autoRestart).toBe(false)
    // 自动重启改的是服务端内存态，不需要重启服务器 ⇒ 回执不能说成「重启后生效」
    expect(await screen.findByText('自动重启已关闭，立即生效')).toBeInTheDocument()
    // 只拨了自动重启 ⇒ 启动配置逐字未变，不得置「待重启」诱导一次无必要重启
    expect(useRestartPendingStore.getState().pending['alpha']).toBeUndefined()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('同时改了启动配置：一句回执分别交代两种生效时机', async () => {
    renderDialog()
    const user = userEvent.setup()

    const slider = screen.getByRole('slider', { name: '内存分配' })
    slider.focus()
    await user.keyboard('{ArrowRight}')
    await user.click(screen.getByRole('switch', { name: '意外停止后自动重启' }))
    await user.click(screen.getByRole('button', { name: '保存配置' }))

    expect(
      await screen.findByText('自动重启已关闭，立即生效；启动配置重启服务器后生效'),
    ).toBeInTheDocument()
    expect(putBodies[0]?.autoRestart).toBe(false)
    expect(useRestartPendingStore.getState().pending['alpha']).toBeTypeOf('number')
  })

  it('逐值未变不脏：不点开关就保存，载荷里没有 autoRestart（不写一条无意义的更新）', async () => {
    renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: '保存配置' }))

    expect(await screen.findByText('设置已保存（与之前一致，无需重启）')).toBeInTheDocument()
    expect(putBodies[0]).not.toHaveProperty('autoRestart')
  })

  it('开关参与「未保存的更改」判定：拨完直接关闭会先问一句', async () => {
    renderDialog()
    const user = userEvent.setup()

    await user.click(screen.getByRole('switch', { name: '意外停止后自动重启' }))
    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(
      await screen.findByText('上面有未保存的更改，关闭后这些改动将丢失。'),
    ).toBeInTheDocument()
  })
})

/** 等待详情重拉（初始 1 次 + 保存失效后重拉） */
async function waitForDetailRefetch() {
  await vi.waitFor(() => {
    expect(detailFetches).toBeGreaterThanOrEqual(2)
  })
}
