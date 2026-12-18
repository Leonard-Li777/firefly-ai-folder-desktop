// @vitest-environment jsdom

import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { FileExplorerLayout } from '../index'
import { LayoutSwitcherButtons, LAYOUT_KEYS, PAGE_IDS, PANEL_IDS } from '../../layout-switcher'
import { useLayoutSwitcherStore } from '@/renderer/stores/layout-switcher-store'

vi.mock('@app/languages', () => ({
  default: {},
  t: (str: string) => str
}))

vi.mock('../../FileList', () => ({
  FileList: () => <div data-testid="mock-file-list">FileList</div>
}))

vi.mock('../../SplitPreviewPanel', () => ({
  SplitPreviewPanel: ({ onClose }: { onClose?: () => void }) => (
    <div data-testid="mock-preview-panel">
      <button type="button" data-testid="close-preview-btn" onClick={onClose}>
        关闭预览
      </button>
    </div>
  )
}))

vi.mock('../../FileDetailsPanel', () => ({
  FileDetailsPanel: ({ onClose }: { onClose?: () => void }) => (
    <div data-testid="mock-details-panel">
      <button type="button" data-testid="close-details-btn" onClick={onClose}>
        关闭属性
      </button>
    </div>
  )
}))

vi.mock('@/renderer/stores/virtual-directory-store', () => {
  const fn = (selector: (s: any) => any) => selector({ currentWorkspaceDirectory: null })
  ;(fn as any).subscribe = vi.fn(() => () => {})
  ;(fn as any).getState = () => ({ currentWorkspaceDirectory: null })
  return { useVirtualDirectoryStore: fn }
})

vi.mock('@/renderer/stores/analysis-queue-store', () => ({
  useAnalysisQueueStore: {
    getState: () => ({ toggleQueue: vi.fn() })
  }
}))

vi.mock('@/renderer/stores/settings-store', () => ({
  useSettingsStore: (selector: (s: any) => any) => selector({ getConfigValue: () => false })
}))

vi.mock('@/renderer/stores/preview-overlay-store', () => ({
  usePreviewOverlayStore: {
    getState: () => ({
      pageStates: {},
      activePageId: null,
      filePath: null,
      openPreview: vi.fn(),
      clearPreview: vi.fn()
    })
  }
}))

