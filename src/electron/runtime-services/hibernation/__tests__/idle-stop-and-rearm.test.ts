import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LeaseRegistry } from '../lease-registry'
import { ModuleHibernationCoordinator } from '../module-hibernation-coordinator'
import { ModuleRuntimeStore } from '../module-runtime-store'
import {
  ANALYSIS_SUITE_IDLE_TIMEOUT_MS,
  HIBERNATABLE_TARGET_CATALOG,
  STABLE_RESIDENT_RESET_MS
} from '../types'

describe('Ticket 04 (S5): ModuleHibernationCoordinator 空转止血与重武装', () => {
  let store: ModuleRuntimeStore
  let leaseRegistry: LeaseRegistry
  let coordinator: ModuleHibernationCoordinator

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'))
    store = new ModuleRuntimeStore()
    leaseRegistry = new LeaseRegistry()
    // 内存充裕场景（触发 60s 宽限重检分支，暴露历史上无限空转 Bug）
    coordinator = new ModuleHibernationCoordinator({
      runtimeStore: store,
      leaseRegistry,
      getTotalMemory: () => 32 * 1024 * 1024 * 1024,
      getFreeMemory: () => 24 * 1024 * 1024 * 1024,
      getSystemIdleTime: () => 10
    })
  })

  afterEach(() => {
    coordinator.destroy()
    vi.useRealTimers()
  })

  it('AC-5.1: 群组全休眠后 handleClusterIdleTimeout 立即取消定时器，后续每小时唤醒 0 次', async () => {
    // 将 analysis_suite 内所有模块置为 hibernated
    for (const [id, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      if (meta.clusterId === 'analysis_suite') {
        store.update(id, d => {
          d.state = 'hibernated'
        })
      }
    }

    expect(coordinator.hasActiveOrSwappingTargets('analysis_suite')).toBe(false)

    const timeoutSpy = vi.spyOn(coordinator as any, 'handleClusterIdleTimeout')
    const cancelSpy = vi.spyOn(coordinator, 'cancelIdleHibernation')

    // 显式触发一次空闲调度，模拟全休眠前残留的定时器
    coordinator.scheduleIdleHibernation('analysis_suite')
    cancelSpy.mockClear()

    // 首次到期触发 1 次并立即早退取消
    await vi.advanceTimersByTimeAsync(ANALYSIS_SUITE_IDLE_TIMEOUT_MS)
    expect(timeoutSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledWith('analysis_suite')

    // 重置计数后推进整整 2 小时：必须 0 次唤醒
    timeoutSpy.mockClear()
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
    expect(timeoutSpy).toHaveBeenCalledTimes(0)
  })

  it('AC-5.2: isSwapInProgress 期间即使暂无 resident 模块，也保留定时器不被误取消', async () => {
    for (const [id, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      if (meta.clusterId === 'analysis_suite') {
        store.update(id, d => {
          d.state = 'hibernated'
        })
      }
    }

    // 模拟 firefly-ai-engine 正处于换型中（draining/loading 期间 isSwapInProgress = true）
    ;(coordinator as any).holdSwap('firefly-ai-engine')
    expect(coordinator.hasActiveOrSwappingTargets('analysis_suite')).toBe(true)

    const timeoutSpy = vi.spyOn(coordinator as any, 'handleClusterIdleTimeout')
    const cancelSpy = vi.spyOn(coordinator, 'cancelIdleHibernation')

    coordinator.scheduleIdleHibernation('analysis_suite')
    cancelSpy.mockClear()

    // 首次超时进入 60s 宽限重检分支，不应取消定时器
    await vi.advanceTimersByTimeAsync(ANALYSIS_SUITE_IDLE_TIMEOUT_MS)
    expect(timeoutSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).not.toHaveBeenCalled()

    // 推进 60s 宽限期，确认宽限定时器依然存活并再次触发
    await vi.advanceTimersByTimeAsync(STABLE_RESIDENT_RESET_MS)
    expect(timeoutSpy).toHaveBeenCalledTimes(2)
    expect(cancelSpy).not.toHaveBeenCalled()

    // 换型释放且仍无 resident 后，下一次触发立即早退取消并止血
    ;(coordinator as any).releaseSwapHold('firefly-ai-engine')
    expect(coordinator.hasActiveOrSwappingTargets('analysis_suite')).toBe(false)
    await vi.advanceTimersByTimeAsync(STABLE_RESIDENT_RESET_MS)
    expect(timeoutSpy).toHaveBeenCalledTimes(3)
    expect(cancelSpy).toHaveBeenCalledWith('analysis_suite')

    timeoutSpy.mockClear()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(timeoutSpy).toHaveBeenCalledTimes(0)
  })

  it('AC-5.3: 唤醒或换型完成回到 resident 后显式 re-arm 休眠定时器', async () => {
    for (const [id, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      if (meta.clusterId === 'analysis_suite') {
        store.update(id, d => {
          d.state = 'hibernated'
        })
      }
    }

    const scheduleSpy = vi.spyOn(coordinator, 'scheduleIdleHibernation')

    // 1. 全休眠状态下 onClusterActivityChanged 不应空武装定时器
    coordinator.onClusterActivityChanged('analysis_suite')
    expect(scheduleSpy).not.toHaveBeenCalled()

    // 2. 外部通知模块唤醒进入 resident，自动重武装空闲休眠定时器
    coordinator.notifyModuleResident('firefly-ai-engine', 512 * 1024 * 1024)
    expect(store.get('firefly-ai-engine')?.state).toBe('resident')
    expect(scheduleSpy).toHaveBeenCalledTimes(1)
    expect(scheduleSpy).toHaveBeenCalledWith('analysis_suite')

    // 3. 模拟换型完成进入 resident 并触发 onClusterActivityChanged，也显式重武装
    coordinator.cancelIdleHibernation('analysis_suite')
    scheduleSpy.mockClear()
    coordinator.onClusterActivityChanged('analysis_suite')
    expect(scheduleSpy).toHaveBeenCalledTimes(1)
    expect(scheduleSpy).toHaveBeenCalledWith('analysis_suite')
  })

  it('WeMM 影音深度增强波次或插件安装进行中时，isClusterDrainSafe(analysis_suite) 返回 false 阻止空闲误杀', async () => {
    const { setRegisteredAvEnhanceRuntime } = await import('../../ai/av-enhance-runtime-registry')
    try {
      expect(coordinator.isClusterDrainSafe('analysis_suite')).toBe(true)

      // 1. 插件安装/卸载进行中
      coordinator.setAvEnhanceActiveChecker(() => true)
      expect(coordinator.isClusterDrainSafe('analysis_suite')).toBe(false)
      expect(coordinator.isClusterDrainSafe('tts_media')).toBe(true)

      // 2. 安装完成后恢复安全；若 WeMM 波次活跃仍阻止排空
      coordinator.setAvEnhanceActiveChecker(() => false)
      expect(coordinator.isClusterDrainSafe('analysis_suite')).toBe(true)

      setRegisteredAvEnhanceRuntime({
        dao: {} as any,
        isWaveActive: () => true
      })
      expect(coordinator.isClusterDrainSafe('analysis_suite')).toBe(false)
    } finally {
      coordinator.setAvEnhanceActiveChecker(() => false)
      setRegisteredAvEnhanceRuntime(null)
    }
  })

  it('reconcileLiveStates 在 isAvEnhanceActive() 为 true 时保持 firefly-ai-engine resident', () => {
    store.update('firefly-ai-engine', d => {
      d.state = 'hibernated'
    })
    ;(coordinator as any).engineBridgeServiceInstance = {
      getEngineStatus: () => ({ status: 'stopped' }),
      getSnapshot: () => ({ connected: false })
    }
    ;(coordinator as any).analysisQueueServiceInstance = {
      isLocalModelBusy: () => false,
      hasPendingItems: () => false,
      running: false,
      isProcessingLoopActive: false,
      getSnapshot: () => ({ items: [] })
    }

    coordinator.setAvEnhanceActiveChecker(() => true)
    try {
      ;(coordinator as any).reconcileLiveStates()
      expect(store.get('firefly-ai-engine')?.state).toBe('resident')
    } finally {
      coordinator.setAvEnhanceActiveChecker(() => false)
    }
  })

  it('handleClusterIdleTimeout(analysis_suite) 在 isAvEnhanceActive() 为 true 时重新武装定时器而非丢弃', async () => {
    store.update('firefly-ai-engine', d => {
      d.state = 'resident'
    })
    const scheduleSpy = vi.spyOn(coordinator, 'scheduleIdleHibernation')

    coordinator.setAvEnhanceActiveChecker(() => true)
    try {
      await (coordinator as any).handleClusterIdleTimeout('analysis_suite')
      expect(scheduleSpy).toHaveBeenCalledTimes(1)
      expect(scheduleSpy).toHaveBeenCalledWith('analysis_suite')
    } finally {
      coordinator.setAvEnhanceActiveChecker(() => false)
    }
  })

  it('实时字幕 P0 活跃时阻止 analysis_suite 空闲排空并重新武装定时器', async () => {
    store.update('firefly-ai-engine', d => {
      d.state = 'resident'
    })
    const drainSpy = vi.spyOn(coordinator, 'drainClusterResidentTargets')
    const scheduleSpy = vi.spyOn(coordinator, 'scheduleIdleHibernation')

    coordinator.setSubtitleActiveChecker(() => true)
    try {
      expect(coordinator.isClusterDrainSafe('analysis_suite')).toBe(false)
      expect(coordinator.isClusterDrainSafe('tts_media')).toBe(true)
      await (coordinator as any).handleClusterIdleTimeout('analysis_suite')
      expect(drainSpy).not.toHaveBeenCalled()
      expect(scheduleSpy).toHaveBeenCalledTimes(1)
      expect(scheduleSpy).toHaveBeenCalledWith('analysis_suite')
    } finally {
      coordinator.setSubtitleActiveChecker(() => false)
    }
    expect(coordinator.isClusterDrainSafe('analysis_suite')).toBe(true)
  })
})
