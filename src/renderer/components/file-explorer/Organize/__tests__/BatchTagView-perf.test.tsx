import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { DimensionGroup } from '@firefly/types'
import { concept } from '@firefly/shared'
import { BatchTagView, clearBatchTagPresetCache } from '../components/BatchTagView'
import { buildEffectiveDimensionGroups } from '../components/batch-tag-view/effective-dimension-groups'
import { useAnalyzedDirectoryStore } from '../../../../stores/analyzed-directory-store'

const { mockT } = vi.hoisted(() => {
  const tFn = (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
      }
      return res
    }
    return key
  }
  return { mockT: tFn }
})

vi.mock('@app/languages', () => ({
  t: mockT,
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: mockT, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: mockT, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ activeLanguage: 'zh-CN', t: mockT })
}))

vi.mock('../../../common/SplitPane', () => ({
  SplitPane: ({ sections }: any) => (
    <div data-testid="split-pane">
      {sections.map((s: any) => (
        <div key={s.id} data-testid={`section-${s.id}`}>
          {s.content}
        </div>
      ))}
    </div>
  )
}))

vi.mock('../../../common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn()
  }
}))

describe('BatchTagView 性能优化回归测试', () => {
  beforeEach(() => {
    clearBatchTagPresetCache()
    useAnalyzedDirectoryStore.setState({ currentWorkspaceDirectory: null } as any)
  })

  afterEach(() => {
    cleanup()
    clearBatchTagPresetCache()
    useAnalyzedDirectoryStore.setState({ currentWorkspaceDirectory: null } as any)
    vi.restoreAllMocks()
  })

  it('buildEffectiveDimensionGroups 合并 3,000+ 泛维度自定义标签为线性复杂度（无 O(T²) 退化）', () => {
    const contentGroup: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: concept('内容标签'),
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: Array.from({ length: 1500 }, (_, i) => ({
        dimensionId: 28,
        dimensionName: '内容标签',
        level: 0,
        tagValue: `preset_tag_${i}`,
        fileCount: 1500 - i
      }))
    }

    const customSet = new Set<string>()
    const tagFileCounts: Record<string, number> = {}
    for (let i = 0; i < 2000; i++) {
      const name = `custom_tag_${i}`
      customSet.add(name)
      tagFileCounts[name] = i + 1
    }

    const start = performance.now()
    const result = buildEffectiveDimensionGroups({
      fullPresetGroups: [contentGroup],
      dimensionGroups: [contentGroup],
      fileCustomTags: new Map([['28', customSet]]),
      tagFileCounts,
      deletedTagKeys: new Set(),
      rootCategoryNamesSet: new Set(['内容标签'])
    })
    const elapsed = performance.now() - start

    expect(result).toHaveLength(1)
    expect(result[0].tags.length).toBe(3500)
    // 原 O(T²) 实现在 3500 标签下耗时数百毫秒，优化为 O(T) 后应远低于 200ms
    expect(elapsed).toBeLessThan(200)
  })

  it('大规模泛维度默认仅渲染首屏 80 个标签，支持展开更多、搜索全量命中与聚焦文件标签优先展示', async () => {
    const totalTags = 350
    const largePanGroup: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: concept('内容标签'),
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: Array.from({ length: totalTags }, (_, i) => ({
        dimensionId: 28,
        dimensionName: '内容标签',
        level: 0,
        tagValue: `语义标签_${String(i).padStart(3, '0')}`,
        fileCount: totalTags - i
      }))
    }

    ;(window as any).electronAPI = {
      analyzedDirectory: {
        getDimensionGroups: vi.fn().mockResolvedValue({ groups: [largePanGroup] })
      }
    }

    const inspectedFile = {
      id: 1,
      name: 'deep.jpg',
      dimensionTags: [{ dimensionId: 28, tagValue: '语义标签_349' }]
    }

    render(
      <BatchTagView
        files={[inspectedFile]}
        dimensionGroups={[largePanGroup]}
        onSaveTags={vi.fn()}
        inspectedFile={inspectedFile}
      />
    )

    // 等待挂载期异步 getDimensionGroups 收口，避免未包裹 act 的异步更新警告
    await waitFor(() => {
      expect(
        (window as any).electronAPI.analyzedDirectory.getDimensionGroups
      ).toHaveBeenCalledTimes(1)
    })

    // 首屏保留高频前 80 个 + 聚焦文件命中的第 349 号标签（不会被截断隐藏）
    expect(screen.getByText('语义标签_000')).toBeInTheDocument()
    expect(screen.getAllByText('语义标签_349').length).toBeGreaterThanOrEqual(2) // Inspector Banner + TagPill
    expect(screen.queryByText('语义标签_150')).not.toBeInTheDocument()
    expect(screen.getByText('展开更多 (+200)')).toBeInTheDocument()
    expect(screen.getByText('展开全部 (269)')).toBeInTheDocument()

    // 点击「展开更多 (+200)」后，第 150 号标签立刻出现
    fireEvent.click(screen.getByText('展开更多 (+200)'))
    expect(screen.getByText('语义标签_150')).toBeInTheDocument()

    // 搜索可直接命中原本在 80 之后的任意标签
    const searchInput = screen.getByPlaceholderText('搜索标签或维度...')
    fireEvent.change(searchInput, { target: { value: '语义标签_320' } })
    expect(screen.getByText('语义标签_320')).toBeInTheDocument()
  })

  it('真实工作区下再次进入 BatchTagView 命中 SWR 缓存 0ms 首屏直出，且后台静默刷新与卸载后失效均生效', async () => {
    const panGroupV1: DimensionGroup = {
      id: 4,
      name: '作者',
      code: concept('作者'),
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [{ dimensionId: 4, dimensionName: '作者', level: 0, tagValue: '老舍', fileCount: 1 }]
    }
    const panGroupV2: DimensionGroup = {
      id: 4,
      name: '作者',
      code: concept('作者'),
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        { dimensionId: 4, dimensionName: '作者', level: 0, tagValue: '老舍', fileCount: 1 },
        { dimensionId: 4, dimensionName: '作者', level: 0, tagValue: '巴金', fileCount: 2 }
      ]
    }

    let resolveSecondCall!: (val: { groups: DimensionGroup[] }) => void
    const getDimensionGroups = vi
      .fn()
      .mockResolvedValueOnce({ groups: [panGroupV1] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSecondCall = resolve
          })
      )
      .mockResolvedValueOnce({ groups: [panGroupV2] })

    ;(window as any).electronAPI = {
      analyzedDirectory: { getDimensionGroups }
    }

    useAnalyzedDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 42, path: 'D:\\test-ws', name: 'test-ws' }
    } as any)

    let unmountFirst!: () => void
    await act(async () => {
      const rendered = render(<BatchTagView files={[]} dimensionGroups={[]} onSaveTags={vi.fn()} />)
      unmountFirst = rendered.unmount
      await Promise.resolve()
    })

    expect(getDimensionGroups).toHaveBeenCalledTimes(1)
    expect(screen.getByText('老舍')).toBeInTheDocument()

    // 1. 卸载返回首页后再进入：在后台 SWR IPC 尚未返回前，首屏立即从缓存渲染「老舍」（0ms 直出）
    act(() => {
      unmountFirst()
    })
    let unmountSecond!: () => void
    await act(async () => {
      const rendered = render(<BatchTagView files={[]} dimensionGroups={[]} onSaveTags={vi.fn()} />)
      unmountSecond = rendered.unmount
    })
    expect(screen.getByText('老舍')).toBeInTheDocument()
    expect(getDimensionGroups).toHaveBeenCalledTimes(2)

    // 2. 后台 SWR 校验返回新标签「巴金」后自动无感刷新，不会永久停留在旧缓存
    await act(async () => {
      resolveSecondCall({ groups: [panGroupV2] })
      await Promise.resolve()
    })
    expect(screen.getByText('巴金')).toBeInTheDocument()

    // 3. 卸载后若其它页面触发 tags-updated，模块级常驻监听立即清空缓存
    act(() => {
      unmountSecond()
    })
    act(() => {
      window.dispatchEvent(new Event('tags-updated'))
    })
    await act(async () => {
      render(<BatchTagView files={[]} dimensionGroups={[]} onSaveTags={vi.fn()} />)
      await Promise.resolve()
    })
    expect(getDimensionGroups).toHaveBeenCalledTimes(3)
    expect(screen.getByText('巴金')).toBeInTheDocument()
  })

  it('快速切换工作区时旧工作区的慢响应不得反盖新工作区，且未命中缓存时立即清空旧视图', async () => {
    const wsAGroup: DimensionGroup = {
      id: 4,
      name: '作者',
      code: concept('作者'),
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        {
          dimensionId: 4,
          dimensionName: '作者',
          level: 0,
          tagValue: '工作区A专属作者',
          fileCount: 1
        }
      ]
    }
    const wsBGroup: DimensionGroup = {
      id: 4,
      name: '作者',
      code: concept('作者'),
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        {
          dimensionId: 4,
          dimensionName: '作者',
          level: 0,
          tagValue: '工作区B专属作者',
          fileCount: 2
        }
      ]
    }

    let resolveWsASlow!: (val: { groups: DimensionGroup[] }) => void
    let resolveWsBFast!: (val: { groups: DimensionGroup[] }) => void

    const getDimensionGroups = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveWsASlow = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveWsBFast = resolve
          })
      )
      .mockImplementationOnce(() => new Promise(() => {}))

    ;(window as any).electronAPI = {
      analyzedDirectory: { getDimensionGroups }
    }

    // 1. 进入工作区 A，此时 IPC 尚在飞行中
    useAnalyzedDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 101, path: 'D:\\ws-a', name: 'ws-a' }
    } as any)

    await act(async () => {
      render(<BatchTagView files={[]} dimensionGroups={[]} onSaveTags={vi.fn()} />)
    })
    expect(getDimensionGroups).toHaveBeenCalledTimes(1)

    // 2. 在 A 未返回前快速切到工作区 B
    await act(async () => {
      useAnalyzedDirectoryStore.setState({
        currentWorkspaceDirectory: { id: 202, path: 'D:\\ws-b', name: 'ws-b' }
      } as any)
    })
    expect(getDimensionGroups).toHaveBeenCalledTimes(2)

    // 3. 工作区 B 率先返回并渲染
    await act(async () => {
      resolveWsBFast({ groups: [wsBGroup] })
      await Promise.resolve()
    })
    expect(screen.getByText('工作区B专属作者')).toBeInTheDocument()

    // 4. 工作区 A 的慢响应随后到达：loadSeqRef 必须拦截，不得把工作区 B 覆盖为 A
    await act(async () => {
      resolveWsASlow({ groups: [wsAGroup] })
      await Promise.resolve()
    })
    expect(screen.getByText('工作区B专属作者')).toBeInTheDocument()
    expect(screen.queryByText('工作区A专属作者')).not.toBeInTheDocument()

    // 5. 切到一个全新未命中缓存的工作区 C：必须立即清空旧的工作区 B 视图，进入加载态
    await act(async () => {
      useAnalyzedDirectoryStore.setState({
        currentWorkspaceDirectory: { id: 303, path: 'D:\\ws-c', name: 'ws-c' }
      } as any)
    })
    expect(screen.queryByText('工作区B专属作者')).not.toBeInTheDocument()
  })
})
