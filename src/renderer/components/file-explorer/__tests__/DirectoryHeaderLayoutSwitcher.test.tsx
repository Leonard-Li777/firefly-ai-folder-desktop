// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

// Mock ResizeObserver & IntersectionObserver
global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

global.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

// Mock window.PointerEvent for JSDOM
if (typeof window.PointerEvent === 'undefined') {
  ;(window as any).PointerEvent = class PointerEvent extends MouseEvent {}
}

// Mock window.electronAPI
;(window as any).electronAPI = {
  userTier: {
    getProfile: vi.fn().mockResolvedValue({ tier: 'free', status: 'ACTIVE' })
  },
  utils: {
    isPathEqual: (a: string, b: string) => a === b
  }
}

// Mock 语言包
vi.mock('@app/languages', () => ({
  t: (str: string, vars?: any) => {
    if (!vars) return str
    let res = str
    for (const [k, v] of Object.entries(vars)) {
      res = res.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
    }
    return res
  },
  i18nScope: { activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, vars?: any) => {
      if (!vars) return str
      let res = str
      for (const [k, v] of Object.entries(vars)) {
        res = res.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
      }
      return res
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../lib/posthog', () => ({ captureEvent: vi.fn() }))

import { DirectoryHeader } from '../DirectoryHeader'
import { useSearchStore } from '../../../stores/search-store'
import { useLayoutSwitcherStore } from '../../../stores/layout-switcher-store'
import { PAGE_IDS, LAYOUT_KEYS } from '../layout-switcher'
import type { WorkspaceDirectory } from '@firefly/types'

describe('DirectoryHeader (LayoutSwitcherButtons & LayoutActionSlot 恒定槽位)', () => {
  const mockWorkspace: WorkspaceDirectory = {
    id: 1,
    name: '测试工作目录',
    path: 'D:/test-workspace',
    type: 'SPEEDY',
    recursive: true,
    isActive: true
  }

  const mockProps = {
    currentWorkspaceDirectory: mockWorkspace,
    workspaceDirectories: [mockWorkspace],
    showDirectoryDropdown: false,
    isRealDirectory: true,
    onToggleDirectoryDropdown: vi.fn(),
    onSelectWorkspaceDirectory: vi.fn(),
    onAddWorkspaceDirectory: vi.fn(),
    dropdownRef: { current: null },
    onSearch: vi.fn()
  }

  beforeEach(() => {
    localStorage.clear()
    act(() => {
      useSearchStore.getState().setIsSearchOverlayOpen(false)
      useLayoutSwitcherStore.getState().resetAll()
    })
    vi.clearAllMocks()
  })

  it('AC-1: organize 下未打开搜索浮层时，槽位包装器恒定存在但按钮组物理不存在', () => {
    render(
      <MemoryRouter>
        <DirectoryHeader {...mockProps} layoutPageId={undefined} />
      </MemoryRouter>
    )

    // 槽位包装器必须存在
    const slot = screen.getByTestId('layout-action-slot')
    expect(slot).toBeDefined()
    // 防腐断言：严禁挂载 @container/*（container-type: inline-size），避免 flex 项固有宽度坍缩为 0px 导致按钮组溢出窗口
    expect(slot.className).not.toContain('@container/')
    expect(slot.className).toContain('shrink-0')

    // 按钮组必须物理不存在
    expect(screen.queryByTestId('layout-switcher-group')).toBeNull()
  })

  it('AC-1: organize 打开搜索浮层时水合为 search-overlay，槽位结构恒定且按钮组挂载', () => {
    const { rerender } = render(
      <MemoryRouter>
        <DirectoryHeader {...mockProps} layoutPageId={undefined} />
      </MemoryRouter>
    )

    const slotBefore = screen.getByTestId('layout-action-slot')
    const classNameBefore = slotBefore.className
    expect(screen.queryByTestId('layout-switcher-group')).toBeNull()

    // 打开搜索浮层
    act(() => {
      useSearchStore.getState().setIsSearchOverlayOpen(true)
    })

    rerender(
      <MemoryRouter>
        <DirectoryHeader {...mockProps} layoutPageId={undefined} />
      </MemoryRouter>
    )

    const slotAfter = screen.getByTestId('layout-action-slot')
    expect(slotAfter.className).toBe(classNameBefore)

    // 按钮组挂载，且当前激活为默认全横排
    const group = screen.getByTestId('layout-switcher-group')
    expect(group).toBeDefined()

    // 激活项为 all-row
    const allRowBtn = screen.getByTestId(`layout-btn-${LAYOUT_KEYS.ALL_ROW}`)
    expect(allRowBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('AC-3: 在 real-directory 下常用区渲染 3 项，当前激活项在首位并高亮', () => {
    render(
      <MemoryRouter>
        <DirectoryHeader {...mockProps} layoutPageId={PAGE_IDS.REAL_DIRECTORY} />
      </MemoryRouter>
    )

    const group = screen.getByTestId('layout-switcher-group')
    expect(group).toBeDefined()

    // 默认全横排高亮
    const activeBtn = screen.getByTestId(`layout-btn-${LAYOUT_KEYS.ALL_ROW}`)
    expect(activeBtn.getAttribute('aria-pressed')).toBe('true')

    // 常用区总共 3 项
    const buttons = group.querySelectorAll('button[data-testid^="layout-btn-"]')
    expect(buttons.length).toBe(3)
  })

  it('AC-4: 下拉菜单 Portal 至 document.body，点击项可完成布局切换', () => {
    render(
      <MemoryRouter>
        <DirectoryHeader {...mockProps} layoutPageId={PAGE_IDS.REAL_DIRECTORY} />
      </MemoryRouter>
    )

    const moreBtn = screen.getByTestId('layout-switcher-more-btn')
    expect(moreBtn).toBeDefined()

    // 点击展开下拉
    fireEvent.click(moreBtn)

    const dropdown = screen.getByTestId('layout-switcher-dropdown')
    expect(dropdown).toBeDefined()
    expect(dropdown.parentElement).toBe(document.body)

    // 点击三宫格 tri
    const triItem = screen.getByTestId(`dropdown-item-${LAYOUT_KEYS.TRI}`)
    fireEvent.click(triItem)

    // 下拉应自动关闭
    expect(screen.queryByTestId('layout-switcher-dropdown')).toBeNull()

    // store 中当前页面布局应已变为 tri
    expect(useLayoutSwitcherStore.getState().getLayoutKey(PAGE_IDS.REAL_DIRECTORY)).toBe(
      LAYOUT_KEYS.TRI
    )
  })

  it('AC-5: 第二排具备响应式弹性契约，Hub 区域支持等比压缩且布局槽位防挤出 (shrink-0)', () => {
    render(
      <MemoryRouter>
        <DirectoryHeader {...mockProps} layoutPageId={PAGE_IDS.REAL_DIRECTORY} />
      </MemoryRouter>
    )

    // 1. Hub 区域允许等比压缩 (包含 shrink 与 min-w-0)
    const hub = screen.getByTestId('directory-header-hub')
    expect(hub).toBeDefined()
    expect(hub.className).toContain('shrink')
    expect(hub.className).toContain('min-w-0')

    // 2. 布局按钮槽位具备 shrink-0，避免宽度不足时被挤压或溢出
    const slot = screen.getByTestId('layout-action-slot')
    expect(slot).toBeDefined()
    expect(slot.className).toContain('shrink-0')

    // 3. 布局按钮组常用区外部 3 个按钮保持常驻可见，不被响应式断点隐藏
    const group = screen.getByTestId('layout-switcher-group')
    const buttons = group.querySelectorAll('button[data-testid^="layout-btn-"]')
    expect(buttons.length).toBe(3)
    buttons.forEach(btn => {
      expect(btn.className).not.toContain('max-[879px]:hidden')
    })
  })

  it('AC-6: 导出页面 (/virtual-directory/export) 禁用布局切换器，不显示布局按钮组', () => {
    render(
      <MemoryRouter initialEntries={['/virtual-directory/export']}>
        <DirectoryHeader {...mockProps} layoutPageId={PAGE_IDS.VIRTUAL_DIRECTORY} />
      </MemoryRouter>
    )

    // 槽位包装器恒定存在以杜绝抖动，但布局按钮组不渲染
    const slot = screen.getByTestId('layout-action-slot')
    expect(slot).toBeDefined()
    expect(screen.queryByTestId('layout-switcher-group')).toBeNull()
  })

  it('AC-7: Hub 第二排可用宽度计算应扣除右侧 LayoutActionSlot 与搜索框最小宽度，并在缩窄时驱动 Stepper 优先隐藏编号与图标', () => {
    const resizeCallbacks = new Map<Element, () => void>()
    const OriginalRO = global.ResizeObserver
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientWidth'
    )
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetWidth'
    )
    const originalScrollWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollWidth'
    )
    const originalGetComputedStyle = window.getComputedStyle

    let currentRowWidth = 1200

    global.ResizeObserver = class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(el: Element) {
        resizeCallbacks.set(el, () => this.cb([{ target: el } as ResizeObserverEntry], this as any))
      }
      unobserve(el: Element) {
        resizeCallbacks.delete(el)
      }
      disconnect() {}
    } as any

    try {
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
        configurable: true,
        get() {
          if ((this as HTMLElement).hasAttribute('data-stepper-label')) return 44
          return 0
        }
      })

      render(
        <MemoryRouter initialEntries={['/real-directory']}>
          <DirectoryHeader {...mockProps} layoutPageId={PAGE_IDS.REAL_DIRECTORY} />
        </MemoryRouter>
      )

      const hub = screen.getByTestId('directory-header-hub')
      const hubRow = hub.parentElement as HTMLElement
      const slot = screen.getByTestId('layout-action-slot')
      const searchInput = screen.getByTestId('global-search-input')
      const searchContainer = searchInput.closest('div.ml-auto') as HTMLElement

      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get() {
          if (this === hubRow) return currentRowWidth
          return 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() {
          if (this === slot) return 110
          if (this === hub.children[0]) return 120 // 目录选择器
          if (this === hub.children[1]) return 28 // 齿轮按钮
          if (this === hub.children[2]) return 1 // 分隔线
          return 0
        }
      })

      vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
        const base = originalGetComputedStyle(el)
        if (el === hubRow) {
          return {
            ...base,
            paddingLeft: '16px',
            paddingRight: '16px',
            columnGap: '24px',
            gap: '24px'
          } as CSSStyleDeclaration
        }
        if (el === searchContainer) {
          return { ...base, minWidth: '200px' } as CSSStyleDeclaration
        }
        if (el === slot) {
          return { ...base, marginLeft: '8px', marginRight: '0px' } as CSSStyleDeclaration
        }
        if (el === hub) {
          return { ...base, columnGap: '4px', gap: '4px' } as CSSStyleDeclaration
        }
        if (el === hub.children[2]) {
          return { ...base, marginLeft: '2px', marginRight: '2px' } as CSSStyleDeclaration
        }
        return base
      })

      // 扣除项合计：rowPadX(32) + 2*rowGap(48) + searchMin(200) + slot(110+8) + nonStepper(120+28+1+4) + hubGaps(12) + wrapperPadX(0) = 563px
      // Stepper: textOnlyWidth=412, noBadgeWidth=512, fullWidth=652
      const triggerRowResize = () => {
        act(() => {
          resizeCallbacks.get(hubRow)?.()
        })
      }

      // 1) rowWidth = 1250 -> available = 687 >= 652 -> full
      currentRowWidth = 1250
      triggerRowResize()
      const stepper = screen.getByTestId('directory-stepper')
      expect(stepper.getAttribute('data-display-mode')).toBe('full')

      // 2) rowWidth = 1120 -> available = 557（若漏算 LayoutActionSlot 118+24=142px 会误判为 699 >= 652 而停留在 full）
      // 正确扣除后 512 <= 557 < 652 -> 优先隐藏编号（no-badge）
      currentRowWidth = 1120
      triggerRowResize()
      expect(stepper.getAttribute('data-display-mode')).toBe('no-badge')
      expect(screen.queryByTestId('stepper-step-number-real')).toBeNull()
      expect(screen.getByTestId('stepper-step-icon-real')).toBeTruthy()

      // 3) rowWidth = 1000 -> available = 437 < 512 -> 继续隐藏图标（text-only）
      currentRowWidth = 1000
      triggerRowResize()
      expect(stepper.getAttribute('data-display-mode')).toBe('text-only')
      expect(screen.queryByTestId('stepper-step-number-real')).toBeNull()
      expect(screen.queryByTestId('stepper-step-icon-real')).toBeNull()
      expect(screen.getByText('真实目录')).toBeTruthy()
    } finally {
      global.ResizeObserver = OriginalRO
      vi.restoreAllMocks()
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth)
      } else {
        delete (HTMLElement.prototype as any).clientWidth
      }
      if (originalOffsetWidth) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth)
      } else {
        delete (HTMLElement.prototype as any).offsetWidth
      }
      if (originalScrollWidth) {
        Object.defineProperty(HTMLElement.prototype, 'scrollWidth', originalScrollWidth)
      } else {
        delete (HTMLElement.prototype as any).scrollWidth
      }
    }
  })
})
