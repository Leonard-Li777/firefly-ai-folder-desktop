// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'

vi.mock('@app/languages', () => ({
  t: (str: string) => str
}))

import { DatabaseQuarantineDialog } from '../DatabaseQuarantineDialog'
import {
  BodyIndexRebuildingHint,
  __resetBodyIndexPollerForTest
} from '../BodyIndexRebuildingHint'

const JARGON_PATTERN = /SQLite|WAL|FTS5|VACUUM|\bIPC\b|锁争用/i

describe('DatabaseQuarantineDialog & BodyIndexRebuildingHint (Ticket 06)', () => {
  let quarantineListener: ((payload: any) => void) | null = null
  let unsubscribeMock: ReturnType<typeof vi.fn>
  let confirmQuarantineRelaunchMock: ReturnType<typeof vi.fn>
  let getBodyIndexReadyMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    __resetBodyIndexPollerForTest()
    quarantineListener = null
    unsubscribeMock = vi.fn()
    confirmQuarantineRelaunchMock = vi.fn()
    getBodyIndexReadyMock = vi.fn()

    Object.defineProperty(window, 'electronAPI', {
      value: {
        database: {
          onDatabaseQuarantined: vi.fn((cb: (payload: any) => void) => {
            quarantineListener = cb
            return unsubscribeMock
          }),
          confirmQuarantineRelaunch: confirmQuarantineRelaunchMock,
          getBodyIndexReady: getBodyIndexReadyMock
        }
      },
      writable: true,
      configurable: true
    })
  })

  afterEach(() => {
    cleanup()
    __resetBodyIndexPollerForTest()
  })

  it('收到 database:quarantined 广播后展示白话修复引导，连点确认按钮防重入，重复广播不冲刷上限态，卸载时取消监听', async () => {
    let resolveConfirm!: (value: any) => void
    confirmQuarantineRelaunchMock.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveConfirm = resolve
        })
    )

    const { unmount } = render(<DatabaseQuarantineDialog />)
    expect(screen.queryByTestId('database-quarantine-dialog')).toBeNull()
    expect(quarantineListener).toBeTypeOf('function')

    act(() => {
      quarantineListener!({
        code: 'DB_QUARANTINED',
        repairHint: 'restart_or_restore'
      })
    })

    const dialog = screen.getByTestId('database-quarantine-dialog')
    expect(dialog).toBeTruthy()
    expect(dialog.textContent).toContain('本地资料库异常，需要重启修复')
    expect(dialog.textContent).not.toMatch(JARGON_PATTERN)

    const confirmBtn = screen.getByTestId('database-quarantine-confirm-btn')
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)

    expect(confirmQuarantineRelaunchMock).toHaveBeenCalledTimes(1)
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true)

    // 模拟达到自动重启上限：展示手动重启提示
    await act(async () => {
      resolveConfirm({
        quarantinedPaths: [],
        stoppedOmniFallback: true,
        relaunched: false,
        relaunchCapped: true
      })
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('自动重启次数已达上限')
    })

    // 后续重复广播不得冲刷 relaunchCapped 状态
    act(() => {
      quarantineListener!({
        code: 'DB_QUARANTINED',
        repairHint: 'restart_or_restore'
      })
    })
    expect(screen.getByRole('alert').textContent).toContain('自动重启次数已达上限')
    expect(screen.queryByTestId('database-quarantine-confirm-btn')).toBeNull()

    unmount()
    expect(unsubscribeMock).toHaveBeenCalledTimes(1)
  })

  it('relaunchCapped === false 且 relaunched === false 时明确引导用户手动重启', async () => {
    confirmQuarantineRelaunchMock.mockResolvedValueOnce({
      quarantinedPaths: ['/tmp/db.corrupt'],
      stoppedOmniFallback: true,
      relaunched: false,
      relaunchCapped: false
    })

    render(<DatabaseQuarantineDialog />)
    act(() => {
      quarantineListener!({
        code: 'DB_QUARANTINED',
        repairHint: 'restart_or_restore'
      })
    })

    fireEvent.click(screen.getByTestId('database-quarantine-confirm-btn'))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('隔离已完成，但未能自动重启')
    })
  })

  it('bodyIndexReady === false 时展示正文搜索索引重建轻提示且多实例共享单一轮询，为 true 时不渲染', async () => {
    getBodyIndexReadyMock.mockResolvedValue({ bodyIndexReady: false })

    // 模拟 Keep-Alive 同时挂载两个 DirectoryHeader 里的 BodyIndexRebuildingHint
    const { unmount } = render(
      <>
        <BodyIndexRebuildingHint />
        <BodyIndexRebuildingHint />
      </>
    )

    await waitFor(() => {
      expect(screen.getAllByTestId('body-index-rebuilding-hint')).toHaveLength(2)
    })
    // 多实例共享单例轮询，仅调用一次 getBodyIndexReady
    expect(getBodyIndexReadyMock).toHaveBeenCalledTimes(1)
    expect(screen.getAllByTestId('body-index-rebuilding-hint')[0].textContent).toContain(
      '正在整理正文搜索索引，搜索结果将随进度自动补全'
    )
    expect(screen.getAllByTestId('body-index-rebuilding-hint')[0].textContent).not.toMatch(
      JARGON_PATTERN
    )

    unmount()
    __resetBodyIndexPollerForTest()

    getBodyIndexReadyMock.mockResolvedValueOnce({ bodyIndexReady: true })
    render(<BodyIndexRebuildingHint />)
    await waitFor(() => {
      expect(getBodyIndexReadyMock).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByTestId('body-index-rebuilding-hint')).toBeNull()
  })
})
