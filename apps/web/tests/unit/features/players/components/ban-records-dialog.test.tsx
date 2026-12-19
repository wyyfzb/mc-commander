/**
 * 封禁记录弹窗的状态文案。
 *
 * 承重点：**过期与解封不是一回事**——一条记录是「被时间结束」还是「有人解封」，用户据此判断
 * 「要不要再处理」。官方封禁条目带上 `expires` 后，历史里会真出现「自己到期」的记录
 * （读侧若一律当永久，该分支到不了）。
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { BanRecordsDialog } from '@/features/players/components/ban-records-dialog'
import { ApiError, NetworkError } from '@/api/client'
import { ErrorCode } from '@/api/errors'
import type { BanRecord } from '@/api/types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
const usePlayerBans = vi.fn()
vi.mock('@/features/players/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/players/queries')>()),
  usePlayerBans: () => usePlayerBans(),
}))

function ban(overrides: Partial<BanRecord> = {}): BanRecord {
  return {
    targetType: 'player',
    target: 'Steve',
    reason: '测试',
    isActive: true,
    isPermanent: false,
    expiresAt: null,
    expired: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  }
}

function renderDialog(bans: BanRecord[], onAction = vi.fn(async () => {})) {
  usePlayerBans.mockReturnValue({ data: bans, isLoading: false, isError: false })
  const dialog = (reason?: string) => (
    <BanRecordsDialog
      instanceId="inst-1"
      open
      listWriteDisabledReason={reason}
      onOpenChange={() => {}}
      onAction={onAction}
    />
  )
  const { rerender } = render(dialog())
  return (reason?: string) => rerender(dialog(reason))
}

describe('BanRecordsDialog 解封确认', () => {
  beforeEach(() => vi.clearAllMocks())

  it('确认时失去写入能力：说明原因并阻止提交，恢复后可继续', async () => {
    const onAction = vi.fn(async () => {})
    const updateReason = renderDialog([ban()], onAction)
    fireEvent.click(screen.getByRole('button', { name: '解封' }))
    updateReason('请等待服务器就绪')
    const confirm = screen.getByRole('button', { name: '确认解封' })
    expect(screen.getByText('请等待服务器就绪')).toBeInTheDocument()
    expect(confirm).toBeDisabled()
    fireEvent.click(confirm)
    expect(onAction).not.toHaveBeenCalled()
    updateReason()
    fireEvent.click(confirm)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已解封 Steve'))
  })

  it('IP 解封只发一次，在途时按 Esc 不关闭确认，收到回执后才关闭', async () => {
    const user = userEvent.setup()
    let finish!: () => void
    const onAction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    renderDialog([ban({ targetType: 'ip', target: '192.0.2.7' })], onAction)
    await user.click(screen.getByRole('button', { name: '解封' }))
    await user.click(screen.getByRole('button', { name: '确认解封' }))
    await user.keyboard('{Escape}')
    const pending = screen.getByRole('button', { name: '处理中…' })
    expect(pending).toBeDisabled()
    fireEvent.click(pending)
    expect(onAction).toHaveBeenCalledExactlyOnceWith({
      kind: 'pardonTarget',
      playerName: '192.0.2.7',
      targetType: 'ip',
    })
    expect(toast.success).not.toHaveBeenCalled()
    finish()
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '解封IP' })).not.toBeInTheDocument(),
    )
    expect(toast.success).toHaveBeenCalledWith('已解封 192.0.2.7')
  })

  it.each([
    new NetworkError('网络中断'),
    new ApiError(ErrorCode.COMMAND_UNCONFIRMED, 503, '', null),
  ])('丢失回执时提示核对记录，不报失败或留在重发入口：%s', async (error) => {
    renderDialog(
      [ban()],
      vi.fn(async () => {
        throw error
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: '解封' }))
    fireEvent.click(screen.getByRole('button', { name: '确认解封' }))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringMatching(/解封结果未确认.*核对 Steve 的封禁记录/),
      ),
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: '解封玩家' })).not.toBeInTheDocument()
  })

  it('明确失败显示原因并保留确认，可就地重试', async () => {
    const onAction = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new ApiError(ErrorCode.COMMAND_REJECTED, 400, '游戏拒绝了请求', null))
    renderDialog([ban()], onAction)
    fireEvent.click(screen.getByRole('button', { name: '解封' }))
    fireEvent.click(screen.getByRole('button', { name: '确认解封' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('解封失败：游戏拒绝了请求'))
    expect(toast.warning).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认解封' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已解封 Steve'))
  })
})

const DAY = 86_400_000
const HOUR = 3_600_000

describe('BanRecordsDialog 状态文案', () => {
  it('生效中的临时封禁：显示剩余时间', () => {
    renderDialog([ban({ expiresAt: Date.now() + 2 * DAY + 3 * HOUR })])

    expect(screen.getByText(/剩2天/)).toBeInTheDocument()
  })

  it('永久封禁：显示永久封禁', () => {
    renderDialog([ban({ isPermanent: true, expiresAt: null })])

    expect(screen.getByText('永久封禁')).toBeInTheDocument()
  })

  it('服务端判定为到期结束：说「已到期」，不说「已解封」', () => {
    renderDialog([ban({ isActive: false, expiresAt: Date.now() - DAY, expired: true })])

    expect(screen.getByText('已到期')).toBeInTheDocument()
    expect(screen.queryByText('已解封')).not.toBeInTheDocument()
  })

  it('提前解封的临时封禁：说「已解封」，不说「已到期」', () => {
    renderDialog([ban({ isActive: false, expiresAt: Date.now() + DAY })])

    expect(screen.getByText('已解封')).toBeInTheDocument()
    expect(screen.queryByText('已到期')).not.toBeInTheDocument()
  })

  it('提前解封、且原到期时间后来也过了：仍说「已解封」——结束原因不由时间猜', () => {
    renderDialog([ban({ isActive: false, expiresAt: Date.now() - DAY })])

    expect(screen.getByText('已解封')).toBeInTheDocument()
    expect(screen.queryByText('已到期')).not.toBeInTheDocument()
  })

  it('永久封禁被解封：说「已解封」（它没有到期时间）', () => {
    renderDialog([ban({ isActive: false, isPermanent: true, expiresAt: null })])

    expect(screen.getByText('已解封')).toBeInTheDocument()
    expect(screen.queryByText('已到期')).not.toBeInTheDocument()
  })

  it('记录读取失败时可就地重试，不把失败说成空名单', () => {
    const refetch = vi.fn()
    usePlayerBans.mockReturnValueOnce({ isError: true, isLoading: false, refetch })
    renderDialog([])
    expect(screen.queryByText(/暂无封禁记录/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('一条记录都没有：给空态而不是空白列表', () => {
    renderDialog([])

    expect(screen.getByText(/暂无封禁记录/)).toBeInTheDocument()
  })

  it('谁封的：原版条目带 source 时标出来', () => {
    renderDialog([ban({ source: 'Rcon' })])

    expect(screen.getByText(/封禁来源：Rcon/)).toBeInTheDocument()
  })

  it('旧封禁文件没有 source：不显示来源行，也不拿别的东西顶替', () => {
    renderDialog([ban({ source: null })])

    expect(screen.getByText('测试')).toBeInTheDocument() // 记录本身照常渲染
    expect(screen.queryByText(/封禁来源/)).not.toBeInTheDocument()
  })
})
