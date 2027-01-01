import {
  useCallback,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefCallback,
} from 'react'
import { nextRadioIndex } from '@/lib/radio-group'

/**
 * 自定义单选组（`role="radiogroup"` + `role="radio"`）的接线层。
 * 键盘模型本体在 lib/radio-group.ts（纯函数、可单测），这里只负责接到 DOM：
 * - roving tabindex：Tab 进入时落在选中项，无选中时落首项；组内仅当前停靠点可 Tab 到达。
 * - 方向键/Home/End：默认移动即选中、焦点跟随（ARIA APG radio group 语义）；
 *   无选中时首次方向键落在首项本身（APG「未选中则焦点落在第一个」）。
 *   `selectOnFocus: false` 时只移动焦点、不触发 onChange，选择交给按钮原生激活
 *   （点击/Enter/Space）——选项本身会发送命令时，方向键不能顺带执行
 * - 与单选组无关的键一律放行（Tab 不能被吞，否则键盘用户被困在组里）
 *
 * 用法：`<div {...groupProps}>` 内每个可选项 `<button {...itemProps(i)} />`；
 * Chip 也支持（其 props 已含这三项 radio 语义）。
 */
export interface RadioGroupItemProps {
  role: 'radio'
  'aria-checked': boolean
  tabIndex: number
  ref: RefCallback<HTMLButtonElement>
}

/** 方向键：无选中时按「从组外进入」处理，故与 Home/End 的绝对落点区分开 */
const ARROW_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'])

interface UseRadioGroupOptions<T> {
  /** 组的可访问名（读屏播报「<名>，单选组」） */
  label: string
  /** 当前选中值；null 表示无选中（合法状态，如可清空的快捷筛选） */
  value: T | null
  values: readonly T[]
  onChange: (value: T) => void
  /** 方向键是否顺带选中；false 时只移动焦点（Enter/Space 或点击才触发选择） */
  selectOnFocus?: boolean
}

export function useRadioGroup<T>({
  label,
  value,
  values,
  onChange,
  selectOnFocus = true,
}: UseRadioGroupOptions<T>) {
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])

  const selectedIndex = values.findIndex((v) => v === value)
  const [focused, setFocused] = useState(-1)
  // 手动激活时焦点和选中值相互独立。离组后 Tab 再次进入才回到选中项。
  const activeIndex =
    !selectOnFocus && focused >= 0 && focused < values.length ? focused : Math.max(0, selectedIndex)
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    setFocused(itemRefs.current.findIndex((item) => item === event.target))
  }
  const onBlur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(-1)
  }

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      const next =
        selectOnFocus && selectedIndex < 0 && values.length > 0 && ARROW_KEYS.has(e.key)
          ? 0
          : nextRadioIndex(e.key, activeIndex, values.length)
      if (next === null) return
      e.preventDefault()
      if (selectOnFocus) {
        // nextRadioIndex 已保证落点在 [0, values.length)（空组返回 null，上面已拦）
        onChange(values[next] as T)
      }
      itemRefs.current[next]?.focus()
    },
    [selectedIndex, activeIndex, values, onChange, selectOnFocus],
  )

  return {
    groupProps: {
      role: 'radiogroup' as const,
      'aria-label': label,
      onKeyDown,
      ...(!selectOnFocus && { onFocus, onBlur }),
    },
    itemProps: (index: number): RadioGroupItemProps => ({
      role: 'radio',
      'aria-checked': values[index] === value,
      tabIndex: index === activeIndex ? 0 : -1,
      ref: (el) => {
        itemRefs.current[index] = el
      },
    }),
  }
}
