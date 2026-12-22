import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, act, fireEvent } from '@testing-library/react'
import { GlobalSearchOverlay } from '../index'
import { useSearchStore } from '../../../../stores/search-store'
import type { FileItem, WorkspaceDirectory } from '@firefly/types'

vi.mock('@app/languages', () => ({
  default: {},
  t: (key: string, params?: Record<string, unknown>) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
      }
      return res
    }
    return key
  }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ t: (k: string) => k })
}))

vi.mock('@/renderer/components/file-explorer/FileExplorerLayout', () => ({
  FileExplorerLayout: (props: any) => (
    <div data-testid="file-explorer-layout" data-loading={String(props.isLoading)}>
      {props.isLoading && props.files.length === 0 && (
        <div data-testid="search-loading">正在搜索...</div>
      )}
      <div data-testid="file-count">{props.files.length}</div>
      {props.files.map((f: any) => (
        <div key={f.path} data-path={f.path} data-testid="file-item">
          {f.name}
        </div>
      ))}
      {props.renderToolbar &&
        props.renderToolbar({
          viewMode: props.viewMode,
          setViewMode: props.onViewModeChange,
          gridCardWidth: 120,
          setGridCardWidth: vi.fn(),
          files: props.files
        })}
      {props.renderFooter && props.renderFooter({ files: props.files })}
    </div>
  )
}))

vi.mock('../FileExplorerLayout', () => ({
  FileExplorerLayout: (props: any) => (
    <div data-testid="file-explorer-layout" data-loading={String(props.isLoading)}>
      {props.isLoading && props.files.length === 0 && (
        <div data-testid="search-loading">正在搜索...</div>
      )}
      <div data-testid="file-count">{props.files.length}</div>
      {props.files.map((f: any) => (
        <div key={f.path} data-path={f.path} data-testid="file-item">
          {f.name}
        </div>
      ))}
      {props.renderToolbar &&
        props.renderToolbar({
          viewMode: props.viewMode,
          setViewMode: props.onViewModeChange,
          gridCardWidth: 120,
          setGridCardWidth: vi.fn(),
          files: props.files
        })}
      {props.renderFooter && props.renderFooter({ files: props.files })}
    </div>
  )
}))

vi.mock('@/renderer/stores/preview-overlay-store', () => {
  const state = {
    activePageId: 'main-page',
    filePath: '',
    fileName: '',
    extension: '',
    clearPreview: vi.fn(),
    getPagePreviewFile: vi.fn(),
    pageStates: {}
  }
  const store: any = vi.fn((selector?: any) => (selector ? selector(state) : state))
  store.getState = () => state
  store.setState = vi.fn()
  return { usePreviewOverlayStore: store }
})

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

// 补齐 JSDOM 缺失的 ResizeObserver
global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

