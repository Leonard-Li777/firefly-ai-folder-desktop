// @vitest-environment jsdom

import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'
import { useAnalysisQueueStore } from '../../../stores/analysis-queue-store'
import { QueueSplitPanel } from '../QueueSplitPanel'
import {
  FooterQueueStatusButton,
  FOOTER_QUEUE_ANCHOR_ATTR
} from '../../common/FooterQueueStatusButton'

vi.mock('@app/languages', () => ({
  t: (str: string, params?: Record<string, any>) => {
    if (!params) return str
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
  },
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../AnalysisQueueContent', () => ({
  AnalysisQueueContent: () => <div data-testid="mock-queue-content">Queue Content</div>,
  getStageLabel: () => '分析中'
}))

describe('QueueSplitPanel 开关飞入/飞出 Footer 动画与锚点脉冲', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useAnalysisQueueStore.setState({
      viewMode: 'split',
      isSplitOpen: false,
      splitHeight: 320,
      isSplitMinimized: false
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('打开与关闭分析队列分栏时，按序进入 opening/open/closing/closed 并联动 Footer 队列按钮脉冲高亮', () => {
    render(
      <>
        <QueueSplitPanel />
        <FooterQueueStatusButton
          analyzing={null}
          waiting={0}
          isPaused={false}
          runningWorkspace={null}
          currentWorkspaceDirectory={null}
          workspaceDirectories={[]}
          resolveEffectiveAnalysisMode={() => 'simple'}
          onToggleQueue={vi.fn()}
        />
      </>
    )

    // 初始关闭态不渲染分栏，Footer 按钮已挂载锚点属性
    expect(screen.queryByTestId('queue-split-panel')).toBeNull()
    const anchorBtn = document.querySelector(`[data-queue-anchor="${FOOTER_QUEUE_ANCHOR_ATTR}"]`)
    expect(anchorBtn).not.toBeNull()

    // 模拟真实布局几何，验证飞向 Footer 锚点的位移计算
    vi.spyOn(anchorBtn as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      top: 760,
      left: 980,
      width: 140,
      height: 28,
      right: 1120,
      bottom: 788,
      x: 980,
      y: 760,
      toJSON: () => {}
    })

    // 1. 打开分栏：进入 opening 并触发 Footer 按钮 open 脉冲
    act(() => {
      useAnalysisQueueStore.setState({ isSplitOpen: true })
    })
    const panel = screen.getByTestId('queue-split-panel')
    expect(panel.getAttribute('data-flight-phase')).toBe('opening')
    expect(anchorBtn?.getAttribute('data-anchor-pulse')).toBe('open')

    // 动画完成后稳定为 open
    act(() => {
      vi.advanceTimersByTime(480)
    })
    expect(panel.getAttribute('data-flight-phase')).toBe('open')

    // 等 open 脉冲自然复位（650ms）
    act(() => {
      vi.advanceTimersByTime(220)
    })
    expect(anchorBtn?.getAttribute('data-anchor-pulse')).toBeNull()

    // 2. 关闭分栏：先进入 closing 飞向 Footer 按钮，落点前触发 close 脉冲，随后卸载
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
      top: 420,
      left: 0,
      width: 1200,
      height: 320,
      right: 1200,
      bottom: 740,
      x: 0,
      y: 420,
      toJSON: () => {}
    })

    act(() => {
      useAnalysisQueueStore.setState({ isSplitOpen: false })
    })
    expect(screen.getByTestId('queue-split-panel').getAttribute('data-flight-phase')).toBe(
      'closing'
    )

    // 落点脉冲在关闭动画中后段（300ms）触发
    act(() => {
      vi.advanceTimersByTime(310)
    })
    expect(anchorBtn?.getAttribute('data-anchor-pulse')).toBe('close')

    // 关闭动画结束后彻底卸载
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(screen.queryByTestId('queue-split-panel')).toBeNull()
  })

  it('切换为独立窗口模式（viewMode=window）时立即卸载，不播放飞入 Footer 动画', () => {
    useAnalysisQueueStore.setState({ viewMode: 'split', isSplitOpen: true })
    render(<QueueSplitPanel />)
    expect(screen.getByTestId('queue-split-panel').getAttribute('data-flight-phase')).toBe('open')

    act(() => {
      useAnalysisQueueStore.setState({ viewMode: 'window', isSplitOpen: false })
    })
    expect(screen.queryByTestId('queue-split-panel')).toBeNull()
  })
})
