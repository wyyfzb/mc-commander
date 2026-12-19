import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AuditLogItem, CommandHistoryItem } from '@/api/types'
import { AuditBody, CmdBody } from '@/features/audit/audit-tables'

/** 字段结构对齐 `@mc-commander/schemas` 的 auditLogItemSchema，值一律虚构 */
function makeLog(overrides: Partial<AuditLogItem>): AuditLogItem {
  return {
    id: 1,
    instanceId: null,
    action: 'PLAYER_WHITELIST',
    targetType: 'player',
    targetId: 'Steve',
    detail: null,
    source: 'web',
    createdAt: 'not-a-date',
    ...overrides,
  }
}

/** 字段结构对齐 `@mc-commander/schemas` 的 commandHistoryItemSchema，值一律虚构 */
function makeCmd(overrides: Partial<CommandHistoryItem>): CommandHistoryItem {
  return {
    id: 1,
    instanceId: 'demo',
    command: 'whitelist add Steve',
    source: 'web',
    success: true,
    response: null,
    durationMs: 12,
    createdAt: '2026-01-02T03:04:05Z',
    ...overrides,
  }
}

describe('AuditBody（拆分后行为级测试）', () => {
  it('行渲染：key+from+to 三件套合并展示，操作列走标签映射，目标列拼接类型与 ID', () => {
    const logs: AuditLogItem[] = [
      makeLog({
        detail: { key: 'whitelist', from: 'false', to: 'true', reason: '违规建筑' },
        createdAt: '2026-01-02T03:04:05Z',
      }),
    ]
    render(
      <table>
        <AuditBody logs={logs} />
      </table>,
    )
    expect(screen.getByText('白名单操作')).toBeInTheDocument()
    expect(screen.getByText('玩家：Steve')).toBeInTheDocument()
    expect(screen.getByText('whitelist: false → true · 原因: 违规建筑')).toBeInTheDocument()
  })

  it('兜底路径：非法 ISO 时间原样返回，未映射操作回退原文，空详情展示占位符', () => {
    const logs: AuditLogItem[] = [
      makeLog({ action: 'CUSTOM_ACTION', targetType: null, targetId: null, detail: '' }),
    ]
    render(
      <table>
        <AuditBody logs={logs} />
      </table>,
    )
    expect(screen.getByText('not-a-date')).toBeInTheDocument()
    expect(screen.getByText('CUSTOM_ACTION')).toBeInTheDocument()
    // 目标列与详情列各渲染一个占位符
    expect(screen.getAllByText('-')).toHaveLength(2)
  })

  it('嵌套对象详情降级 JSON 字符串展示（审计详情兜底路径）', () => {
    const logs: AuditLogItem[] = [makeLog({ action: 'CONFIG_CHANGE', detail: { extra: { a: 1 } } })]
    render(
      <table>
        <AuditBody logs={logs} />
      </table>,
    )
    expect(screen.getByText('配置修改')).toBeInTheDocument()
    expect(screen.getByText('extra: {"a":1}')).toBeInTheDocument()
  })

  it('详情可用键盘查阅服务器、来源与原始值，关闭后返回该行', async () => {
    const user = userEvent.setup()
    const log = makeLog({
      action: 'BACKUP_CREATE',
      instanceId: 'demo',
      targetType: 'backup',
      targetId: '周末备份',
      detail: { sizeBytes: 1048576 },
      source: 'scheduler',
    })
    render(
      <table>
        <AuditBody logs={[log]} serverNames={new Map([['demo', '生存服']])} />
      </table>,
    )
    const trigger = screen.getByRole('button', { name: /查看详情 创建备份 备份：周末备份/ })
    trigger.focus()
    await user.keyboard('{Enter}')
    const dialog = within(screen.getByRole('dialog', { name: '创建备份' }))
    expect(dialog.getByText('生存服')).toBeVisible()
    expect(dialog.getByText(/来源：定时任务/)).toBeVisible()
    expect(dialog.getByText('大小: 1.0 MB')).toBeVisible()
    await user.click(dialog.getByText('原始数据'))
    expect(dialog.getByText(/"sizeBytes": 1048576/)).toBeVisible()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
  })

  it('跨服事件在行内标明归属；测试推送失败保留状态码和原始数据', async () => {
    const log = makeLog({
      instanceId: 'demo',
      action: 'WEBHOOK_TEST',
      targetType: 'webhook',
      targetId: '7',
      detail: { success: false, statusCode: 503 },
    })
    render(
      <table>
        <AuditBody logs={[log]} serverNames={new Map([['demo', '生存服']])} />
      </table>,
    )
    expect(screen.getByText('生存服')).toBeVisible()
    expect(screen.getByText(/测试投递失败.*HTTP 503/)).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: /查看详情 测试外部推送/ }))
    const dialog = within(screen.getByRole('dialog'))
    await userEvent.click(dialog.getByText('原始数据'))
    expect(dialog.getByText(/"success": false/)).toBeVisible()
  })

  it('未提供目标类型或变更后值时，目标标识和单边详情仍可读', () => {
    render(
      <table>
        <AuditBody
          logs={[makeLog({ targetType: null, detail: { key: 'mode', from: 'survival' } })]}
        />
      </table>,
    )
    expect(screen.getByText('Steve')).toBeVisible()
    expect(screen.getByText('配置项: mode · from: survival')).toBeVisible()
  })
})

describe('CmdBody（命令历史表体）', () => {
  it('失败行直接给出首行原因，详情保留含换行的完整回复', async () => {
    const user = userEvent.setup()
    const response = '未找到玩家\n请核对 Steve 是否在线'
    render(
      <table>
        <CmdBody cmds={[makeCmd({ success: false, response })]} />
      </table>,
    )
    expect(screen.getByText('未找到玩家')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /查看详情 命令详情/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/请核对 Steve 是否在线/).textContent).toBe(response)
  })

  it.each([
    [null, '未记录回执，请先核对执行结果'],
    ['', '收到了游戏回复，未记录正文'],
  ] as const)('失败且回复为 %s：明确记录边界，不猜测原因', (response, evidence) => {
    render(
      <table>
        <CmdBody cmds={[makeCmd({ success: false, response })]} />
      </table>,
    )
    expect(screen.getByText(evidence)).toBeVisible()
  })

  it('命令详情包含服务器、命令、结果与耗时，重发仍是独立行内动作', async () => {
    const user = userEvent.setup()
    const onReplay = vi.fn()
    const cmd = makeCmd({ command: 'say hello', response: '已发送' })
    render(
      <table>
        <CmdBody cmds={[cmd]} serverNames={new Map([['demo', '生存服']])} onReplay={onReplay} />
      </table>,
    )

    const detailsButton = screen.getByRole('button', { name: '查看详情 命令详情 say hello' })
    await user.click(detailsButton)
    const dialog = within(screen.getByRole('dialog', { name: '命令详情' }))
    expect(dialog.getByText('生存服')).toBeVisible()
    expect(dialog.getByText('say hello')).toBeVisible()
    expect(dialog.getByText('游戏已响应')).toBeVisible()
    expect(dialog.getByText('12ms')).toBeVisible()
    expect(dialog.queryByRole('button', { name: '重发命令 say hello' })).not.toBeInTheDocument()

    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: '重发命令 say hello' }))
    expect(onReplay).toHaveBeenCalledWith(cmd)
  })

  it('无回执行只说明命令已投递，不确认执行', () => {
    render(
      <table>
        <CmdBody cmds={[makeCmd({ success: true })]} />
      </table>,
    )
    expect(screen.getByText('仅投递（未确认执行）')).toBeVisible()
  })
})
