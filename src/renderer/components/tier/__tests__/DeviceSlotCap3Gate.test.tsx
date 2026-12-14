// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { API_ERROR_CODES, UserTier } from '@firefly/shared'

const mockSyncFromCloud = vi.fn().mockResolvedValue(undefined)
const mockFetchProfile = vi.fn().mockResolvedValue(undefined)

function interpolateMockT(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{${key}}`
  )
}

vi.mock('@voerkai18n/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@voerkai18n/react')>()
  return {
    ...actual,
    useVoerkaI18n: () => ({
      t: interpolateMockT,
      activeLanguage: 'zh-CN'
    })
  }
})

const tierState = {
  tier: UserTier.PRO,
  subscription: null,
  firecores: 500,
  computed_limits: { can_offline: false },
  syncFromCloud: mockSyncFromCloud,
  fetchProfile: mockFetchProfile
}

vi.mock('../../../stores/tier-store', () => ({
  useTierStore: Object.assign(
    (selector?: (s: typeof tierState) => unknown) => (selector ? selector(tierState) : tierState),
    { getState: () => tierState }
  )
}))

vi.mock('../../../stores/config-store', () => ({
  useConfigStore: (selector?: (s: { config: Record<string, unknown> | null }) => unknown) => {
    const state = { config: null }
    return selector ? selector(state) : state
  }
}))

vi.mock('../../../lib/app-region', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/app-region')>()
  return {
    ...actual,
    useAppRegion: () => ({ activeRegion: 'cn' }),
    getAppRegion: () => 'cn'
  }
})

const mockToastSuccess = vi.fn()
const mockToastWarning = vi.fn()
const mockToastError = vi.fn()

vi.mock('../../common/Toast', () => ({
  toast: {
    success: (...args: any[]) => mockToastSuccess(...args),
    warning: (...args: any[]) => mockToastWarning(...args),
    error: (...args: any[]) => mockToastError(...args)
  }
}))

import { AccountManagementDialog } from '../AccountManagementDialog'
import { DeviceEvictDialog, type SeatedDevice } from '../DeviceEvictDialog'

const STATIC_SLOT_LIMIT_REACHED_TEXT = '当前账号下的登录设备已达上限，请先移除一台不常用的旧设备'

function makeDevices(count: number): SeatedDevice[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `dev-${idx + 1}`,
    machine_id_tail: `00000${idx + 1}`,
    slot_index: idx + 1,
    device_label: `PC-${idx + 1}`,
    platform: 'windows',
    is_locked: false,
    bound_at: '2026-01-01T00:00:00.000Z',
    last_seen_at: '2026-12-01T00:00:00.000Z',
    is_current_machine: false
  }))
}

describe('DeviceSlotCap3Gate (设备 3 槽自助封顶 UI 门禁与静态错误文案)', () => {
  const mockGetBindStatus = vi.fn()
  const mockListSeatedDevices = vi.fn()
  const mockBuySlotAddon = vi.fn()
  const mockSeatDevice = vi.fn()
  const mockUnbindDevice = vi.fn()
  const mockGetIdentCode = vi.fn()
  const mockGetLicenseStatus = vi.fn()
  const mockConfirm = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetBindStatus.mockResolvedValue({ bound: true })
    mockGetIdentCode.mockResolvedValue('IDENT-TEST-001')
    mockGetLicenseStatus.mockResolvedValue({ type: 'PRO' })
    mockConfirm.mockReturnValue(true)
    vi.spyOn(window, 'confirm').mockImplementation(mockConfirm)
    ;(window as any).electronAPI = {
      license: {
        getIdentCode: mockGetIdentCode,
        getStatus: mockGetLicenseStatus
      },
      deviceBind: {
        getStatus: mockGetBindStatus,
        listSeatedDevices: mockListSeatedDevices,
        buySlotAddon: mockBuySlotAddon,
        seatDevice: mockSeatDevice,
        unbindDevice: mockUnbindDevice
      }
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  describe('AccountManagementDialog', () => {
    it('slotLimit = 2 时展示 300 萤火加购入口，确认文案匹配 3 槽新规，且 SLOT_LIMIT_REACHED 渲染静态文案', async () => {
      mockListSeatedDevices.mockResolvedValue({
        success: true,
        slot_limit: 2,
        unbind_cost: 100,
        slot_addon_cost: 300,
        is_locked: false,
        devices: makeDevices(2)
      })
      mockBuySlotAddon.mockResolvedValue({
        success: false,
        error_code: API_ERROR_CODES.SLOT_LIMIT_REACHED,
        params: { max_slots: 3, current_slots: 3, projected_slots: 3 }
      })

      render(<AccountManagementDialog open={true} onOpenChange={() => {}} />)

      const buyBtn = await screen.findByRole('button', { name: /加购永久席位（300 萤火）/ })
      expect(buyBtn).toBeTruthy()

      fireEvent.click(buyBtn)

      await waitFor(() => {
        expect(mockConfirm).toHaveBeenCalledWith(
          '确定消耗 300 萤火永久增加 1 个设备席位吗？（最多绑定 3 台设备，不可退换或转移）'
        )
        expect(mockBuySlotAddon).toHaveBeenCalledTimes(1)
        expect(mockToastError).toHaveBeenCalledWith(STATIC_SLOT_LIMIT_REACHED_TEXT)
      })
    })

    it('slotLimit = 3 时隐藏自助加购入口且不触发加购 RPC', async () => {
      mockListSeatedDevices.mockResolvedValue({
        success: true,
        slot_limit: 3,
        unbind_cost: 100,
        slot_addon_cost: 300,
        is_locked: false,
        devices: makeDevices(3)
      })

      render(<AccountManagementDialog open={true} onOpenChange={() => {}} />)

      await screen.findByText('最多支持 3 台设备同时登录与席位管理')
      expect(screen.queryByRole('button', { name: /加购永久席位/ })).toBeNull()
      expect(mockBuySlotAddon).not.toHaveBeenCalled()
    })

    it('管理员覆盖 slotLimit = 5 时同样隐藏客户端自助加购入口且不触发加购 RPC', async () => {
      mockListSeatedDevices.mockResolvedValue({
        success: true,
        slot_limit: 5,
        unbind_cost: 100,
        slot_addon_cost: 300,
        is_locked: false,
        devices: makeDevices(5)
      })

      render(<AccountManagementDialog open={true} onOpenChange={() => {}} />)

      await screen.findByText('最多支持 5 台设备同时登录与席位管理')
      expect(screen.queryByRole('button', { name: /加购永久席位/ })).toBeNull()
      expect(mockBuySlotAddon).not.toHaveBeenCalled()
    })
  })

  describe('DeviceEvictDialog', () => {
    it('slotLimit = 2 满槽时展示 300 萤火加购入口与 3 槽说明文案，并正确展示 SLOT_LIMIT_REACHED 静态提示', async () => {
      mockListSeatedDevices.mockResolvedValue({
        success: true,
        slot_limit: 2,
        unbind_cost: 100,
        slot_addon_cost: 300,
        is_locked: false,
        devices: makeDevices(2)
      })
      mockBuySlotAddon.mockResolvedValue({
        success: false,
        error_code: API_ERROR_CODES.SLOT_LIMIT_REACHED,
        params: { max_slots: 3, current_slots: 2, projected_slots: 3 }
      })

      render(<DeviceEvictDialog open={true} onOpenChange={() => {}} sessionToken="sess-cap3" />)

      const buyBtn = await screen.findByTestId('evict-buy-slot-btn')
      expect(buyBtn.textContent).toContain('购买永久席位并继续（300 萤火）')
      expect(
        screen.getByText(
          '永久增加 1 个设备席位（最多绑定 3 台设备，达上限后仅支持消耗 100 萤火解绑旧设备；不可退换或转移，并发释放席位不自动撤销）。'
        )
      ).toBeTruthy()

      fireEvent.click(buyBtn)

      await waitFor(() => {
        expect(mockBuySlotAddon).toHaveBeenCalledTimes(1)
        expect(screen.getByText(STATIC_SLOT_LIMIT_REACHED_TEXT)).toBeTruthy()
      })
    })

    it('slotLimit = 3 满槽时隐藏加购入口，仅保留 100 萤火解绑旧设备主路径', async () => {
      mockListSeatedDevices.mockResolvedValue({
        success: true,
        slot_limit: 3,
        unbind_cost: 100,
        slot_addon_cost: 300,
        is_locked: false,
        devices: makeDevices(3)
      })

      render(<DeviceEvictDialog open={true} onOpenChange={() => {}} sessionToken="sess-cap3" />)

      await screen.findByText('设备绑定席位已满（3 / 3 台）')
      expect(screen.queryByTestId('evict-buy-slot-btn')).toBeNull()
      expect(screen.getByRole('button', { name: '消耗 100 萤火解绑旧设备' })).toBeTruthy()
      expect(mockBuySlotAddon).not.toHaveBeenCalled()
    })

    it('管理员覆盖 slotLimit = 5 满槽时隐藏加购入口，仅保留 100 萤火解绑旧设备主路径', async () => {
      mockListSeatedDevices.mockResolvedValue({
        success: true,
        slot_limit: 5,
        unbind_cost: 100,
        slot_addon_cost: 300,
        is_locked: false,
        devices: makeDevices(5)
      })

      render(<DeviceEvictDialog open={true} onOpenChange={() => {}} sessionToken="sess-cap3" />)

      await screen.findByText('设备绑定席位已满（5 / 5 台）')
      expect(screen.queryByTestId('evict-buy-slot-btn')).toBeNull()
      expect(screen.getByRole('button', { name: '消耗 100 萤火解绑旧设备' })).toBeTruthy()
      expect(mockBuySlotAddon).not.toHaveBeenCalled()
    })
  })
})
