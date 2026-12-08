// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { PersistentTooltip } from '../PersistentTooltip'
import { ViewVisibilityContext } from '../../../lib/view-visibility'

vi.mock('@app/languages', () => ({
  t: (str: string) => str
}))

class MockIntersectionObserver {
  private cb: IntersectionObserverCallback
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb
  }
  observe(target: Element) {
    this.cb(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver
    )
  }
  disconnect() {}
  unobserve() {}
}

class MockResizeObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
}

const RouteSwitchHelper: React.FC = () => {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/organize')}>
      switch-route
    </button>
  )
}

describe('PersistentTooltip 持久提示行为锁', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    ;(globalThis as unknown as Record<string, unknown>).IntersectionObserver =
      MockIntersectionObserver
    ;(globalThis as unknown as Record<string, unknown>).ResizeObserver = MockResizeObserver
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      left: 200,
      width: 80,
      height: 32,
      right: 280,
      bottom: 132,
      x: 200,
      y: 100,
      toJSON: () => ({})
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('duration=Infinity 时不会自动消失，路由切换也不会隐藏', () => {
    render(
      <MemoryRouter initialEntries={['/real-directory']}>
        <RouteSwitchHelper />
        <PersistentTooltip
          id="test_persistent_no_auto_hide"
          content="点击「批量分析」开始整理"
          visible={true}
          delay={500}
          duration={Infinity}
          dismissOnTriggerClick={true}
        >
          <button type="button">批量分析</button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('点击「批量分析」开始整理')).toBeTruthy()

    // 经过较长时间不应自动消失
    act(() => {
      vi.advanceTimersByTime(60000)
    })
    expect(screen.getByText('点击「批量分析」开始整理')).toBeTruthy()

    // 路由切换不应隐藏持久提示
    fireEvent.click(screen.getByText('switch-route'))
    expect(screen.getByText('点击「批量分析」开始整理')).toBeTruthy()
    expect(localStorage.getItem('tooltip_dismissed_test_persistent_no_auto_hide')).toBeNull()
  })

  it('点击「知道了」会永久关闭并写入 localStorage', () => {
    const onClose = vi.fn()
    render(
      <MemoryRouter>
        <PersistentTooltip
          id="test_dismiss_button"
          content="有新分析完成的文件"
          visible={true}
          delay={500}
          duration={Infinity}
          dismissOnTriggerClick={true}
          onClose={onClose}
        >
          <button type="button">已分析</button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('有新分析完成的文件')).toBeTruthy()

    // 点击提示正文（非「知道了」）不应关闭
    fireEvent.click(screen.getByText('有新分析完成的文件'))
    expect(screen.getByText('有新分析完成的文件')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()

    // 点击「知道了」永久关闭
    fireEvent.click(screen.getByText('知道了'))
    expect(screen.queryByText('有新分析完成的文件')).toBeNull()
    expect(localStorage.getItem('tooltip_dismissed_test_dismiss_button')).toBe('true')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('dismissOnTriggerClick=true 时，点击目标按钮（含 stopPropagation 子元素）会永久关闭并透传点击事件', () => {
    const onTargetClick = vi.fn()
    const onBadgeClick = vi.fn()
    const onClose = vi.fn()

    render(
      <MemoryRouter>
        <PersistentTooltip
          id="test_trigger_click"
          content="点击「已分析」查看"
          visible={true}
          delay={500}
          duration={Infinity}
          dismissOnTriggerClick={true}
          onClose={onClose}
        >
          <div role="button" onClick={onTargetClick}>
            <span>已分析</span>
            <span
              data-testid="badge"
              onClick={e => {
                e.stopPropagation()
                onBadgeClick()
              }}
            >
              3
            </span>
          </div>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('点击「已分析」查看')).toBeTruthy()

    // 即使子元素调用了 stopPropagation，捕获阶段仍能持久化关闭提示且不影响子元素自身回调
    fireEvent.click(screen.getByTestId('badge'))
    expect(onBadgeClick).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('点击「已分析」查看')).toBeNull()
    expect(localStorage.getItem('tooltip_dismissed_test_trigger_click')).toBe('true')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('KeepAlive 页面切走（ViewVisibilityContext=false）时立即隐藏 Portal 气泡，切回后恢复且不误标已读', () => {
    const { rerender } = render(
      <MemoryRouter initialEntries={['/real-directory']}>
        <ViewVisibilityContext.Provider value={true}>
          <PersistentTooltip
            id="directory_policy_ai_fill_guide"
            content="请优先配置，影响文件分析质量"
            visible={true}
            delay={500}
            duration={0}
            dismissOnTriggerClick={true}
          >
            <button type="button">AI帮你填写</button>
          </PersistentTooltip>
        </ViewVisibilityContext.Provider>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('请优先配置，影响文件分析质量')).toBeTruthy()

    // 切换到其他 KeepAlive 页面：气泡应立即消失，且不写入 dismissed
    rerender(
      <MemoryRouter initialEntries={['/organize']}>
        <ViewVisibilityContext.Provider value={false}>
          <PersistentTooltip
            id="directory_policy_ai_fill_guide"
            content="请优先配置，影响文件分析质量"
            visible={true}
            delay={500}
            duration={0}
            dismissOnTriggerClick={true}
          >
            <button type="button">AI帮你填写</button>
          </PersistentTooltip>
        </ViewVisibilityContext.Provider>
      </MemoryRouter>
    )
    expect(screen.queryByText('请优先配置，影响文件分析质量')).toBeNull()
    expect(localStorage.getItem('tooltip_dismissed_directory_policy_ai_fill_guide')).toBeNull()

    // 切回原页面：气泡重新显示
    rerender(
      <MemoryRouter initialEntries={['/real-directory']}>
        <ViewVisibilityContext.Provider value={true}>
          <PersistentTooltip
            id="directory_policy_ai_fill_guide"
            content="请优先配置，影响文件分析质量"
            visible={true}
            delay={500}
            duration={0}
            dismissOnTriggerClick={true}
          >
            <button type="button">AI帮你填写</button>
          </PersistentTooltip>
        </ViewVisibilityContext.Provider>
      </MemoryRouter>
    )
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('请优先配置，影响文件分析质量')).toBeTruthy()
  })
})
