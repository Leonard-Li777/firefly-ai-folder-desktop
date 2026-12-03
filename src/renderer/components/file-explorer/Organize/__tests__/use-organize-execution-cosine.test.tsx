import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { renderHook, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { SENTINEL_NAMES } from '@firefly/shared'
import { useOrganizeStore } from '@/renderer/stores/organize-store'
import { useAnalyzedDirectoryStore } from '@/renderer/stores/analyzed-directory-store'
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
    mockSyncIncrementalTree.mockResolvedValue(undefined)
    mockUpdateMeta.mockResolvedValue(undefined)
    mockOnProgress.mockReturnValue(() => {})
    ;(window as any).electronAPI = {
      organizeRealDirectory: {
        calculateFilePathsCosine: mockCalculateCosine
      },
      virtualDirectory: {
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
          bypassCapacityLimit: false,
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
          bypassCapacityLimit: false,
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
})
