/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import React from 'react'
import type { DuplicateGroup } from '@firefly/types'

vi.mock('@app/languages', () => ({
  t: (str: string, params?: Record<string, any>) => {
    if (!params) return str
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>
  return {
    ...actual,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    }
  }
})

vi.mock('../../../common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(() => 'toast-id'),
    dismiss: vi.fn()
  }
}))

vi.mock('../../../../stores/preview-overlay-store', () => ({
  usePreviewOverlayStore: {
    getState: () => ({ openPreview: vi.fn() })
  }
}))

vi.mock('../../../../stores/analysis-queue-store', () => ({
  useAnalysisQueueStore: {
    getState: () => ({ snapshot: { items: [] }, addItems: vi.fn() })
  }
}))

vi.mock('../../../../utils/enqueue-notifier', () => ({
  notifyEnqueueResult: vi.fn()
}))

vi.mock('../../FileList/components/thumbnail-url-utils', () => ({
  resolveThumbnailUrl: vi.fn(() => null)
}))

import { useDuplicateActions } from '../components/useDuplicateActions'

function createLargeGroup(
  count: number,
  strategy: DuplicateGroup['strategy'] = 'temporary_files'
): DuplicateGroup {
  return {
    groupId: 'grp-large',
    strategy,
    description: '大批量临时文件',
    similarityPercentage: 100,
    files: Array.from({ length: count }, (_, idx) => ({
      fileId: idx + 1,
      name: `temp_${idx}.tmp`,
      path: `D:\\ws\\temp_${idx}.tmp`,
      size: 1024,
      selectedForDelete: true,
      isRecommendedKeep: false
    }))
  }
}

describe('useDuplicateActions 大批量清理分片与防卡死回归测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('一次性清理 55 个文件时按 20/片 拆分调用 onExecuteTrash，且仅在整批结束后刷新一次 onFilesChanged', async () => {
    let groups: DuplicateGroup[] = [createLargeGroup(55)]
    const setDuplicateGroups: React.Dispatch<React.SetStateAction<DuplicateGroup[]>> = vi.fn(
      updater => {
        groups = typeof updater === 'function' ? updater(groups) : updater
      }
    )

    const onExecuteTrash = vi.fn(async (paths: string[]) => ({
      deletedCount: paths.length,
      freedBytes: paths.length * 1024
    }))
    const onFilesChanged = vi.fn(async () => {})

    const { result } = renderHook(() =>
      useDuplicateActions({
        files: [],
        workspaceDirectoryPath: 'D:\\ws',
        duplicateGroups: groups,
        setDuplicateGroups,
        setRecommendRule: vi.fn(),
        setPreviewingPath: vi.fn(),
        setTrashingGroupId: vi.fn(),
        setIsBatchProcessing: vi.fn(),
        contextMenu: null,
        setContextMenu: vi.fn(),
        activeStrategyFilter: 'all',
        searchKeyword: '',
        ffprobeAvailable: true,
        onExecuteTrash,
        onFilesChanged
      })
    )

    await act(async () => {
      await result.current.executeBatchProcessConfirmed()
    })

    // 55 个文件拆为 20 + 20 + 15 三片，且静默跳过单片 reload
    expect(onExecuteTrash).toHaveBeenCalledTimes(3)
    expect(onExecuteTrash.mock.calls.map(c => c[0].length)).toEqual([20, 20, 15])
    for (const call of onExecuteTrash.mock.calls) {
      expect(call[1]).toEqual({ silent: true, skipReload: true })
    }
    // 整批完成后只刷新一次数据库列表，杜绝双倍/N倍全量刷新
    expect(onFilesChanged).toHaveBeenCalledTimes(1)
    // 所有已成功文件均已从分组状态移除
    expect(groups).toHaveLength(0)
  })

  it('分片执行中调用 handleCancelBatchProcess 时安全中止，仅移除已完成分片并保留未处理文件', async () => {
    let groups: DuplicateGroup[] = [createLargeGroup(50)]
    const setDuplicateGroups: React.Dispatch<React.SetStateAction<DuplicateGroup[]>> = vi.fn(
      updater => {
        groups = typeof updater === 'function' ? updater(groups) : updater
      }
    )

    let cancelFn: (() => void) | null = null
    const onExecuteTrash = vi.fn(async (paths: string[]) => {
      // 第一片执行完成后立即触发取消
      cancelFn?.()
      return {
        deletedCount: paths.length,
        freedBytes: paths.length * 1024
      }
    })
    const onFilesChanged = vi.fn(async () => {})

    const { result } = renderHook(() =>
      useDuplicateActions({
        files: [],
        workspaceDirectoryPath: 'D:\\ws',
        duplicateGroups: groups,
        setDuplicateGroups,
        setRecommendRule: vi.fn(),
        setPreviewingPath: vi.fn(),
        setTrashingGroupId: vi.fn(),
        setIsBatchProcessing: vi.fn(),
        contextMenu: null,
        setContextMenu: vi.fn(),
        activeStrategyFilter: 'all',
        searchKeyword: '',
        ffprobeAvailable: true,
        onExecuteTrash,
        onFilesChanged
      })
    )
    cancelFn = result.current.handleCancelBatchProcess

    await act(async () => {
      await result.current.executeBatchProcessConfirmed()
    })

    // 仅执行第 1 片（20 个），后续 30 个被取消并保留在列表中
    expect(onExecuteTrash).toHaveBeenCalledTimes(1)
    expect(onExecuteTrash.mock.calls[0][0]).toHaveLength(20)
    expect(groups).toHaveLength(1)
    expect(groups[0].files).toHaveLength(30)
    expect(onFilesChanged).toHaveBeenCalledTimes(1)
  })

  it('单片中部分文件移入回收站失败时，仅移除成功项并将失败项保留在列表中供用户重试', async () => {
    let groups: DuplicateGroup[] = [createLargeGroup(3)]
    const setDuplicateGroups: React.Dispatch<React.SetStateAction<DuplicateGroup[]>> = vi.fn(
      updater => {
        groups = typeof updater === 'function' ? updater(groups) : updater
      }
    )

    const onExecuteTrash = vi.fn(async () => ({
      deletedCount: 2,
      freedBytes: 2048,
      errors: [{ fileId: 0, path: 'D:\\ws\\temp_1.tmp', error: 'EBUSY' }]
    }))

    const { result } = renderHook(() =>
      useDuplicateActions({
        files: [],
        workspaceDirectoryPath: 'D:\\ws',
        duplicateGroups: groups,
        setDuplicateGroups,
        setRecommendRule: vi.fn(),
        setPreviewingPath: vi.fn(),
        setTrashingGroupId: vi.fn(),
        setIsBatchProcessing: vi.fn(),
        contextMenu: null,
        setContextMenu: vi.fn(),
        activeStrategyFilter: 'all',
        searchKeyword: '',
        ffprobeAvailable: true,
        onExecuteTrash,
        onFilesChanged: vi.fn()
      })
    )

    await act(async () => {
      await result.current.executeBatchProcessConfirmed()
    })

    expect(groups).toHaveLength(1)
    expect(groups[0].files.map(f => f.path)).toEqual(['D:\\ws\\temp_1.tmp'])
  })
})
