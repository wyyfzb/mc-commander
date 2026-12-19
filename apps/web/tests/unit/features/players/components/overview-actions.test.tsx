import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Player } from '@/api/types'
import { OverviewActions } from '@/features/players/components/overview-actions'
import { mockPlayers } from '@tests/support/handlers'

function renderActions(
  mode: 'overview' | 'actions',
  overrides: Partial<Player> = {},
  reasons: {
    listWriteDisabledReason?: string
    commandWriteDisabledReason?: string
    running?: boolean
  } = {},
) {
  const player = { ...mockPlayers[0]!, ...overrides }
  const callbacks = {
    requestAction: vi.fn<Parameters<typeof OverviewActions>[0]['requestAction']>(),
    onSendMessage: vi.fn(),
    onOpenBanDialog: vi.fn(),
    onManage: vi.fn(),
    listWriteDisabledReason: reasons.listWriteDisabledReason,
    commandWriteDisabledReason: reasons.commandWriteDisabledReason,
  }
  render(
    <OverviewActions
      mode={mode}
      player={player}
      running={Boolean(reasons.running)}
      {...callbacks}
    />,
  )
  return { player, ...callbacks }
}

describe('OverviewActions 操作层级', () => {
  it('概览直达治疗、喂饱、发消息和权限入口，处置不占概览', async () => {
    const user = userEvent.setup()
    const props = renderActions('overview')
    expect(screen.queryByRole('button', { name: '踢出' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '治疗' }))
    expect(props.requestAction).toHaveBeenCalledWith({
      label: '治疗',
      request: { kind: 'command', command: 'effect give Steve minecraft:instant_health 1 255' },
      successText: '已向 Steve 发送治疗命令',
    })
    await user.click(screen.getByRole('button', { name: '喂饱' }))
    expect(props.requestAction).toHaveBeenLastCalledWith({
      label: '喂饱',
      request: { kind: 'command', command: 'effect give Steve minecraft:saturation 30 255' },
      successText: '已向 Steve 发送喂饱命令',
    })
    const message = screen.getByRole('button', { name: '发消息' })
    await user.click(message)
    expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(message)
    await user.click(screen.getByRole('button', { name: '权限与处置' }))
    expect(props.onManage).toHaveBeenCalledTimes(1)
  })

  it('操作页分别呈现权限、处置及后果，封禁传递被选玩家', async () => {
    const user = userEvent.setup()
    const props = renderActions('actions')
    const permissions = screen.getByRole('group', { name: '权限与白名单' })
    expect(within(permissions).getByRole('button', { name: '取消 OP' })).toBeEnabled()
    expect(within(permissions).getByRole('button', { name: '加入白名单' })).toBeEnabled()
    const danger = screen.getByRole('group', { name: '管理处置' })
    expect(danger).toHaveTextContent('清空会永久删除背包物品')
    expect(danger).toHaveTextContent('踢出会断开连接但允许重连')
    expect(danger).toHaveTextContent('封禁期间玩家无法连接')
    for (const name of ['清空背包', '踢出', '封禁…']) {
      expect(within(danger).getByRole('button', { name })).toBeEnabled()
    }
    await user.click(within(danger).getByRole('button', { name: '封禁…' }))
    expect(props.onOpenBanDialog).toHaveBeenCalledExactlyOnceWith(props.player)
  })

  it('游戏模式键盘可达并禁用当前模式', async () => {
    const user = userEvent.setup()
    const { requestAction } = renderActions('actions', { gameMode: 'survival' })
    const trigger = screen.getByRole('button', { name: '游戏模式' })
    trigger.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('menuitem', { name: /创造/ })).toBeInTheDocument()
    const current = screen.getByRole('menuitem', { name: /生存/ })
    expect(current).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(current)
    expect(requestAction).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
  })

  it.each(['overview', 'actions'] as const)('%s 离线时在线命令禁用，处置入口和名单独立', (mode) => {
    renderActions(mode, { isOnline: false, isOp: false })
    for (const name of ['治疗', '喂饱', '发消息'])
      expect(screen.getByRole('button', { name })).toBeDisabled()
    if (mode === 'overview') {
      expect(screen.getByRole('button', { name: '权限与处置' })).toBeEnabled()
    } else {
      for (const name of ['清空背包', '踢出', '游戏模式'])
        expect(screen.getByRole('button', { name })).toBeDisabled()
      for (const name of ['设为 OP', '加入白名单', '封禁…'])
        expect(screen.getByRole('button', { name })).toBeEnabled()
    }
  })

  it('仅有名单通道时可以踢出，不能发游戏命令', () => {
    renderActions('actions', {}, { commandWriteDisabledReason: '需要 RCON 连接' })
    expect(screen.getByRole('button', { name: '踢出' })).toBeEnabled()
    for (const name of ['游戏模式', '清空背包', '治疗', '喂饱', '发消息']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByText(/需要 RCON 连接/)).toBeVisible()
  })

  it('请求进行中时所有提交入口禁用，避免同一实例重复提交', () => {
    renderActions('actions', { isOnline: true }, { running: true })
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
  })
})
