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
  it('操作在途：没有右上角关闭入口，取消、Esc 和遮罩均不能关闭', async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog(true)

    expect(screen.queryByRole('button', { name: '关闭弹窗' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    await user.keyboard('{Escape}')
    await user.click(document.querySelector('[data-slot="dialog-overlay"]')!)

    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('空闲：右上角按钮可以关闭', async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog(false)

    await user.click(screen.getByRole('button', { name: '关闭弹窗' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('空闲：Esc 可以关闭（不把「在途保护」变成永久锁死）', async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog(false)

    await user.keyboard('{Escape}')

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
