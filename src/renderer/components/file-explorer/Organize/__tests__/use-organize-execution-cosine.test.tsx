import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { renderHook, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { SENTINEL_NAMES } from '@firefly/shared'
import { useOrganizeStore } from '@/renderer/stores/organize-store'
import { useAnalyzedDirectoryStore } from '@/renderer/stores/analyzed-directory-store'
import { toast } from '@/renderer/components/common/Toast'
import { useOrganizeExecution } from '../hooks/organize-state/use-organize-execution'

const routerWrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(MemoryRouter, null, children)

vi.mock('@app/languages', () => ({
  t: (key: string) => key,
  $t: (key: string) => key,
  i18nScope: { t: (key: string) => key, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: (key: string) => key, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ t: (key: string) => key, activeLanguage: 'zh-CN' })
}))

vi.mock('@/renderer/components/common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn()
  }
}))

describe('useOrganizeExecution 余弦匹配接线与增量整理闭环 (AC-1 / AC-7 / AC-9)', () => {
  const mockCalculateCosine = vi.fn()
  const mockCreateFromStrategy = vi.fn()
  const mockSyncIncrementalTree = vi.fn()
  const mockUpdateMeta = vi.fn()
  const mockOnProgress = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    useOrganizeStore.getState().resetOrganizeState()
    useAnalyzedDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 1, path: 'C:\\docs', name: 'docs' } as any
    } as any)

    mockCalculateCosine.mockResolvedValue({
      matches: {
        201: [
          { path: '财务/发票', score: 0.82, isLeaf: true },
          { path: '财务', score: 0.71, isLeaf: false }
        ]
      },
      results: {
        201: {
          fileId: 201,
          candidates: [
            { path: '财务/发票', score: 0.82, isLeaf: true },
            { path: '财务', score: 0.71, isLeaf: false }
          ],
          topScore: 0.82,
          isUnclassified: false
        }
      },
      floorThreshold: 0.05,
      toleranceDelta: 1.0,
      maxCandidates: 5,
      durationMs: 5
    })
    mockCreateFromStrategy.mockResolvedValue({
      id: 99,
      name: '新虚拟目录',
      source: 'ai-reorganized'
    })
    mockSyncIncrementalTree.mockResolvedValue(undefined)
    mockUpdateMeta.mockResolvedValue(undefined)
    mockOnProgress.mockReturnValue(() => {})
    ;(window as any).electronAPI = {
      organizeRealDirectory: {
        calculateFilePathsCosine: mockCalculateCosine
      },
      virtualDirectory: {
        createFromStrategy: mockCreateFromStrategy,
        updateMeta: mockUpdateMeta,
        syncIncrementalDirectoryTree: mockSyncIncrementalTree,
        onReorganizeProgress: mockOnProgress
      }
    }
  })

  afterEach(() => {
    useOrganizeStore.getState().cancelPendingReshapeSync()
    vi.useRealTimers()
  })

  it('AC-1 & AC-7: incremental-organize 透传 identityName/vdirId/toleranceDelta/includeParentFallback，快照历史文件并派发 vdir:incremental-updated', async () => {
    const existingFile = {
      id: 100,
      fileId: 100,
      name: '历史凭证.pdf',
      path: 'C:\\docs\\历史凭证.pdf'
    }
    const newFile = { id: 201, fileId: 201, name: '差旅发票.pdf', path: 'C:\\docs\\差旅发票.pdf' }

    useOrganizeStore.setState({
      organizeMode: 'incremental-organize',
      draft: {
        name: '财务档案',
        strategy: '按会计科目整理',
        perspective: '财务会计'
      } as any,
      draftTree: [
        {
          name: '财务',
          parent: null,
          files: [],
          fileCount: 1,
          totalSize: 0,
          subdirectories: [
            {
              name: '发票',
              parent: '财务',
              files: [existingFile],
              fileCount: 1,
              totalSize: 0,
              subdirectories: []
            }
          ]
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          files: [{ id: 999, name: '旧孤立.txt' }],
          fileCount: 1,
          totalSize: 0,
          subdirectories: []
        }
      ] as any
    })

    const dispatchedEvents: string[] = []
    const onUpdated = () => dispatchedEvents.push('vdir:updated')
    const onIncUpdated = () => dispatchedEvents.push('vdir:incremental-updated')
    window.addEventListener('vdir:updated', onUpdated)
    window.addEventListener('vdir:incremental-updated', onIncUpdated)

    const isSavedRef = { current: false }
    const { result } = renderHook(
      () =>
        useOrganizeExecution({
          allWorkspaceFiles: [existingFile, newFile],
          dimensionGroups: [],
          regenerateFiles: null,
          toOrganizeFiles: [newFile],
          organizeMode: 'incremental-organize',
          options: { allowCreateNew: false, skipEmptyDirs: false, flattenToRoot: false },
          isGeneratingTree: false,
          organizeCapacityLimit: 3000,
          displayTree: [],
          currentVDir: { id: 42, name: '财务档案' } as any,
          isSavedRef,
          loadFilesToOrganize: vi.fn().mockResolvedValue(undefined),
          loadVirtualDirectories: vi.fn().mockResolvedValue(undefined),
          resetOrganizeState: vi.fn(),
          isRegenerate: false,
          isRegenerateFree: true,
          setShowRegenerateFirecoreConfirm: vi.fn(),
          setCurrentVDir: vi.fn()
        }),
      { wrapper: routerWrapper }
    )

    await act(async () => {
      await result.current.handleStartOrganize()
    })

    window.removeEventListener('vdir:updated', onUpdated)
    window.removeEventListener('vdir:incremental-updated', onIncUpdated)

    expect(mockCalculateCosine).toHaveBeenCalledTimes(1)
    expect(mockCalculateCosine).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 1,
        vdirId: 42,
        fileIds: [201],
        identityName: '财务会计',
        floorThreshold: 0.05,
        toleranceDelta: 1.0,
        includeParentFallback: true
      })
    )

    // 历史已归类文件被完整快照（且不包含 UNCLASSIFIED 节点）
    const preserved = useOrganizeStore.getState().preservedExistingFilesByPath
    expect(preserved['财务/发票']).toHaveLength(1)
    expect(preserved['财务/发票'][0].id).toBe(100)
    expect(preserved[SENTINEL_NAMES.UNCLASSIFIED]).toBeUndefined()

    // 终局树同时保留历史文件与新归类文件
    const finalTree = useOrganizeStore.getState().finalTree
    const invoiceNode = finalTree[0]?.subdirectories?.[0]
    expect(invoiceNode?.files?.map((f: any) => f.id)).toEqual([100, 201])
    expect(dispatchedEvents).toContain('vdir:incremental-updated')
  })

  it('AC-9: handleSave 执行前取消挂起的滑块防抖写盘，防止旧树覆盖保存终态', async () => {
    const staleSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(staleSpy, 300)

    const isSavedRef = { current: false }
    const { result } = renderHook(
      () =>
        useOrganizeExecution({
          allWorkspaceFiles: [],
          dimensionGroups: [],
          regenerateFiles: null,
          toOrganizeFiles: [],
          organizeMode: 'identity-blueprint',
          options: { allowCreateNew: false, skipEmptyDirs: false, flattenToRoot: false },
          isGeneratingTree: false,
          organizeCapacityLimit: 3000,
          displayTree: [
            {
              name: '财务',
              parent: null,
              files: [],
              subdirectories: [],
              fileCount: 0,
              totalSize: 0
            }
          ] as any,
          currentVDir: { id: 42, name: '财务档案' } as any,
          isSavedRef,
          loadFilesToOrganize: vi.fn().mockResolvedValue(undefined),
          loadVirtualDirectories: vi.fn().mockResolvedValue(undefined),
          resetOrganizeState: vi.fn(),
          isRegenerate: false,
          isRegenerateFree: true,
          setShowRegenerateFirecoreConfirm: vi.fn(),
          setCurrentVDir: vi.fn()
        }),
      { wrapper: routerWrapper }
    )

    await act(async () => {
      await result.current.handleSave()
    })

    vi.advanceTimersByTime(500)
    expect(staleSpy).not.toHaveBeenCalled()
    expect(mockSyncIncrementalTree).toHaveBeenCalledTimes(1)
  })

  it('回归: 首次进入完成阶段且目录树已生成，但 currentVDir 缺失时 handleSave 应兜底建库保存，不再误报「请先完成整理后再保存」', async () => {
    useOrganizeStore.setState({
      draft: { name: '视频整理方案', strategy: '按主题分类', source: 'draft' } as any
    })
    const setCurrentVDir = vi.fn()
    const isSavedRef = { current: false }
    const tree = [
      {
        name: '01-选题灵感与策划库',
        parent: null,
        files: [{ id: 1, fileId: 1, name: 'clip.mp4' }],
        subdirectories: [],
        fileCount: 1,
        totalSize: 1024
      }
    ] as any

    const { result } = renderHook(
      () =>
        useOrganizeExecution({
          allWorkspaceFiles: [],
          dimensionGroups: [],
          regenerateFiles: null,
          toOrganizeFiles: [],
          organizeMode: 'fine-organize',
          options: { allowCreateNew: true, skipEmptyDirs: false, flattenToRoot: false },
          isGeneratingTree: false,
          organizeCapacityLimit: 3000,
          displayTree: tree,
          currentVDir: null,
          isSavedRef,
          loadFilesToOrganize: vi.fn().mockResolvedValue(undefined),
          loadVirtualDirectories: vi.fn().mockResolvedValue(undefined),
          resetOrganizeState: vi.fn(),
          isRegenerate: false,
          isRegenerateFree: true,
          setShowRegenerateFirecoreConfirm: vi.fn(),
          setCurrentVDir
        }),
      { wrapper: routerWrapper }
    )

    await act(async () => {
      await result.current.handleSave()
    })

    expect(toast.error).not.toHaveBeenCalled()
    expect(mockCreateFromStrategy).toHaveBeenCalledWith(
      1,
      '视频整理方案',
      '按主题分类',
      'ai-reorganized',
      undefined,
      undefined,
      undefined
    )
    expect(setCurrentVDir).toHaveBeenCalledWith(expect.objectContaining({ id: 99 }))
    expect(mockSyncIncrementalTree).toHaveBeenCalledWith(99, tree)
    expect(mockUpdateMeta).toHaveBeenCalledWith(
      99,
      expect.objectContaining({ name: '视频整理方案', source: 'ai-reorganized' })
    )
    expect(toast.success).toHaveBeenCalledWith('虚拟目录保存成功')
  })

  it('回归: 闭包 currentVDir 为 null 但 organizeStore 已持有 currentVDir 时，直接复用 store 句柄落盘保存', async () => {
    useOrganizeStore.setState({
      currentVDir: { id: 77, name: '已有草稿', source: 'draft' } as any,
      draft: { name: '已有草稿', strategy: '', source: 'draft' } as any
    })
    const isSavedRef = { current: false }
    const tree = [
      {
        name: '素材',
        parent: null,
        files: [{ id: 2, fileId: 2, name: 'a.mp4' }],
        subdirectories: [],
        fileCount: 1,
        totalSize: 512
      }
    ] as any

    const { result } = renderHook(
      () =>
        useOrganizeExecution({
          allWorkspaceFiles: [],
          dimensionGroups: [],
          regenerateFiles: null,
          toOrganizeFiles: [],
          organizeMode: 'fine-organize',
          options: { allowCreateNew: true, skipEmptyDirs: false, flattenToRoot: false },
          isGeneratingTree: false,
          organizeCapacityLimit: 3000,
          displayTree: tree,
          currentVDir: null,
          isSavedRef,
          loadFilesToOrganize: vi.fn().mockResolvedValue(undefined),
          loadVirtualDirectories: vi.fn().mockResolvedValue(undefined),
          resetOrganizeState: vi.fn(),
          isRegenerate: false,
          isRegenerateFree: true,
          setShowRegenerateFirecoreConfirm: vi.fn(),
          setCurrentVDir: vi.fn()
        }),
      { wrapper: routerWrapper }
    )

    await act(async () => {
      await result.current.handleSave()
    })

    expect(mockCreateFromStrategy).not.toHaveBeenCalled()
    expect(mockSyncIncrementalTree).toHaveBeenCalledWith(77, tree)
    expect(toast.success).toHaveBeenCalledWith('虚拟目录保存成功')
  })

  it('回归: 目录树真正为空时 handleSave 仍提示「请先完成整理后再保存」', async () => {
    const isSavedRef = { current: false }
    const { result } = renderHook(
      () =>
        useOrganizeExecution({
          allWorkspaceFiles: [],
          dimensionGroups: [],
          regenerateFiles: null,
          toOrganizeFiles: [],
          organizeMode: 'fine-organize',
          options: { allowCreateNew: true, skipEmptyDirs: false, flattenToRoot: false },
          isGeneratingTree: false,
          organizeCapacityLimit: 3000,
          displayTree: [],
          currentVDir: null,
          isSavedRef,
          loadFilesToOrganize: vi.fn().mockResolvedValue(undefined),
          loadVirtualDirectories: vi.fn().mockResolvedValue(undefined),
          resetOrganizeState: vi.fn(),
          isRegenerate: false,
          isRegenerateFree: true,
          setShowRegenerateFirecoreConfirm: vi.fn(),
          setCurrentVDir: vi.fn()
        }),
      { wrapper: routerWrapper }
    )

    await act(async () => {
      await result.current.handleSave()
    })

    expect(toast.error).toHaveBeenCalledWith('请先完成整理后再保存')
    expect(mockCreateFromStrategy).not.toHaveBeenCalled()
    expect(mockSyncIncrementalTree).not.toHaveBeenCalled()
  })

  it('Ticket 04: compact=true 协议解码 pathTable + compactMatches，支持 taskId+batchSeq 进度过滤与暂停/恢复/取消控制', async () => {
    let progressCb: ((evt: any) => void) | null = null
    let resolveCosine!: (v: any) => void
    const pauseCosine = vi.fn().mockResolvedValue({ success: true })
    const resumeCosine = vi.fn().mockResolvedValue({ success: true })
    const cancelCosine = vi.fn().mockResolvedValue({ success: true })

    let reorgProgressCb: ((evt: any) => void) | null = null
    ;(window as any).electronAPI.virtualDirectory.onReorganizeProgress = vi.fn(cb => {
      reorgProgressCb = cb
      return () => {
        reorgProgressCb = null
      }
    })
    ;(window as any).electronAPI.organizeRealDirectory.onCosineProgress = vi.fn(cb => {
      progressCb = cb
      return () => {
        progressCb = null
      }
    })
    ;(window as any).electronAPI.organizeRealDirectory.pauseCosine = pauseCosine
    ;(window as any).electronAPI.organizeRealDirectory.resumeCosine = resumeCosine
    ;(window as any).electronAPI.organizeRealDirectory.cancelCosine = cancelCosine

    mockCalculateCosine.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveCosine = resolve
        })
    )

    const draftTree: any[] = [
      {
        name: '财务',
        parent: null,
        files: [],
        subdirectories: [
          {
            name: '发票',
            parent: '财务',
            files: [],
            subdirectories: [],
            fileCount: 0,
            totalSize: 0
          }
        ],
        fileCount: 0,
        totalSize: 0
      }
    ]

    useOrganizeStore.setState({
      draft: { name: '财务档案', strategy: '按职能', source: 'identity-blueprint' } as any,
      draftTree
    })

    const isSavedRef = { current: false }
    const { result } = renderHook(
      () =>
        useOrganizeExecution({
          allWorkspaceFiles: [{ id: 301, name: 'inv.pdf', size: 100 }],
          dimensionGroups: [],
          regenerateFiles: null,
          toOrganizeFiles: [{ id: 301, name: 'inv.pdf', size: 100 }],
          organizeMode: 'identity-blueprint',
          options: { allowCreateNew: false, skipEmptyDirs: false, flattenToRoot: false },
          isGeneratingTree: false,
          organizeCapacityLimit: 10000,
          displayTree: draftTree,
          currentVDir: { id: 55, name: '财务档案' } as any,
          isSavedRef,
          loadFilesToOrganize: vi.fn().mockResolvedValue(undefined),
          loadVirtualDirectories: vi.fn().mockResolvedValue(undefined),
          resetOrganizeState: vi.fn(),
          isRegenerate: false,
          isRegenerateFree: true,
          setShowRegenerateFirecoreConfirm: vi.fn(),
          setCurrentVDir: vi.fn()
        }),
      { wrapper: routerWrapper }
    )

    let runPromise!: Promise<void>
    await act(async () => {
      runPromise = result.current.executeStartOrganize()
      await Promise.resolve()
    })

    const reqArg = mockCalculateCosine.mock.calls[0][0]
    expect(reqArg.compact).toBe(true)
    expect(typeof reqArg.taskId).toBe('string')

    // 验证 taskId + batchSeq 单调递增过滤（忽略不同 taskId 和倒退 batchSeq）
    // 同时验证后端 processedFiles 字段生效，且 legacy onReorganizeProgress 广播 prepare/matching 不得覆盖造成闪动
    await act(async () => {
      progressCb?.({ taskId: 'other-task', batchSeq: 1, completedFiles: 99, totalFiles: 100 })
      progressCb?.({
        taskId: reqArg.taskId,
        batchSeq: 2,
        phase: 'matching',
        completedFiles: 60,
        totalFiles: 100
      })
      progressCb?.({ taskId: reqArg.taskId, batchSeq: 1, completedFiles: 20, totalFiles: 100 })
      reorgProgressCb?.({
        taskId: reqArg.taskId,
        currentStep: 0,
        totalSteps: 100,
        message: 'prepare'
      })
      reorgProgressCb?.({
        taskId: reqArg.taskId,
        currentStep: 40,
        totalSteps: 100,
        message: 'matching:40/100'
      })
    })
    expect(useOrganizeStore.getState().progressInfo.current).toBe(60)
    expect(useOrganizeStore.getState().progressInfo.message).not.toContain('prepare')
    expect(useOrganizeStore.getState().progressInfo.message).not.toContain('matching:')

    // 验证后端真实字段 processedFiles 推进，且迟到的 prepare 阶段不会倒退覆盖
    await act(async () => {
      progressCb?.({
        taskId: reqArg.taskId,
        batchSeq: 3,
        phase: 'matching',
        processedFiles: 85,
        totalFiles: 100
      })
      progressCb?.({
        taskId: reqArg.taskId,
        batchSeq: 4,
        phase: 'prepare',
        processedFiles: 0,
        totalFiles: 100
      })
    })
    expect(useOrganizeStore.getState().progressInfo.current).toBe(85)
    expect(useOrganizeStore.getState().progressInfo.message).not.toContain('prepare')

    // 验证暂停 / 恢复 / 取消转发至 cosine taskId
    await act(async () => {
      await result.current.handlePause()
      await result.current.handleResume()
      await result.current.handleEnd()
    })
    expect(pauseCosine).toHaveBeenCalledWith(reqArg.taskId)
    expect(resumeCosine).toHaveBeenCalledWith(reqArg.taskId)
    expect(cancelCosine).toHaveBeenCalledWith(reqArg.taskId)

    // 返回 compact=true（不含 matches）
    await act(async () => {
      resolveCosine({
        compact: true,
        pathTable: ['财务/发票'],
        compactMatches: { 301: [[0, 0.88, 1]] }
      })
      await runPromise
    })

    const rawMatches = useOrganizeStore.getState().rawMatches
    expect(rawMatches[301]).toEqual([{ path: '财务/发票', score: 0.88, isLeaf: true }])
  })
})
