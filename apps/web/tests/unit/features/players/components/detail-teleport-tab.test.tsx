import { describe, it, expect, beforeEach, afterAll, beforeAll, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { Toaster, toast } from 'sonner'
import {
  TeleportTab,
  type TeleportTabProps,
} from '@/features/players/components/detail-teleport-tab'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import type { Player } from '@/api/types'

// 面板偏好走服务端：假实现记录每次 PUT 的补丁并返回合并后的快照，
// 与真实路由「整份写入单项、返回完整快照」一致
const preferences = vi.hoisted(() => {
  const state: { remote: Record<string, unknown>; writes: Record<string, unknown>[] } = {
    remote: {},
    writes: [],
  }
  return state
})

vi.mock('@/api/preferences', () => ({
  apiGetPreferences: async () => preferences.remote,
  apiPutPreferences: async (_config: unknown, patch: Record<string, unknown>) => {
    preferences.remote = { ...preferences.remote, ...patch }
    preferences.writes.push(patch)
    return preferences.remote
  },
}))

/**
 * TeleportTab 传送 Tab 测试
 * 覆盖：正常渲染 / 离线拦截 / 坐标表单 / 传送到玩家（含空态）/ 世界出生点编辑二次确认 /
 *      主世界原点隐藏持久化 / 自定义点增删持久化 / 批量跳过离线 / 批量全离线 / 复制坐标
 * mock 数据为结构占位虚构玩家（Steve/Alex/Bob），严禁真实玩家/服务器信息
 */

/** 结构占位玩家工厂（虚构数据） */
function makePlayer(overrides: Partial<Player>): Player {
  return {
    name: 'Steve',
    uuid: '00000000-0000-4000-8000-000000000001',
    isOnline: true,
    ip: '',
    joinTime: Date.now() - 3_600_000,
    onlineTime: 3600,
    totalPlayTime: 36_000,
    isOp: false,
    isWhitelisted: false,
    isBanned: false,
    banExpiresAt: null,
    isIpBanned: false,
    ipBanExpiresAt: null,
    isFakePlayer: false,
    lastSeen: new Date().toISOString(),
    health: 20,
    maxHealth: 20,
    hunger: 18,
    xpLevel: 12,
    spawnPoint: { x: 0, y: 64, z: 0 },
    respawnPoint: null,
    respawnKnown: true,
    sessionId: overrides.isOnline === false ? null : `session-${overrides.name ?? 'Steve'}`,
    statsVersion: 0,
    position: { x: 123.5, y: 64, z: -456.2 },
    gameMode: 'survival',
    dimension: 'overworld',
    armor: 15,
    xpProgress: 0.4,
    ping: 35,
    isSleeping: false,
    isAfk: false,
    isFlying: false,
    isSneaking: false,
    isSprinting: false,
    isBurning: false,
    isFrozen: false,
    potionEffects: [],
    ipHistory: [],
    inventory: null,
    events: [],
    sessions: [],
    stats: {
      totalOnline: 86_400,
      loginCount: 12,
      offlineSince: 0,
      deathCount: 3,
      achievementCount: 25,
      sleepCount: 2,
    },
    ...overrides,
  }
}

const steve = makePlayer({})
const alex = makePlayer({
  name: 'Alex',
  uuid: '00000000-0000-4000-8000-000000000002',
  position: { x: 10, y: 11, z: 12 },
  dimension: 'nether',
})
const bob = makePlayer({
  name: 'Bob',
  uuid: '00000000-0000-4000-8000-000000000003',
  isOnline: false,
  position: null,
  health: null,
  maxHealth: null,
  hunger: null,
  xpLevel: null,
  armor: null,
  ping: null,
})

/** 玩家列表端点（可整体替换以测空态等分支） */
let serverPlayers: Player[] = [steve, alex, bob]

const server = setupServer(
  http.get('*/api/v1/instances/:id/players', () =>
    HttpResponse.json({
      status: 'ok',
      code: 0,
      message: 'Success',
      data: serverPlayers,
      timestamp: new Date().toISOString(),
    }),
  ),
)

const bed = { x: 13, y: 94, z: -17, dimension: 'minecraft:the_nether' }

function replyRespawn(data: Player) {
  const reads: string[] = []
  server.use(
    http.get('*/api/v1/instances/:id/players/:name/details', ({ params, request }) => {
      reads.push(String(params.name) + new URL(request.url).search)
      return HttpResponse.json({ status: 'ok', code: 0, message: 'Success', timestamp: '', data })
    }),
  )
  return reads
}

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

beforeEach(() => {
  server.resetHandlers()
  useServerStore.setState({ instanceId: 'demo' })
  serverPlayers = [steve, alex, bob]
  localStorage.clear()
  // 偏好快照按「已拉回且为空」起测：未拉回时写入会被 store 拒绝，属单独用例
  preferences.remote = {}
  preferences.writes = []
  usePanelPreferencesStore.setState({ remote: {}, saving: false })
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
})

function renderTab(overrides: Partial<TeleportTabProps> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onAction = vi.fn().mockResolvedValue(undefined)
  const props: TeleportTabProps = {
    player: steve,
    batchTargets: [steve],
    isBatchMode: false,
    instanceId: 'demo',
    isRconConnected: true,
    onAction,
    ...overrides,
  }
  render(
    <QueryClientProvider client={qc}>
      <TeleportTab {...props} />
      <Toaster />
    </QueryClientProvider>,
  )
  return { onAction }
}

/** 打开修改世界出生点弹窗并进入第二步（改 X=5 → 保存 → 二次确认） */
async function openWorldSpawnConfirm() {
  fireEvent.click(screen.getByRole('button', { name: '编辑世界出生点' }))
  const draftDialog = await screen.findByRole('dialog', { name: /修改世界出生点/ })
  fireEvent.change(within(draftDialog).getByLabelText('X'), { target: { value: '5' } })
  fireEvent.click(within(draftDialog).getByRole('button', { name: '保存' }))
  return screen.findByRole('dialog', { name: /确认修改世界出生点/ })
}

describe('TeleportTab', () => {
  it('单个模式在线：渲染当前位置/快捷点/坐标表单/在线玩家列表', async () => {
    renderTab()
    expect(screen.getByText('当前位置')).toBeInTheDocument()
    expect(screen.getByText('快捷传送点')).toBeInTheDocument()
    expect(screen.getByText('坐标传送')).toBeInTheDocument()
    expect(screen.getByText('传送到玩家')).toBeInTheDocument()

    // 当前位置：维度中文标签 + 取整坐标
    expect(screen.getByText('主世界')).toBeInTheDocument()
    expect(screen.getByText('124, 64, -456')).toBeInTheDocument()

    // 快捷点 chips：世界出生点/个人复活点/主世界原点/添加按钮
    expect(screen.getByText('世界出生点')).toBeInTheDocument()
    expect(screen.getByText('个人复活点')).toBeInTheDocument()
    expect(screen.getByText('主世界原点')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加快捷传送点' })).toBeInTheDocument()

    // 坐标表单初值取玩家当前位置（Math.round(123.5)=124）
    expect(screen.getByLabelText('X')).toHaveValue(124)
    expect(screen.getByLabelText('Y')).toHaveValue(64)
    expect(screen.getByLabelText('Z')).toHaveValue(-456)

    // 在线玩家列表：显示 Alex，排除目标自身 Steve
    expect(await screen.findByText('Alex')).toBeInTheDocument()
    expect(screen.queryByText('Steve')).not.toBeInTheDocument()
    expect(screen.getByText('10, 11, 12')).toBeInTheDocument()
    // RCON 已连接时不显示提示
    expect(screen.queryByText(/RCON 未连接/)).not.toBeInTheDocument()
  })

  it('单个模式离线：整 Tab 离线提示卡', () => {
    renderTab({ player: { ...steve, isOnline: false } })
    expect(screen.getByText('玩家已离线，无法执行传送')).toBeInTheDocument()
    expect(screen.getByText('传送操作需要玩家在线')).toBeInTheDocument()
    expect(screen.queryByText('快捷传送点')).not.toBeInTheDocument()
    expect(screen.queryByText('坐标传送')).not.toBeInTheDocument()
  })

  it('RCON 未连接时显示提示', async () => {
    renderTab({ isRconConnected: false })
    expect(await screen.findByText(/提示：RCON 未连接/)).toBeInTheDocument()
  })

  it('坐标表单传送：发送 tp <name> x y z', async () => {
    const { onAction } = renderTab()
    fireEvent.change(screen.getByLabelText('X'), { target: { value: '10' } })
    fireEvent.change(screen.getByLabelText('Y'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('Z'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: '传送' }))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve 10 20 30' }),
    )
  })

  it('坐标表单：非法输入不执行并提示', async () => {
    const { onAction } = renderTab()
    fireEvent.change(screen.getByLabelText('X'), { target: { value: 'abc' } })
    fireEvent.click(screen.getByRole('button', { name: '传送' }))
    expect(await screen.findByText('请输入有效的坐标数值')).toBeInTheDocument()
    expect(onAction).not.toHaveBeenCalled()
  })

  it('传送到玩家：点击前往发送 tp <name> <target>', async () => {
    const { onAction } = renderTab()
    fireEvent.click(await screen.findByRole('button', { name: /前往/ }))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve Alex' }),
    )
  })

  it('传送到玩家空态：暂无其他在线玩家', async () => {
    serverPlayers = [steve]
    renderTab()
    expect(await screen.findByText('暂无其他在线玩家')).toBeInTheDocument()
  })

  it('世界出生点 chip：传送到 spawnPoint 坐标', async () => {
    const { onAction } = renderTab({
      player: { ...steve, spawnPoint: { x: -10, y: 70, z: 5 } },
    })
    fireEvent.click(screen.getByText('世界出生点'))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve -10 70 5' }),
    )
  })

  it('批量个人复活点只在激活后逐个核验在线目标，换会话不传送，未设置才用世界点', async () => {
    const first = { ...steve, sessionId: 'a' }
    const second = { ...alex, sessionId: 'b' }
    const third = { ...alex, name: 'Moss', uuid: '', sessionId: 'c' }
    const requests: string[] = []
    server.use(
      http.get('*/api/v1/instances/:id/players/:name/details', ({ params, request }) => {
        const name = String(params.name)
        requests.push(name + new URL(request.url).search)
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          timestamp: '',
          data: {
            name,
            isOnline: true,
            sessionId: name === 'Steve' ? 'a' : name === 'Alex' ? 'changed' : 'c',
            statsVersion: 1,
            respawnKnown: true,
            respawnPoint:
              name === 'Moss' ? null : { x: 101, y: 72, z: -24, dimension: 'example:forest' },
            spawnPoint: { x: 18, y: 70, z: 2 },
          },
        })
      }),
    )
    const { onAction } = renderTab({
      player: null,
      batchTargets: [first, bob, second, third],
      isBatchMode: true,
    })
    await screen.findByText('暂无其他在线玩家')
    expect(requests).toEqual([])
    fireEvent.click(screen.getByText('个人复活点'))
    expect(
      await screen.findByText(/批量传送到个人复活点：成功 2，失败 1，跳过离线 1/),
    ).toBeVisible()
    expect(requests).toEqual(['Steve?fields=respawn', 'Alex?fields=respawn', 'Moss?fields=respawn'])
    expect(onAction.mock.calls.map(([r]) => r.command)).toEqual([
      'execute in example:forest run tp Steve 101 72 -24',
      'tp Moss 18 70 2',
    ])
  })

  it('个人复活点未知不显示世界点；自定义维度保留资源名', () => {
    const player = { ...steve, dimension: 'example:moon', respawnKnown: false }
    const { onAction } = renderTab({ player })
    expect(screen.getByRole('button', { name: /个人复活点/ })).toBeDisabled()
    expect(screen.getByText('example:moon')).toBeVisible()
    fireEvent.click(screen.getByText('个人复活点'))
    expect(onAction).not.toHaveBeenCalled()
  })

  it('批量复活点预读期间切服不再下发命令或继续查询', async () => {
    const requests: string[] = []
    server.use(
      http.get('*/api/v1/instances/:id/players/:name/details', ({ params }) => {
        requests.push(String(params.name))
        useServerStore.getState().setInstanceId('other')
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          timestamp: '',
          data: steve,
        })
      }),
    )
    const { onAction } = renderTab({ player: null, batchTargets: [steve, alex], isBatchMode: true })
    fireEvent.click(screen.getByText('个人复活点'))
    await screen.findByText(/批量传送到个人复活点：失败 2/)
    expect(onAction).not.toHaveBeenCalled()
    expect(requests).toEqual(['Steve'])
  })

  it('跨维度缺坐标时不沿用上个世界的位置或猜原点，世界出生点缺失也不传送', async () => {
    const player = { ...steve, dimension: 'nether', position: null, spawnPoint: null }
    const { onAction } = renderTab({ player })
    expect(screen.getByRole('button', { name: /世界出生点/ })).toBeDisabled()
    expect(screen.getByLabelText('X')).toHaveValue(null)
    fireEvent.click(screen.getByRole('button', { name: '传送' }))
    expect(await screen.findByText('请输入有效的坐标数值')).toBeInTheDocument()
    expect(onAction).not.toHaveBeenCalled()
  })

  it.each([
    ['坐标变化', { respawnPoint: { ...bed, x: 14 } }],
    ['维度变化', { respawnPoint: { ...bed, dimension: 'minecraft:the_end' } }],
    ['维度未知', { respawnPoint: { x: 13, y: 94, z: -17 } }],
    ['换会话', { sessionId: 'session-next' }],
    ['无确定读数', { respawnKnown: false, respawnPoint: null, spawnPoint: bed }],
  ] as const)('单人激活核验：%s 时取消传送并要求重新核对', async (_label, change) => {
    const player = { ...steve, respawnPoint: bed }
    const retry = vi.fn()
    const reads = replyRespawn({ ...player, ...change })
    const feedback = vi.spyOn(toast, 'error')
    const { onAction } = renderTab({ player, onRetryDetails: retry })
    fireEvent.click(screen.getByText('个人复活点'))
    try {
      await waitFor(() => expect(retry).toHaveBeenCalledOnce())
      expect(reads).toEqual(['Steve?fields=respawn'])
      expect(feedback).toHaveBeenCalledWith(expect.stringMatching(/未传送.*重新核对/))
      expect(onAction).not.toHaveBeenCalled()
    } finally {
      feedback.mockRestore()
    }
  })

  it('单人激活核验：同目标仅发送一次，按钮明确目的维度', async () => {
    const player = { ...steve, respawnPoint: bed }
    const reads = replyRespawn(player)
    const { onAction } = renderTab({ player })
    const trigger = screen.getByRole('button', { name: /个人复活点.*下界/ })
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    await waitFor(() =>
      expect(onAction.mock.calls).toEqual([
        [{ kind: 'command', command: 'execute in minecraft:the_nether run tp Steve 13 94 -17' }],
      ]),
    )
    expect(reads).toEqual(['Steve?fields=respawn'])
  })

  it('单人激活核验：未设置个人点但世界点变更也不能按旧值传送', async () => {
    const retry = vi.fn()
    replyRespawn({ ...steve, spawnPoint: { x: 1, y: 64, z: 2 } })
    const { onAction } = renderTab({ onRetryDetails: retry })
    fireEvent.click(screen.getByText('个人复活点'))
    await waitFor(() => expect(retry).toHaveBeenCalledOnce())
    expect(onAction).not.toHaveBeenCalled()
  })

  it('个人复活点：优先 respawnPoint', async () => {
    const player = {
      ...steve,
      respawnPoint: { x: 100, y: 65, z: -200, dimension: 'minecraft:overworld' },
    }
    replyRespawn(player)
    const { onAction } = renderTab({ player })
    fireEvent.click(screen.getByText('个人复活点'))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve 100 65 -200' }),
    )
  })

  it('个人复活点：未设置时回退世界出生点（spawnPoint）', async () => {
    replyRespawn(steve)
    const { onAction } = renderTab()
    fireEvent.click(screen.getByText('个人复活点'))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve 0 64 0' }),
    )
  })

  it('编辑世界出生点：两步确认后发送 setworldspawn', async () => {
    const { onAction } = renderTab()
    const confirmDialog = await openWorldSpawnConfirm()
    expect(
      within(confirmDialog).getByText('确定要将世界出生点修改为 (5, 64, 0) 吗？'),
    ).toBeInTheDocument()
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认修改' }))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'setworldspawn 5 64 0' }),
    )
    expect(await screen.findByText('世界出生点已修改')).toBeInTheDocument()
  })

  it('主世界原点：点击传送 0,64,0；删除后 hideOrigin 持久化', async () => {
    const { onAction } = renderTab()
    fireEvent.click(screen.getByText('主世界原点'))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve 0 64 0' }),
    )
    // 删除 → chip 消失 + 写入面板偏好
    fireEvent.click(screen.getByRole('button', { name: '删除主世界原点' }))
    await waitFor(() => expect(screen.queryByText('主世界原点')).not.toBeInTheDocument())
    const saved = preferences.writes.at(-1)?.quickTeleports as { hideOrigin: boolean }
    expect(saved.hideOrigin).toBe(true)
    // 重新挂载后仍隐藏
    renderTab()
    await waitFor(() => expect(screen.queryByText('主世界原点')).not.toBeInTheDocument())
  })

  it('自定义快捷点：弹窗添加 → 持久化 → 点击传送 → 删除', async () => {
    const { onAction } = renderTab()
    fireEvent.click(screen.getByRole('button', { name: '添加快捷传送点' }))
    const dialog = await screen.findByRole('dialog', { name: /添加快捷传送点/ })
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: '基地' } })
    fireEvent.change(within(dialog).getByLabelText('X'), { target: { value: '1' } })
    fireEvent.change(within(dialog).getByLabelText('Y'), { target: { value: '2' } })
    fireEvent.change(within(dialog).getByLabelText('Z'), { target: { value: '3' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }))

    // chip 出现且写入面板偏好
    expect(await screen.findByText('基地')).toBeInTheDocument()
    const saved = preferences.writes.at(-1)?.quickTeleports as {
      items: Array<{ name: string; x: number; y: number; z: number }>
    }
    expect(saved.items).toEqual([{ name: '基地', x: 1, y: 2, z: 3 }])

    // 点击 chip 传送
    fireEvent.click(screen.getByText('基地'))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve 1 2 3' }),
    )

    // 删除 → chip 消失 + 持久化清空
    fireEvent.click(screen.getByRole('button', { name: '删除基地' }))
    await waitFor(() => expect(screen.queryByText('基地')).not.toBeInTheDocument())
    const afterDelete = preferences.writes.at(-1)?.quickTeleports as { items: unknown[] }
    expect(afterDelete.items).toEqual([])
  })

  it('偏好未加载时禁止提交快捷点，保留重新加载入口', async () => {
    usePanelPreferencesStore.setState({ remote: null, saving: false })
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: '添加快捷传送点' }))
    const dialog = await screen.findByRole('dialog', { name: /添加快捷传送点/ })
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: '基地' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }))
    expect(within(dialog).getByRole('button', { name: '添加' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: '重新加载' })).toBeEnabled()
    expect(preferences.writes).toEqual([])
    // 列表派生自快照：写入失败不会本地先加
    expect(screen.queryByText('基地')).not.toBeInTheDocument()
  })

  it('自定义快捷点：名称为空时拦截', async () => {
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: '添加快捷传送点' }))
    const dialog = await screen.findByRole('dialog', { name: /添加快捷传送点/ })
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }))
    expect(await screen.findByText('请输入名称')).toBeInTheDocument()
    expect(preferences.writes).toEqual([])
  })

  it('批量模式：当前位置多行列表 + 跳过离线目标 + 汇总 toast', async () => {
    const { onAction } = renderTab({
      player: null,
      batchTargets: [steve, bob],
      isBatchMode: true,
    })
    // 当前位置多行（含离线目标行）
    expect(screen.getByText('当前位置')).toBeInTheDocument()
    expect(screen.getByText('124, 64, -456')).toBeInTheDocument()
    // 传送到玩家列表排除全部选中目标（Steve/Bob），仅剩 Alex（Steve 仅出现在当前位置列表）
    const playerListSection = screen.getByText('传送到玩家').parentElement!
    expect(await within(playerListSection).findByText('Alex')).toBeInTheDocument()
    expect(within(playerListSection).queryByText('Steve')).not.toBeInTheDocument()
    expect(within(playerListSection).queryByText('Bob')).not.toBeInTheDocument()

    // 世界出生点：仅在线目标 Steve 执行；Bob 计入跳过离线
    fireEvent.click(screen.getByText('世界出生点'))
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith({ kind: 'command', command: 'tp Steve 0 64 0' }),
    )
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(
      await screen.findByText('批量传送到世界出生点完成：成功 1，失败 0，跳过离线 1'),
    ).toBeInTheDocument()
  })

  it('批量模式：全部离线时警告 toast 且不执行命令', async () => {
    const { onAction } = renderTab({
      player: null,
      batchTargets: [bob],
      isBatchMode: true,
    })
    fireEvent.click(screen.getByText('世界出生点'))
    expect(await screen.findByText('所选玩家均已离线，无法执行')).toBeInTheDocument()
    expect(onAction).not.toHaveBeenCalled()
  })

  it('复制坐标按钮：写入剪贴板并 toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: '复制坐标' }))
    expect(writeText).toHaveBeenCalledWith('124, 64, -456')
    expect(await screen.findByText('已复制坐标')).toBeInTheDocument()
  })
})
