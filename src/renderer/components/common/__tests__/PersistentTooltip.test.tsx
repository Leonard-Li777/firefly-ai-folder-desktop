// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { PersistentTooltip } from '../PersistentTooltip'
import { BADGE_BOUNCE_SLOT_MS, resetBadgeBounceScheduler } from '../badge-bounce-scheduler'
import { ViewVisibilityContext } from '../../../lib/view-visibility'
import { useSearchStore } from '../../../stores/search-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'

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

describe('PersistentTooltip 互斥序号模式 (mode="badge") 行为锁', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    resetBadgeBounceScheduler()
    useSearchStore.setState({ isSearchOverlayOpen: false })
    usePluginCenterStore.setState({ isOverlayOpen: false })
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
    resetBadgeBounceScheduler()
    useSearchStore.setState({ isSearchOverlayOpen: false })
    usePluginCenterStore.setState({ isOverlayOpen: false })
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('渲染圆形镂空序号、无文案气泡与「知道了」按钮、不遮挡点击且不自动消失', () => {
    render(
      <MemoryRouter>
        <PersistentTooltip
          id="badge_render_test"
          mode="badge"
          step={1}
          position="top"
          visible={true}
          delay={150}
        >
          <button type="button">AI帮你填写</button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(200)
    })

    const badge = screen.getByTestId('persistent-tooltip-badge-badge_render_test')
    expect(badge.textContent).toContain('1')
    expect(badge.getAttribute('aria-hidden')).toBe('true')
    expect(badge.className).toContain('pointer-events-none')
    expect(screen.queryByText('知道了')).toBeNull()

    // 经过 60s 不会自动消失
    act(() => {
      vi.advanceTimersByTime(60000)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_render_test')).toBeTruthy()
  })

  it('被动 focus 与禁用态目标交互不会误消失；显式点击幂等消失并持久化', () => {
    const onDismiss = vi.fn()
    const onTargetClick = vi.fn()

    const { rerender } = render(
      <MemoryRouter>
        <PersistentTooltip
          id="badge_interaction_test"
          mode="badge"
          step={2}
          visible={true}
          delay={0}
          onDismiss={onDismiss}
        >
          <button type="button" disabled onClick={onTargetClick}>
            批量分析
          </button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_interaction_test')).toBeTruthy()

    const btn = screen.getByRole('button', { name: '批量分析' })
    // 被动 focus 不触发消失
    fireEvent.focus(btn)
    expect(screen.getByTestId('persistent-tooltip-badge-badge_interaction_test')).toBeTruthy()
    // 禁用态点击不触发消失
    fireEvent.click(btn)
    expect(screen.getByTestId('persistent-tooltip-badge-badge_interaction_test')).toBeTruthy()
    expect(onDismiss).not.toHaveBeenCalled()

    // 启用按钮后点击，幂等消失并写入 localStorage
    rerender(
      <MemoryRouter>
        <PersistentTooltip
          id="badge_interaction_test"
          mode="badge"
          step={2}
          visible={true}
          delay={0}
          onDismiss={onDismiss}
        >
          <button type="button" onClick={onTargetClick}>
            批量分析
          </button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    const enabledBtn = screen.getByRole('button', { name: '批量分析' })
    fireEvent.click(enabledBtn)
    expect(onTargetClick).toHaveBeenCalledTimes(1)
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_interaction_test')).toBeNull()
    expect(localStorage.getItem('tooltip_dismissed_badge_interaction_test')).toBe('true')

    // 再次点击不会重复触发 onDismiss
    fireEvent.click(enabledBtn)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('支持滑块 pointerDown、键盘 Enter 激活与输入框 input 触发消失', () => {
    const onSliderDismiss = vi.fn()
    const onKeyDismiss = vi.fn()
    const onInputDismiss = vi.fn()

    render(
      <MemoryRouter>
        <PersistentTooltip
          id="badge_slider_test"
          mode="badge"
          step={1}
          visible={true}
          delay={0}
          onDismiss={onSliderDismiss}
        >
          <input type="range" aria-label="匹配度" defaultValue={50} />
        </PersistentTooltip>
        <PersistentTooltip
          id="badge_key_test"
          mode="badge"
          step={2}
          visible={true}
          delay={0}
          onDismiss={onKeyDismiss}
        >
          <button type="button">保存</button>
        </PersistentTooltip>
        <PersistentTooltip
          id="badge_input_test"
          mode="badge"
          step={3}
          visible={true}
          delay={0}
          onDismiss={onInputDismiss}
        >
          <input type="text" aria-label="搜索" />
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(200)
    })

    // 滑块 pointerDown 消失
    fireEvent.pointerDown(screen.getByLabelText('匹配度'))
    expect(onSliderDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_slider_test')).toBeNull()

    // 键盘 Enter 消失
    fireEvent.keyDown(screen.getByRole('button', { name: '保存' }), { key: 'Enter' })
    expect(onKeyDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_key_test')).toBeNull()

    // 输入框 input 消失
    fireEvent.input(screen.getByLabelText('搜索'), { target: { value: 'abc' } })
    expect(onInputDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_input_test')).toBeNull()
  })

  it('全局搜索浮层开启时自动抑制页面级徽标，allowInSearchOverlay=true 仍正常展示', () => {
    render(
      <MemoryRouter>
        <PersistentTooltip id="badge_page_level" mode="badge" step={1} visible={true} delay={0}>
          <button type="button">页面按钮</button>
        </PersistentTooltip>
        <PersistentTooltip
          id="badge_search_overlay"
          mode="badge"
          step={1}
          visible={true}
          delay={0}
          allowInSearchOverlay={true}
        >
          <input type="range" aria-label="搜索匹配度" defaultValue={60} />
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_page_level')).toBeTruthy()
    expect(screen.getByTestId('persistent-tooltip-badge-badge_search_overlay')).toBeTruthy()

    // 打开全局搜索浮层
    act(() => {
      useSearchStore.setState({ isSearchOverlayOpen: true })
    })
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_page_level')).toBeNull()
    expect(screen.getByTestId('persistent-tooltip-badge-badge_search_overlay')).toBeTruthy()
    // 未误写入 dismissed
    expect(localStorage.getItem('tooltip_dismissed_badge_page_level')).toBeNull()
  })

  it('插件中心覆盖层开启时自动抑制底部页面徽标不穿透，关闭后恢复展示且不误写已读', () => {
    render(
      <MemoryRouter>
        <PersistentTooltip id="badge_under_plugin" mode="badge" step={1} visible={true} delay={0}>
          <button type="button">底部页面按钮</button>
        </PersistentTooltip>
        <PersistentTooltip
          id="badge_in_plugin"
          mode="badge"
          step={1}
          visible={true}
          delay={0}
          allowInPluginCenter={true}
        >
          <button type="button">插件中心内按钮</button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_under_plugin')).toBeTruthy()
    expect(screen.getByTestId('persistent-tooltip-badge-badge_in_plugin')).toBeTruthy()

    // 打开插件中心：底部页面徽标立即隐藏，不穿透显示在插件中心上
    act(() => {
      usePluginCenterStore.setState({ isOverlayOpen: true })
    })
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_under_plugin')).toBeNull()
    expect(screen.getByTestId('persistent-tooltip-badge-badge_in_plugin')).toBeTruthy()
    expect(localStorage.getItem('tooltip_dismissed_badge_under_plugin')).toBeNull()

    // 关闭插件中心：底部页面徽标重新展示
    act(() => {
      usePluginCenterStore.setState({ isOverlayOpen: false })
    })
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_under_plugin')).toBeTruthy()
  })

  it('动态切换 id（不带 key）时按新 id 读取已读状态，且 localStorage 异常时降级内存态不崩溃', () => {
    localStorage.setItem('tooltip_dismissed_badge_id_b', 'true')

    const { rerender } = render(
      <MemoryRouter>
        <PersistentTooltip id="badge_id_a" mode="badge" step={1} visible={true} delay={0}>
          <button type="button">目标</button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_id_a')).toBeTruthy()

    // 切换到已读 id_b
    rerender(
      <MemoryRouter>
        <PersistentTooltip id="badge_id_b" mode="badge" step={2} visible={true} delay={0}>
          <button type="button">目标</button>
        </PersistentTooltip>
      </MemoryRouter>
    )
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_id_b')).toBeNull()

    // 切回未读 id_c 并模拟 localStorage.setItem 抛错
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    rerender(
      <MemoryRouter>
        <PersistentTooltip id="badge_id_c" mode="badge" step={3} visible={true} delay={0}>
          <button type="button">目标</button>
        </PersistentTooltip>
      </MemoryRouter>
    )
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByTestId('persistent-tooltip-badge-badge_id_c')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '目标' }))
    expect(screen.queryByTestId('persistent-tooltip-badge-badge_id_c')).toBeNull()
    setItemSpy.mockRestore()
  })

  it('多个徽标按 step 升序如音符依次跳动，关闭任意一个后立即跳过其动画时间不留空窗', () => {
    // 故意乱序渲染（3, 1, 2），验证仍严格按 step 1 -> 2 -> 3 顺序跳动
    render(
      <MemoryRouter>
        <PersistentTooltip
          id="seq_3"
          mode="badge"
          step={3}
          position="bottom"
          visible={true}
          delay={0}
        >
          <button type="button">步骤三</button>
        </PersistentTooltip>
        <PersistentTooltip
          id="seq_1"
          mode="badge"
          step={1}
          position="left"
          visible={true}
          delay={0}
        >
          <button type="button">步骤一</button>
        </PersistentTooltip>
        <PersistentTooltip
          id="seq_2"
          mode="badge"
          step={2}
          position="bottom"
          visible={true}
          delay={0}
        >
          <button type="button">步骤二</button>
        </PersistentTooltip>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(50)
    })

    const getBouncing = (id: string) =>
      screen.getByTestId(`persistent-tooltip-badge-${id}`).getAttribute('data-badge-bouncing')

    // 初始：step 1 跳动，其余静止
    expect(getBouncing('seq_1')).toBe('true')
    expect(getBouncing('seq_2')).toBe('false')
    expect(getBouncing('seq_3')).toBe('false')

    // 1 拍后：切到 step 2
    act(() => {
      vi.advanceTimersByTime(BADGE_BOUNCE_SLOT_MS)
    })
    expect(getBouncing('seq_1')).toBe('false')
    expect(getBouncing('seq_2')).toBe('true')
    expect(getBouncing('seq_3')).toBe('false')

    // 关闭正在跳动的 step 2 -> 无需等待剩余时间，立即无缝切到 step 3
    fireEvent.click(screen.getByRole('button', { name: '步骤二' }))
    expect(screen.queryByTestId('persistent-tooltip-badge-seq_2')).toBeNull()
    expect(getBouncing('seq_1')).toBe('false')
    expect(getBouncing('seq_3')).toBe('true')

    // 再过 1 拍：直接循环回 step 1（彻底跳过已关闭的 step 2）
    act(() => {
      vi.advanceTimersByTime(BADGE_BOUNCE_SLOT_MS)
    })
    expect(getBouncing('seq_1')).toBe('true')
    expect(getBouncing('seq_3')).toBe('false')

    // 再关闭 step 1 -> 仅剩 step 3，立刻切到 step 3 并进入单徽标持续循环跳动
    fireEvent.click(screen.getByRole('button', { name: '步骤一' }))
    expect(screen.queryByTestId('persistent-tooltip-badge-seq_1')).toBeNull()
    const remainingBadge = screen.getByTestId('persistent-tooltip-badge-seq_3')
    expect(remainingBadge.getAttribute('data-badge-bouncing')).toBe('true')
    expect(remainingBadge.innerHTML).toContain('persistent-tooltip-badge-hop-bottom-loop')
  })

  it('同级元素被隐藏导致目标按钮纯 y 轴位移时，badge 立即重新测量并跟随到位', () => {
    let currentTop = 260
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      top: currentTop,
      left: 300,
      width: 96,
      height: 28,
      right: 396,
      bottom: currentTop + 28,
      x: 300,
      y: currentTop,
      toJSON: () => ({})
    }))

    const TestPanel: React.FC<{ showUpperBanner: boolean }> = ({ showUpperBanner }) => (
      <div>
        {showUpperBanner && <div data-testid="upper-banner">上方占位卡片</div>}
        <PersistentTooltip
          id="badge_layout_shift"
          mode="badge"
          step={1}
          position="left"
          visible={true}
          delay={0}
        >
          <button type="button">AI帮你填写</button>
        </PersistentTooltip>
      </div>
    )

    const { rerender } = render(
      <MemoryRouter>
        <TestPanel showUpperBanner={true} />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(50)
    })

    const badge = screen.getByTestId('persistent-tooltip-badge-badge_layout_shift')
    // left 定位：top = rect.top + rect.height / 2 = 260 + 14 = 274px
    expect(badge.style.top).toBe('274px')

    // 模拟全选后上方卡片隐藏，目标按钮整体上移 100px
    currentTop = 160
    rerender(
      <MemoryRouter>
        <TestPanel showUpperBanner={false} />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(250)
    })

    // badge 应自动跟随上移至 160 + 14 = 174px
    expect(screen.getByTestId('persistent-tooltip-badge-badge_layout_shift').style.top).toBe(
      '174px'
    )
  })
})
