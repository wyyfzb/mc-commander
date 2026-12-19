import { createContext, useContext, useRef } from 'react'
import { Ban, Eye, Gift, MoreHorizontal, Send, ShieldCheck, ShieldX, UserX } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import type { Player } from '@/api/types'
import type { PlayerDetailTab } from '../store'
import {
  kickAction,
  opAction,
  whitelistAction,
  type useSinglePlayerActions,
} from './overview-actions'

// 操作状态独立于列定义，弹窗开合时不重建表格单元格和菜单触发器。
export const PlayerRowActions = createContext<
  | (Pick<ReturnType<typeof useSinglePlayerActions>, 'requestAction' | 'running'> & {
      listWriteDisabledReason: string | undefined
      commandWriteDisabledReason: string | undefined
    })
  | null
>(null)

interface PlayerRowMenuProps {
  player: Player
  onOpenDetail: (name: string, tab?: PlayerDetailTab) => void
  onOpenBan: (player: Player) => void
}

export function PlayerRowMenu({ player: p, onOpenDetail, onOpenBan }: PlayerRowMenuProps) {
  const actions = useContext(PlayerRowActions)
  const trigger = useRef<HTMLButtonElement>(null)
  const openingDialog = useRef(false)
  if (!actions) throw new Error('玩家菜单必须在玩家列表中使用')
  const op = opAction(p)
  const whitelist = whitelistAction(p)
  const kick = kickAction(p)

  // Radix 在菜单退场后才还焦，不能抢走新弹窗的焦点。
  function openDialog(open: () => void) {
    openingDialog.current = true
    open()
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon-sm"
          aria-label={`${p.name} 操作菜单`}
          disabled={actions.running}
        >
          <MoreHorizontal aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (openingDialog.current) event.preventDefault()
          openingDialog.current = false
        }}
      >
        <DropdownMenuItem onSelect={() => openDialog(() => onOpenDetail(p.name, 'overview'))}>
          <Eye aria-hidden />
          详情
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!p.isOnline}
          onSelect={() => openDialog(() => onOpenDetail(p.name, 'teleport'))}
        >
          <Send aria-hidden />
          传送
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!p.isOnline}
          onSelect={() => openDialog(() => onOpenDetail(p.name, 'give'))}
        >
          <Gift aria-hidden />
          给予物品
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={Boolean(actions.listWriteDisabledReason)}
          aria-description={actions.listWriteDisabledReason}
          title={actions.listWriteDisabledReason}
          onSelect={() => {
            if (!actions.listWriteDisabledReason) {
              openDialog(() => actions.requestAction(op, trigger.current))
            }
          }}
        >
          {p.isOp ? <ShieldX aria-hidden /> : <ShieldCheck aria-hidden />}
          {op.label}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={Boolean(actions.listWriteDisabledReason)}
          aria-description={actions.listWriteDisabledReason}
          title={actions.listWriteDisabledReason}
          onSelect={() => {
            if (!actions.listWriteDisabledReason) actions.requestAction(whitelist)
          }}
        >
          {p.isWhitelisted ? <ShieldX aria-hidden /> : <ShieldCheck aria-hidden />}
          {whitelist.label}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={!p.isOnline || Boolean(actions.listWriteDisabledReason)}
          aria-description={actions.listWriteDisabledReason}
          title={actions.listWriteDisabledReason}
          onSelect={() => {
            if (!actions.listWriteDisabledReason) {
              openDialog(() => actions.requestAction(kick, trigger.current))
            }
          }}
        >
          <UserX aria-hidden />
          {kick.label}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={Boolean(actions.listWriteDisabledReason)}
          aria-description={actions.listWriteDisabledReason}
          title={actions.listWriteDisabledReason}
          onSelect={() => {
            if (!actions.listWriteDisabledReason) openDialog(() => onOpenBan(p))
          }}
        >
          <Ban aria-hidden />
          封禁…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
