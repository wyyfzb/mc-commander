/**
 * TaskList 测试：
 * - 渲染 3 mock 任务（名称/类型标签/cron mono/命令/时间行）
 * - 启用开关切换回调（onToggle(task, enabled)）
 * - 立即执行/编辑/删除 aria-label 点击回调
 * - runningTaskId 命中行「立即执行」禁用 + hourglass，其余行不受影响
 * - 空态文案 + 新建任务按钮；加载态骨架行
 * - tone token 类抽查（token 纪律：禁硬编码色值）
 * mock 数据全部为测试占位（虚构内容，无真实服务器信息）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import userEvent from '@testing-library/user-event'
import { TaskList, type TaskListProps } from '@/features/tasks/components/task-list'
import { mockTasks } from '@tests/support/handlers'
import { TASK_TYPE_LABELS, formatTaskDate } from '@/lib/mc-deploy'
import type { ScheduledTask } from '@/api/types'

afterEach(() => {
  vi.useRealTimers()
})

function renderList(overrides: Partial<TaskListProps> = {}) {
  const handlers = {
    onToggle: vi.fn(),
    onRunNow: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onNewTask: vi.fn(),
  }
  render(
    <TooltipProvider>
      <TaskList
        tasks={overrides.tasks ?? mockTasks}
        isLoading={overrides.isLoading ?? false}
        runningTaskId={overrides.runningTaskId ?? null}
        onToggle={handlers.onToggle}
        onRunNow={handlers.onRunNow}
        onEdit={handlers.onEdit}
        onDelete={handlers.onDelete}
        onNewTask={handlers.onNewTask}
      />
    </TooltipProvider>,
  )
  return handlers
}

describe('TaskList 渲染', () => {
  it('渲染 3 个 mock 任务（名称/类型标签/cron/命令/时间行）', () => {
    // 固定时钟使倒计时断言稳定（mockTasks 为模块加载时相对真实时间构造，取当前真实时间为基准差值不变）
    vi.useFakeTimers({ now: Date.now() })
    renderList()

    // 名称
    for (const t of mockTasks) {
      expect(within(screen.getByRole('article', { name: t.name })).getByText(t.name)).toBeVisible()
    }
    // 类型 PillBadge（TASK_TYPE_LABELS 文案）
    for (const t of mockTasks) {
      expect(screen.getAllByText(TASK_TYPE_LABELS[t.type]).length).toBeGreaterThan(0)
    }
    // cron 表达式（mono 行）
    expect(screen.getByText('0 4 * * *')).toBeInTheDocument()
    expect(screen.getByText('0 0 * * *')).toBeInTheDocument()
    expect(screen.getByText('*/30 * * * *')).toBeInTheDocument()
    // 命令（仅 command 类型任务显示）
    expect(screen.getByText('say 服务器每半小时自动公告')).toBeInTheDocument()

    const restart = within(screen.getByRole('article', { name: '每日自动重启' }))
    expect(restart.getByText('上次运行')).toHaveTextContent(formatTaskDate(mockTasks[0]!.lastRunAt))
    expect(restart.getByText('下次运行')).toHaveTextContent(formatTaskDate(mockTasks[0]!.nextRunAt))
    const backup = within(screen.getByRole('article', { name: '每日备份' }))
    expect(backup.getByText('上次运行')).toHaveTextContent('从未')
    const command = within(screen.getByRole('article', { name: '每半小时自动公告' }))
    expect(command.getByText('下次运行')).toHaveTextContent('已停用')
  })

  it('卡内摘要：启用计数、最早启用任务的下次执行、最近一次执行与结果', () => {
    vi.useFakeTimers({ now: Date.parse(mockTasks[0]!.nextRunAt!) - 2 * 3_600_000 })
    renderList()
    const summary = screen.getByTestId('task-summary')
    expect(within(summary).getByText('2/3')).toBeInTheDocument()
    expect(within(summary).getByText('2小时后')).toBeInTheDocument()
    // 最近执行取最晚（任务 1 的 24h 前），并带结果标记
    expect(within(summary).getByText(formatTaskDate(mockTasks[0]!.lastRunAt))).toBeInTheDocument()
    expect(within(summary).getByText('成功')).toBeInTheDocument()
  })

  it('启用任务没有可解析的下次执行时间：摘要说未排期，不误报「无启用任务」', () => {
    renderList({ tasks: [{ ...mockTasks[0]!, nextRunAt: null }] })
    const summary = screen.getByTestId('task-summary')
    expect(within(summary).getByText('未排期')).toBeInTheDocument()
    expect(within(summary).queryByText('无启用任务')).not.toBeInTheDocument()
  })

  it('下次执行跳过到期排期与停用任务，保留已到期的行内提示', () => {
    vi.useFakeTimers({ now: new Date('2026-11-27T12:00:00Z') })
    renderList({
      tasks: [
        { ...mockTasks[0]!, isEnabled: true, nextRunAt: '2026-11-27T12:00:00Z' },
        { ...mockTasks[1]!, isEnabled: true, nextRunAt: '2026-11-27T12:30:00Z' },
        { ...mockTasks[2]!, isEnabled: false, nextRunAt: '2026-11-27T12:01:00Z' },
      ],
    })
    const summary = within(screen.getByTestId('task-summary'))
    expect(summary.getByText('30分钟后')).toBeInTheDocument()
    expect(summary.getByText('下次执行').parentElement).toHaveTextContent('每日备份')
    expect(summary.getByText('最近执行').parentElement).toHaveTextContent('每日自动重启')
    const next = screen.getAllByText('下次运行')
    expect(next[0]).toHaveTextContent('已过期')
    expect(next[1]).toHaveTextContent('30分钟后')
    expect(next[2]).toHaveTextContent('已停用')
  })

  it('没有未来排期但有到期时间：摘要区别于未排期', () => {
    vi.useFakeTimers({ now: new Date('2026-11-27T12:01:00Z') })
    renderList({ tasks: [{ ...mockTasks[0]!, nextRunAt: '2026-11-27T12:00:00Z' }] })
    expect(within(screen.getByTestId('task-summary')).getByText('已过期')).toBeInTheDocument()
  })

  it('没有任何启用任务：摘要才说「无启用任务」', () => {
    renderList({ tasks: [{ ...mockTasks[0]!, isEnabled: false, nextRunAt: null }] })
    const summary = screen.getByTestId('task-summary')
    expect(within(summary).getByText('无启用任务')).toBeInTheDocument()
  })

  it('类型徽章与图标使用 tone token 类（restart → warning）', () => {
    renderList()
    const badge = screen.getByText('重启')
    expect(badge.className).toContain('bg-mcs-warning-bg-subtle')
    expect(badge.className).toContain('text-mcs-warning-fg')
    expect(badge.className).toContain('border-mcs-warning-border')
    const backupBadge = screen.getByText('自动备份')
    expect(backupBadge.className).toContain('text-mcs-info-fg')
  })
})

