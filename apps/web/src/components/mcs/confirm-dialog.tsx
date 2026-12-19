import type { ComponentProps, ReactElement, ReactNode } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { LoadingButton } from '@/components/mcs/loading-button'

/**
 * ConfirmDialog —— Tasteful Friction 分级确认
 * - danger：破坏性操作（停止服务器等）确认按钮走 destructive 深红实底
 * - warning：不可逆提示小字（「此操作不可撤销」）
 * - children：自定义内容插槽（表单类确认，如消息输入）
 * - 关闭弹窗不会取消请求；在途时仅允许调用方根据执行结果收起弹窗。
 */
interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
  loading?: boolean
  onConfirm: () => void
  /** 取消时回调（EULA"不同意"场景需写回服务端） */
  onCancel?: () => void
  /** 不可逆提示（description 下方 warning 色小字） */
  warning?: string
  /** 自定义内容（DialogHeader 与 DialogFooter 之间） */
  children?: ReactNode
  /** 确认按钮禁用（危险确认输入不匹配等；loading 优先） */
  confirmDisabled?: boolean
  /** 由 Radix 关联触发按钮，取消后将焦点还给该按钮。 */
  trigger?: ReactElement
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>['onCloseAutoFocus']
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
  loading = false,
  onConfirm,
  onCancel,
  warning,
  children,
  confirmDisabled = false,
  trigger,
  onCloseAutoFocus,
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || !loading) onOpenChange(next)
      }}
    >
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        className="sm:max-w-sm"
        showCloseButton={!loading}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        {warning && <p className="text-mcs-xs text-mcs-warning-fg">{warning}</p>}
        <DialogFooter className="flex-col">
          <Button
            variant="outline"
            onClick={() => {
              onCancel?.()
              onOpenChange(false)
            }}
            disabled={loading}
          >
            {cancelText}
          </Button>
          {danger ? (
            <LoadingButton
              variant="destructive"
              loading={loading}
              loadingText="处理中…"
              onClick={onConfirm}
              disabled={confirmDisabled}
            >
              {confirmText}
            </LoadingButton>
          ) : (
            <LoadingButton
              loading={loading}
              loadingText="处理中…"
              onClick={onConfirm}
              disabled={confirmDisabled}
            >
              {confirmText}
            </LoadingButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
