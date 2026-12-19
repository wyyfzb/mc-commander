import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { HeartsArmor } from '@/features/players/components/hearts-armor'

describe('HeartsArmor 渲染语义', () => {
  it('满血满甲：aria-label 含精确值 + 护甲数字角标', () => {
    render(<HeartsArmor health={20} maxHealth={20} armor={15} />)
    const img = screen.getByRole('img', { name: /生命 20\/20，护甲 15/ })
    expect(img).toBeInTheDocument()
    expect(img).toHaveTextContent('15')
    expect(img).toHaveAttribute('title', '生命 20/20，护甲 15')
  })

  it('非整数生命和自定义上限同时对读屏与可见文本保真', () => {
    render(<HeartsArmor health={13.5} maxHealth={32} armor={4} />)
    expect(screen.getByRole('img', { name: /生命 13.5\/32，护甲 4/ })).toHaveTextContent('13.5/32')
  })

  it('未采集生命值：显示占位 --', () => {
    const { container } = render(<HeartsArmor health={null} maxHealth={null} armor={null} />)
    expect(container.textContent).toBe('--')
  })

  it.each([null, 0, -1, Number.NaN])('上限 %s 不可用时保留生命与护甲，不推定低血量', (max) => {
    render(<HeartsArmor health={3.5} maxHealth={max} armor={0} />)
    expect(screen.getByRole('img', { name: '生命 3.5，上限未知，护甲 0' })).toHaveTextContent(
      '3.5/—0',
    )
  })

  it('只有护甲读数时不吞掉护甲', () => {
    render(<HeartsArmor health={null} maxHealth={null} armor={9} />)
    expect(screen.getByRole('img', { name: '生命未采集，护甲 9' })).toHaveTextContent('9')
  })

  it('只在严格低于自定义上限一半时强调生命', () => {
    const { rerender } = render(<HeartsArmor health={15.9} maxHealth={32} armor={4} />)
    expect(screen.getByRole('img', { name: /生命不足一半/ })).toHaveTextContent('15.9/32')
    rerender(<HeartsArmor health={16} maxHealth={32} armor={4} />)
    expect(screen.getByRole('img', { name: '生命 16/32，护甲 4' })).toBeInTheDocument()
  })

  it('未采集护甲不报零', () => {
    render(<HeartsArmor health={20} maxHealth={20} armor={null} />)
    expect(screen.getByRole('img', { name: /护甲未采集/ })).toHaveTextContent('--')
  })
})
