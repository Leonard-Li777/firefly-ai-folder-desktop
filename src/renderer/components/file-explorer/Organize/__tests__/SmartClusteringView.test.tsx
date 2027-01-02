import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import {
  SmartClusteringView,
  SmartClusteringViewHandle,
  computeAdaptiveClusteringParams
} from '../components/SmartClusteringView'
import { VirtualDirectoryNode } from '@firefly/types'

// Mock 语言包
vi.mock('@app/languages', () => ({
  t: (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), params[k])
      }
      return res
    }
    return key
  },
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

const mockToastInfo = vi.fn()
vi.mock('../../../common/Toast', () => ({
  toast: {
    info: (...args: any[]) => mockToastInfo(...args),
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn()
  }
}))

describe('SmartClusteringView Component', () => {
  const mockSmartClusterHac = vi.fn()
  const mockSaveVirtualDirectory = vi.fn()
  const mockOnBack = vi.fn()

  const sampleNodes: VirtualDirectoryNode[] = [
    {
      name: '2026年度财务',
      parent: null,
      fileCount: 3,
      totalSize: 1024,
      files: [
        {
          id: 1,
          fileId: 1,
          fileFingerprint: 'fp-1',
          name: 'Q1报表.xlsx',
          relativePath: 'Q1报表.xlsx',
          size: 512,
          originalPath: '/data/Q1报表.xlsx'
        }
      ],
      subdirectories: []
    },
    {
      name: '设计稿素材',
      parent: null,
      fileCount: 1,
      totalSize: 2048,
      files: [],
      subdirectories: []
    }
  ]

  beforeEach(() => {
    vi.clearAllMocks()

    mockSmartClusterHac.mockResolvedValue({
      success: true,
      directories: sampleNodes,
      durationMs: 120,
      summary: '成功聚类 2 个核心主题，共覆盖 4 个文件'
    })

    // Mock window.electronAPI
    ;(window as any).electronAPI = {
      organizeRealDirectory: {
        smartClusterHac: mockSmartClusterHac
      }
    }
  })

  it('首次加载应自动以空提示词发起基准聚类并展示结果', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
        onBack={mockOnBack}
      />
    )

    expect(mockSmartClusterHac).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: expect.stringMatching(/^smart-cluster-/),
        workspaceId: 1,
        workspaceDirectoryPath: '/test/workspace',
        fileIds: undefined,
        prompt: '',
        maxDepth: 3,
        maxRootDirectories: 5,
        maxSubdirectories: 5,
        similarityThreshold: 0.6,
        clusteringMode: 'balanced',
        force: false
      })
    )

    // 等待渲染完成
    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
      expect(screen.getByText('设计稿素材')).toBeInTheDocument()
    })
  })

  it('点击示例场景词应上屏并触发重新聚类', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    const exampleChip = screen.getByText('按年份与财务类型归类')
    fireEvent.click(exampleChip)

    await waitFor(() => {
      expect(mockSmartClusterHac).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 1,
          workspaceDirectoryPath: '/test/workspace',
          fileIds: undefined,
          prompt: '按年份与财务类型归类',
          maxDepth: 3,
          maxRootDirectories: 5,
          maxSubdirectories: 5,
          similarityThreshold: 0.6,
          clusteringMode: 'balanced',
          force: false
        })
      )
    })
  })

  it('未输入提示词时，保存应使用最大簇名称 + “整理”作为默认虚拟目录名', async () => {
    const ref = React.createRef<SmartClusteringViewHandle>()
    render(
      <SmartClusteringView
        ref={ref}
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    await act(async () => {
      await ref.current?.save()
    })

    await waitFor(() => {
      expect(mockSaveVirtualDirectory).toHaveBeenCalledWith(
        '2026年度财务 整理',
        sampleNodes,
        expect.objectContaining({ autoRouteEnabled: expect.any(Boolean) })
      )
    })
  })

  it('所有目录均无文件时，保存应回退为“智能聚类整理_YYYYMMDD”', async () => {
    mockSmartClusterHac.mockResolvedValueOnce({
      success: true,
      directories: [
        {
          name: '空目录',
          parent: null,
          fileCount: 0,
          totalSize: 0,
          files: [],
          subdirectories: []
        }
      ],
      durationMs: 10,
      summary: '空结果'
    })

    const ref = React.createRef<SmartClusteringViewHandle>()
    render(
      <SmartClusteringView
        ref={ref}
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('空目录')).toBeInTheDocument()
    })

    await act(async () => {
      await ref.current?.save()
    })

    await waitFor(() => {
      expect(mockSaveVirtualDirectory).toHaveBeenCalledWith(
        expect.stringMatching(/^智能聚类整理_\d{8}$/),
        expect.any(Array),
        expect.objectContaining({ autoRouteEnabled: expect.any(Boolean) })
      )
    })
  })

  it('拖拽文件到目标目录应执行移动（源目录移除、目标目录新增、fileCount 自底向上重算）', async () => {
    const moveNodes: VirtualDirectoryNode[] = [
      {
        name: '源目录',
        parent: null,
        fileCount: 2,
        totalSize: 0,
        files: [
          {
            id: 10,
            fileId: 10,
            fileFingerprint: 'fp-10',
            name: 'a.txt',
            relativePath: 'a.txt',
            size: 1,
            originalPath: '/data/a.txt'
          },
          {
            id: 11,
            fileId: 11,
            fileFingerprint: 'fp-11',
            name: 'b.txt',
            relativePath: 'b.txt',
            size: 1,
            originalPath: '/data/b.txt'
          }
        ],
        subdirectories: []
      },
      {
        name: '目标目录',
        parent: null,
        fileCount: 0,
        totalSize: 0,
        files: [],
        subdirectories: []
      }
    ]
    mockSmartClusterHac.mockResolvedValueOnce({
      success: true,
      directories: moveNodes,
      durationMs: 10,
      summary: '拖拽测试'
    })

    const ref = React.createRef<SmartClusteringViewHandle>()
    render(
      <SmartClusteringView
        ref={ref}
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('目标目录')).toBeInTheDocument()
      expect(screen.getByText('a.txt')).toBeInTheDocument()
    })

    const targetRow = screen.getByText('目标目录').closest('[draggable="true"]')!
    expect(targetRow).not.toBeNull()

    fireEvent.drop(targetRow, {
      dataTransfer: {
        getData: () =>
          JSON.stringify({ type: 'file', file: { id: 10, name: 'a.txt' }, sourceNodeKey: '源目录' })
      }
    })

    await act(async () => {
      await ref.current?.save()
    })

    const savedTree = mockSaveVirtualDirectory.mock.calls[0][1] as VirtualDirectoryNode[]
    const source = savedTree.find(n => n.name === '源目录')!
    const target = savedTree.find(n => n.name === '目标目录')!

    expect(source.files!.map(f => (f as any).id)).toEqual([11])
    expect(source.fileCount).toBe(1)
    expect(target.files!.map(f => (f as any).id)).toEqual([10])
    expect(target.fileCount).toBe(1)
    // 文件全局只出现一次，杜绝“移动变复制”
    const totalFileOccurrences = savedTree.reduce((sum, node) => sum + (node.files?.length || 0), 0)
    expect(totalFileOccurrences).toBe(2)
  })

  it('如果用户输入了提示词，保存时应优先采用用户提示词作为虚拟目录名称', async () => {
    const ref = React.createRef<SmartClusteringViewHandle>()
    render(
      <SmartClusteringView
        ref={ref}
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    const textarea = screen.getByPlaceholderText(/如：按年份和财务归类/)
    fireEvent.change(textarea, { target: { value: '2026年Q1财务专项目录' } })

    await act(async () => {
      await ref.current?.save()
    })

    await waitFor(() => {
      expect(mockSaveVirtualDirectory).toHaveBeenCalledWith(
        '2026年Q1财务专项目录',
        sampleNodes,
        expect.objectContaining({ autoRouteEnabled: expect.any(Boolean) })
      )
    })
  })

  it('保存为虚拟目录按钮不应再渲染在视图内部（已统一迁至面包屑栏右侧）', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    expect(screen.queryByText('保存为虚拟目录')).toBeNull()
  })

  it('聚类完成后应经 onSaveStateChange 上报保存按钮可用态，供面包屑栏按钮同步', async () => {
    const mockOnSaveStateChange = vi.fn()
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
        onSaveStateChange={mockOnSaveStateChange}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    await waitFor(() => {
      expect(mockOnSaveStateChange).toHaveBeenLastCalledWith({ canSave: true, isSaving: false })
    })
  })

  it('四维调节滑块平铺展示且拖拽后防抖触发带新参数的聚类请求', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 检查 4 个滑块均渲染在界面上
    expect(screen.getByText('目录层级深度')).toBeInTheDocument()
    expect(screen.getByText('根目录数上限')).toBeInTheDocument()
    expect(screen.getByText('子目录数上限')).toBeInTheDocument()
    expect(screen.getByText('相似度基准')).toBeInTheDocument()

    // 获取所有 range inputs（顺序：相似度基准、目录层级深度、根目录数上限、子目录数上限）
    const rangeInputs = screen.getAllByRole('slider')
    expect(rangeInputs.length).toBe(4)

    // 修改目录层级为 5
    fireEvent.change(rangeInputs[1], { target: { value: '5' } })

    // 等待 400ms 防抖
    await waitFor(
      () => {
        expect(mockSmartClusterHac).toHaveBeenCalledWith(
          expect.objectContaining({
            workspaceId: 1,
            workspaceDirectoryPath: '/test/workspace',
            fileIds: undefined,
            prompt: '',
            maxDepth: 5,
            maxRootDirectories: 5,
            maxSubdirectories: 5,
            similarityThreshold: 0.6,
            clusteringMode: 'balanced',
            force: false
          })
        )
      },
      { timeout: 2000 }
    )
  })

  it('在目录树手动微调后调整滑块，全自动静默融合重聚类并保留微调提示栏 (裁决项1A)', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 通过拖拽或内联操作使树变脏
    const targetRow = screen.getByText('设计稿素材').closest('[draggable="true"]')!
    fireEvent.drop(targetRow, {
      dataTransfer: {
        getData: () =>
          JSON.stringify({
            type: 'file',
            file: { id: 1, name: 'Q1报表.xlsx' },
            sourceNodeKey: '2026年度财务'
          })
      }
    })

    // 此时树包含手动微调，应展示保留提示栏
    await waitFor(() => {
      expect(screen.getByText(/已手动微调目录树，重新聚类将自动融合保留修改/)).toBeInTheDocument()
    })

    // 拖动滑块直接生效，无需确认弹窗打断
    const rangeInputs = screen.getAllByRole('slider')
    fireEvent.change(rangeInputs[1], { target: { value: '7' } })
    expect(rangeInputs[1]).toHaveValue('7')
    expect(screen.queryByText('覆盖微调确认')).toBeNull()
  })

  it('点击聚类策略胶囊控件应切换模式并重新触发聚类', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 默认平衡模式高亮
    const balancedBtn = screen.getByRole('radio', { name: /平衡推荐/ })
    expect(balancedBtn).toHaveAttribute('aria-checked', 'true')

    // 点击【精准严谨】
    const preciseBtn = screen.getByRole('radio', { name: /精准严谨/ })
    fireEvent.click(preciseBtn)

    await waitFor(() => {
      expect(mockSmartClusterHac).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 1,
          workspaceDirectoryPath: '/test/workspace',
          fileIds: undefined,
          prompt: '',
          maxDepth: 3,
          maxRootDirectories: 5,
          maxSubdirectories: 5,
          similarityThreshold: 0.6,
          clusteringMode: 'precise',
          force: false
        })
      )
    })

    // 点击【全量收纳】
    const completeBtn = screen.getByRole('radio', { name: /全量收纳/ })
    fireEvent.click(completeBtn)

    await waitFor(() => {
      expect(mockSmartClusterHac).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 1,
          workspaceDirectoryPath: '/test/workspace',
          fileIds: undefined,
          prompt: '',
          maxDepth: 3,
          maxRootDirectories: 5,
          maxSubdirectories: 5,
          similarityThreshold: 0.6,
          clusteringMode: 'complete',
          force: false
        })
      )
    })
  })

  it('在目录树手动微调后支持在提示栏点击清空微调，重置脏状态与微调记录', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 拖拽使目录树变脏
    const targetRow = screen.getByText('设计稿素材').closest('[draggable="true"]')!
    fireEvent.drop(targetRow, {
      dataTransfer: {
        getData: () =>
          JSON.stringify({
            type: 'file',
            file: { id: 1, name: 'Q1报表.xlsx' },
            sourceNodeKey: '2026年度财务'
          })
      }
    })

    // 提示栏应出现【清空微调】按钮
    const clearBtn = await screen.findByText('清空微调')
    fireEvent.click(clearBtn)

    // 提示栏消失
    await waitFor(() => {
      expect(screen.queryByText(/已手动微调目录树/)).toBeNull()
    })
  })

  it('相似度基准滑块文案与刻度标签应正确解耦展示', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    // 标题解耦为「相似度基准」
    expect(screen.getByText('相似度基准')).toBeInTheDocument()
    // 默认 60% 对应标准匹配
    expect(screen.getByText('60% (标准匹配)')).toBeInTheDocument()
    // 底部刻度
    expect(screen.getByText('0% (松散)')).toBeInTheDocument()
    expect(screen.getByText('60% (标准)')).toBeInTheDocument()
    expect(screen.getByText('100% (精细)')).toBeInTheDocument()
  })

  it('computeAdaptiveClusteringParams 纯函数应符合 Spec v2.1 §3.3 自适应推导公式', () => {
    // 1. 极小规模 / 兜底边界 (N <= 1)
    const p1 = computeAdaptiveClusteringParams(0)
    expect(p1).toEqual({ maxDepth: 2, maxRootDirectories: 3, maxSubdirectories: 2 })

    // 2. 真实桌面工作区场景 (N = 165)
    // sqrt(165) ≈ 12.845 => roots = round(10.28) = 10, subdirs = round(7.71) = 8, depth = 3
    const p165 = computeAdaptiveClusteringParams(165)
    expect(p165).toEqual({ maxDepth: 3, maxRootDirectories: 10, maxSubdirectories: 8 })

    // 3. 超大规模工作区 (N = 600)
    // N > 500 => depth = 4; sqrt(600) ≈ 24.49 => roots = clamp(20, 3, 20) = 20, subdirs = clamp(15, 2, 12) = 12
    const p600 = computeAdaptiveClusteringParams(600)
    expect(p600).toEqual({ maxDepth: 4, maxRootDirectories: 20, maxSubdirectories: 12 })
  })

  it('组件首启根据 fileIds 数量自适应默认滑块数值并驱动聚类', async () => {
    const fileIds165 = Array.from({ length: 165 }, (_, i) => i + 1)
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={fileIds165}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(mockSmartClusterHac).toHaveBeenCalled()
    })

    // 首次调用传入参数应使用针对 165 份文件推导的自适应参数 (roots: 10, subdirs: 8, depth: 3)
    const callArgs = mockSmartClusterHac.mock.calls[0][0]
    expect(callArgs.maxRootDirectories).toBe(10)
    expect(callArgs.maxSubdirectories).toBe(8)
    expect(callArgs.maxDepth).toBe(3)
    expect(callArgs.clusteringMode).toBe('balanced')
  })
  it('点击新建根目录成功添加到目录树，当目录数量超过滑块上限时自动调整滑块并给出 Toast 提示', async () => {
    mockToastInfo.mockClear()
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 点击【新建根目录】
    const newRootBtn = screen.getByText('新建根目录')
    fireEvent.click(newRootBtn)

    // 输入框出现
    const addInput = await screen.findByPlaceholderText('按 Enter 确认创建')
    fireEvent.change(addInput, { target: { value: '自定义根目录1' } })
    fireEvent.keyDown(addInput, { key: 'Enter' })

    // 目录树应成功展示新根目录
    await waitFor(() => {
      expect(screen.getByText('自定义根目录1')).toBeInTheDocument()
    })

    // 默认 sampleNodes 为 2 个，加 1 个为 3 个，未超 maxRootDirectories(5)。
    // 继续加到第 6 个触发超额自适应与 toast 校验
    for (let i = 2; i <= 4; i++) {
      fireEvent.click(screen.getByText('新建根目录'))
      const input = await screen.findByPlaceholderText('按 Enter 确认创建')
      fireEvent.change(input, { target: { value: `自定义根目录${i}` } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => {
        expect(screen.getByText(`自定义根目录${i}`)).toBeInTheDocument()
      })
    }

    // 此时已有 2(初始) + 4 = 6 个根目录，超过了默认 5
    expect(mockToastInfo).toHaveBeenCalledWith('已自动调整滑块目录数量以适应新增加的目录')
    // 根目录滑块上限应已自适应提升至 6
    const sliders = screen.getAllByRole('slider')
    // sliders[0]=相似度基准, sliders[1]=目录层级深度, sliders[2]=根目录数上限
    expect(sliders[2]).toHaveValue('6')
  })

  it('新建子目录时若子目录数量超过 maxSubdirectories 上限，自动调大滑块并给出 Toast 提示', async () => {
    mockToastInfo.mockClear()
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 将子目录数滑块 (sliders[3]) 调节为 0
    const sliders = screen.getAllByRole('slider')
    fireEvent.change(sliders[3], { target: { value: '0' } })

    // 在 2026年度财务 下添加子目录
    // 找到该节点的行或添加子目录按钮
    const parentRow = screen.getByText('2026年度财务').closest('[draggable="true"]')!
    const addSubdirBtn =
      parentRow.querySelector('[title*="新建子目录"]') || parentRow.querySelector('[title*="添加"]')
    if (addSubdirBtn) {
      fireEvent.click(addSubdirBtn)
      const input = await screen.findByPlaceholderText('按 Enter 确认创建')
      fireEvent.change(input, { target: { value: 'Q1专项目录' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => {
        expect(screen.getByText('Q1专项目录')).toBeInTheDocument()
      })

      // 超出 0，自动调大到 1 并给出 Toast
      expect(mockToastInfo).toHaveBeenCalledWith('已自动调整滑块目录数量以适应新增加的目录')
      expect(sliders[3]).toHaveValue('1')
    }
  })

  it('无论用户增删改目录，当重新聚类计算时均保留并应用用户的修改成果', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 1. 增：添加自定义根目录
    fireEvent.click(screen.getByText('新建根目录'))
    const addInput = await screen.findByPlaceholderText('按 Enter 确认创建')
    fireEvent.change(addInput, { target: { value: '用户自定义项目' } })
    fireEvent.keyDown(addInput, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByText('用户自定义项目')).toBeInTheDocument()
    })

    // 2. 删：删除设计稿素材
    const designRow = screen.getByText('设计稿素材').closest('[draggable="true"]')!
    const deleteBtn = designRow.querySelector('[title*="删除"]')
    if (deleteBtn) {
      fireEvent.click(deleteBtn)
      await waitFor(() => {
        expect(screen.queryByText('设计稿素材')).toBeNull()
      })
    }

    // 3. 改：重命名 2026年度财务 -> 2026年度财务总账
    const financeRow = screen.getByText('2026年度财务').closest('[draggable="true"]')!
    const renameBtn = financeRow.querySelector('[title*="重命名"]')
    if (renameBtn) {
      fireEvent.click(renameBtn)
      const editInput = financeRow.querySelector('input[type="text"]') as HTMLInputElement
      if (editInput) {
        fireEvent.change(editInput, { target: { value: '2026年度财务总账' } })
        fireEvent.keyDown(editInput, { key: 'Enter' })
        await waitFor(() => {
          expect(screen.getByText('2026年度财务总账')).toBeInTheDocument()
        })
      }
    }

    // 重新聚类返回新的计算结果（包含原 2026年度财务 与 设计稿素材）
    mockSmartClusterHac.mockResolvedValueOnce({
      success: true,
      directories: [
        {
          name: '2026年度财务',
          parent: null,
          fileCount: 1,
          totalSize: 50,
          files: [{ id: 10, name: '新财务表.xlsx', size: 50 }],
          subdirectories: []
        },
        {
          name: '设计稿素材',
          parent: null,
          fileCount: 1,
          totalSize: 30,
          files: [{ id: 20, name: '新设计稿.psd', size: 30 }],
          subdirectories: []
        }
      ],
      durationMs: 50,
      summary: '第二次聚类'
    })

    // 点击重新生成聚类（全自动静默融合，无需确认弹窗）
    const regenBtn = screen.getByText('重新生成聚类')
    fireEvent.click(regenBtn)

    // 验证聚类重算时应用用户的修改成果：
    // - 新增的「用户自定义项目」保持存在
    // - 被删除的「设计稿素材」不复活，其名下文件收拢至右侧独立「未归类文件」列表（不再在左侧目录树中显示「未归类」文件夹）
    // - 重命名的「2026年度财务」保持「2026年度财务总账」
    await waitFor(() => {
      expect(screen.getByText('用户自定义项目')).toBeInTheDocument()
      expect(screen.getByText('2026年度财务总账')).toBeInTheDocument()
      expect(screen.queryByText('设计稿素材')).toBeNull()
      expect(screen.queryByText('未归类')).toBeNull()
      expect(screen.getByTestId('smart-clustering-unclassified-panel')).toBeInTheDocument()
      expect(screen.getByText('未归类文件 (1)')).toBeInTheDocument()
      expect(screen.getByText('新设计稿.psd')).toBeInTheDocument()
    })
  })

  it('参数微调滑块与意图输入框在亮色模式下应具备可见样式', async () => {
    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
        onBack={mockOnBack}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 1. 四个参数滑块必须显式定义 thumb（appearance-none 后无 thumb 会导致圆点不可见）
    const sliders = screen.getAllByRole('slider')
    expect(sliders.length).toBe(4)
    sliders.forEach(slider => {
      expect(slider.className).toContain('::-webkit-slider-thumb')
      expect(slider.className).toContain('::-moz-range-thumb')
      // 2. 轨道必须有语义变量驱动的进度填充渐变与内描边（亮色滑轨可见性保障）
      expect(slider.getAttribute('style')).toContain('linear-gradient')
      expect(slider.getAttribute('style')).toContain('var(--border)')
      expect(slider.getAttribute('style')).toContain('inset')
      // 3. 焦点环必须挂在 thumb 伪元素上（input 的 inline boxShadow 会覆盖类级 ring）
      expect(slider.className).toContain('focus-visible')
    })

    // 4. 意图输入框必须有清晰边框与微阴影，与浅灰面板底色拉开辨识度
    const textarea = screen.getByPlaceholderText(/按年份和财务归类/)
    expect(textarea.className).toContain('border-border')
    expect(textarea.className).toContain('shadow-sm')
  })

  it('后台分析队列新增文件导致 fileIds 递增时，不应自动重新聚类刷新目录树', async () => {
    const { rerender } = render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[1, 2]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)

    // 模拟后台分析队列逐个完成新文件，fileIds 连续递增
    rerender(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[1, 2, 3]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )
    rerender(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[1, 2, 3, 4]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await new Promise(resolve => setTimeout(resolve, 450))
    // 仍只触发了首次初始化的 1 次聚类，目录树不被打断刷新
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)

    // 切换工作区时仍应正常重新初始化聚类
    rerender(
      <SmartClusteringView
        workspaceId={2}
        workspaceDirectoryPath="/test/workspace-2"
        fileIds={[10, 11]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(mockSmartClusterHac).toHaveBeenCalledTimes(2)
    })
    expect(mockSmartClusterHac).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceId: 2,
        workspaceDirectoryPath: '/test/workspace-2',
        fileIds: [10, 11]
      })
    )
  })

  it('Ticket 04: jit_partial_timeout 渲染大白话进度与「继续生成」，点击续算保留原 prompt 且全链路零黑话', async () => {
    const forbiddenJargonRe = /向量|JIT|嵌入|缓存|Token|ONNX|IPC|profile/i

    mockSmartClusterHac
      .mockResolvedValueOnce({
        success: true,
        directories: sampleNodes,
        durationMs: 100,
        summary: '初始完成'
      })
      .mockResolvedValueOnce({
        success: false,
        failureReason: 'jit_partial_timeout',
        resumable: true,
        jitProgress: { completed: 412, total: 618, remaining: 206 },
        summary:
          '已完成前 412/618 个文件的准备工作，点击下方按钮将接着剩余 206 个文件继续整理，无需从头等待。',
        directories: [],
        durationMs: 80000
      })
      .mockResolvedValueOnce({
        success: true,
        directories: sampleNodes,
        durationMs: 500,
        summary: '续算完成'
      })

    const { container } = render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })

    // 点击示例词注入原 prompt 并触发可续算部分超时
    fireEvent.click(screen.getByText('按年份与财务类型归类'))

    await waitFor(() => {
      expect(screen.getByText('本批文件较多，尚未全部整理完')).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        '已完成前 412/618 个文件的准备工作，点击下方按钮将接着剩余 206 个文件继续整理，无需从头等待。'
      )
    ).toBeInTheDocument()
    const resumeBtn = screen.getByRole('button', { name: '继续生成' })
    expect(resumeBtn).toBeInTheDocument()
    expect(container.textContent || '').not.toMatch(forbiddenJargonRe)

    // 点击「继续生成」必须保留原 prompt，不得重置为空串
    fireEvent.click(resumeBtn)
    await waitFor(() => {
      expect(screen.getByText('2026年度财务')).toBeInTheDocument()
    })
    expect(mockSmartClusterHac).toHaveBeenLastCalledWith(
      expect.objectContaining({
        prompt: '按年份与财务类型归类'
      })
    )
    expect(screen.queryByText('本批文件较多，尚未全部整理完')).not.toBeInTheDocument()
  })

  it('Ticket 04: 区分客户端超时态、文件不足态与服务忙碌态，并在切工作区/新请求时清空旧续算态', async () => {
    const forbiddenJargonRe = /向量|JIT|嵌入|缓存|Token|ONNX|IPC|profile/i

    mockSmartClusterHac
      .mockResolvedValueOnce({
        success: false,
        failureReason: 'client_timeout',
        resumable: true,
        summary: '已完成的部分准备工作已临时保留，点击「继续生成」可接着上批进度继续。',
        directories: [],
        durationMs: 95000
      })
      .mockResolvedValueOnce({
        success: false,
        failureReason: 'insufficient_files',
        resumable: false,
        summary:
          '当前已分析的文件数量不足，暂无法自动分组，请先等待文件分析完成或增加勾选文件后再试。',
        directories: [],
        durationMs: 12
      })
      .mockResolvedValueOnce({
        success: false,
        failureReason: 'engine_error',
        resumable: false,
        summary: '智能整理服务暂时忙碌，请稍后点击重新生成。',
        directories: [],
        durationMs: 25
      })

    const { container, rerender } = render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[1, 2]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    // 1. 客户端超时态
    await waitFor(() => {
      expect(screen.getByText('本次整理耗时较长，已暂停等待')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: '继续生成' })).toBeInTheDocument()
    expect(container.textContent || '').not.toMatch(forbiddenJargonRe)

    // 2. 切换工作区触发新请求 -> 进入 insufficient_files 态，旧续算态被清空
    rerender(
      <SmartClusteringView
        workspaceId={2}
        workspaceDirectoryPath="/test/workspace-2"
        fileIds={[3]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('未能生成整理方案')).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        '当前已分析的文件数量不足，暂无法自动分组，请先等待文件分析完成或增加勾选文件后再试。'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新生成' })).toBeInTheDocument()
    expect(screen.queryByText('本次整理耗时较长，已暂停等待')).not.toBeInTheDocument()
    expect(container.textContent || '').not.toMatch(forbiddenJargonRe)

    // 3. 点击重新生成 -> engine_error 态
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }))
    await waitFor(() => {
      expect(screen.getByText('智能整理服务暂时忙碌，请稍后点击重新生成。')).toBeInTheDocument()
    })
    expect(container.textContent || '').not.toMatch(forbiddenJargonRe)
  })

  it('聚类计算期间实时展示阶段进度条，并支持点击取消计算', async () => {
    let progressListener: ((p: any) => void) | null = null
    const mockCancelSmartCluster = vi.fn().mockResolvedValue({ success: true })
    let capturedTaskId = ''
    let resolveCluster!: (val: any) => void
    ;(window as any).electronAPI.organizeRealDirectory.onSmartClusterProgress = vi.fn(cb => {
      progressListener = cb
      return () => {
        progressListener = null
      }
    })
    ;(window as any).electronAPI.organizeRealDirectory.cancelSmartCluster = mockCancelSmartCluster
    mockSmartClusterHac.mockImplementationOnce(
      params =>
        new Promise(resolve => {
          capturedTaskId = params.taskId
          resolveCluster = resolve
        })
    )

    render(
      <SmartClusteringView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[1, 2, 3, 4]}
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
      />
    )

    // 初始进入 prepare 阶段进度条
    await waitFor(() => {
      expect(screen.getByRole('progressbar')).toBeInTheDocument()
    })
    expect(capturedTaskId).toMatch(/^smart-cluster-/)

    // 先推送 prewarm 72/152（真实分批预热主耗时区间：12% -> 76%），并验证乱序旧 batchSeq 不倒退进度条
    act(() => {
      progressListener?.({
        taskId: capturedTaskId,
        batchSeq: 2,
        phase: 'prewarm',
        completed: 72,
        total: 152
      })
      progressListener?.({
        taskId: capturedTaskId,
        batchSeq: 1,
        phase: 'prepare',
        completed: 10,
        total: 152
      })
    })
    await waitFor(() => {
      expect(screen.getByText(/正在分批预热文件向量 \(72\/152\)/)).toBeInTheDocument()
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42')
    })

    // 推送 refining 2/3 进度，进度条与文案实时更新（88% -> 98%）
    act(() => {
      progressListener?.({
        taskId: capturedTaskId,
        batchSeq: 3,
        phase: 'refining',
        completed: 2,
        total: 3
      })
    })
    await waitFor(() => {
      expect(screen.getByText(/正在智能校准目录边界 \(2\/3\)/)).toBeInTheDocument()
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '95')
    })

    // 点击取消计算，调用 cancelSmartCluster 并结束加载态
    fireEvent.click(screen.getByRole('button', { name: /取消计算/ }))
    expect(mockCancelSmartCluster).toHaveBeenCalledWith(capturedTaskId)
    await waitFor(() => {
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    })

    resolveCluster({
      success: false,
      failureReason: 'cancelled',
      summary: '',
      directories: [],
      durationMs: 100
    })
  })

  it('从右侧未归类面板拖拽仅含 fileId 的未归类文件到左侧目录树，能正确归类并消隐右侧面板', async () => {
    ;(window.electronAPI.organizeRealDirectory.smartClusterHac as any).mockResolvedValueOnce({
      success: true,
      directories: [
        {
          name: '项目文档',
          parent: null,
          fileCount: 1,
          totalSize: 100,
          files: [{ fileId: 101, name: '计划书.docx', size: 100 }],
          subdirectories: []
        },
        {
          name: '未归类',
          parent: null,
          isUnclassified: true,
          fileCount: 1,
          totalSize: 50,
          files: [
            { fileId: 202, name: '待归类附件.pdf', originalPath: 'D:\\待归类附件.pdf', size: 50 }
          ],
          subdirectories: []
        }
      ],
      durationMs: 20,
      summary: '1 个目录'
    })

    const ref = React.createRef<SmartClusteringViewHandle>()
    render(
      <SmartClusteringView
        ref={ref}
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
        onBack={mockOnBack}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('smart-clustering-classified-panel')).toBeInTheDocument()
      expect(screen.getByTestId('smart-clustering-unclassified-panel')).toBeInTheDocument()
      expect(screen.getByText('未归类文件 (1)')).toBeInTheDocument()
      expect(screen.getByText('待归类附件.pdf')).toBeInTheDocument()
    })

    const dragRow = screen.getByText('待归类附件.pdf').closest('[draggable="true"]') as HTMLElement
    expect(dragRow).toBeTruthy()
    let dragPayload = ''
    fireEvent.dragStart(dragRow, {
      dataTransfer: {
        setData: (_type: string, val: string) => {
          dragPayload = val
        },
        effectAllowed: 'move'
      }
    })
    expect(dragPayload).toContain('待归类附件.pdf')

    const targetDir = screen.getByText('项目文档').closest('[draggable="true"]') as HTMLElement
    expect(targetDir).toBeTruthy()
    fireEvent.drop(targetDir, {
      dataTransfer: {
        getData: () => dragPayload
      }
    })

    await waitFor(() => {
      expect(screen.queryByTestId('smart-clustering-unclassified-panel')).toBeNull()
      expect(screen.getByText('待归类附件.pdf')).toBeInTheDocument()
    })

    await act(async () => {
      await ref.current?.save()
    })
    expect(mockSaveVirtualDirectory).toHaveBeenCalledTimes(1)
    const savedTree = mockSaveVirtualDirectory.mock.calls[0][1]
    expect(savedTree).toHaveLength(1)
    expect(savedTree[0].name).toBe('项目文档')
    expect(savedTree[0].fileCount).toBe(2)
    expect(savedTree[0].files.map((f: any) => f.name)).toEqual(['计划书.docx', '待归类附件.pdf'])
  })

  it('无 id/fileId 及空字符串 id 的未归类文件拖拽归类不会失配或批量误删，且清空后裁剪空未归类节点', async () => {
    ;(window.electronAPI.organizeRealDirectory.smartClusterHac as any).mockResolvedValueOnce({
      success: true,
      directories: [
        {
          name: '项目文档',
          parent: null,
          fileCount: 1,
          totalSize: 100,
          files: [{ fileId: 101, name: '计划书.docx', size: 100 }],
          subdirectories: []
        },
        {
          name: '未归类',
          parent: null,
          isUnclassified: true,
          fileCount: 3,
          totalSize: 150,
          files: [
            { name: '无ID文件.txt', originalPath: 'D:\\无ID文件.txt', size: 50 },
            {
              id: '',
              fileId: '',
              name: '空ID文件A.txt',
              originalPath: 'D:\\空ID文件A.txt',
              size: 50
            },
            {
              id: '',
              fileId: '',
              name: '空ID文件B.txt',
              originalPath: 'D:\\空ID文件B.txt',
              size: 50
            }
          ],
          subdirectories: []
        }
      ],
      durationMs: 20,
      summary: '1 个目录'
    })

    const ref = React.createRef<SmartClusteringViewHandle>()
    render(
      <SmartClusteringView
        ref={ref}
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSaveVirtualDirectory={mockSaveVirtualDirectory}
        onBack={mockOnBack}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('未归类文件 (3)')).toBeInTheDocument()
    })

    const dragAndDrop = (fileName: string) => {
      const row = screen.getByText(fileName).closest('[draggable="true"]') as HTMLElement
      expect(row).toBeTruthy()
      let payload = ''
      fireEvent.dragStart(row, {
        dataTransfer: {
          setData: (_type: string, val: string) => {
            payload = val
          },
          effectAllowed: 'move'
        }
      })
      const targetDir = screen.getByText('项目文档').closest('[draggable="true"]') as HTMLElement
      expect(targetDir).toBeTruthy()
      fireEvent.drop(targetDir, {
        dataTransfer: {
          getData: () => payload
        }
      })
    }

    // 1. 拖拽无 id/fileId 的文件
    dragAndDrop('无ID文件.txt')
    await waitFor(() => {
      expect(screen.getByText('未归类文件 (2)')).toBeInTheDocument()
    })

    // 2. 拖拽空字符串 id 的文件 A，不得误删同样 id='' 的文件 B
    dragAndDrop('空ID文件A.txt')
    await waitFor(() => {
      expect(screen.getByText('未归类文件 (1)')).toBeInTheDocument()
      expect(screen.getByText('空ID文件B.txt')).toBeInTheDocument()
    })

    // 3. 拖拽最后一个未归类文件 B，右侧面板消隐且保存树不含空未归类节点
    dragAndDrop('空ID文件B.txt')
    await waitFor(() => {
      expect(screen.queryByTestId('smart-clustering-unclassified-panel')).toBeNull()
    })

    await act(async () => {
      await ref.current?.save()
    })
    expect(mockSaveVirtualDirectory).toHaveBeenCalledTimes(1)
    const savedTree = mockSaveVirtualDirectory.mock.calls[0][1]
    expect(savedTree).toHaveLength(1)
    expect(savedTree[0].fileCount).toBe(4)
    expect(savedTree[0].files.map((f: any) => f.name)).toEqual([
      '计划书.docx',
      '无ID文件.txt',
      '空ID文件A.txt',
      '空ID文件B.txt'
    ])
  })
})
