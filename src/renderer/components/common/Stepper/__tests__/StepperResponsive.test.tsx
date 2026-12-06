// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { Stepper, Step, resolveStepperDisplayMode } from '../index'

const MOCK_STEPS: Step[] = [
  { key: 'real', label: '真实目录', path: '/real-directory', icon: 'folder' },
  {
    key: 'analyzed',
    label: '已分析',
    path: '/analyzed-directory',
    icon: 'auto_awesome',
    badgeCount: 3
  },
  { key: 'organize', label: '整理', path: '/organize', icon: 'auto_fix_high' },
  { key: 'virtual', label: '虚拟目录', path: '/virtual-directory', icon: 'folder_special' },
  { key: 'export', label: '导出', path: '/virtual-directory/export', icon: 'output' }
]

describe('resolveStepperDisplayMode (渐进式降级状态机)', () => {
  it('可用宽度充足时保持 full 模式', () => {
    expect(
      resolveStepperDisplayMode({
        availableWidth: 600,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'full'
      })
    ).toBe('full')
  })

  it('可用宽度不足以展示完整态时优先隐藏编号（no-badge）', () => {
    expect(
      resolveStepperDisplayMode({
        availableWidth: 460,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'full'
      })
    ).toBe('no-badge')
  })

  it('隐藏编号后仍不足时继续隐藏图标（text-only）', () => {
    expect(
      resolveStepperDisplayMode({
        availableWidth: 350,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'no-badge'
      })
    ).toBe('text-only')
  })

  it('宽度恢复时需跨过迟滞缓冲才升档，防止临界闪烁', () => {
    // text-only -> 刚好等于 noBadgeWidth 时不立即升档
    expect(
      resolveStepperDisplayMode({
        availableWidth: 384,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'text-only',
        hysteresisPx: 8
      })
    ).toBe('text-only')

    // 跨过 noBadgeWidth + hysteresisPx 后恢复 no-badge
    expect(
      resolveStepperDisplayMode({
        availableWidth: 388,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'text-only',
        hysteresisPx: 8
      })
    ).toBe('no-badge')

    // no-badge -> 刚好等于 fullWidth 时不立即升档
    expect(
      resolveStepperDisplayMode({
        availableWidth: 524,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'no-badge',
        hysteresisPx: 8
      })
    ).toBe('no-badge')

    // 跨过 fullWidth + hysteresisPx 后恢复 full
    expect(
      resolveStepperDisplayMode({
        availableWidth: 528,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'no-badge',
        hysteresisPx: 8
      })
    ).toBe('full')
  })

  it('availableWidth === 0（极窄归零）时应降级为 text-only，仅负值或未测量内容宽度时兜底 full', () => {
    expect(
      resolveStepperDisplayMode({
        availableWidth: 0,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'full'
      })
    ).toBe('text-only')

    expect(
      resolveStepperDisplayMode({
        availableWidth: -1,
        fullWidth: 520,
        noBadgeWidth: 380,
        currentMode: 'full'
      })
    ).toBe('full')
  })
})

describe('Stepper 组件响应式隐藏编号与图标', () => {
  const originalScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')

  beforeEach(() => {
    // 为每个标签模拟 44px 自然文字宽度：
    // 5 个步骤 -> label 总宽 220px + 胶囊内边距 80px + 4 个箭头 72px + 8 个 gap 40px = textOnlyWidth 412px
    // noBadgeWidth = 412 + 5 * 20 = 512px
    // fullWidth = 512 + 5 * 28 = 652px
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get() {
        if ((this as HTMLElement).hasAttribute('data-stepper-label')) {
          return 44
        }
        return 0
      }
    })
  })

  afterEach(() => {
    if (originalScrollWidth) {
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', originalScrollWidth)
    } else {
      delete (HTMLElement.prototype as any).scrollWidth
    }
  })

  it('按可用宽度依次执行：完整显示 -> 优先隐藏编号 -> 继续隐藏图标 -> 拉宽后自动恢复', () => {
    const onStepClick = vi.fn()
    const { rerender } = render(
      <Stepper
        steps={MOCK_STEPS}
        currentPath="/analyzed-directory"
        onStepClick={onStepClick}
        availableWidth={700}
      />
    )

    // 1. 宽裕态：编号、图标、文字全部存在
    const stepper = screen.getByTestId('directory-stepper')
    expect(stepper.getAttribute('data-display-mode')).toBe('full')
    expect(screen.getByTestId('stepper-step-number-real')).toBeTruthy()
    expect(screen.getByTestId('stepper-step-icon-real')).toBeTruthy()
    expect(screen.getByText('真实目录')).toBeTruthy()

    // 2. 偏窄态（512 <= 560 < 652）：优先隐藏编号，保留图标与文字
    rerender(
      <Stepper
        steps={MOCK_STEPS}
        currentPath="/analyzed-directory"
        onStepClick={onStepClick}
        availableWidth={560}
      />
    )
    expect(stepper.getAttribute('data-display-mode')).toBe('no-badge')
    expect(screen.queryByTestId('stepper-step-number-real')).toBeNull()
    expect(screen.getByTestId('stepper-step-icon-real')).toBeTruthy()
    expect(screen.getByText('真实目录')).toBeTruthy()

    // 3. 紧凑态（420 < 512）：编号与图标同时隐藏，保留文字与右上角计数徽章
    rerender(
      <Stepper
        steps={MOCK_STEPS}
        currentPath="/analyzed-directory"
        onStepClick={onStepClick}
        availableWidth={420}
      />
    )
    expect(stepper.getAttribute('data-display-mode')).toBe('text-only')
    expect(screen.queryByTestId('stepper-step-number-real')).toBeNull()
    expect(screen.queryByTestId('stepper-step-icon-real')).toBeNull()
    expect(screen.getByText('真实目录')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()

    // 纯文字态点击步骤依然正常触发导航
    fireEvent.click(screen.getByText('整理'))
    expect(onStepClick).toHaveBeenCalledWith('/organize')

    // 4. 拉宽超过 fullWidth + hysteresisPx 后恢复完整态
    rerender(
      <Stepper
        steps={MOCK_STEPS}
        currentPath="/analyzed-directory"
        onStepClick={onStepClick}
        availableWidth={680}
      />
    )
    expect(stepper.getAttribute('data-display-mode')).toBe('full')
    expect(screen.getByTestId('stepper-step-number-real')).toBeTruthy()
    expect(screen.getByTestId('stepper-step-icon-real')).toBeTruthy()
  })

  it('首次渲染即处于极窄态（availableWidth={0}）时直接降级为 text-only，不卡死在 full', () => {
    render(
      <Stepper
        steps={MOCK_STEPS}
        currentPath="/real-directory"
        onStepClick={vi.fn()}
        availableWidth={0}
      />
    )

    const stepper = screen.getByTestId('directory-stepper')
    expect(stepper.getAttribute('data-display-mode')).toBe('text-only')
    expect(screen.queryByTestId('stepper-step-number-real')).toBeNull()
    expect(screen.queryByTestId('stepper-step-icon-real')).toBeNull()
    expect(screen.getByText('真实目录')).toBeTruthy()
  })
})
