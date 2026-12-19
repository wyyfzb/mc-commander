/**
 * PlayerRow —— 玩家表格行
 *
 * 行点击只服务指针便利（整行可点）；**键盘/读屏入口是玩家名列的详情按钮**：
 * `<table>` 祖先下的 `<tr>` 只允许 `row` 角色（ARIA in HTML），加交互角色会
 * 把行从表格结构中摘出去，故行本身不聚焦、不处理按键——否则读屏用户既得不到
 * 可激活语义，又要在每行多停一个 Tab 位。
 */
import { flexRender } from '@tanstack/react-table'
import type { Row } from '@tanstack/react-table'
import { cn } from '@/lib/utils'
import type { Player } from '@/api/types'
import { ROW_HEIGHT, SELECTED_ROW, features } from './player-table-config'

export function PlayerRow({
  row,
  selected,
  onOpenDetail,
}: {
  row: Row<typeof features, Player>
  selected: boolean
  onOpenDetail: (name: string) => void
}) {
  const p = row.original
  return (
    <tr
      className={cn(
        'cursor-pointer border-b border-mcs-border-subtle transition-colors',
        selected ? SELECTED_ROW : 'hover:bg-mcs-state-hover active:bg-mcs-state-pressed',
      )}
      style={{ height: ROW_HEIGHT }}
      onClick={(event) => {
        // 浮层挂在 body 下，但其点击仍沿 React 树冒泡到行。
        const target = event.target
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest('button')
        )
          return
        onOpenDetail(p.name)
      }}
    >
      {row.getVisibleCells().map((cell) => (
        <td
          key={cell.id}
          className={cn(
            'whitespace-nowrap px-2 first:pl-3 last:pr-3',
            (cell.column.id === 'ping' ||
              cell.column.id === 'onlineDuration' ||
              cell.column.id === 'totalPlayTime' ||
              cell.column.id === 'actions') &&
              'text-right',
          )}
          onClick={(e) => {
            // 选择列与操作列不触发行点击
            if (cell.column.id === 'actions' || cell.column.id === 'select') e.stopPropagation()
          }}
        >
          {flexRender(cell.column.columnDef.cell, cell.getContext())}
        </td>
      ))}
    </tr>
  )
}