describe('TaskList 上次运行结果标记', () => {
  /** 单任务列表（虚构数据），按 lastRunStatus 渲染验证结果标记 */
  function renderOneTask(status: ScheduledTask['lastRunStatus'], lastRunAt: string | null) {
    const task: ScheduledTask = {
      id: 9,
      instanceId: 'demo',
      name: '结果标记任务',
      type: 'restart',
      cronExpression: '0 4 * * *',
      command: null,
      isEnabled: true,
      lastRunAt,
      lastRunStatus: status,
      lastRunError: status === 'failed' ? 'RCON 不可用' : null,
      nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    renderList({ tasks: [task] })
  }

  it('success → 行内显示成功标记', () => {
    renderOneTask('success', new Date().toISOString())
    expect(within(screen.getByText('上次运行')).getByText('成功')).toBeInTheDocument()
  })

  it('failed → 行内显示失败标记', async () => {
    renderOneTask('failed', new Date().toISOString())
    const timeRow = screen.getByText('上次运行')
    expect(within(timeRow).getByRole('button', { name: '失败原因' })).toHaveTextContent(
      'RCON 不可用',
    )

    // 失败原因浮层内容 break-all：无空格长串（压缩 JSON/路径）不溢出浮层框。
    // 点按而非 hover——解释走 Popover，键盘/触屏与鼠标必须走同一条路
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '失败原因' }))
    expect(
      within(await screen.findByRole('dialog', { name: '失败原因' })).getByText('RCON 不可用'),
    ).toHaveClass('break-all')
  })

  it('skipped → 行内显示跳过标记（warning 语义，备份互斥跳过）', () => {
    renderOneTask('skipped', new Date().toISOString())
    expect(within(screen.getByText('上次运行')).getByText('跳过')).toBeInTheDocument()
  })

  it('never（未运行）→ 不显示结果标记', () => {
    renderOneTask('never', null)
    expect(screen.queryByText('成功')).not.toBeInTheDocument()
    expect(screen.queryByText('失败')).not.toBeInTheDocument()
    expect(screen.queryByText('跳过')).not.toBeInTheDocument()
  })
})

describe('TaskList 交互', () => {
  it('启用开关切换回调（onToggle(task, enabled)）', async () => {
    const user = userEvent.setup()
    const { onToggle } = renderList()
    await user.click(screen.getByRole('switch', { name: '每日自动重启 启用开关' }))
    expect(onToggle).toHaveBeenCalledWith(mockTasks[0], false)
    await user.click(screen.getByRole('switch', { name: '每半小时自动公告 启用开关' }))
    expect(onToggle).toHaveBeenCalledWith(mockTasks[2], true)
  })

  it('立即执行/编辑/删除按钮按 aria-label 点击回调', async () => {
    const user = userEvent.setup()
    const { onRunNow, onEdit, onDelete } = renderList()
    await user.click(screen.getByRole('button', { name: '每日自动重启 立即执行' }))
    expect(onRunNow).toHaveBeenCalledWith(mockTasks[0])
    await user.click(screen.getByRole('button', { name: '每日自动重启 编辑' }))
    expect(onEdit).toHaveBeenCalledWith(mockTasks[0])
    await user.click(screen.getByRole('button', { name: '每日自动重启 删除' }))
    expect(onDelete).toHaveBeenCalledWith(mockTasks[0])
  })

  it('runningTaskId 命中行「立即执行」禁用，其余行不受影响', () => {
    renderList({ runningTaskId: 1 })
    expect(screen.getByRole('button', { name: '每日自动重启 立即执行' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '每日备份 立即执行' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '每半小时自动公告 立即执行' })).toBeEnabled()
  })
})

describe('TaskList 空态与加载态', () => {
  it('空态文案 + 新建任务按钮', async () => {
    const user = userEvent.setup()
    const { onNewTask } = renderList({ tasks: [] })
    expect(screen.getByText('暂无定时任务')).toBeInTheDocument()
    expect(screen.getByText('创建定时任务以自动执行重启、备份等操作')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '新建任务' }))
    expect(onNewTask).toHaveBeenCalled()
  })

  it('加载态显示骨架行（不显示空态与列表）', () => {
    renderList({ tasks: [], isLoading: true })
    expect(screen.getByTestId('task-skeletons')).toBeInTheDocument()
    expect(screen.queryByText('暂无定时任务')).not.toBeInTheDocument()
    expect(screen.queryByText('每日自动重启')).not.toBeInTheDocument()
  })
})