describe('FileExplorerLayout 布局区域开关飞入/飞出动画', () => {
  const animateCalls: Array<{
    testId: string | null
    keyframes: Keyframe[]
    options: KeyframeAnimationOptions
  }> = []
  const originalAnimate = HTMLElement.prototype.animate
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect

  beforeEach(() => {
    vi.useFakeTimers()
    animateCalls.length = 0
    window.localStorage.clear()
    useLayoutSwitcherStore.getState().resetAll()
    useLayoutSwitcherStore.getState().setPageLayout(PAGE_IDS.REAL_DIRECTORY, LAYOUT_KEYS.TRI)

    HTMLElement.prototype.animate = vi.fn(function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions
    ) {
      animateCalls.push({
        testId: this.getAttribute('data-testid'),
        keyframes: Array.isArray(keyframes) ? keyframes : [],
        options: (typeof options === 'object' && options ? options : {}) as KeyframeAnimationOptions
      })
      return {
        cancel: vi.fn(),
        onfinish: null
      } as unknown as Animation
    })

    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const testId = this.getAttribute('data-testid')
      if (testId === 'layout-switcher-group') {
        return {
          top: 48,
          left: 1020,
          right: 1140,
          bottom: 78,
          width: 120,
          height: 30,
          x: 1020,
          y: 48,
          toJSON: () => ({})
        } as DOMRect
      }
      if (testId === 'file-preview-slot') {
        return {
          top: 100,
          left: 500,
          right: 860,
          bottom: 700,
          width: 360,
          height: 600,
          x: 500,
          y: 100,
          toJSON: () => ({})
        } as DOMRect
      }
      if (testId === 'file-details-slot') {
        return {
          top: 100,
          left: 860,
          right: 1200,
          bottom: 700,
          width: 340,
          height: 600,
          x: 860,
          y: 100,
          toJSON: () => ({})
        } as DOMRect
      }
      return originalGetBoundingClientRect.call(this)
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    HTMLElement.prototype.animate = originalAnimate
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
  })

  it('关闭属性面板时，幽灵从原位置飞入顶部布局按钮组并触发按钮组落点脉冲，完成后自动卸载', () => {
    render(
      <>
        <LayoutSwitcherButtons layoutPageId={PAGE_IDS.REAL_DIRECTORY} />
        <FileExplorerLayout files={[]} pageId={PAGE_IDS.REAL_DIRECTORY} />
      </>
    )

    expect(screen.queryByTestId('layout-flight-ghost-details')).toBeNull()

    act(() => {
      useLayoutSwitcherStore.getState().closePanel(PAGE_IDS.REAL_DIRECTORY, PANEL_IDS.DETAILS)
    })

    const ghost = screen.getByTestId('layout-flight-ghost-details')
    expect(ghost.getAttribute('data-flight-direction')).toBe('close')
    expect(ghost.style.top).toBe('100px')
    expect(ghost.style.left).toBe('860px')

    // 验证 Web Animations API 关键帧目标位移朝向布局按钮组（锚点中心 y=63 < 面板中心 y=400，故 dy < 0）
    const ghostCall = animateCalls.find(c => c.testId === 'layout-flight-ghost-details')
    expect(ghostCall).toBeTruthy()
    const endTransform = String(ghostCall?.keyframes[1]?.transform ?? '')
    expect(endTransform).toContain('translate3d(')
    expect(endTransform).toMatch(/translate3d\([^,]+,\s*-\d+\.\d+px,\s*0\)/)

    // 落点时刻触发顶部布局按钮组脉冲
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(screen.getByTestId('layout-switcher-group').getAttribute('data-anchor-pulse')).toBe(
      'close'
    )

    // 动画结束后幽灵卸载
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.queryByTestId('layout-flight-ghost-details')).toBeNull()
  })

  it('从单列表切换为三栏布局时，预览与属性面板同时从布局按钮组飞出并触发开启脉冲', () => {
    useLayoutSwitcherStore.getState().setPageLayout(PAGE_IDS.REAL_DIRECTORY, LAYOUT_KEYS.LIST_ONLY)

    render(
      <>
        <LayoutSwitcherButtons layoutPageId={PAGE_IDS.REAL_DIRECTORY} />
        <FileExplorerLayout files={[]} pageId={PAGE_IDS.REAL_DIRECTORY} />
      </>
    )

    act(() => {
      useLayoutSwitcherStore.getState().setPageLayout(PAGE_IDS.REAL_DIRECTORY, LAYOUT_KEYS.TRI)
    })

    const previewGhost = screen.getByTestId('layout-flight-ghost-preview')
    const detailsGhost = screen.getByTestId('layout-flight-ghost-details')
    expect(previewGhost.getAttribute('data-flight-direction')).toBe('open')
    expect(detailsGhost.getAttribute('data-flight-direction')).toBe('open')
    expect(screen.getByTestId('layout-switcher-group').getAttribute('data-anchor-pulse')).toBe(
      'open'
    )

    // 验证开启动画首帧从布局按钮组锚点出发（dy < 0），末帧归零
    const previewCall = animateCalls.find(c => c.testId === 'layout-flight-ghost-preview')
    expect(String(previewCall?.keyframes[0]?.transform ?? '')).toMatch(
      /translate3d\([^,]+,\s*-\d+\.\d+px,\s*0\)/
    )
    expect(String(previewCall?.keyframes[previewCall.keyframes.length - 1]?.transform ?? '')).toBe(
      'translate3d(0px, 0px, 0) scale(1, 1)'
    )

    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByTestId('layout-flight-ghost-preview')).toBeNull()
    expect(screen.queryByTestId('layout-flight-ghost-details')).toBeNull()
  })

  it('切换页面（pageId 变化）时不触发布局区域飞入/飞出动画', () => {
    useLayoutSwitcherStore
      .getState()
      .setPageLayout(PAGE_IDS.ANALYZED_DIRECTORY, LAYOUT_KEYS.LIST_ONLY)

    const { rerender } = render(<FileExplorerLayout files={[]} pageId={PAGE_IDS.REAL_DIRECTORY} />)

    rerender(<FileExplorerLayout files={[]} pageId={PAGE_IDS.ANALYZED_DIRECTORY} />)

    expect(screen.queryByTestId('layout-flight-ghost-preview')).toBeNull()
    expect(screen.queryByTestId('layout-flight-ghost-details')).toBeNull()
  })
})
