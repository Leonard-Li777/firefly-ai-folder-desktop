// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React, { act } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { UserTier } from '@firefly/shared'

const {
  mockLogout,
  mockFetchProfile,
  mockOpenRulesDialog,
  mockOpenSettings,
  mockOpenExternalLink,
  regionState
} = vi.hoisted(() => ({
  mockLogout: vi.fn().mockResolvedValue(undefined),
  mockFetchProfile: vi.fn().mockResolvedValue(undefined),
  mockOpenRulesDialog: vi.fn(),
  mockOpenSettings: vi.fn(),
  mockOpenExternalLink: vi.fn().mockResolvedValue(undefined),
  regionState: { activeRegion: 'cn' as 'cn' | 'intl' }
}))

vi.mock('../../../lib/external-link', () => ({
  openExternalLink: mockOpenExternalLink
}))

vi.mock('../../../lib/app-region', () => {
  const buildSnapshot = () => ({
    activeRegion: regionState.activeRegion,
    pendingAuthRegion: null,
    confirmed: true,
    source: 'app_env_file',
    confirmedBy: 'login',
    accountLinked: true,
    canSwitchInAuth: false,
    mountedDbRegion: regionState.activeRegion,
    startupPhase: 'ready',
    peerDataStatus: 'absent',
    activationEstablished: true,
    offlineLicenseEvidence: false,
    hasEverLoggedIn: true,
    startupDegraded: false,
    hydrated: true
  })
  return {
    useAppRegion: buildSnapshot,
    getAppRegion: () => regionState.activeRegion,
    getAppRegionStateSnapshot: buildSnapshot
  }
})

vi.mock('../../../stores/tier-store', () => {
  const tierState = {
    tier: UserTier.PRO,
    firecores: 1000,
    subscription: {
      expires_at: '2028-12-31T23:59:59Z',
      plan: 'pro'
    },
    fetchProfile: mockFetchProfile,
    openRulesDialog: mockOpenRulesDialog,
    logout: mockLogout
  }
  const useTierStore: any = (selector?: any) => (selector ? selector(tierState) : tierState)
  useTierStore.getState = () => tierState
  return { useTierStore }
})

vi.mock('../../../stores/settings-store', () => {
  const settingsState = { openSettings: mockOpenSettings }
  const useSettingsStore: any = (selector?: any) =>
    selector ? selector(settingsState) : settingsState
  useSettingsStore.getState = () => settingsState
  return { useSettingsStore }
})

vi.mock('../../../stores/config-store', () => ({
  useConfigStore: (selector: any) => selector({ config: {} })
}))

vi.mock('../../../stores/analysis-queue-store', () => ({
  useAnalysisQueueStore: {
    getState: () => ({
      toggleQueue: vi.fn()
    })
  }
}))

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/' })
}))

vi.mock('@app/languages', () => ({
  t: (key: string) => key,
  i18nScope: { activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (key: string) => key,
    activeLanguage: 'zh-CN'
  })
}))

import { UserAvatarMenu } from '../UserAvatarMenu'
import {
  setAuthGateRuntime,
  resetAuthGateRuntime,
  computeStartupGateFlags
} from '../../../lib/region-startup-gate'

