import { describe, it, expect, vi } from 'vitest'
import React from 'react'
import { render, fireEvent } from '@testing-library/react'
import { Slider } from '../slider'

describe('Slider 原语（单一事实源）', () => {
  it('渲染原生 range input 并携带 thumb 与轨道可见性样式', () => {
    const { container } = render(<Slider min={0} max={10} value={5} onChange={() => {}} />)
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    expect(input).not.toBeNull()
    // appearance-none 后必须显式定义 thumb，否则滑块圆点不可见
    expect(input.className).toContain('::-webkit-slider-thumb')
    expect(input.className).toContain('::-moz-range-thumb')
    // 轨道必须有语义变量驱动的进度填充渐变与内描边（亮色滑轨可见性保障）
    expect(input.getAttribute('style')).toContain('linear-gradient')
    expect(input.getAttribute('style')).toContain('var(--border)')
    expect(input.getAttribute('style')).toContain('inset')
  })

  it('progress 填充按 value 位置计算百分比', () => {
    const { container } = render(
      <Slider
        min={0}
        max={100}
        value={25}
        onChange={() => {}}
        trackFill={{ type: 'progress', color: 'var(--primary)' }}
      />
    )
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    expect(input.getAttribute('style')).toContain('var(--primary) 25%')
  })

  it('gradient 填充整条透传自定义渐变且不附加内描边（保持原始像素）', () => {
    // jsdom 的 cssstyle 会丢弃纯 hex 渐变值（真实 Chromium 正常渲染），
    // 改用 var() 渐变验证透传逻辑——组件对 gradient 串为纯字符串透传，色值形态不影响语义
    const gradient = 'linear-gradient(to right, var(--g-from) 0%, var(--g-to) 100%)'
    const { container } = render(
      <Slider
        min={0}
        max={100}
        value={50}
        onChange={() => {}}
        trackFill={{ type: 'gradient', gradient }}
      />
    )
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    expect(input.getAttribute('style')).toContain(gradient)
    expect(input.getAttribute('style')).not.toContain('inset')
  })

  it('调用方 style 与轨道填充合并且调用方优先（相交键锁定合并顺序）', () => {
    const { container } = render(
      <Slider min={0} max={10} value={5} onChange={() => {}} style={{ background: '#fff' }} />
    )
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    const style = input.getAttribute('style') ?? ''
    // background 为相交键：调用方值必须覆盖原语的进度填充渐变
    // （jsdom CSSOM 会把 #fff 规范化为 rgb(255, 255, 255)）
    expect(style).toContain('rgb(255, 255, 255)')
    expect(style).not.toContain('var(--primary)')
  })

  it('accent 映射主题色 thumb 描边与焦点环', () => {
    const { container } = render(<Slider value={1} onChange={() => {}} accent="amber" />)
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    expect(input.className).toContain('border-amber-500')
    expect(input.className).toContain('focus-visible')
  })

  it('onChange 直接回传 number', () => {
    const handleChange = vi.fn()
    const { container } = render(<Slider min={0} max={10} value={5} onChange={handleChange} />)
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '7' } })
    expect(handleChange).toHaveBeenCalledWith(7)
  })

  it('透传 disabled / aria / data 属性并支持 className 合并', () => {
    const { container } = render(
      <Slider
        value={1}
        onChange={() => {}}
        disabled
        aria-label="测试"
        data-testid="s"
        className="w-40"
      />
    )
    const input = container.querySelector('input[type="range"]') as HTMLInputElement
    expect(input.disabled).toBe(true)
    expect(input.getAttribute('aria-label')).toBe('测试')
    expect(input.getAttribute('data-testid')).toBe('s')
    expect(input.className).toContain('w-40')
  })
})
