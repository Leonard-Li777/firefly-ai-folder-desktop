// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import {
  useAppRegion,
  getAppRegion,
  getAppRegionStateSnapshot,
  _resetAppRegionStoreForTesting,
  type AppRegionStateSnapshot
} from '../app-region'

describe('Ticket 03 · AC 5 渲染层 useAppRegion() 响应式同步与引用稳定性', () => {
  let pushStateChanged: ((state: AppRegionStateSnapshot) => void) | null = null
  let getStateMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    pushStateChanged = null
    getStateMock = vi.fn().mockResolvedValue({
      ok: true,
      state: {
        activeRegion: 'cn',
        pendingAuthRegion: null,
        confirmed: true,
        source: 'user_preference',
        confirmedBy: 'login',
        accountLinked: true,
        canSwitchInAuth: false,
        mountedDbRegion: 'cn',
        startupPhase: 'running',
        peerDataStatus: 'unknown',
        activationEstablished: true,
        offlineLicenseEvidence: false,
        hasEverLoggedIn: true,
        startupDegraded: false,
        hasAppEnvProbeConflict: false,
        suggestedRegion: null,
        hydrated: true
      } satisfies AppRegionStateSnapshot
    })
    ;(window as any).__APP_REGION__ = 'intl'
    ;(window as any).electronAPI = {
      getAppRegion: () => 'intl',
      region: {
        getState: getStateMock,
        onStateChanged: vi.fn((cb: (state: AppRegionStateSnapshot) => void) => {
          pushStateChanged = cb
          return () => {
            pushStateChanged = null
          }
        })
      }
    }
    _resetAppRegionStoreForTesting()
  })

  afterEach(() => {
    _resetAppRegionStoreForTesting()
    delete (window as any).electronAPI
    delete (window as any).__APP_REGION__
  })

  it('region:stateChanged 推送后实时更新 activeRegion、startupPhase 与 peerDataStatus，相同内容保持稳定引用无多余重渲染', async () => {
    let renderCount = 0
    const { result } = renderHook(() => {
      renderCount += 1
      return useAppRegion()
    })

    // 等待初始 getState() 同步完成
    await waitFor(() => {
      expect(result.current.activeRegion).toBe('cn')
      expect(result.current.startupPhase).toBe('running')
      expect(result.current.peerDataStatus).toBe('unknown')
    })
    expect(getAppRegion()).toBe('cn')

    const snapshotAfterInit = result.current
    const renderCountAfterInit = renderCount

    // 推送完全相同的状态对象（新对象引用，同字段值）→ 快照引用必须保持严格一致且不触发额外重渲染
    act(() => {
      pushStateChanged?.({ ...snapshotAfterInit })
    })
    expect(result.current).toBe(snapshotAfterInit)
    expect(getAppRegionStateSnapshot()).toBe(snapshotAfterInit)
    expect(renderCount).toBe(renderCountAfterInit)

    // 推送状态演进：startupPhase -> ready、peerDataStatus -> present
    act(() => {
      pushStateChanged?.({
        ...snapshotAfterInit,
        startupPhase: 'ready',
        peerDataStatus: 'present'
      })
    })
    expect(result.current).not.toBe(snapshotAfterInit)
    expect(result.current.startupPhase).toBe('ready')
    expect(result.current.peerDataStatus).toBe('present')
    expect(renderCount).toBe(renderCountAfterInit + 1)

    // 推送区域切换事件：activeRegion -> intl 及冲突态字段演进
    act(() => {
      pushStateChanged?.({
        ...result.current,
        activeRegion: 'intl',
        mountedDbRegion: 'intl',
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'cn'
      })
    })
    expect(result.current.activeRegion).toBe('intl')
    expect(result.current.hasAppEnvProbeConflict).toBe(true)
    expect(result.current.suggestedRegion).toBe('cn')
    expect(getAppRegion()).toBe('intl')
  })
})
