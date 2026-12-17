import React from 'react'
import { render, screen, act, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { OrganizeToolbar } from '../components/OrganizeToolbar'
import { ViewVisibilityContext } from '../../../../lib/view-visibility'

vi.mock('@app/languages', () => ({
  t: (s: string) => s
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
  unobserve() {}
  disconnect() {}
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('保存虚拟目录按钮持久 Tooltip', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    ;(globalThis as any).IntersectionObserver = MockIntersectionObserver
    ;(globalThis as any).ResizeObserver = MockResizeObserver
    HTMLElement.prototype.getBoundingClientRect = vi.fn(() => ({
      top: 100,
      left: 200,
      width: 120,
      height: 36,
      bottom: 136,
      right: 320,
      x: 200,
      y: 100,
      toJSON: () => {}
    }))
    ;(HTMLElement.prototype as any).checkVisibility = () => true
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('done 阶段展示「满意可以保存为虚拟目录，支持随时导出」持久提示，点击按钮后持久化关闭', () => {
    const onSave = vi.fn()
    render(
      <MemoryRouter initialEntries={['/organize']}>
        <ViewVisibilityContext.Provider value={true}>
          <OrganizeToolbar
            currentVDir={null}
            virtualDirectories={[]}
            mode="fine-organize"
            organizeMode="fine-organize"
            onModeChange={vi.fn()}
            options={{
              allowAICreateDirectories: true,
              skipEmptyDirectories: false,
              deduplicateFiles: false,
              flattenToRoot: false
            }}
            onOptionsChange={vi.fn()}
            onSave={onSave}
            onReorganize={vi.fn()}
            onStartOrganize={vi.fn()}
            onBack={vi.fn()}
            onSwitchVDir={vi.fn()}
            onCreateNew={vi.fn()}
            onRenameVDir={vi.fn()}
            onDeleteVDir={vi.fn()}
            onEditStrategy={vi.fn()}
            phase="done"
          />
        </ViewVisibilityContext.Provider>
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(650)
    })

    expect(screen.getByText('满意可以保存为虚拟目录，支持随时导出')).toBeTruthy()

    // 超过 10s 仍持久显示（duration=0）
    act(() => {
      vi.advanceTimersByTime(15000)
    })
    expect(screen.getByText('满意可以保存为虚拟目录，支持随时导出')).toBeTruthy()

    // 点击「保存虚拟目录」按钮后触发保存并持久化关闭提示
    fireEvent.click(screen.getByText('保存虚拟目录'))
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('tooltip_dismissed_organize_save_virtual_dir_hint')).toBe('true')
    expect(screen.queryByText('满意可以保存为虚拟目录，支持随时导出')).toBeNull()
  })
})
