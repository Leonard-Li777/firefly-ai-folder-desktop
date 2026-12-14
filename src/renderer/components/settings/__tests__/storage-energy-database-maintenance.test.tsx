// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn()
}))

vi.mock('@app/languages', () => ({
  t: (str: string) => str
}))

vi.mock('../../common/Toast', () => ({
  toast: toastMock
}))

vi.mock('../../../stores/settings-store', () => ({
  useSettingsConfig: () => {},
  useSettingsStore: (selector: any) =>
    selector({
      getConfigValue: () => true,
      updateConfigValue: vi.fn()
    })
}))

vi.mock('../../../stores/plugin-center-store', () => ({
  usePluginCenterStore: (selector: any) =>
    selector({
      dirInfo: null,
      dirPhase: 'IDLE',
      isOldDirCleanupDismissed: true,
      dirMigrationProgress: null,
      loadDirInfo: vi.fn(),
      pickDirectory: vi.fn(),
      validatePluginDir: vi.fn(),
      changePluginDir: vi.fn(),
      cancelDirMigration: vi.fn(),
      cleanupOldDir: vi.fn(),
      dismissOldDirCleanup: vi.fn(),
      subscribeDirMigrationProgress: vi.fn(() => () => {}),
      restartApp: vi.fn()
    }),
  formatPluginErrorMessage: (e: unknown) => String(e)
}))

import { StorageEnergySettings } from '../storage-energy-settings'

const JARGON_PATTERN = /SQLite|WAL|FTS5|VACUUM|\bIPC\b|锁争用/i

