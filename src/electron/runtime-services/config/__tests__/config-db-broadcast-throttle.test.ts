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
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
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

  it('云端下行 DB_MANAGED_KEYS（如 TIER_CONSTANTS）变更时桥接通知 ConfigOrchestrator.onConfigChange，非托管键不误报', () => {
    const onConfigChangeSpy = vi.fn()
    const unsubscribe = ConfigOrchestrator.getInstance().onConfigChange(onConfigChangeSpy)
    try {
      // 1. 非 DB_MANAGED_KEYS（如 THEME）变更不应触发 config-batch-change
      ;(mgr as any).appConfigMap.set('THEME', 'dark')
      ;(mgr as any).broadcastConfigUpdate()
      vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)
      expect(onConfigChangeSpy).not.toHaveBeenCalled()

      // 2. TIER_CONSTANTS 首次就绪应精准触发 config-batch-change
      const tierConstants = { tierLimits: { free: { analysis_quota_total: 200 } } }
      ;(mgr as any).appConfigMap.set('TIER_CONSTANTS', tierConstants)
      ;(mgr as any).broadcastConfigUpdate()
      vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)

      expect(onConfigChangeSpy).toHaveBeenCalledTimes(1)
      expect(onConfigChangeSpy).toHaveBeenCalledWith({ TIER_CONSTANTS: tierConstants })

      // 3. 仅其他非托管键变化、TIER_CONSTANTS 未变化时不应重复触发
      ;(mgr as any).appConfigMap.set('THEME', 'light')
      ;(mgr as any).broadcastConfigUpdate()
      vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)
      expect(onConfigChangeSpy).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })

  it('onConfigChange 单个订阅者抛错时隔离异常：不中断后续订阅者，也不阻断渲染进程 config:change 广播', () => {
    const throwingSpy = vi.fn(() => {
      throw new Error('subscriber-boom')
    })
    const healthySpy = vi.fn()
    const unsub1 = ConfigOrchestrator.getInstance().onConfigChange(throwingSpy)
    const unsub2 = ConfigOrchestrator.getInstance().onConfigChange(healthySpy)
    try {
      const tierConstants = { tierLimits: { free: { analysis_quota_total: 200 } } }
      ;(mgr as any).appConfigMap.set('TIER_CONSTANTS', tierConstants)
      ;(mgr as any).broadcastConfigUpdate()
      vi.advanceTimersByTime(CONFIG_BROADCAST_DEBOUNCE_MS)

      expect(throwingSpy).toHaveBeenCalledTimes(1)
      expect(healthySpy).toHaveBeenCalledTimes(1)
      expect(healthySpy).toHaveBeenCalledWith({ TIER_CONSTANTS: tierConstants })
      // 渲染进程 config:change 广播不得被主进程订阅者异常阻断
      expect(mockSend.mock.calls.filter(c => c[0] === 'config:change')).toHaveLength(1)
    } finally {
      unsub1()
      unsub2()
    }
  })
})
