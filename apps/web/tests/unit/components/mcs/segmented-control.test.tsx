import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Sun, CloudRain } from 'lucide-react'
import { SegmentedControl } from '@/components/mcs/segmented-control'

const OPTIONS = [
  { value: 'clear', label: '晴天', icon: Sun },
  { value: 'rain', label: '雨天', icon: CloudRain },
] as const

describe('SegmentedControl', () => {
  it('作为单选组暴露语义，选中项 aria-checked=true 且图标 aria-hidden', () => {
    render(<SegmentedControl label="天气" value="clear" options={OPTIONS} onChange={() => {}} />)
    expect(screen.getByRole('radiogroup', { name: '天气' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '晴天' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: '雨天' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('radio', { name: '晴天' }).querySelector('svg')).toHaveAttribute(
      'aria-hidden',
      'true',
    )
  })

  it('已选值不是新的操作目标，处理中仍可浏览但不可重复提交', () => {
    const onChange = vi.fn()
    const props = { label: '天气', value: 'clear' as const, options: OPTIONS, onChange }
    const { rerender } = render(<SegmentedControl {...props} />)
    const clear = screen.getByRole('radio', { name: '晴天' })
    fireEvent.click(clear)
    expect(onChange).not.toHaveBeenCalled()
    rerender(<SegmentedControl {...props} busy />)
    fireEvent.keyDown(clear, { key: 'ArrowRight' })
    const rain = screen.getByRole('radio', { name: '雨天' })
    expect(rain).toHaveFocus()
    expect(rain).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(rain)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('点击未选项触发 onChange', () => {
    const onChange = vi.fn()
    render(<SegmentedControl label="天气" value="clear" options={OPTIONS} onChange={onChange} />)
    fireEvent.click(screen.getByRole('radio', { name: '雨天' }))
    expect(onChange).toHaveBeenCalledWith('rain')
  })

  it('方向键只移动焦点，不触发 onChange；点击才选中', () => {
    const onChange = vi.fn()
    render(<SegmentedControl label="天气" value="clear" options={OPTIONS} onChange={onChange} />)
    const clear = screen.getByRole('radio', { name: '晴天' })
    const rain = screen.getByRole('radio', { name: '雨天' })
    expect(clear).toHaveAttribute('tabindex', '0')
    expect(rain).toHaveAttribute('tabindex', '-1')
    clear.focus()
    fireEvent.keyDown(clear, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(rain)
    expect(onChange).not.toHaveBeenCalled()
    expect(clear).toHaveAttribute('aria-checked', 'true')
    expect(rain).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(rain)
    expect(onChange).toHaveBeenCalledWith('rain')
  })

  it('progress 写到滑块 CSS 变量并夹在 0–100%', () => {
    const { container, rerender } = render(
      <SegmentedControl
        label="时间"
        value="clear"
        options={OPTIONS}
        onChange={() => {}}
        progress={0.5}
      />,
    )
    const thumb = () => container.querySelector<HTMLElement>('.mcs-segmented-thumb-progress')
    expect(thumb()).not.toBeNull()
    expect(thumb()!.style.getPropertyValue('--seg-progress')).toBe('50%')
    rerender(
      <SegmentedControl
        label="时间"
        value="clear"
        options={OPTIONS}
        onChange={() => {}}
        progress={1.4}
      />,
    )
    expect(thumb()!.style.getPropertyValue('--seg-progress')).toBe('100%')
  })

  it('disabled 时不可点击，键盘也不触发 onChange', () => {
    const onChange = vi.fn()
    render(
      <SegmentedControl
        label="天气"
        value="clear"
        options={OPTIONS}
        onChange={onChange}
        disabled
      />,
    )
    const rain = screen.getByRole('radio', { name: '雨天' })
    expect(rain).toBeDisabled()
    fireEvent.click(rain)
    fireEvent.keyDown(screen.getByRole('radio', { name: '晴天' }), { key: 'ArrowRight' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('value=null 时无选中项，滑块隐藏但选项仍可操作', () => {
    const onChange = vi.fn()
    const { container } = render(
      <SegmentedControl label="天气" value={null} options={OPTIONS} onChange={onChange} />,
    )
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).toHaveAttribute('aria-checked', 'false')
    }
    expect(container.querySelector('[aria-hidden="true"].absolute')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: '雨天' }))
    expect(onChange).toHaveBeenCalledWith('rain')
  })
})
