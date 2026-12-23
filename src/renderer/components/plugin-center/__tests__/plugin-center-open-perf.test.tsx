/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, act } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@app/languages', () => {
  const t = (text: string) => text
  return {
    default: {
      t,
      activeLanguage: 'zh',
      on: vi.fn(),
      off: vi.fn()
    },
    t
  }
})

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (text: string) => text,
    activeLanguage: 'zh'
  })
}))

vi.mock('../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn()
  }
}))

import { PluginCenterOverlay } from '../PluginCenterOverlay'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import {
  loadPluginCenterOverlay,
  prefetchPluginCenterOverlay,
  resetPluginAndSystemSettingsPrefetchForTest
} from '../../../lib/plugin-and-system-settings-prefetch'

describe('PluginCenterOverlay 打开性能与防重复 IPC 回归测试', () => {
  const mockGetEnvironmentVisibility = vi.fn()
  const mockList = vi.fn()
  const mockGetPendingTombstones = vi.fn()
  const mockDirGetPluginDirInfo = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    resetPluginAndSystemSettingsPrefetchForTest()

    mockGetEnvironmentVisibility.mockResolvedValue({
      epoch: 1,
      revision: 1,
      visibility: {
        developerModeEnabled: false,
        allowDeveloperMode: false,
        allowOfflineExport: false,
        allowLocalPluginImport: false
      }
    })
    mockList.mockResolvedValue([])
    mockGetPendingTombstones.mockResolvedValue([])
    mockDirGetPluginDirInfo.mockResolvedValue({ phase: 'STABLE' })
    ;(window as any).electronAPI = {
      modularResource: {
        getEnvironmentVisibility: mockGetEnvironmentVisibility,
        list: mockList,
        getPendingTombstones: mockGetPendingTombstones
      },
      mrDirGetPluginDirInfo: mockDirGetPluginDirInfo
    }

    usePluginCenterStore.setState({
      isOverlayOpen: false,
      configuringModuleId: null,
      scope: 'market',
      isDeveloperMode: false,
      environmentVisibility: null,
      dirPhase: 'STABLE'
    })
  })

  it('通过 openOverlay 打开插件中心并挂载视图时，各类 IPC 仅触发一次且不触发全目录磁盘扫描', async () => {
    await act(async () => {
      const openPromise = usePluginCenterStore.getState().openOverlay()
      render(<PluginCenterOverlay />)
      await openPromise
    })

    expect(mockGetEnvironmentVisibility).toHaveBeenCalledTimes(1)
    expect(mockList).toHaveBeenCalledTimes(1)
    expect(mockGetPendingTombstones).toHaveBeenCalledTimes(1)
    expect(mockDirGetPluginDirInfo).not.toHaveBeenCalled()
  })

  it('并发调用 loadEnvironmentVisibility 与 loadModules 时 Singleflight 合并为单次 IPC', async () => {
    let resolveVis!: (value: any) => void
    let resolveList!: (value: any) => void

    mockGetEnvironmentVisibility.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveVis = resolve
        })
    )
    mockList.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveList = resolve
        })
    )

    const store = usePluginCenterStore.getState()
    const p1 = store.loadEnvironmentVisibility()
    const p2 = store.loadEnvironmentVisibility()
    const m1 = store.loadModules()
    const m2 = store.loadModules()

    expect(mockGetEnvironmentVisibility).toHaveBeenCalledTimes(1)
    expect(mockList).toHaveBeenCalledTimes(1)

    resolveVis({
      epoch: 1,
      revision: 2,
      visibility: {
        developerModeEnabled: false,
        allowDeveloperMode: false,
        allowOfflineExport: false,
        allowLocalPluginImport: false
      }
    })
    resolveList([])

    await Promise.all([p1, p2, m1, m2])
  })

  it('prefetchPluginCenterOverlay 与 loadPluginCenterOverlay 共享同一幂等 Promise', async () => {
    prefetchPluginCenterOverlay()
    const p1 = loadPluginCenterOverlay()
    const p2 = loadPluginCenterOverlay()
    expect(p1).toBe(p2)
    const mod = await p1
    expect(mod.default).toBeDefined()
  })
})
