import type { CSSProperties, ElementType, ReactNode, Ref } from 'react'
import { cn } from '@/lib/utils'

/** 工作区卡片与入口主面分别控制外沿和投影。父卡内的分区可用 plain，保留语义与内距。 */

const CARD_SURFACE = {
  card: 'rounded-mcs-md border border-mcs-border-container bg-mcs-bg-muted shadow-mcs-card',
  access: 'rounded-mcs-lg border border-mcs-border-container bg-mcs-bg-muted shadow-mcs-raised',
  plain: '',
} as const

/**
 * 卡片内距档位表（唯一声明处）。只收**卡片自己的**档位——Card 承载的是卡片面，
 * 卡内的工具条 / 嵌块 / 代码块不是卡片面，它们的内距不归这里管。
 *
 * 命名按角色不按像素：选档时问的是「这张卡多重」，不是「我要几 px」。
 * 间距无门禁（口径＝审查时判），本表是规范不是拦截。
 */
export const CARD_SIZE_CLASSES = {
  /** 大面板：AppShell 级区块 */
  panel: 'p-6',
  /** 标准卡（不写 `size` 即此档） */
  default: 'p-4',
  /** 紧凑卡 */
  compact: 'p-3',
  /** 面壳：卡片面里装的是自带内距的结构（表格/列表/分栏），内距由子元素自己给——不是「不要内距」 */
  flush: '',
} as const

export type CardSize = keyof typeof CARD_SIZE_CLASSES

type CardElement = 'section' | 'div' | 'main' | 'button'

interface CardProps {
  as?: CardElement
  className?: string
  children?: ReactNode
  /** 页内锚点目标（如从异常入口定位到某张卡） */
  id?: string
  /** 工作区卡片、独立入口面或父卡内的无底分区。 */
  surface?: keyof typeof CARD_SURFACE
  /** 默认使用标准内距；表格等自带内距的内容用 flush。 */
  size?: CardSize
  /** 透传 role、aria 属性、tabIndex 等：交互型卡片（单选组成员）的语义由调用点持有 */
  role?: string
  'aria-label'?: string
  'aria-checked'?: boolean
  'aria-live'?: 'off' | 'assertive' | 'polite'
  'aria-busy'?: boolean
  tabIndex?: number
  type?: 'button' | 'submit' | 'reset'
  style?: CSSProperties
  title?: string
  onClick?: () => void
  ref?: Ref<HTMLElement>
  /** 任意 data-* 钩子（测试与 e2e 定位依赖，基座不得吞掉） */
  [key: `data-${string}`]: unknown
}

export function Card({
  as = 'section',
  surface = 'card',
  size = 'default',
  className,
  children,
  ...rest
}: CardProps) {
  const Tag = as as ElementType
  return (
    <Tag className={cn(CARD_SURFACE[surface], CARD_SIZE_CLASSES[size], className)} {...rest}>
      {children}
    </Tag>
  )
}

/**
 * 卡片标题行（标题 + 右侧角标/操作）。
 * 只固定「横向 + 垂直居中」：对齐方式（justify-between / ml-auto）、间距、分隔线与
 * 内边距按各卡内容走，钉死 justify-between 会把「图标 + 标题 + ml-auto 操作」推散。
 */
export function CardHeader({ className, children }: { className?: string; children?: ReactNode }) {
  return <header className={cn('flex items-center', className)}>{children}</header>
}

/**
 * 卡片标题的角色轴档位表（角色由「这段文字承担什么」决定，与卡片视觉样式无关）：
 * `heading` = 区块/内容标题，占标题档；`label` = 数据卡（KPI/指标卡）的标签行，只占标签档。
 * 单档基座会把真区块标题压到与标签行同级，同屏只剩页头与正文两档可辨（区块与卡片标题取 lg）。命名取 variant 而非 role：role 在 JSX 里是 ARIA 属性名，同名会与
 * 透传语义混淆。门禁第 23 条从本表读档并按调用点 variant 分类，改表即改口径。
 */
const CARD_TITLE_TIER = {
  heading: 'text-mcs-lg',
  label: 'text-mcs-sm',
} as const

/**
 * 各角色的字重与文字色（字号档在 CARD_TITLE_TIER，两表合起来才是完整配方）。
 * 基座是配方的唯一声明处：仓内手写的 `h3 text-mcs-lg` 与基座 heading 必须三项同配方，
 * 否则「同一个 lg 档」会有两套观感，调用点迁入基座也不再是零视觉变化。
 * label 是数据卡标签行，必须弱于同卡的数值：字重与文字色都不得升到 heading 档。
 */
const CARD_TITLE_RECIPE = {
  heading: 'font-semibold text-mcs-text-default',
  label: 'font-medium text-mcs-text-muted',
} as const

/**
 * 卡片标题文字（默认 h3 = 页头 h2 之下的卡片标题档）。
 * 元素语义（as）与层级（className 覆盖基座档）仍由调用点持有：钉死单一层级会让卡片标题
 * 与页头抢级或与子面板并列。
 */
export function CardTitle({
  as: Tag = 'h3',
  variant = 'heading',
  className,
  children,
}: {
  as?: 'h2' | 'h3' | 'h4'
  /** heading = 区块/内容标题（默认）；label = 数据卡标签行 */
  variant?: keyof typeof CARD_TITLE_TIER
  className?: string
  children?: ReactNode
}) {
  return (
    <Tag className={cn(CARD_TITLE_TIER[variant], CARD_TITLE_RECIPE[variant], className)}>
      {children}
    </Tag>
  )
}

/**
 * 卡片内容体槽位（标题行之外的内容）。
 * 刻意零默认类：内容档位各卡不同（`px-4 py-2` / `flex flex-col px-4` / `p-3`），
 * 基座代办即改掉调用点布局；它的价值是给「哪一块是卡片内容体」一个稳定锚点。
 */
export function CardBody({ className, children }: { className?: string; children?: ReactNode }) {
  return <div className={cn(className)}>{children}</div>
}
