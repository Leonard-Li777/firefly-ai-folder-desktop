// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React, { act } from 'react'
import { render, waitFor } from '@testing-library/react'

const {
  mockSyncFromCloud,
  mockGetConsumptionDetails,
  mockGetLicenseStatus,
  mockFetchConsumptionDetails,
  tierState
} = vi.hoisted(() => {
  const mockFetchConsumptionDetails = vi.fn().mockResolvedValue(undefined)
  return {
    mockSyncFromCloud: vi.fn().mockResolvedValue({ tier: 'free' }),
    mockGetConsumptionDetails: vi.fn().mockResolvedValue([]),
    mockGetLicenseStatus: vi.fn().mockResolvedValue({ status: 'LOCAL_GRACE_PENDING' }),
    mockFetchConsumptionDetails,
    tierState: {
      counters: {},
      firecores: 100,
      tier: 'free',
      subscription: undefined as any,
      spendFirecores: vi.fn(),
      refCode: null,
      consumptionDetails: [] as any[],
      fetchConsumptionDetails: mockFetchConsumptionDetails,
      fetchProfile: vi.fn().mockResolvedValue(undefined),
      syncFromCloud: vi.fn().mockResolvedValue({ tier: 'free' }),
      isConsumptionLoading: false
    }
  }
})

vi.mock('../../../stores/tier-store', () => {
  const useTierStore: any = (selector?: any) => (selector ? selector(tierState) : tierState)
  useTierStore.getState = () => tierState
  return { useTierStore }
})

vi.mock('../../../stores/config-store', () => ({
  useConfigStore: (selector: any) => selector({ config: {} })
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (key: string) => key,
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('@app/languages', () => ({
  default: {},
  t: (key: string) => key,
  i18nScope: {}
}))

import { FirecoresRulesDialog } from '../FirecoresRulesDialog'

describe('FirecoresRulesDialog - 收支流水 Tab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tierState.consumptionDetails = []
    tierState.subscription = undefined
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

  it('AC-8: 管理员 Pro→Free（0萤火）绝不误渲染为开通 Pro / PRO VIP，且不裸露英文内部备注', async () => {
    tierState.consumptionDetails = [
      {
        id: 'admin_audit:a1',
        type: 'admin_adjust',
        firecores: 0,
        balance_after: null,
        status: 'completed',
        time: '2026-11-29T10:00:00Z',
        metadata: {
          source: 'admin_adjust',
          operation_kind: 'downgrade_to_free',
          before_tier: 'pro',
          after_tier: 'free',
          admin_reason: 'Basic settings save from admin panel',
          income_operation: { type: 'upgrade', tier: 'free', plan: 'free' }
        }
      }
    ]

    await act(async () => {
      render(<FirecoresRulesDialog open onOpenChange={vi.fn()} defaultTab="consumption" />)
    })

    // Dialog 走 Radix 的 Portal 渲染到 document.body，render() 返回的 container 永远是空节点，
    // 因此断言必须读取 document.body 而不是 container（否则 textContent 恒为 ''、假红）。
    const text = document.body.textContent || ''
    expect(text).toContain('管理员调整套餐为免费版')
    expect(text).toContain('Pro 专业版 → 免费版')
    expect(text).toContain('档位/权益变更')
    expect(text).toContain('后台账号权益调整')
    expect(text).not.toContain('开通 Pro 专业版')
    expect(text).not.toContain('PRO VIP')
    expect(text).not.toContain('会员权益生效')
    expect(text).not.toContain('Basic settings save from admin panel')
  })

  it('AC-3b / AC-8: 自由调整复合场景（同时改等级+正/负萤火 & 终身周期）同屏无损展示且负萤火红显', async () => {
    tierState.consumptionDetails = [
      {
        id: 'tx-neg-compound',
        type: 'admin_adjust',
        firecores: -500,
        balance_after: 200,
        status: 'completed',
        time: '2026-11-29T12:00:00Z',
        metadata: {
          source: 'admin_adjust',
          operation_kind: 'downgrade_to_free',
          before_tier: 'pro',
          after_tier: 'free',
          admin_reason: '退款降级并收回赠送萤火',
          income_operation: { type: 'upgrade', tier: 'free', plan: 'free' }
        }
      },
      {
        id: 'tx-pos-lifetime',
        type: 'admin_adjust',
        firecores: 200,
        balance_after: 700,
        status: 'completed',
        time: '2026-11-29T11:00:00Z',
        metadata: {
          source: 'admin_adjust',
          operation_kind: 'grant_subscription',
          before_tier: 'free',
          after_tier: 'pro',
          income_operation: {
            type: 'upgrade',
            tier: 'pro',
            plan: 'lifetime',
            period_unit: 'lifetime'
          }
        }
      }
    ]

    await act(async () => {
      render(<FirecoresRulesDialog open onOpenChange={vi.fn()} defaultTab="consumption" />)
    })

    // 同上：Portal 内容在 document.body，断言与选择器都以 body 为根
    const text = document.body.textContent || ''
    expect(text).toContain('管理员调整套餐与萤火')
    expect(text).toContain('Pro 专业版 → 免费版')
    expect(text).toContain('-500 萤火')
    expect(text).toContain('200')
    expect(text).toContain('退款降级并收回赠送萤火')
    expect(text).toContain('+200 萤火')
    expect(text).toContain('终身')
    expect(text).not.toContain('月付')

    const negSpan = Array.from(document.body.querySelectorAll('span')).find(el =>
      el.textContent?.includes('-500 萤火')
    )
    expect(negSpan?.className).toContain('text-red-500')
    expect(negSpan?.className).not.toContain('text-green-600')
  })
})