describe('GlobalSearchOverlay (Issue 03 / 双阶段流式上屏与呼吸微条)', () => {
  let progressCallback: ((payload: any) => void) | null = null
  const mockWorkspace: WorkspaceDirectory = {
    id: 1,
    name: 'Work',
    path: 'C:\\Work',
    type: 'SPEEDY',
    recursive: true,
    isActive: true
  }

  beforeEach(() => {
    vi.useFakeTimers()
    progressCallback = null
    localStorage.removeItem('search_similarity_threshold')
    useSearchStore.setState({ globalSearchKeyword: '' })
    ;(window as any).electronAPI = {
      searchWorkspaceFiles: vi.fn().mockImplementation(() => new Promise(() => {})),
      onSearchProgress: vi.fn().mockImplementation(cb => {
        progressCallback = cb
        return () => {
          progressCallback = null
        }
      }),
      onAnalysisQueueUpdated: vi.fn(() => () => {}),
      getConfigValue: vi.fn(() => undefined),
      utils: {
        openFileWithDefaultApp: vi.fn()
      }
    }
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('未输入搜索词时不渲染浮层', () => {
    const { container } = render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)
    expect(container.firstChild).toBeNull()
  })

  it('输入搜索词后渲染浮层，且流式接收 Phase 1 时立即上屏并展示语义对齐中呼吸条', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: 'report' })
    })

    await act(async () => {
      vi.advanceTimersByTime(260)
    })

    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenCalledWith(
      'report',
      'C:\\Work',
      expect.objectContaining({ stream: true, seq: 2 })
    )

    const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
    const currentSeq = calls[calls.length - 1][2].seq

    // 模拟后端推送 Phase 1 字面先行结果 (Top 100)
    const phase1Items: FileItem[] = [
      { id: '1', path: 'C:\\Work\\report-2024.docx', name: 'report-2024.docx', size: 1024 } as any
    ]

    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq: currentSeq,
        items: phase1Items,
        total: 1,
        tokens: ['report']
      })
    })

    // 验证 Phase 1 立即上屏
    expect(screen.getByTestId('file-count')).toHaveTextContent('1')
    expect(screen.getByText('report-2024.docx')).toBeInTheDocument()
    // 验证呼吸徽章展示
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()
  })

  it('Phase 2 到达后置换全量结果并恢复空闲态 (呼吸徽章淡出)', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: 'report' })
    })
    await act(async () => {
      vi.advanceTimersByTime(260)
    })

    const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
    const currentSeq = calls[calls.length - 1][2].seq

    // Phase 1
    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq: currentSeq,
        items: [{ id: '1', path: 'C:\\Work\\report-2024.docx', name: 'report-2024.docx' } as any],
        total: 1
      })
    })
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()

    // Phase 2
    act(() => {
      progressCallback?.({
        phase: 'phase2',
        seq: currentSeq,
        items: [
          { id: '1', path: 'C:\\Work\\report-2024.docx', name: 'report-2024.docx' } as any,
          {
            id: '2',
            path: 'C:\\Work\\annual-summary.pdf',
            name: 'annual-summary.pdf',
            matchType: 'semantic'
          } as any
        ],
        total: 2
      })
    })

    expect(screen.getByTestId('file-count')).toHaveTextContent('2')
    expect(screen.getByText('annual-summary.pdf')).toBeInTheDocument()
    // 验证呼吸徽章已恢复空闲态
    expect(screen.queryByText('深度语义对齐中...')).toBeNull()
  })

  it('安全熔断：若 Phase 2 超过 6000ms 未返回，呼吸条状态机自动平滑归位至 idle', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: 'timeout-test' })
    })
    await act(async () => {
      vi.advanceTimersByTime(260)
    })

    const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
    const currentSeq = calls[calls.length - 1][2].seq

    // Phase 1 触发
    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq: currentSeq,
        items: [{ id: '1', path: 'C:\\Work\\file.txt', name: 'file.txt' } as any],
        total: 1
      })
    })
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()

    // 快进 6000ms 触发安全超时熔断
    await act(async () => {
      vi.advanceTimersByTime(6100)
    })

    // 验证呼吸徽章已安全归位 idle，未无限期挂起
    expect(screen.queryByText('深度语义对齐中...')).toBeNull()
  })

  it('在 Toolbar 中正确展示搜索统计信息与视图设置组件', () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: 'invoice' })
    })

    expect(screen.getByText('"invoice"')).toBeInTheDocument()
    expect(screen.getByText(/全域搜索:/)).toBeInTheDocument()
  })

  it('按 ESC 键或点击退出按钮立即关闭浮层并清理搜索', () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: 'test' })
    })

    expect(screen.getByText('"test"')).toBeInTheDocument()

    // 模拟按下 Escape 键
    fireEvent.keyDown(window, { key: 'Escape' })

    expect(useSearchStore.getState().globalSearchKeyword).toBe('')
  })

  it('纯语义词检索：Phase 1 命中 0 项时保持 Loading 态，绝不提前呈现没有文件的假空态，直到 Phase 2 给出结果', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '红色跑车' })
    })
    await act(async () => {
      vi.advanceTimersByTime(260)
    })

    const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
    const currentSeq = calls[calls.length - 1][2].seq

    // 模拟 Phase 1 零命中推送（纯语义词，文件名/标签无匹配）
    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq: currentSeq,
        items: [],
        total: 0
      })
    })

    // 验证：此时绝对不能展示「没有找到匹配的文件」假空态，而应展示正在搜索的 Loading 与呼吸提示
    expect(screen.queryByText('没有找到匹配的文件')).toBeNull()
    expect(screen.getByText('正在搜索...')).toBeInTheDocument()
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()

    // 模拟 Phase 2 经过深度向量与视频切片分析后返回 1 个文件
    act(() => {
      progressCallback?.({
        phase: 'phase2',
        seq: currentSeq,
        items: [
          { id: '1', path: 'C:\\Work\\car.mp4', name: 'car.mp4', matchType: 'semantic' } as any
        ],
        total: 1
      })
    })

    // 验证：Phase 2 到达后 Loading 结束，正常展示检索卡片
    expect(screen.queryByText('正在搜索...')).toBeNull()
    expect(screen.queryByText('没有找到匹配的文件')).toBeNull()
    expect(screen.getByText('car.mp4')).toBeInTheDocument()
  })

  it('顶部工具栏展示匹配度滑块，拖动后防抖透传 similarityThreshold、持久化至 localStorage 并支持一键复位', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '两人' })
    })
    await act(async () => {
      vi.advanceTimersByTime(260)
    })

    // 初始默认 30%（位于绿色推荐最优区间 28%~42%），不显示复位按钮，首轮检索透传 similarityThreshold: 0.30
    expect(screen.getByTestId('search-similarity-value')).toHaveTextContent('30%')
    expect(screen.getByTestId('search-similarity-zone')).toHaveTextContent('推荐')
    expect(screen.getByTestId('search-similarity-slider')).toHaveAttribute('data-zone', 'optimal')
    expect(screen.queryByTestId('search-similarity-reset')).toBeNull()
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenLastCalledWith(
      '两人',
      'C:\\Work',
      expect.objectContaining({ similarityThreshold: 0.3 })
    )

    // 拖动滑块至 24%（宽泛区间）
    const slider = screen.getByTestId('search-similarity-slider')
    fireEvent.change(slider, { target: { value: '24' } })

    expect(screen.getByTestId('search-similarity-value')).toHaveTextContent('24%')
    expect(screen.getByTestId('search-similarity-zone')).toHaveTextContent('宽泛')
    expect(slider).toHaveAttribute('data-zone', 'loose')
    expect(localStorage.getItem('search_similarity_threshold')).toBe('0.24')
    expect(screen.getByTestId('search-similarity-reset')).toBeInTheDocument()

    await act(async () => {
      vi.advanceTimersByTime(260)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenLastCalledWith(
      '两人',
      'C:\\Work',
      expect.objectContaining({ similarityThreshold: 0.24 })
    )

    // 点击一键复位恢复 30%（推荐区间）
    fireEvent.click(screen.getByTestId('search-similarity-reset'))
    expect(screen.getByTestId('search-similarity-value')).toHaveTextContent('30%')
    expect(screen.getByTestId('search-similarity-zone')).toHaveTextContent('推荐')
    expect(localStorage.getItem('search_similarity_threshold')).toBe('0.30')
    expect(screen.queryByTestId('search-similarity-reset')).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(260)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenLastCalledWith(
      '两人',
      'C:\\Work',
      expect.objectContaining({ similarityThreshold: 0.3 })
    )
  })

  it('重新挂载时从 localStorage 恢复上次保存的匹配度阈值', async () => {
    localStorage.setItem('search_similarity_threshold', '0.42')
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '两人' })
    })
    await act(async () => {
      vi.advanceTimersByTime(260)
    })

    expect(screen.getByTestId('search-similarity-value')).toHaveTextContent('42%')
    expect(screen.getByTestId('search-similarity-reset')).toBeInTheDocument()
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenLastCalledWith(
      '两人',
      'C:\\Work',
      expect.objectContaining({ similarityThreshold: 0.42 })
    )
  })

  it('AC-7: 150ms 防抖触发，点击卡片或键盘 ArrowDown 冻结后同步拦截 phase2、phase3 与 invoke 返回，且 6000ms 定时器无泄漏', async () => {
    let resolveInvoke!: (v: any) => void
    ;(window as any).electronAPI.searchWorkspaceFiles = vi.fn(
      () =>
        new Promise(res => {
          resolveInvoke = res
        })
    )

    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '季度财报' })
    })

    // 149ms 尚未触发，150ms 准时触发
    await act(async () => {
      vi.advanceTimersByTime(149)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenCalledTimes(1)

    const seq = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls[0][2].seq

    // Phase 1 上屏
    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq,
        items: [{ id: '1', path: 'C:\\Work\\q1-report.pdf', name: 'q1-report.pdf' } as any],
        total: 1
      })
    })
    expect(screen.getByText('q1-report.pdf')).toBeInTheDocument()
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()

    // 用户点击 [data-path] 卡片触发冻结
    fireEvent.pointerDown(screen.getByText('q1-report.pdf'))
    expect(screen.queryByText('深度语义对齐中...')).toBeNull()

    // 随后推送 phase2、phase3 与 invoke 返回 —— 全部被拦截，列表不被覆盖
    act(() => {
      progressCallback?.({
        phase: 'phase2',
        seq,
        items: [{ id: '2', path: 'C:\\Work\\replaced.pdf', name: 'replaced.pdf' } as any],
        total: 1
      })
      progressCallback?.({
        phase: 'phase3',
        seq,
        items: [{ id: '3', path: 'C:\\Work\\clip.jpg', name: 'clip.jpg' } as any],
        total: 1
      })
    })
    await act(async () => {
      resolveInvoke([{ id: '4', path: 'C:\\Work\\invoke.pdf', name: 'invoke.pdf' }])
      await Promise.resolve()
    })

    expect(screen.getByTestId('file-count')).toHaveTextContent('1')
    expect(screen.getByText('q1-report.pdf')).toBeInTheDocument()
    expect(screen.queryByText('replaced.pdf')).toBeNull()
    expect(screen.queryByText('clip.jpg')).toBeNull()
    expect(screen.queryByText('invoke.pdf')).toBeNull()
  })

  it('AC-7(键盘冻结): 键盘 ArrowDown 冻结后同步拦截 phase2、phase3 与 invoke 返回', async () => {
    let resolveInvoke!: (v: any) => void
    ;(window as any).electronAPI.searchWorkspaceFiles = vi.fn(
      () =>
        new Promise(res => {
          resolveInvoke = res
        })
    )

    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '年度预算' })
    })
    await act(async () => {
      vi.advanceTimersByTime(150)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenCalledTimes(1)

    const seq = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls[0][2].seq

    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq,
        items: [{ id: '1', path: 'C:\\Work\\budget-2025.xlsx', name: 'budget-2025.xlsx' } as any],
        total: 1
      })
    })
    expect(screen.getByText('budget-2025.xlsx')).toBeInTheDocument()
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()

    // 键盘 ArrowDown 触发捕获阶段冻结
    fireEvent.keyDown(screen.getByTestId('global-search-overlay'), { key: 'ArrowDown' })
    expect(screen.queryByText('深度语义对齐中...')).toBeNull()
    expect(screen.getByTestId('global-search-overlay')).toHaveAttribute(
      'data-search-phase',
      'cancelled'
    )

    // 随后推送 phase2、phase3 与 invoke 返回 —— 全部被拦截
    act(() => {
      progressCallback?.({
        phase: 'phase2',
        seq,
        items: [{ id: '2', path: 'C:\\Work\\p2-overwrite.xlsx', name: 'p2-overwrite.xlsx' } as any],
        total: 1
      })
      progressCallback?.({
        phase: 'phase3',
        seq,
        items: [{ id: '3', path: 'C:\\Work\\p3-clip.png', name: 'p3-clip.png' } as any],
        total: 1
      })
    })
    await act(async () => {
      resolveInvoke([{ id: '4', path: 'C:\\Work\\invoke-late.xlsx', name: 'invoke-late.xlsx' }])
      await Promise.resolve()
    })

    expect(screen.getByTestId('file-count')).toHaveTextContent('1')
    expect(screen.getByText('budget-2025.xlsx')).toBeInTheDocument()
    expect(screen.queryByText('p2-overwrite.xlsx')).toBeNull()
    expect(screen.queryByText('p3-clip.png')).toBeNull()
    expect(screen.queryByText('invoke-late.xlsx')).toBeNull()
  })

  it('AC-7(定时器无泄漏): 连续搜索 3 次并挂起 Omni 6000ms，活跃定时器数量 <= 1 且 6100ms 后收敛', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    for (const kw of ['连续词一', '连续词二', '连续词三']) {
      act(() => {
        useSearchStore.setState({ globalSearchKeyword: kw })
      })
      await act(async () => {
        vi.advanceTimersByTime(150)
      })
      const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
      const seq = calls[calls.length - 1][2].seq
      act(() => {
        progressCallback?.({
          phase: 'phase1',
          seq,
          items: [{ id: `id-${seq}`, path: `C:\\Work\\${kw}.txt`, name: `${kw}.txt` } as any],
          total: 1
        })
      })
    }

    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenCalledTimes(3)
    expect(screen.getByText('连续词三.txt')).toBeInTheDocument()
    expect(screen.getByText('深度语义对齐中...')).toBeInTheDocument()
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1)

    await act(async () => {
      vi.advanceTimersByTime(6100)
    })

    expect(screen.queryByText('深度语义对齐中...')).toBeNull()
    expect(screen.getByTestId('global-search-overlay')).toHaveAttribute(
      'data-search-phase',
      'fusion'
    )
    expect(vi.getTimerCount()).toBe(0)
  })

  it('首屏未滚动（scrollTop=0）时 Phase 2 重排把 Phase 1 首项挤到列表中后部，绝不自动滚到列表中部', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '白色走廊' })
    })
    await act(async () => {
      vi.advanceTimersByTime(160)
    })

    const overlay = screen.getByTestId('global-search-overlay')
    // 前置一个无关的 .overflow-y-auto 干扰节点，锁定 getSearchScroller 按优先级选中虚拟列表容器
    const decoy = document.createElement('div')
    decoy.className = 'overflow-y-auto'
    decoy.scrollTop = 999
    overlay.insertBefore(decoy, overlay.firstChild)

    const listHost = document.createElement('div')
    listHost.setAttribute('data-scroll-container', 'virtual-file-list')
    const scroller = document.createElement('div')
    scroller.className = 'scrollbar-thin'
    scroller.scrollTop = 0
    listHost.appendChild(scroller)
    overlay.appendChild(listHost)

    const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
    const seq = calls[calls.length - 1][2].seq

    // Phase 1：先返回 1 个普通标签命中项
    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq,
        items: [
          { id: 'p1-0', path: 'C:\\Work\\white-tag-only.png', name: 'white-tag-only.png' } as any
        ],
        total: 1
      })
    })

    // Phase 2：语义/CLIP 把「白色几何走廊」排在首位，把 Phase 1 首项挤到索引 15
    const phase2Items: FileItem[] = [
      { id: 'corridor', path: 'C:\\Work\\corridor.webp', name: 'corridor.webp' } as any,
      ...(Array.from({ length: 14 }, (_, i) => ({
        id: `mid-${i}`,
        path: `C:\\Work\\mid-${i}.png`,
        name: `mid-${i}.png`
      })) as any[]),
      { id: 'p1-0', path: 'C:\\Work\\white-tag-only.png', name: 'white-tag-only.png' } as any
    ]

    act(() => {
      progressCallback?.({
        phase: 'phase2',
        seq,
        items: phase2Items,
        total: phase2Items.length
      })
    })

    // 处于首屏顶部时严禁自动跳转至索引 15 对应的列表中部
    expect(scroller.scrollTop).toBe(0)
    expect(screen.getAllByTestId('file-item')[0]).toHaveTextContent('corridor.webp')
  })

  it('发起新一轮搜索时自动将滚动位置归零', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '第一轮搜索' })
    })
    await act(async () => {
      vi.advanceTimersByTime(160)
    })

    const overlay = screen.getByTestId('global-search-overlay')
    const scroller = document.createElement('div')
    scroller.className = 'scrollbar-thin'
    scroller.scrollTop = 800
    overlay.appendChild(scroller)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '白色走廊' })
    })

    expect(scroller.scrollTop).toBe(0)
  })

  it('search-list 模式下用户已主动下滚（scrollTop > 首行高）时，Phase 2 重排仍按锚点重定位', async () => {
    render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

    act(() => {
      useSearchStore.setState({ globalSearchKeyword: '白色走廊' })
    })
    await act(async () => {
      vi.advanceTimersByTime(160)
    })

    const overlay = screen.getByTestId('global-search-overlay')
    const listHost = document.createElement('div')
    listHost.setAttribute('data-scroll-container', 'virtual-file-list')
    const scroller = document.createElement('div')
    scroller.className = 'scrollbar-thin'
    scroller.scrollTop = 500
    listHost.appendChild(scroller)
    overlay.appendChild(listHost)

    const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
    const seq = calls[calls.length - 1][2].seq

    act(() => {
      progressCallback?.({
        phase: 'phase1',
        seq,
        items: [{ id: 'p1-0', path: 'C:\\Work\\anchor-item.png', name: 'anchor-item.png' } as any],
        total: 1
      })
    })

    const phase2Items: FileItem[] = [
      ...(Array.from({ length: 15 }, (_, i) => ({
        id: `top-${i}`,
        path: `C:\\Work\\top-${i}.png`,
        name: `top-${i}.png`
      })) as any[]),
      { id: 'p1-0', path: 'C:\\Work\\anchor-item.png', name: 'anchor-item.png' } as any
    ]

    act(() => {
      progressCallback?.({
        phase: 'phase2',
        seq,
        items: phase2Items,
        total: phase2Items.length
      })
    })

    // 锚点文件位于 index=15，SEARCH_LIST_ROW_HEIGHT=104 → 期望定位到 15 * 104 = 1560
    expect(scroller.scrollTop).toBe(15 * 104)
  })

  it('非 search-list 模式（如 grid）下即使已下滚，Phase 2 重排也不按列表行高错误跳滚', async () => {
    window.localStorage.setItem('page_view_mode_search_overlay', 'grid')
    try {
      render(<GlobalSearchOverlay workspaceDirectory={mockWorkspace} />)

      act(() => {
        useSearchStore.setState({ globalSearchKeyword: '白色走廊' })
      })
      await act(async () => {
        vi.advanceTimersByTime(160)
      })

      const overlay = screen.getByTestId('global-search-overlay')
      const listHost = document.createElement('div')
      listHost.setAttribute('data-scroll-container', 'virtual-file-list')
      const scroller = document.createElement('div')
      scroller.className = 'scrollbar-thin'
      scroller.scrollTop = 500
      listHost.appendChild(scroller)
      overlay.appendChild(listHost)

      const calls = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls
      const seq = calls[calls.length - 1][2].seq

      act(() => {
        progressCallback?.({
          phase: 'phase1',
          seq,
          items: [
            { id: 'p1-0', path: 'C:\\Work\\anchor-item.png', name: 'anchor-item.png' } as any
          ],
          total: 1
        })
      })

      const phase2Items: FileItem[] = [
        ...(Array.from({ length: 15 }, (_, i) => ({
          id: `top-${i}`,
          path: `C:\\Work\\top-${i}.png`,
          name: `top-${i}.png`
        })) as any[]),
        { id: 'p1-0', path: 'C:\\Work\\anchor-item.png', name: 'anchor-item.png' } as any
      ]

      act(() => {
        progressCallback?.({
          phase: 'phase2',
          seq,
          items: phase2Items,
          total: phase2Items.length
        })
      })

      expect(scroller.scrollTop).toBe(500)
    } finally {
      window.localStorage.removeItem('page_view_mode_search_overlay')
    }
  })
})
