// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React, { act } from 'react'
import { render, waitFor } from '@testing-library/react'

const {
  mockSyncFromCloud,
  mockGetConsumptionDetails,
  mockGetLicenseStatus,
  mockFetchConsumptionDetails
} = vi.hoisted(() => ({
  mockSyncFromCloud: vi.fn().mockResolvedValue({ tier: 'free' }),
  mockGetConsumptionDetails: vi.fn().mockResolvedValue([]),
  mockGetLicenseStatus: vi.fn().mockResolvedValue({ status: 'LOCAL_GRACE_PENDING' }),
  mockFetchConsumptionDetails: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('../../../stores/tier-store', () => {
  const state = {
    counters: {},
    firecores: 100,
    tier: 'free',
    subscription: undefined,
    spendFirecores: vi.fn(),
    refCode: null,
    consumptionDetails: [],
    fetchConsumptionDetails: mockFetchConsumptionDetails,
    fetchProfile: vi.fn().mockResolvedValue(undefined),
    syncFromCloud: vi.fn().mockResolvedValue({ tier: 'free' }),
    isConsumptionLoading: false
  }
  const useTierStore: any = (selector?: any) => (selector ? selector(state) : state)
  useTierStore.getState = () => state
  return { useTierStore }
})

vi.mock('../../../stores/config-store', () => ({
  useConfigStore: (selector: any) => selector({ config: {} })
}))

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

import { FirecoresRulesDialog } from '../FirecoresRulesDialog'

describe('FirecoresRulesDialog - 收支流水 Tab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as any).electronAPI = {
      getMachineId: vi.fn().mockResolvedValue('test-machine-id'),
      fetchProfile: vi.fn().mockResolvedValue(undefined),
      syncFromCloud: vi.fn().mockResolvedValue({ tier: 'free' }),
      userTier: {
        syncFromCloud: mockSyncFromCloud,
        getConsumptionDetails: mockGetConsumptionDetails,
        onFirecoreTransactionsUpdated: vi.fn(),
        removeFirecoreTransactionsUpdated: vi.fn()
      },
      license: {
        getStatus: mockGetLicenseStatus
      }
    }
  })

  it('打开流水页只同步云端等级，不检查授权也不派发会导致整页刷新的事件', async () => {
    const unauthorizedSpy = vi.fn()
    window.addEventListener('app:unauthorized', unauthorizedSpy)

    await act(async () => {
      render(<FirecoresRulesDialog open onOpenChange={vi.fn()} defaultTab="consumption" />)
    })

    await waitFor(() => {
      expect(mockFetchConsumptionDetails).toHaveBeenCalled()
      expect(mockSyncFromCloud).toHaveBeenCalled()
    })

    // 流水是纯展示页：即便本地授权态非 AUTHORIZED（如合法的 LOCAL_GRACE_PENDING），
    // 也不得派发 app:unauthorized，否则 App 侧会执行 window.location.reload()，
    // 造成「显示流水 → 白屏 → 弹层消失」。授权失效由 App 层权威监听统一处理。
    expect(mockGetLicenseStatus).not.toHaveBeenCalled()
    expect(unauthorizedSpy).not.toHaveBeenCalled()

    window.removeEventListener('app:unauthorized', unauthorizedSpy)
  })
})