describe('UserAvatarMenu - 退出登录功能', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAuthGateRuntime()
    regionState.activeRegion = 'cn'
  })

  it('点击头像展开菜单后，能在右上角看到退出登录按钮', () => {
    render(<UserAvatarMenu />)

    // 点击头像按钮展开菜单
    const avatarTrigger = screen.getByRole('button')
    fireEvent.click(avatarTrigger)

    // 右上角应展示退出登录按钮
    const logoutBtn = screen.getByTestId('user-avatar-logout-btn')
    expect(logoutBtn).toBeDefined()
    expect(logoutBtn.textContent).toContain('退出登录')
  })

  it('点击退出登录直接执行登出逻辑，无需二次确认阻断', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')

    render(<UserAvatarMenu />)

    // 展开菜单
    const avatarTrigger = screen.getByRole('button')
    fireEvent.click(avatarTrigger)

    const logoutBtn = screen.getByTestId('user-avatar-logout-btn')
    await act(async () => {
      fireEvent.click(logoutBtn)
    })

    // 无二次弹窗，直接触发 logout
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(mockLogout).toHaveBeenCalledTimes(1)
  })

  it('国际版下隐藏微信群与知乎圈子，仅显示 Telegram: @Firefly_AI_Folder', () => {
    regionState.activeRegion = 'intl'
    render(<UserAvatarMenu />)

    fireEvent.click(screen.getByRole('button'))

    expect(screen.getByText('Telegram: @Firefly_AI_Folder')).toBeDefined()
    expect(screen.queryByText('扫码加微信群')).toBeNull()
    expect(screen.queryByText('知乎萤核圈子')).toBeNull()
    expect(screen.queryByTestId('user-avatar-telegram-cn-btn')).toBeNull()
  })

  it('国内版下展示知乎萤核圈子、扫码加微信群与次级 Telegram 中文频道外链入口', () => {
    regionState.activeRegion = 'cn'
    render(<UserAvatarMenu />)

    fireEvent.click(screen.getByRole('button'))

    expect(screen.getByText('扫码加微信群')).toBeDefined()
    expect(screen.getByText('知乎萤核圈子')).toBeDefined()
    expect(screen.queryByText('Telegram: @Firefly_AI_Folder')).toBeNull()

    const tgCnBtn = screen.getByTestId('user-avatar-telegram-cn-btn')
    expect(tgCnBtn).toBeDefined()
    fireEvent.click(tgCnBtn)
    expect(mockOpenExternalLink).toHaveBeenCalledWith('https://t.me/Firefly_AI_Folder_CN')
    // 国内版直接打开中文频道外链，不挂载/不弹出 TelegramQRDialog
    expect(screen.queryByText('@Firefly_AI_Folder_INTL')).toBeNull()
    expect(
      screen.queryByText('扫码联系官方主账号，或前往国际频道底部「Discuss」进入交流群 Firefly_AI_Folder Chat')
    ).toBeNull()
  })

  it('探索态（isGuestPreviewAllowed=true）隐藏退出登录、跳过 fetchProfile，点击立即登录/升级帐户分别触发 optional(login)/optional(purchase)', () => {
    const openOptionalAuth = vi.fn()
    setAuthGateRuntime({
      isGuestPreviewAllowed: true,
      startupGateHydrated: true,
      openOptionalAuth
    })

    render(<UserAvatarMenu />)
    expect(mockFetchProfile).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button'))
    expect(mockFetchProfile).not.toHaveBeenCalled()
    expect(screen.queryByTestId('user-avatar-logout-btn')).toBeNull()
    expect(screen.getByTestId('user-avatar-guest-badge')).toBeDefined()

    fireEvent.click(screen.getByTestId('user-avatar-login-btn'))
    expect(openOptionalAuth).toHaveBeenCalledWith({ kind: 'login' })

    // 重新展开点击「升级帐户」
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByRole('button', { name: /升级帐户/ }))
    expect(openOptionalAuth).toHaveBeenCalledWith({ kind: 'purchase' }, 'online')
  })

  it('过期离线授权（accountLinked=false, status=EXPIRED, source=local_fast, offlineLicenseEvidence=true）不误判为探索态', () => {
    const flags = computeStartupGateFlags({
      hasDeterminedPhase: true,
      regionStateHydrated: true,
      workspaceDirsHydrated: true,
      licenseStatusHydrated: true,
      hydrationFailed: false,
      regionConfirmed: true,
      activationEstablished: true,
      offlineLicenseEvidence: true,
      mountedDbRegion: 'cn',
      startupPhase: 'ready',
      startupDegraded: false,
      hasWorkspaceDirectories: false,
      isAuthenticatedBound: false,
      licenseStatus: 'EXPIRED',
      licenseSource: 'local_fast'
    })
    expect(flags.isGuestPreviewAllowed).toBe(false)
    expect(flags.isMandatoryLogin).toBe(true)

    setAuthGateRuntime({
      isGuestPreviewAllowed: flags.isGuestPreviewAllowed,
      startupGateHydrated: flags.startupGateHydrated
    })
    render(<UserAvatarMenu />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.queryByTestId('user-avatar-guest-badge')).toBeNull()
    expect(screen.getByTestId('user-avatar-logout-btn')).toBeDefined()
  })
})
