// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import {
  useAnalysisQueueStore,
  type ExtensionReconciliationFileItem
} from '../analysis-queue-store'
import { useVirtualDirectoryStore } from '../virtual-directory-store'
import { toast } from '../../components/common/Toast'
import { QueueTopBar } from '../../components/analysis/unified-queue/QueueTopBar'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

const sampleFile: ExtensionReconciliationFileItem = {
  fileFingerprint: 'fp-1',
  path: 'D:\\ws\\a.jpg',
  name: 'a.jpg',
  smartName: 'a.jpg',
  extension: '.jpg',
  extensions: ['png'],
  workspaceRootPath: 'D:\\ws'
}

describe('analysis-queue-store 扩展名校准统一编排 (AC-6 前端)', () => {
  const checkExtensionMismatchMock = vi.fn()
  const getCurrentWorkspaceDirectoryMock = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 1, name: 'WS-1', path: 'D:\\ws1' } as any
    })
    useAnalysisQueueStore.setState({
      queueWorkspaceId: null,
      reconciliationFiles: [],
      reconciliationCountByWorkspace: {},
      reconciliationDialogWorkspaceId: null,
      showReconciliationDialog: false,
      isCheckingReconciliation: false
    })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      checkExtensionMismatch: checkExtensionMismatchMock,
      getCurrentWorkspaceDirectory: getCurrentWorkspaceDirectoryMock
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('手动复检无待校准文件时弹出空态 Toast，不打开弹窗', async () => {
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '' as any)
    checkExtensionMismatchMock.mockResolvedValueOnce([])

    const res = await useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })

    expect(res).toEqual({ status: 'completed', count: 0 })
    expect(useAnalysisQueueStore.getState().showReconciliationDialog).toBe(false)
    expect(useAnalysisQueueStore.getState().reconciliationCountByWorkspace[1]).toBe(0)
    expect(infoSpy).toHaveBeenCalledWith('当前无需校准的已分析文件')
  })

  it('并发在途复用同一 Promise，且各调用方独立评估 notifyIfEmpty（自动检查在途时手动点击仍正常弹空态 Toast）', async () => {
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '' as any)
    const deferred = createDeferred<ExtensionReconciliationFileItem[]>()
    checkExtensionMismatchMock.mockReturnValueOnce(deferred.promise)

    const autoPromise = useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: false })
    const manualPromise = useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })

    expect(checkExtensionMismatchMock).toHaveBeenCalledTimes(1)

    deferred.resolve([])
    const [autoRes, manualRes] = await Promise.all([autoPromise, manualPromise])

    expect(autoRes).toEqual({ status: 'completed', count: 0 })
    expect(manualRes).toEqual({ status: 'completed', count: 0 })
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledWith('当前无需校准的已分析文件')
  })

  it('Stale-Response Guard：工作区 A 在途期间切换至工作区 B，A 结果仅更新计数绝不跨工作区弹窗', async () => {
    const deferred = createDeferred<ExtensionReconciliationFileItem[]>()
    checkExtensionMismatchMock.mockReturnValueOnce(deferred.promise)

    const reqPromise = useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })

    // 切换至工作区 B
    useAnalysisQueueStore.setState({ queueWorkspaceId: 2 })

    deferred.resolve([sampleFile])
    const res = await reqPromise

    expect(res).toEqual({ status: 'stale', count: 1 })
    expect(useAnalysisQueueStore.getState().reconciliationCountByWorkspace[1]).toBe(1)
    expect(useAnalysisQueueStore.getState().showReconciliationDialog).toBe(false)
  })

  it('有待校准文件时打开弹窗，并在弹窗关闭后自动刷新当前工作区计数徽章', async () => {
    checkExtensionMismatchMock.mockResolvedValueOnce([sampleFile]).mockResolvedValueOnce([])

    const res = await useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })

    expect(res).toEqual({ status: 'completed', count: 1 })
    expect(useAnalysisQueueStore.getState().showReconciliationDialog).toBe(true)
    expect(useAnalysisQueueStore.getState().reconciliationCountByWorkspace[1]).toBe(1)

    // 模拟用户在弹窗完成 batchFixExtensions 后关闭弹窗
    useAnalysisQueueStore.getState().setShowReconciliationDialog(false)
    await vi.waitFor(() => {
      expect(useAnalysisQueueStore.getState().reconciliationCountByWorkspace[1]).toBe(0)
    })
  })

  it('并发多次手动点击（notifyIfEmpty=true）复用同一 Promise 且仅弹出 1 条空态 Toast', async () => {
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '')
    const deferred = createDeferred<ExtensionReconciliationFileItem[]>()
    checkExtensionMismatchMock.mockReturnValueOnce(deferred.promise)

    const p1 = useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })
    const p2 = useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })

    expect(checkExtensionMismatchMock).toHaveBeenCalledTimes(1)
    deferred.resolve([])
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1).toEqual({ status: 'completed', count: 0 })
    expect(r2).toEqual({ status: 'completed', count: 0 })
    expect(infoSpy).toHaveBeenCalledTimes(1)
  })

  it('IPC 异常 reject 时不误清零已有角标且不误弹空态 Toast', async () => {
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    checkExtensionMismatchMock.mockRejectedValueOnce(new Error('ipc-down'))
    useAnalysisQueueStore.setState({
      queueWorkspaceId: 1,
      reconciliationCountByWorkspace: { 1: 4 }
    })

    const res = await useAnalysisQueueStore
      .getState()
      .triggerExtensionReconciliationCheck(1, { notifyIfEmpty: true })

    expect(res).toEqual({ status: 'error', count: 4 })
    expect(useAnalysisQueueStore.getState().reconciliationCountByWorkspace[1]).toBe(4)
    expect(infoSpy).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

describe('QueueTopBar 扩展名校准纯 Props 渲染与点击回调', () => {
  const baseProps = {
    mode: 'split' as const,
    viewMode: 'split' as const,
    isSplitMinimized: false,
    activeTab: 'main' as const,
    onSelectTab: vi.fn(),
    workspaces: [{ id: 1, name: 'WS-1', path: 'D:\\ws1' }] as any[],
    effectiveWorkspace: { id: 1, name: 'WS-1', path: 'D:\\ws1' } as any,
    tabBadges: {
      main: { count: 0, running: false },
      videos: { count: 0, running: false },
      env: { count: 0, running: false },
      av: { count: 0, running: false }
    },
    onSelectWorkspace: vi.fn(),
    onOpenEngineSettings: vi.fn(),
    onToggleViewMode: vi.fn(),
    onToggleMinimize: vi.fn(),
    onClose: vi.fn()
  }

  it('reconciliationCount === 0 时隐藏角标，> 0 时展示角标并触发点击回调', () => {
    const onCheck = vi.fn()
    const { rerender } = render(
      <QueueTopBar {...baseProps} reconciliationCount={0} onCheckReconciliation={onCheck} />
    )

    const btn = screen.getByTestId('queue-reconciliation-check-btn')
    expect(btn).toBeTruthy()
    expect(screen.queryByTestId('queue-reconciliation-badge')).toBeNull()

    fireEvent.click(btn)
    expect(onCheck).toHaveBeenCalledTimes(1)

    rerender(<QueueTopBar {...baseProps} reconciliationCount={3} onCheckReconciliation={onCheck} />)
    const badge = screen.getByTestId('queue-reconciliation-badge')
    expect(badge.textContent).toBe('3')
  })
})
