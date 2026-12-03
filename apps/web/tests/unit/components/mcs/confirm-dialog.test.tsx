/**
 * ConfirmDialog 关闭语义：操作在途时 Esc 不得关闭。
 *
 * 这条路径只有接上 `loading` 后才可达；旧条件写反（`!loading`）时，
 * 用户在回退/删除请求发出后按 Esc 关掉对话框，会以为已取消，而请求仍在执行。
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'

function renderDialog(loading: boolean) {
  const onOpenChange = vi.fn()
  render(
    <ConfirmDialog
      open
      loading={loading}
      onOpenChange={onOpenChange}
      title="确认执行？"
      description="这会覆盖当前文件。"
      confirmText="执行"
      onConfirm={() => {}}
    />,
  )
  return { onOpenChange }
}

describe('ConfirmDialog 关闭语义', () => {
  it('操作在途（loading）：Esc 不关闭对话框，也不能点取消', async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog(true)

    await user.keyboard('{Escape}')

    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
  })

  it('空闲：Esc 可以关闭（不把「在途保护」变成永久锁死）', async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog(false)

    await user.keyboard('{Escape}')

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
