/**
 * 危险语义色「唯一声明源＝变体」契约
 *
 * 背景：危险按钮的着色（描边 + 文字，浅档另加悬停底）只在 `components/ui/button.tsx` 的
 * variant 里声明一份。调用点若写 `variant="outline"` + `className="border-mcs-error-border
 * text-mcs-error-fg …"`，双轨并存时改一次危险色必然静默掉队，
 * 而对比度门禁只看 token 定义、结构上发现不了这类绕过。
 *
 * 本用例守两件事（新增危险按钮时请在此补一条）：
 * 1. 两档危险变体各自的语义边界：实底档常驻危险底，浅档只在悬停出现危险底；
 * 2. 已收编的调用点不得回退成手写色类。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Button, buttonVariants } from '@/components/ui/button'

/** 契约用例：直接读源码断言，不走渲染 */
const WEB_DIR = join(import.meta.dirname, '..', '..', '..', '..')

function tokens(className: string): string[] {
  return className.split(/\s+/).filter(Boolean)
}

/** 弱档危险描边：25% 装饰线，不得作为控件边界（`-strong` 是它的后缀扩展，须排除） */
const WEAK_ERROR_BORDER = /border-mcs-error-border(?!-strong)/

/** 浅档现场：低频危险次操作（删除 / 踢出 / 清空背包 / 告警条内的修复动作） */
const SHALLOW_CALL_SITES = [
  'src/features/players/components/batch-bar.tsx',
  'src/features/players/components/overview-actions.tsx',
  'src/features/webhooks/webhook-page.tsx',
  // 插件页批量删除：曾在 outline 上手写 text-mcs-error-fg（双轨并存）。门禁第 28 条只拦
  // 「弱档危险描边 + 按钮语义同行」，纯文字色绕得过它（CTA 配额逐页重验时发现）。
  // 注意本表两条断言的**实际守备面**（既有条目同样如此）：
  //   ① `toContain('variant="destructive-outline"')` —— 全文件子串检查：只要文件里**还有**
  //      一处用了该变体即通过，故它挡不住「本按钮手写、别处用变体」的混合态；
  //   ② WEAK_ERROR_BORDER —— 只查**弱档危险描边**，对「仅手写文字色」零覆盖。
  // 净效果＝能挡住本按钮被退回旧写法的逐字回退，挡不住同文件内的混合态。
  // 那类「仅文字色的双轨」目前无静态守卫（门禁与用例都不覆盖），由审查把关。
  'src/features/plugins/plugins-page.tsx',
]

describe('危险按钮变体（唯一声明源）', () => {
  it('浅档 destructive-outline：危险描边 + 危险文字，危险底只在悬停出现（明暗两态都成立）', () => {
    const cls = tokens(buttonVariants({ variant: 'destructive-outline' }))
    expect(cls).toContain('border-mcs-error-border-strong')
    expect(cls).toContain('text-mcs-error-fg')
    expect(cls).toContain('hover:bg-mcs-state-hover-error')
    // 悬停必须走覆盖层档，不得回落到内容面 tint（*-bg-subtle 承载文字，按
    // 「交互悬浮只走覆盖层」不得当 hover 态用——基座破例会被调用点忠实复制）
    expect(cls).not.toContain('hover:bg-mcs-error-bg-subtle')
    // 面与中性次操作同源（--mcs-bg-secondary 即 chip 面），不因换档而退掉按钮面
    expect(cls).toContain('bg-mcs-bg-secondary')
    // 面档必须走 token：dark: 前缀类在 ui/ 外被门禁拦，且它排在 hover:* 之后会吃掉悬停危险底
    expect(cls.filter((c) => c.startsWith('dark:'))).toEqual([])
    // 浅档的边界：不得常驻危险底、不得带实底档的辉光（否则低频次操作被升格成实底红）
    expect(cls).not.toContain('bg-mcs-error-bg-subtle')
    expect(cls).not.toContain('hover:shadow-mcs-glow-error')
  })

  it('实底档 destructive 与浅档分工不重叠：常驻危险底 + 辉光', () => {
    const solid = tokens(buttonVariants({ variant: 'destructive' }))
    expect(solid).toContain('bg-mcs-error-bg-subtle')
    expect(solid).toContain('border-mcs-error-border-strong')
    expect(solid).toContain('hover:shadow-mcs-glow-error')
    expect(solid).not.toContain('border-mcs-error-border')
  })

  it('主 CTA：平涂 + hover 换底色，悬停不得抹掉常驻高光', () => {
    const cls = tokens(buttonVariants({ variant: 'default' }))
    expect(cls).toContain('bg-mcs-accent')
    expect(cls).toContain('hover:bg-mcs-accent-hover')
    expect(cls).toContain('shadow-mcs-accent-button')
    expect(cls).not.toContain('mcs-bg-accent-gradient')
    // hover 不得改写整段 box-shadow（会连常驻顶高光一起抹掉）
    expect(cls.some((c) => c.startsWith('hover:shadow-'))).toBe(false)
  })

  it('渲染时 data-variant 落到 DOM（结构可断言，不依赖色值计算）', () => {
    render(<Button variant="destructive-outline">删除</Button>)
    const btn = screen.getByRole('button', { name: '删除' })
    expect(btn).toHaveAttribute('data-variant', 'destructive-outline')
    expect(tokens(btn.className)).toContain('border-mcs-error-border-strong')
  })

  it('服务器卡「停止」走实底档（中断服务的后果重于导航）', () => {
    const code = readFileSync(
      join(WEB_DIR, 'src/features/instances/components/instance-cards.tsx'),
      'utf-8',
    )
    expect(code).toContain('variant="destructive"')
  })

  it.each(SHALLOW_CALL_SITES)('%s 走浅档变体，未回退手写危险描边', (relPath) => {
    const code = readFileSync(join(WEB_DIR, relPath), 'utf-8')
    expect(code).toContain('variant="destructive-outline"')
    expect(WEAK_ERROR_BORDER.test(code), `${relPath} 仍手写弱档危险描边`).toBe(false)
  })

  it('降级横幅走 NoticeBannerAction，未回退手写危险描边', () => {
    // 它不再直接写变体名：横幅动作的配方已收进 notice-banner 基座，同屏的页级
    // 失败横幅与它必须长出同一个按钮，故这里断言的是「用了那个唯一入口」
    const code = readFileSync(join(WEB_DIR, 'src/layouts/degradation-banners.tsx'), 'utf-8')
    expect(code).toContain('<NoticeBannerAction')
    expect(WEAK_ERROR_BORDER.test(code), '降级横幅仍手写弱档危险描边').toBe(false)
  })
})
