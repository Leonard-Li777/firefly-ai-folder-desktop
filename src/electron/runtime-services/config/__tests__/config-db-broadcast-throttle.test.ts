import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockSend = vi.fn()

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
    getVersion: vi.fn(() => '4.2.0'),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: mockSend
        }
      }
    ])
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn()
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    store: Record<string, unknown> = {}
    get() {
      return undefined
    }
    set() {}
    has() {
      return false
    }
    delete() {}
    onDidAnyChange() {
      return () => {}
    }
  }
}))

import {
  ConfigDbManager,
  CONFIG_BROADCAST_DEBOUNCE_MS,
  CONFIG_BROADCAST_MAX_WAIT_MS
} from '../config-db-manager'
import { SILENT_INTERNAL_CONFIG_KEYS } from '../../../main/power-hub'

describe('Ticket 02: ConfigDbManager broadcastConfigUpdate 节流与静默键过滤', () => {
  let mgr: ConfigDbManager

  beforeEach(() => {
    vi.useFakeTimers()
    mockSend.mockClear()
    mgr = ConfigDbManager.getInstance()
    ;(mgr as any).lastBroadcastFullConfig = undefined
    ;(mgr as any).appConfigMap.clear()
    ;(mgr as any).systemConfigMap.clear()
    mgr.clearPendingConfigBroadcast()
  })

  afterEach(() => {
    mgr.clearPendingConfigBroadcast()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('50ms 防抖窗口内连续变更合并为 1 次广播且携带最新完整配置', () => {
    ;(mgr as any).appConfigMap.set('THEME', 'light')
    ;(mgr as any).broadcastConfigUpdate()
    ;(mgr as any).appConfigMap.set('THEME', 'dark')
    ;(mgr as any).broadcastConfigUpdate()
    ;(mgr as any).appConfigMap.set('THEME', 'system')
    ;(mgr as any).broadcastConfigUpdate()

    expect(mockSend.mock.calls.filter(c => c[0] === 'configDb:change')).toHaveLength(0)

    vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)

    const dbCalls = mockSend.mock.calls.filter(c => c[0] === 'configDb:change')
    expect(dbCalls).toHaveLength(1)
    expect(dbCalls[0][1]).toEqual({ THEME: 'system' })
  })

  it('心跳/静默内部键与无实质变更跳过广播', () => {
    ;(mgr as any).appConfigMap.set('THEME', 'dark')
    ;(mgr as any).broadcastConfigUpdate()
    vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)
    expect(mockSend.mock.calls.filter(c => c[0] === 'configDb:change')).toHaveLength(1)

    // 仅更新无实质变化或静默内部键（如心跳键）
    const silentKey = Array.from(SILENT_INTERNAL_CONFIG_KEYS)[0]
    expect(silentKey).toBeTruthy()
    ;(mgr as any).appConfigMap.set(silentKey, Date.now())
    ;(mgr as any).broadcastConfigUpdate()
    vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)

    // 仍只有首次的 1 次广播
    expect(mockSend.mock.calls.filter(c => c[0] === 'configDb:change')).toHaveLength(1)
  })

  it('持续高频变更时因 maxWait=250ms 强制发射最新完整配置', () => {
    for (let i = 1; i <= 9; i++) {
      ;(mgr as any).appConfigMap.set('COUNTER', i)
      ;(mgr as any).broadcastConfigUpdate()
      vi.advanceTimersByTime(30)
    }

    const dbCalls = mockSend.mock.calls.filter(c => c[0] === 'configDb:change')
    expect(CONFIG_BROADCAST_MAX_WAIT_MS).toBe(250)
    expect(dbCalls.length).toBeGreaterThanOrEqual(1)
    // 推进剩余防抖时间后，最后一次广播必为最新值 9
    vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)
    const allDbCalls = mockSend.mock.calls.filter(c => c[0] === 'configDb:change')
    expect(allDbCalls[allDbCalls.length - 1][1]).toEqual({ COUNTER: 9 })
  })
})