describe('StorageEnergySettings — 资料库空间与健康维护 (Ticket 06)', () => {
  let runStorageOptimizationMock: ReturnType<typeof vi.fn>
  let runDeepIntegrityCheckMock: ReturnType<typeof vi.fn>
  let originalRaf: typeof window.requestAnimationFrame

  beforeEach(() => {
    vi.clearAllMocks()
    runStorageOptimizationMock = vi.fn()
    runDeepIntegrityCheckMock = vi.fn()
    originalRaf = window.requestAnimationFrame

    Object.defineProperty(window, 'electronAPI', {
      value: {
        database: {
          runStorageOptimization: runStorageOptimizationMock,
          runDeepIntegrityCheck: runDeepIntegrityCheckMock
        },
        commonResourceDir: {
          getInfo: vi.fn().mockResolvedValue({ success: false })
        }
      },
      writable: true,
      configurable: true
    })
  })

  afterEach(() => {
    window.requestAnimationFrame = originalRaf
    cleanup()
  })

  it('点击「清理并压缩资料库空间」先渲染阻塞提示并让出两帧后才调用 IPC，结束后恢复并无工程黑话', async () => {
    const rafQueue: FrameRequestCallback[] = []
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    let resolveIpc!: (value: { executed: boolean }) => void
    runStorageOptimizationMock.mockImplementation(
      () =>
        new Promise<{ executed: boolean }>(resolve => {
          resolveIpc = resolve
        })
    )

    render(<StorageEnergySettings />)

    const optBtn = screen.getByTestId('run-storage-optimization-btn')
    fireEvent.click(optBtn)

    // 1. 阻塞弹窗必须已渲染，且 IPC 尚未被调用（仍在等待两帧 rAF）
    expect(screen.getByTestId('storage-optimization-blocking-dialog')).toBeTruthy()
    expect(screen.getByText('正在整理空间，请暂时不要关闭应用')).toBeTruthy()
    expect(runStorageOptimizationMock).not.toHaveBeenCalled()
    expect(rafQueue.length).toBe(1)

    // 2. 第一帧后仍未调用 IPC，应挂第二帧
    rafQueue.shift()!(16)
    expect(runStorageOptimizationMock).not.toHaveBeenCalled()
    expect(rafQueue.length).toBe(1)

    // 3. 第二帧触发后才调用 runStorageOptimization
    rafQueue.shift()!(32)
    await waitFor(() => {
      expect(runStorageOptimizationMock).toHaveBeenCalledTimes(1)
    })

    // 4. IPC 返回后关闭阻塞弹窗并弹出大白话成功提示
    resolveIpc({ executed: true })
    await waitFor(() => {
      expect(screen.queryByTestId('storage-optimization-blocking-dialog')).toBeNull()
    })
    expect(toastMock.success).toHaveBeenCalledWith('资料库空间整理完成')
    expect(document.body.textContent).not.toMatch(JARGON_PATTERN)
  })

  it('空间整理返回 busy 时仅提示一次不自动重试，异常时也必恢复阻塞态', async () => {
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    runStorageOptimizationMock.mockResolvedValueOnce({
      executed: false,
      skippedReason: 'active_readers_busy'
    })

    render(<StorageEnergySettings />)
    fireEvent.click(screen.getByTestId('run-storage-optimization-btn'))

    await waitFor(() => {
      expect(toastMock.info).toHaveBeenCalledWith('当前有文件正在分析或整理，请稍后再试')
    })
    expect(runStorageOptimizationMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('storage-optimization-blocking-dialog')).toBeNull()

    // 模拟抛错场景：finally 必须解除阻塞态
    runStorageOptimizationMock.mockRejectedValueOnce(new Error('unexpected'))
    fireEvent.click(screen.getByTestId('run-storage-optimization-btn'))
    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith('空间整理未能完成，请稍后重试')
    })
    expect(screen.queryByTestId('storage-optimization-blocking-dialog')).toBeNull()
  })

  it.each([
    ['ok', '资料库状态良好，未发现异常', 'success'],
    ['fts_index_corrupt', '搜索索引存在异常，已自动安排后台重新整理，不影响您的文件', 'warning'],
    ['corrupt', '检测到资料库数据异常，请按弹窗提示重启并完成修复', 'error'],
    ['busy_or_unavailable', '资料库当前正忙，请等待现有任务完成后再试', 'info']
  ] as const)(
    '「检查资料库健康状态」异步执行不阻塞界面，并将 %s 映射为面向用户的白话提示',
    async (status, expectedText, toastMethod) => {
      runDeepIntegrityCheckMock.mockResolvedValueOnce({ status })

      render(<StorageEnergySettings />)
      fireEvent.click(screen.getByTestId('run-deep-integrity-check-btn'))

      // 不应弹出空间整理的阻塞弹层
      expect(screen.queryByTestId('storage-optimization-blocking-dialog')).toBeNull()

      await waitFor(() => {
        expect(screen.getByTestId('database-health-status-banner').textContent).toContain(
          expectedText
        )
      })
      expect(toastMock[toastMethod]).toHaveBeenCalledWith(expectedText)
      expect(expectedText).not.toMatch(JARGON_PATTERN)
      expect(document.body.textContent).not.toMatch(JARGON_PATTERN)
    }
  )

  it('当存在 region.getState 桥且 mountedDbRegion 为 null 时禁用资料库维护按钮并展示白话说明', async () => {
    const { applyAppRegionStateSnapshot, _resetAppRegionStoreForTesting } = await import(
      '../../../lib/app-region'
    )
    try {
      ;(window as any).electronAPI = {
        ...(window as any).electronAPI,
        region: {
          getState: vi.fn().mockResolvedValue({
            activeRegion: 'cn',
            mountedDbRegion: null
          })
        }
      }
      applyAppRegionStateSnapshot({
        activeRegion: 'cn',
        mountedDbRegion: null
      })

      render(<StorageEnergySettings />)

      expect(screen.getByTestId('run-storage-optimization-btn')).toBeDisabled()
      expect(screen.getByTestId('run-deep-integrity-check-btn')).toBeDisabled()
      expect(screen.getByTestId('database-maintenance-unavailable-hint')).toHaveTextContent(
        '创建工作目录并初始化资料库后可用'
      )
      expect(document.body.textContent).not.toMatch(JARGON_PATTERN)
    } finally {
      _resetAppRegionStoreForTesting()
    }
  })
})
