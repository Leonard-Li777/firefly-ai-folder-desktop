import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useOrganizeStore } from '@/renderer/stores/organize-store'

describe('useOrganizeStore 滑块落盘防抖控制器 (AC-9)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useOrganizeStore.getState().resetOrganizeState()
  })

  afterEach(() => {
    useOrganizeStore.getState().cancelPendingReshapeSync()
    vi.useRealTimers()
  })

  it('100ms 内连续 5 次触发 scheduleReshapeSync 仅执行最后一次写库', () => {
    const syncSpy = vi.fn()
    for (let i = 1; i <= 5; i++) {
      const idx = i
      useOrganizeStore.getState().scheduleReshapeSync(() => syncSpy(idx), 300)
      vi.advanceTimersByTime(20)
    }
    expect(syncSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(300)
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).toHaveBeenCalledWith(5)
  })

  it('300ms 窗口内触发 cancelPendingReshapeSync（模拟 handleSave/skipEmptyDirs 切换）彻底取消旧写盘', () => {
    const syncSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(() => syncSpy('stale'), 300)
    vi.advanceTimersByTime(100)
    useOrganizeStore.getState().cancelPendingReshapeSync()
    vi.advanceTimersByTime(500)
    expect(syncSpy).not.toHaveBeenCalled()
    // 卸载时 flush 也是 no-op
    useOrganizeStore.getState().flushPendingReshapeSync()
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it('未保存直接卸载调用 flushPendingReshapeSync 立即无损落盘且仅执行一次', () => {
    const syncSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(() => syncSpy('latest'), 300)
    vi.advanceTimersByTime(50)
    useOrganizeStore.getState().flushPendingReshapeSync()
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).toHaveBeenCalledWith('latest')
    vi.advanceTimersByTime(500)
    expect(syncSpy).toHaveBeenCalledTimes(1)
  })
})
