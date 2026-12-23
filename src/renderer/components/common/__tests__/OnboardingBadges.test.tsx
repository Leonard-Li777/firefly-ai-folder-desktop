// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ONBOARDING_BADGES, resetAllOnboardingBadges } from '../../../constants/onboarding-badges'
import { MiniViewDisplaySettingsPopover } from '../MiniViewDisplaySettingsPopover'
import { VirtualDirectoryTabs } from '../../file-explorer/VirtualDirectory/components/VirtualDirectoryTabs'
import { useFileExplorerStore } from '../../../stores/app-store'
import { useSearchStore } from '../../../stores/search-store'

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

describe('ONBOARDING_BADGES 注册表与关键入口集成锁', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    useSearchStore.setState({ isSearchOverlayOpen: false })
    useFileExplorerStore.setState({
      groupBy: 'none'
    })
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

  it('ONBOARDING_BADGES 包含全部 18 个唯一点位，且 resetAllOnboardingBadges 能清空全部持久化键', () => {
    const entries = Object.values(ONBOARDING_BADGES)
    expect(entries).toHaveLength(18)

    const idSet = new Set(entries.map(e => e.id))
    expect(idSet.size).toBe(18)

    for (const entry of entries) {
      expect(Number.isInteger(entry.step)).toBe(true)
      expect(entry.step).toBeGreaterThanOrEqual(1)
      localStorage.setItem(`tooltip_dismissed_${entry.id}`, 'true')
    }

    resetAllOnboardingBadges()

    for (const entry of entries) {
      expect(localStorage.getItem(`tooltip_dismissed_${entry.id}`)).toBeNull()
    }
  })

  it('MiniViewDisplaySettingsPopover 在 enableOnboardingBadges=true 时依次展示触发器(1)、缩放(2)、分组(3)徽标且分组功能可用', () => {
    render(
      <MemoryRouter>
        <MiniViewDisplaySettingsPopover
          viewMode="grid"
          onViewModeChange={vi.fn()}
          value={200}
          onChange={vi.fn()}
          enableOnboardingBadges={true}
        />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    // 1. 触发按钮展示徽标 #1
    const triggerBadgeId = ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_TRIGGER.id
    expect(screen.getByTestId(`persistent-tooltip-badge-${triggerBadgeId}`)).toBeTruthy()

    // 点击触发按钮打开弹层 -> 徽标 #1 消失，弹层内出现徽标 #2 与 #3
    fireEvent.click(screen.getByRole('button'))
    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(screen.queryByTestId(`persistent-tooltip-badge-${triggerBadgeId}`)).toBeNull()
    expect(
      screen.getByTestId(`persistent-tooltip-badge-${ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.id}`)
    ).toBeTruthy()
    expect(
      screen.getByTestId(`persistent-tooltip-badge-${ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.id}`)
    ).toBeTruthy()

    // 验证弹层内列表分组功能正常（替代已移除的 FileGroupByButton）
    fireEvent.click(screen.getByTestId('group-mode-option-file-type'))
    expect(useFileExplorerStore.getState().groupBy).toBe('file-type')
  })

  it('VirtualDirectoryTabs 在选中/首条虚拟目录右侧操作按钮上稳定挂载序号 #1，点击打开菜单后徽标消失', () => {
    const vdirs = [
      { id: 1, name: '项目资料', fileCount: 12, dirCount: 3, isDraft: false },
      { id: 2, name: '摄影精选', fileCount: 8, dirCount: 2, isDraft: false }
    ]

    render(
      <MemoryRouter>
        <VirtualDirectoryTabs
          virtualDirectories={vdirs as any}
          selectedId={1}
          onSelect={vi.fn()}
          onOpenExport={vi.fn()}
          onRename={vi.fn()}
          onDelete={vi.fn()}
        />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const badgeId = ONBOARDING_BADGES.VDIR_LIST_ITEM_MENU.id
    expect(screen.getByTestId(`persistent-tooltip-badge-${badgeId}`)).toBeTruthy()

    // 点击更多操作按钮打开下拉菜单 -> 徽标消失并持久化
    const expandIcons = screen.getAllByText('expand_more')
    fireEvent.click(expandIcons[0].closest('button') as HTMLButtonElement)
    expect(screen.queryByTestId(`persistent-tooltip-badge-${badgeId}`)).toBeNull()
    expect(localStorage.getItem(`tooltip_dismissed_${badgeId}`)).toBe('true')
  })
})
