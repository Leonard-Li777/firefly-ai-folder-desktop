/**
 * @vitest-environment jsdom
 */
import React from 'react'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { LogCategory, logger } from '@firefly/shared'

import { _resetAppRegionStoreForTesting, type AppRegionStateSnapshot } from '../app-region'
import {
  computeStartupGateFlags,
  deriveAuthGateProps,
  HYDRATION_TIMEOUT_DEFAULT_MS,
  HYDRATION_TIMEOUT_RUNNING_MS,
  nextHydrationFailedReason,
  probeRegionWithTimeout,
  reduceAuthGateSession,
  resolveGateRoutingDecision,
  resolveHydrationTimeoutMs,
  runSharedRegionProbe,
  shouldAutoRecoverHydrationFailure,
  shouldRequireDeviceLogin,
  shouldTriggerStartupProbe,
  RENDERER_PROBE_TIMEOUT_MS,
  type AuthGateAction,
  type AuthGateSession,
  type HydrationFailedReason
} from '../region-startup-gate'
import {
  buildOfflineBundleDownloadUrl,
  OFFLINE_DOWNLOAD_SUPPORTED_LANGUAGES,
  shouldBlockPurchaseAction,
  guardAndOpenPurchaseAction,
  openMarketingPricingUrl
} from '../marketing-link'
import { CrossRegionNoticeBanner } from '../../components/common/CrossRegionNoticeBanner'
import { DeviceBindModal } from '../../components/tier/DeviceBindModal'
import { LicenseGateway } from '../../components/license/LicenseGateway'
import { ActivationCodeDialog } from '../../components/tier/ActivationCodeDialog'
import { WelcomeStep5InstallReady } from '../../components/welcome/WelcomeStep5InstallReady'
import { DEFAULT_HARDWARE, DEFAULT_WELCOME_SELECTION } from '../../components/welcome/welcome-types'
import { toast } from '../../components/common/Toast'

// 轻量 mock 外部依赖，保留真实组件渲染链路
vi.mock('@voerkai18n/react', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    useVoerkaI18n: () => ({
      activeLanguage: 'zh-CN',
      t: (str: string, vars?: any) => {
        if (!vars) return str
        return Object.entries(vars).reduce(
          (acc, [key, val]) => acc.replace(new RegExp(`\\{${key}\\}`, 'g'), String(val)),
          str
        )
      }
    })
  }
})

vi.mock('@app/languages', () => ({
  t: (k: string, params?: Record<string, any>) => {
    if (!params) return k
    return Object.entries(params).reduce(
      (acc, [key, val]) => acc.replace(new RegExp(`\\{${key}\\}`, 'g'), String(val)),
      k
    )
  },
  default: { activeLanguage: 'zh-CN' },
  i18nScope: { activeLanguage: 'zh-CN' }
}))

vi.mock('@src/languages', () => ({
  t: (k: string) => k,
  default: { activeLanguage: 'zh-CN' },
  i18nScope: { activeLanguage: 'zh-CN' }
}))

vi.mock('canvas-confetti', () => ({
  default: vi.fn()
}))

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,MOCKQR')
  }
}))

vi.mock('../../lib/external-link', () => ({
  openExternalLink: vi.fn().mockResolvedValue(undefined)
}))

import { openExternalLink } from '../../lib/external-link'

function createRegionState(
  overrides: Partial<AppRegionStateSnapshot> = {}
): AppRegionStateSnapshot {
  return {
    activeRegion: 'cn',
    pendingAuthRegion: null,
    confirmed: false,
    source: 'unconfirmed',
    confirmedBy: null,
    accountLinked: false,
    canSwitchInAuth: true,
    mountedDbRegion: null,
    startupPhase: 'idle',
    peerDataStatus: 'unknown',
    activationEstablished: false,
    offlineLicenseEvidence: false,
    hasEverLoggedIn: false,
    startupDegraded: false,
    hasAppEnvProbeConflict: false,
    suggestedRegion: null,
    hydrated: true,
    ...overrides
  }
}

function installRegionBridge(initialState: AppRegionStateSnapshot) {
  let stateListener: ((state: AppRegionStateSnapshot) => void) | null = null
  const regionMock = {
    getState: vi.fn().mockResolvedValue({ ok: true, state: initialState }),
    probe: vi.fn().mockResolvedValue({ ok: true, result: { online: true, suggestedRegion: 'cn' } }),
    setPendingAuthRegion: vi.fn().mockResolvedValue({ ok: true }),
    confirmAndActivate: vi
      .fn()
      .mockResolvedValue({ ok: true, status: 'activated', region: initialState.activeRegion }),
    acknowledgeRestart: vi.fn().mockResolvedValue({ ok: true }),
    retryDeferredStartup: vi.fn().mockResolvedValue({ ok: true, startupPhase: 'ready' }),
    onStateChanged: vi.fn((cb: (state: AppRegionStateSnapshot) => void) => {
      stateListener = cb
      return () => {
        stateListener = null
      }
    })
  }

  const purchaseMock = {
    setPendingIntent: vi.fn().mockResolvedValue({ ok: true }),
    onResume: vi.fn((_cb: (intent: { action: string }) => void) => () => {})
  }

  const deviceBindMock = {
    getStatus: vi.fn().mockResolvedValue({ success: true, bound: false }),
    hasActiveBindSession: vi.fn().mockResolvedValue(false),
    getUnseatedSession: vi.fn().mockResolvedValue({ unseated: false }),
    createCode: vi.fn().mockResolvedValue({
      success: true,
      code: 'MOCK-CODE-1234',
      pollSecret: 'secret-1',
      imageDataUrl: 'data:image/png;base64,CNQR'
    }),
    pollResult: vi.fn().mockResolvedValue({ success: true, status: 'pending' }),
    startIntlOAuth: vi.fn().mockResolvedValue({ success: true, status: 'bound' }),
    cancelIntlOAuth: vi.fn().mockResolvedValue({ success: true }),
    onIntlAuthEvent: vi.fn(() => () => {}),
    resetToQr: vi.fn().mockResolvedValue({ success: true })
  }

  const licenseMock = {
    getIdentCode: vi.fn().mockResolvedValue('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
    activate: vi.fn().mockResolvedValue({ success: true }),
    getStatus: vi.fn().mockResolvedValue({ status: 'AUTHORIZED', source: 'offline_file' }),
    checkOnline: vi.fn().mockResolvedValue({ status: 'UNAUTHORIZED', error: 'offline' })
  }

  ;(window as any).electronAPI = {
    isPackaged: true,
    getAppRegion: () => initialState.activeRegion,
    region: regionMock,
    purchase: purchaseMock,
    deviceBind: deviceBindMock,
    license: licenseMock,
    openExternal: vi.fn().mockResolvedValue({ success: true }),
    tier: {
      fetchProfile: vi.fn().mockResolvedValue({ success: true, tier: 'free' })
    }
  }

  return {
    regionMock,
    purchaseMock,
    deviceBindMock,
    licenseMock,
    emitState: (next: AppRegionStateSnapshot) => {
      act(() => {
        stateListener?.(next)
      })
    }
  }
}

describe('Ticket 04: 双区登录 Tab、离线授权后置锁区闭环与动态官网直链', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetAppRegionStoreForTesting()
    ;(window as any).__APP_REGION__ = 'cn'
    delete (window as any).electronAPI
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    _resetAppRegionStoreForTesting()
  })

  // ============================================================================
  // AC 1: 探针超时、门禁防死锁、双区 Tab、CN→登出→INTL 切换、离线授权弹窗、降级横幅
  // ============================================================================
  describe('AC 1: 启动探针超时、门禁分流与双区 UI 闭环', () => {
    it('probeRegionWithTimeout 在 2000ms 超时后进入离线并永久丢弃迟到探针结果', async () => {
      vi.useFakeTimers()
      let lateResolve: ((val: any) => void) | null = null
      const onSettled = vi.fn()

      const promise = probeRegionWithTimeout(
        () =>
          new Promise(resolve => {
            lateResolve = resolve
          }),
        { timeoutMs: RENDERER_PROBE_TIMEOUT_MS, onSettled }
      )

      vi.advanceTimersByTime(RENDERER_PROBE_TIMEOUT_MS)
      const outcome = await promise
      expect(outcome).toEqual({ online: false, timedOut: true })
      expect(onSettled).toHaveBeenCalledTimes(1)

      // 迟到探针在 3 秒后才返回：必须被彻底丢弃，不能二次触发 onSettled
      ;(lateResolve as ((val: any) => void) | null)?.({
        ok: true,
        result: { online: true, suggestedRegion: 'intl' }
      })
      await Promise.resolve()
      expect(onSettled).toHaveBeenCalledTimes(1)
    })

    it('resolveGateRoutingDecision 防止未确认态探针在途抢跑、防门禁死锁并放行 offline_file', () => {
      // 未确认 + 探针在途（probeOutcome === null）：绝不抢跑闪现 LicenseGateway
      const pendingProbe = resolveGateRoutingDecision({
        hasDeterminedPhase: true,
        regionConfirmed: false,
        probeOutcome: null,
        licenseStatus: 'UNAUTHORIZED'
      })
      expect(pendingProbe).toEqual({
        showLicenseOverlay: false,
        exemptBindAuthorizedGuard: false,
        shouldAutoOpenBindModal: false
      })

      // 未确认 + 在线：抑制 LicenseGateway，豁免 DeviceBindModal 的 AUTHORIZED 守卫
      const onlineUnconfirmed = resolveGateRoutingDecision({
        hasDeterminedPhase: true,
        regionConfirmed: false,
        probeOutcome: { online: true, suggestedRegion: 'cn', timedOut: false },
        licenseStatus: 'UNAUTHORIZED'
      })
      expect(onlineUnconfirmed).toEqual({
        showLicenseOverlay: false,
        exemptBindAuthorizedGuard: true,
        shouldAutoOpenBindModal: true
      })

      // 未确认 + 离线（或超时）：直接打开 LicenseGateway
      const offlineUnconfirmed = resolveGateRoutingDecision({
        hasDeterminedPhase: true,
        regionConfirmed: false,
        probeOutcome: { online: false, timedOut: true },
        licenseStatus: 'UNAUTHORIZED'
      })
      expect(offlineUnconfirmed.showLicenseOverlay).toBe(true)
      expect(offlineUnconfirmed.exemptBindAuthorizedGuard).toBe(false)

      // 离线授权文件激活后：显式放行直入主界面
      const offlineFileAuthorized = resolveGateRoutingDecision({
        hasDeterminedPhase: true,
        regionConfirmed: true,
        probeOutcome: { online: false, timedOut: false },
        licenseStatus: 'AUTHORIZED',
        licenseSource: 'offline_file'
      })
      expect(offlineFileAuthorized).toEqual({
        showLicenseOverlay: false,
        exemptBindAuthorizedGuard: false,
        shouldAutoOpenBindModal: false
      })
    })

    it('shouldTriggerStartupProbe 阻止启动阶段判定前抢跑，并在欢迎向导完成后允许发起新鲜探测', () => {
      // 冷启动阶段判定未完成（即便 startupPhase 因 localStorage 初值为 initializing）：绝不抢跑
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: false,
          regionConfirmed: false,
          startupPhase: 'initializing',
          hasStartedProbe: false
        })
      ).toBe(false)

      // 处于欢迎向导（config 阶段）：不触发探测
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: true,
          regionConfirmed: false,
          startupPhase: 'config',
          hasStartedProbe: false
        })
      ).toBe(false)

      // 欢迎向导完成退出（重置 hasStartedProbe=false，进入 initializing 且 hasDeterminedPhase=true）：触发探测
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: true,
          regionConfirmed: false,
          startupPhase: 'initializing',
          hasStartedProbe: false
        })
      ).toBe(true)

      // 已触发或区域已确认：不再重复探测
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: true,
          regionConfirmed: false,
          startupPhase: 'initializing',
          hasStartedProbe: true
        })
      ).toBe(false)
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: true,
          regionConfirmed: true,
          startupPhase: 'initializing',
          hasStartedProbe: false
        })
      ).toBe(false)
    })

    it('DeviceBindModal 在线双区 Tab（CN 仅微信 / INTL 仅 OAuth+邮箱）、ADR-0062 手动选区不被覆盖，以及双向切换离线授权', async () => {
      const { regionMock } = installRegionBridge(
        createRegionState({ activeRegion: 'cn', canSwitchInAuth: true, confirmed: false })
      )
      const onSwitchToOffline = vi.fn()
      const onOpenChange = vi.fn()

      const { rerender, unmount } = render(
        <DeviceBindModal
          open={true}
          onOpenChange={onOpenChange}
          suggestedRegion="cn"
          onSwitchToOfflineLicense={onSwitchToOffline}
        />
      )

      // CN Tab 下展示双区 Tab、真实微信扫码二维码，不出现 Google/GitHub 按钮
      expect(await screen.findByTestId('region-tabs')).toBeTruthy()
      expect(await screen.findByTestId('bind-qr-image')).toBeTruthy()
      expect(screen.queryByTestId('intl-oauth-google-btn')).toBeNull()

      // 点击国际版 Tab：调用 setPendingAuthRegion('intl')，切换为 Google/GitHub/邮箱，绝不出现微信扫码
      fireEvent.click(screen.getByTestId('region-tab-intl'))
      expect(regionMock.setPendingAuthRegion).toHaveBeenCalledWith('intl')
      expect(await screen.findByTestId('intl-oauth-google-btn')).toBeTruthy()
      expect(screen.getByTestId('intl-oauth-github-btn')).toBeTruthy()
      expect(screen.getByTestId('intl-email-input')).toBeTruthy()

      // ADR-0062：后续探针建议回填为 cn 时，绝不覆盖用户已手动选择的 intl
      rerender(
        <DeviceBindModal
          open={true}
          onOpenChange={onOpenChange}
          suggestedRegion="cn"
          onSwitchToOfflineLicense={onSwitchToOffline}
        />
      )
      expect(screen.getByTestId('intl-oauth-google-btn')).toBeTruthy()

      // 点击底部「使用企业离线授权码激活」触发双向切换
      fireEvent.click(screen.getByTestId('switch-to-offline-license-btn'))
      expect(onSwitchToOffline).toHaveBeenCalledTimes(1)

      // 卸载清理调用 setPendingAuthRegion(null)
      unmount()
      expect(regionMock.setPendingAuthRegion).toHaveBeenCalledWith(null)
    })

    it('已通过中国大陆版登录确认后退出登录，不再显示选区 Tab 且锁定中国大陆版登录入口', async () => {
      const cnLoggedOutState = createRegionState({
        activeRegion: 'cn',
        confirmed: true,
        source: 'user_preference',
        confirmedBy: 'login',
        accountLinked: true,
        canSwitchInAuth: false,
        mountedDbRegion: 'cn'
      })
      const { regionMock } = installRegionBridge(cnLoggedOutState)

      render(<DeviceBindModal open={true} onOpenChange={vi.fn()} suggestedRegion="intl" />)

      await waitFor(() => {
        expect(screen.getByTestId('device-bind-modal')).toBeTruthy()
      })
      expect(screen.queryByTestId('region-tabs')).toBeNull()
      expect(screen.queryByTestId('region-tab-cn')).toBeNull()
      expect(screen.queryByTestId('region-tab-intl')).toBeNull()
      expect(regionMock.setPendingAuthRegion).not.toHaveBeenCalledWith('intl')
    })

    it('未确认态 (unconfirmed) + 探针建议 INTL + 不点 Tab 直接登录 INTL 时自动同步 pendingAuthRegion 并触发 switching 回执', async () => {
      const unconfirmedState = createRegionState({
        activeRegion: 'cn',
        confirmed: false,
        source: 'unconfirmed',
        confirmedBy: null,
        accountLinked: false,
        canSwitchInAuth: true,
        mountedDbRegion: null
      })
      const { regionMock, deviceBindMock } = installRegionBridge(unconfirmedState)
      regionMock.confirmAndActivate.mockResolvedValueOnce({
        ok: true,
        status: 'switching',
        region: 'intl'
      })
      deviceBindMock.startIntlOAuth.mockResolvedValueOnce({
        success: true,
        status: 'bound',
        user: { id: 'intl-direct-1' }
      })

      // 探针建议 'intl'，用户不点击任何 Tab 直接点 Google 登录
      render(<DeviceBindModal open={true} onOpenChange={vi.fn()} suggestedRegion="intl" />)

      await waitFor(() => {
        expect(regionMock.setPendingAuthRegion).toHaveBeenCalledWith('intl')
      })

      fireEvent.click(await screen.findByTestId('intl-oauth-google-btn'))

      await waitFor(() => {
        expect(regionMock.confirmAndActivate).toHaveBeenCalledWith({
          region: 'intl',
          confirmedBy: 'login'
        })
      })
      await waitFor(() => {
        expect(regionMock.acknowledgeRestart).toHaveBeenCalledTimes(1)
      })
      expect(await screen.findByTestId('region-switching-notice')).toBeTruthy()
    })

    it('confirmAndActivate 返回失败信封时不进入成功态、不关闭弹窗并展示报错', async () => {
      const { regionMock, deviceBindMock } = installRegionBridge(
        createRegionState({ activeRegion: 'intl', canSwitchInAuth: true, confirmed: false })
      )
      regionMock.confirmAndActivate.mockResolvedValueOnce({
        ok: false,
        code: 'ERR_AUTH_PERSIST_FAILED'
      })
      deviceBindMock.startIntlOAuth.mockResolvedValueOnce({
        success: true,
        status: 'bound',
        user: { id: 'intl-u2' }
      })
      const onOpenChange = vi.fn()
      const toastErrSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')

      render(<DeviceBindModal open={true} onOpenChange={onOpenChange} />)
      fireEvent.click(await screen.findByTestId('intl-oauth-google-btn'))

      await waitFor(() => {
        expect(toastErrSpy).toHaveBeenCalledWith('服务暂时不可用，请稍后重试')
      })
      expect(screen.queryByTestId('bind-success-badge')).toBeNull()
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      toastErrSpy.mockRestore()
    })

    it('forPurchase 场景允许点击「暂不登录」关闭锁区登录弹窗', async () => {
      installRegionBridge(
        createRegionState({
          activeRegion: 'intl',
          confirmed: true,
          confirmedBy: 'offline_license',
          accountLinked: false,
          canSwitchInAuth: false
        })
      )
      const onOpenChange = vi.fn()

      render(<DeviceBindModal open={true} onOpenChange={onOpenChange} allowClose={true} />)
      await waitFor(() => {
        expect(screen.queryByTestId('region-tabs')).toBeNull()
      })
      fireEvent.click(await screen.findByTestId('cancel-purchase-login-btn'))
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })

    it('app_env.json 锁定模式下隐藏登录弹窗与离线授权弹窗的双区 Tab', async () => {
      installRegionBridge(
        createRegionState({
          activeRegion: 'cn',
          confirmed: true,
          source: 'app_env_file',
          canSwitchInAuth: false
        })
      )

      const { unmount } = render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(screen.queryByTestId('region-tabs')).toBeNull()
      })
      unmount()

      render(<LicenseGateway status="UNAUTHORIZED" onActivated={vi.fn()} />)
      await waitFor(() => {
        expect(screen.queryByTestId('license-region-tabs')).toBeNull()
      })
    })

    it('离线首选 LicenseGateway & ActivationCodeDialog 内嵌双区选区、大白话提示、双向切换与 switching 回执', async () => {
      const { regionMock } = installRegionBridge(
        createRegionState({ activeRegion: 'cn', canSwitchInAuth: true, confirmed: false })
      )
      regionMock.confirmAndActivate.mockResolvedValueOnce({
        ok: true,
        status: 'switching',
        region: 'intl'
      })

      const onSwitchToOnline = vi.fn()
      const { unmount } = render(
        <LicenseGateway
          status="UNAUTHORIZED"
          onActivated={vi.fn()}
          onSwitchToOnlineLogin={onSwitchToOnline}
        />
      )

      // 内嵌 Tab 与固定大白话提示
      expect(await screen.findByTestId('license-region-tabs')).toBeTruthy()
      expect(screen.getByTestId('license-region-hint').textContent).toBe(
        '激活后将使用该版本的账号体系'
      )

      // 切换国际版 Tab
      fireEvent.click(screen.getByTestId('license-region-tab-intl'))
      expect(regionMock.setPendingAuthRegion).toHaveBeenCalledWith('intl')

      // 双向切换回在线登录
      fireEvent.click(screen.getByTestId('switch-to-online-login-btn'))
      expect(onSwitchToOnline).toHaveBeenCalledTimes(1)

      // 进入企业离线授权表单并激活，触发 confirmAndActivate + switching + acknowledgeRestart
      fireEvent.click(screen.getByTestId('license-enter-enterprise-btn'))
      const licenseInput = await screen.findByTestId('offline-license-input')
      fireEvent.change(licenseInput, { target: { value: 'A'.repeat(64) } })
      fireEvent.click(screen.getByTestId('enterprise-license-activate-btn'))

      await waitFor(() => {
        expect(regionMock.confirmAndActivate).toHaveBeenCalledWith({
          region: 'intl',
          confirmedBy: 'offline_license'
        })
      })
      await waitFor(() => {
        expect(regionMock.acknowledgeRestart).toHaveBeenCalledTimes(1)
      })
      expect(await screen.findByTestId('license-switching-notice')).toBeTruthy()

      unmount()
      expect(regionMock.setPendingAuthRegion).toHaveBeenCalledWith(null)

      // ActivationCodeDialog 同样展示内嵌选区与提示
      render(<ActivationCodeDialog open={true} onOpenChange={vi.fn()} />)
      expect(await screen.findByTestId('activation-region-tabs')).toBeTruthy()
      expect(screen.getByTestId('activation-region-hint').textContent).toBe(
        '激活后将使用该版本的账号体系'
      )
    })

    it('CrossRegionNoticeBanner 仅在 peerDataStatus === present 时显示，absent/unknown 静默', async () => {
      const { emitState } = installRegionBridge(
        createRegionState({ activeRegion: 'cn', peerDataStatus: 'unknown' })
      )

      const { container } = render(<CrossRegionNoticeBanner />)
      expect(container.firstChild).toBeNull()

      emitState(createRegionState({ activeRegion: 'cn', peerDataStatus: 'absent' }))
      expect(container.firstChild).toBeNull()

      emitState(createRegionState({ activeRegion: 'cn', peerDataStatus: 'present' }))
      await waitFor(() => {
        expect(container.textContent).toContain('检测到')
      })
    })
  })

  // ============================================================================
  // AC 2: shouldBlockPurchaseAction 白名单穷举 + 离线轻提示 + 离线授权后置锁区登录续跳闭环
  // ============================================================================
  describe('AC 2: 离线授权后置交易拦截白名单与续跳闭环', () => {
    it('shouldBlockPurchaseAction 放行无 action / enterprise，拦截已知购买动作与一切未知 action（含 logger.warn）', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      expect(shouldBlockPurchaseAction(undefined)).toBe(false)
      expect(shouldBlockPurchaseAction('')).toBe(false)
      expect(shouldBlockPurchaseAction('   ')).toBe(false)
      expect(shouldBlockPurchaseAction('enterprise')).toBe(false)
      expect(warnSpy).not.toHaveBeenCalled()

      expect(shouldBlockPurchaseAction('buy_firecores')).toBe(true)
      expect(shouldBlockPurchaseAction('upgrade_pro')).toBe(true)
      expect(shouldBlockPurchaseAction('buy_item')).toBe(true)
      expect(shouldBlockPurchaseAction('checkout')).toBe(true)
      expect(shouldBlockPurchaseAction('purchase')).toBe(true)
      expect(warnSpy).not.toHaveBeenCalled()

      // 未知 action 一律拦截并打 logger.warn
      expect(shouldBlockPurchaseAction('mystery_future_bundle')).toBe(true)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      warnSpy.mockRestore()
    })

    it('离线点击交易入口轻提示「购买道具需要先联网」（不弹登录窗、不消费意图）', async () => {
      const toastInfoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '')
      const setPendingIntent = vi.fn()
      const openLoginModal = vi.fn()

      const result = await guardAndOpenPurchaseAction('buy_firecores', {
        isBound: false,
        probeOnline: async () => false,
        setPendingIntent,
        openLoginModal
      })

      expect(result).toBe('blocked_offline')
      expect(toastInfoSpy).toHaveBeenCalledWith('购买道具需要先联网')
      expect(setPendingIntent).not.toHaveBeenCalled()
      expect(openLoginModal).not.toHaveBeenCalled()
      toastInfoSpy.mockRestore()
    })

    it('离线授权 → 联网购买 → 写入待续跳意图 + 弹锁区无 Tab 登录 → 登录绑定后 purchase:resume 自动续跳', async () => {
      const offlineState = createRegionState({
        activeRegion: 'intl',
        confirmed: true,
        source: 'user_preference',
        confirmedBy: 'offline_license',
        accountLinked: false,
        canSwitchInAuth: false
      })
      const { regionMock, purchaseMock, deviceBindMock, emitState } =
        installRegionBridge(offlineState)

      // 同步初始快照
      emitState(offlineState)

      let resumeHandler: ((intent: { action: string }) => void) | null = null
      purchaseMock.onResume.mockImplementation((cb: (intent: { action: string }) => void) => {
        resumeHandler = cb
        return () => {
          resumeHandler = null
        }
      })

      const loginEvents: Array<CustomEvent> = []
      const onLoginEvent = (e: Event) => loginEvents.push(e as CustomEvent)
      window.addEventListener('firefly:open-region-login', onLoginEvent)

      // 模拟 App 订阅 purchase:resume
      const unsubscribeResume = purchaseMock.onResume((intent: { action: string }) => {
        void openMarketingPricingUrl(intent.action as any, { skipPurchaseGuard: true })
      })

      // 1. 离线授权未绑账号态联网点击购买萤火
      regionMock.probe.mockResolvedValueOnce({
        ok: true,
        result: { online: true, suggestedRegion: 'intl' }
      })
      deviceBindMock.getStatus.mockResolvedValueOnce({ success: true, bound: false })

      await openMarketingPricingUrl('buy_firecores')

      expect(purchaseMock.setPendingIntent).toHaveBeenCalledWith({ action: 'buy_firecores' })
      expect(loginEvents.length).toBe(1)
      expect(loginEvents[0].detail).toEqual({ forPurchase: true })

      // 2. 弹出锁区无 Tab 登录弹窗并完成 INTL 登录
      render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
      expect(screen.queryByTestId('region-tabs')).toBeNull()
      fireEvent.click(await screen.findByTestId('intl-oauth-google-btn'))

      await waitFor(() => {
        expect(regionMock.confirmAndActivate).toHaveBeenCalledWith({
          region: 'intl',
          confirmedBy: 'login'
        })
      })

      // 3. 主进程补写 accountLinked: true 并下发 purchase:resume，自动续跳购买页
      emitState({ ...offlineState, accountLinked: true })
      await act(async () => {
        resumeHandler?.({ action: 'buy_firecores' })
        await Promise.resolve()
      })

      await waitFor(() => {
        expect(openExternalLink).toHaveBeenCalled()
      })
      const openedUrl = String((openExternalLink as any).mock.calls.at(-1)?.[0] || '')
      expect(openedUrl).toContain('www.aifolder.net')
      expect(openedUrl).toContain('action=buy_firecores')

      unsubscribeResume()
      window.removeEventListener('firefly:open-region-login', onLoginEvent)
    })
  })

  // ============================================================================
  // AC 3: WelcomeStep5InstallReady 与动态官网直链随 useAppRegion() 实时刷新
  // ============================================================================
  describe('AC 3: 离线包官网直链映射、回退与响应式域名刷新', () => {
    it('buildOfflineBundleDownloadUrl 严格对齐官网 10 个 SSG 完整区域语言码与回退（zh-CN / en-US）', () => {
      expect(OFFLINE_DOWNLOAD_SUPPORTED_LANGUAGES).toEqual([
        'zh-CN',
        'en-US',
        'ja-JP',
        'ko-KR',
        'fr-FR',
        'de-DE',
        'es-ES',
        'ru-RU',
        'pt-PT',
        'ar-EG'
      ])
      expect(buildOfflineBundleDownloadUrl('cn', 'zh-CN')).toBe(
        'https://aifolder.iocn.cn/zh-CN/download/offline#offline-bundle'
      )
      expect(buildOfflineBundleDownloadUrl('intl', 'ja-JP')).toBe(
        'https://www.aifolder.net/ja-JP/download/offline#offline-bundle'
      )
      expect(buildOfflineBundleDownloadUrl('intl', 'en')).toBe(
        'https://www.aifolder.net/en-US/download/offline#offline-bundle'
      )
      expect(buildOfflineBundleDownloadUrl('intl', 'zh-TW')).toBe(
        'https://www.aifolder.net/zh-CN/download/offline#offline-bundle'
      )
      // 未命中语言映射表时按区域回退官网存在的默认完整区域语言码（zh-CN / en-US）
      expect(buildOfflineBundleDownloadUrl('cn', 'xx-YY')).toBe(
        'https://aifolder.iocn.cn/zh-CN/download/offline#offline-bundle'
      )
      expect(buildOfflineBundleDownloadUrl('intl', 'xx-YY')).toBe(
        'https://www.aifolder.net/en-US/download/offline#offline-bundle'
      )
    })

    it('WelcomeStep5InstallReady 离线包直链随 useAppRegion() 动态切换域名', async () => {
      const { emitState } = installRegionBridge(createRegionState({ activeRegion: 'cn' }))
      ;(window as any).electronAPI.modularResource = {
        list: vi.fn().mockResolvedValue([]),
        onProgress: vi.fn(() => () => undefined),
        onOfflineImportProgress: vi.fn(() => () => undefined)
      }

      render(
        <WelcomeStep5InstallReady
          selection={{ ...DEFAULT_WELCOME_SELECTION, installMethod: 'offline' }}
          hardware={{ ...DEFAULT_HARDWARE }}
          pluginDir="C:\\Firefly"
          onFinish={vi.fn()}
          onBack={vi.fn()}
        />
      )

      const linkBtn = await screen.findByTestId('welcome-offline-bundle-link')
      fireEvent.click(linkBtn)
      expect(openExternalLink).toHaveBeenLastCalledWith(
        'https://aifolder.iocn.cn/zh-CN/download/offline#offline-bundle',
        expect.any(Object)
      )

      // 动态切换为国际版，再次点击立刻刷新为国际版域名
      emitState(createRegionState({ activeRegion: 'intl' }))
      fireEvent.click(linkBtn)
      expect(openExternalLink).toHaveBeenLastCalledWith(
        'https://www.aifolder.net/zh-CN/download/offline#offline-bundle',
        expect.any(Object)
      )
    })
  })

  describe('离线门禁「个人，我已打开网络」防绕过登录回归验证', () => {
    it('shouldRequireDeviceLogin 严格执行 fail-closed：仅已登录绑定的个人用户或企业离线授权放行', () => {
      // 企业离线授权放行
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: false,
          licenseSource: 'offline_file'
        })
      ).toBe(false)

      // 未确认区域：必须登录
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: false,
          licenseSource: 'online',
          bindSnapshot: { status: { success: true, bound: true, requires_device_token: false } }
        })
      ).toBe(true)

      // 已确认区域但未登录（bound=false）：必须登录
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: true,
          licenseSource: 'online',
          bindSnapshot: { status: { success: true, bound: false, requires_device_token: false } }
        })
      ).toBe(true)

      // 云端返回 requires_device_token=true（本地无有效凭据）：必须登录
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: true,
          licenseSource: 'online',
          bindSnapshot: { status: { success: true, bound: true, requires_device_token: true } }
        })
      ).toBe(true)

      // 查询失败或异常（fail-closed）：必须登录
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: true,
          licenseSource: 'online',
          checkFailed: true
        })
      ).toBe(true)

      // 存在未完成绑定/未占席会话：必须登录
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: true,
          licenseSource: 'online',
          bindSnapshot: {
            status: { success: true, bound: true, requires_device_token: false },
            hasActiveBindSession: true
          }
        })
      ).toBe(true)
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: true,
          licenseSource: 'online',
          bindSnapshot: {
            status: { success: true, bound: true, requires_device_token: false },
            unseated: true
          }
        })
      ).toBe(true)

      // 已确认区域且云端明确已绑定并持有有效设备令牌：允许放行进入主界面
      expect(
        shouldRequireDeviceLogin({
          regionConfirmed: true,
          licenseSource: 'online',
          bindSnapshot: {
            status: { success: true, bound: true, requires_device_token: false },
            hasActiveBindSession: false,
            unseated: false
          }
        })
      ).toBe(false)
    })

    it('LicenseGateway 点击「个人，我已打开网络」回传激活来源，转入登录弹窗时不误报「在线验证成功！」', async () => {
      installRegionBridge(createRegionState({ activeRegion: 'cn', confirmed: true }))
      ;(window as any).electronAPI.license.checkOnline = vi
        .fn()
        .mockResolvedValue({ status: 'AUTHORIZED', type: 'ONLINE', source: 'online' })

      const toastSpy = vi.spyOn(toast, 'success')
      const onActivatedRequireLogin = vi.fn().mockResolvedValue('require_login')

      const { unmount } = render(
        <LicenseGateway status="UNAUTHORIZED" onActivated={onActivatedRequireLogin} />
      )

      fireEvent.click(screen.getByText('个人，我已打开网络'))

      await waitFor(() => {
        expect(onActivatedRequireLogin).toHaveBeenCalledWith({
          status: 'AUTHORIZED',
          source: 'online'
        })
      })
      expect(toastSpy).not.toHaveBeenCalledWith('在线验证成功！')
      unmount()

      // 已登录用户放行进入应用时正常提示「在线验证成功！」
      const onActivatedEntered = vi.fn().mockResolvedValue('entered')
      render(<LicenseGateway status="UNAUTHORIZED" onActivated={onActivatedEntered} />)
      fireEvent.click(screen.getByText('个人，我已打开网络'))

      await waitFor(() => {
        expect(onActivatedEntered).toHaveBeenCalledWith({
          status: 'AUTHORIZED',
          source: 'online'
        })
        expect(toastSpy).toHaveBeenCalledWith('在线验证成功！')
      })
      toastSpy.mockRestore()
    })
  })

  describe('8. AuthGateSession 单一受控状态机、四级互斥门禁与零延迟续接 (Spec v1.8 / Ticket 03)', () => {
    it('hydrationFailed=true 时除 HYDRATION_RETRY 外所有动作全短路（含 RETRY_DB_MOUNT 与 OPEN_REGION_LOGIN）', () => {
      const initial: AuthGateSession = {
        mode: 'mandatory',
        phase: 'editing',
        view: 'online',
        reason: 'database_degraded'
      }
      expect(
        reduceAuthGateSession(initial, { type: 'RETRY_DB_MOUNT' }, { hydrationFailed: true })
      ).toBe(initial)
      expect(
        reduceAuthGateSession(
          { mode: 'idle' },
          { type: 'OPEN_REGION_LOGIN', forPurchase: true },
          { hydrationFailed: true }
        )
      ).toEqual({ mode: 'idle' })
      expect(
        reduceAuthGateSession(
          initial,
          { type: 'GATE_RECONCILED', isAuthorizedFormalState: true },
          { hydrationFailed: true }
        )
      ).toBe(initial)
      expect(
        reduceAuthGateSession(initial, { type: 'HYDRATION_RETRY' }, { hydrationFailed: true })
      ).toEqual({ mode: 'idle' })
    })

    it('探索态建目录 optional 会话：互切保留 intent，submitting/succeeded 锁关闭并屏蔽迟到探针，AUTH_FAILED 回置 editing', () => {
      let s: AuthGateSession = { mode: 'idle' }
      s = reduceAuthGateSession(s, {
        type: 'OPEN_OPTIONAL',
        view: 'online',
        intent: { kind: 'create_workspace', dirType: 'SPEEDY' }
      })
      expect(deriveAuthGateProps(s)).toMatchObject({
        showDeviceBindModal: true,
        showLicenseGateway: false,
        allowClose: true,
        showOfflineSwitch: true,
        skipSuccessDelay: true
      })

      // 互切至离线授权并保留 create_workspace 意图
      s = reduceAuthGateSession(s, { type: 'SWITCH_VIEW', view: 'offline' })
      expect(s).toEqual({
        mode: 'optional',
        phase: 'editing',
        view: 'offline',
        intent: { kind: 'create_workspace', dirType: 'SPEEDY' }
      })

      // 进入 submitting 后锁定关闭与切换
      s = reduceAuthGateSession(s, { type: 'SET_PHASE', phase: 'submitting' })
      expect(deriveAuthGateProps(s).allowClose).toBe(false)
      expect(reduceAuthGateSession(s, { type: 'CANCEL' })).toBe(s)
      expect(
        reduceAuthGateSession(s, {
          type: 'SWITCH_VIEW',
          view: 'online',
          onlyIfIntentKind: 'create_workspace'
        })
      ).toBe(s)

      // 失败回置 editing 重新允许关闭与切换
      s = reduceAuthGateSession(s, { type: 'AUTH_FAILED' })
      expect(s.mode === 'optional' && s.phase === 'editing').toBe(true)
      expect(deriveAuthGateProps(s).allowClose).toBe(true)

      // 购买意图强制 view='online' 且隐藏离线切换入口
      const purchase = reduceAuthGateSession(
        { mode: 'idle' },
        { type: 'OPEN_OPTIONAL', view: 'offline', intent: { kind: 'purchase' } }
      )
      expect(purchase).toEqual({
        mode: 'optional',
        phase: 'editing',
        view: 'online',
        intent: { kind: 'purchase' }
      })
      expect(deriveAuthGateProps(purchase).showOfflineSwitch).toBe(false)
    })

    it('强登录防绕过：mandatory 不可关闭、不因 OPEN_REGION_LOGIN 降级、reason 遵循优先级且保留 pendingIntent', () => {
      let s: AuthGateSession = reduceAuthGateSession(
        { mode: 'idle' },
        {
          type: 'OPEN_OPTIONAL',
          view: 'online',
          intent: { kind: 'create_workspace', dirType: 'PRIVATE' }
        }
      )
      // 抢占为 mandatory，保留 pendingIntent
      s = reduceAuthGateSession(s, {
        type: 'PREEMPT_MANDATORY',
        reason: 'device_unbound',
        view: 'online'
      })
      expect(s).toEqual({
        mode: 'mandatory',
        phase: 'editing',
        view: 'online',
        reason: 'device_unbound',
        pendingIntent: { kind: 'create_workspace', dirType: 'PRIVATE' }
      })
      expect(deriveAuthGateProps(s).allowClose).toBe(false)
      expect(reduceAuthGateSession(s, { type: 'CANCEL' })).toBe(s)
      // 收到 OPEN_REGION_LOGIN 不降级为 optional
      expect(reduceAuthGateSession(s, { type: 'OPEN_REGION_LOGIN', forPurchase: true })).toBe(s)
      // 低优先级 reason 不可覆盖高优先级 reason
      const lower = reduceAuthGateSession(s, {
        type: 'PREEMPT_MANDATORY',
        reason: 'has_ever_logged_in'
      })
      expect(lower.mode === 'mandatory' && lower.reason).toBe('device_unbound')
      // GATE_RECONCILED 自愈非降级会话
      expect(
        reduceAuthGateSession(s, { type: 'GATE_RECONCILED', isAuthorizedFormalState: true })
      ).toEqual({ mode: 'idle' })
    })

    it('四级互斥门禁：activationEstablished && !confirmed 不死等；bootRegion 成功但 initializeFullServices 失败仍禁入正式态', () => {
      const unconfirmedActivated = computeStartupGateFlags({
        hasDeterminedPhase: true,
        regionStateHydrated: true,
        workspaceDirsHydrated: true,
        licenseStatusHydrated: true,
        hydrationFailed: false,
        regionConfirmed: false,
        activationEstablished: true,
        offlineLicenseEvidence: false,
        mountedDbRegion: null,
        startupPhase: 'idle',
        startupDegraded: false,
        hasWorkspaceDirectories: false,
        isAuthenticatedBound: false
      })
      expect(unconfirmedActivated.startupGateHydrated).toBe(true)
      expect(unconfirmedActivated.isMandatoryLogin).toBe(true)
      expect(unconfirmedActivated.isGuestPreviewAllowed).toBe(false)

      const degradedAfterDbMount = computeStartupGateFlags({
        hasDeterminedPhase: true,
        regionStateHydrated: true,
        workspaceDirsHydrated: true,
        licenseStatusHydrated: true,
        hydrationFailed: false,
        regionConfirmed: true,
        activationEstablished: true,
        offlineLicenseEvidence: false,
        mountedDbRegion: 'cn',
        startupPhase: 'degraded',
        startupDegraded: true,
        hasWorkspaceDirectories: true,
        isAuthenticatedBound: true,
        licenseStatus: 'AUTHORIZED',
        licenseSource: 'online'
      })
      expect(degradedAfterDbMount.startupGateHydrated).toBe(true)
      expect(degradedAfterDbMount.isAuthorizedFormalState).toBe(false)
      expect(degradedAfterDbMount.isGuestPreviewAllowed).toBe(false)

      // 在线绑定老用户不受残留过期离线文件误锁
      const onlineBoundWithResidualFile = computeStartupGateFlags({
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
        hasWorkspaceDirectories: true,
        isAuthenticatedBound: true,
        licenseStatus: 'EXPIRED',
        licenseSource: 'local_fast'
      })
      expect(onlineBoundWithResidualFile.isAuthorizedFormalState).toBe(true)
      expect(onlineBoundWithResidualFile.isMandatoryLogin).toBe(false)
    })

    it('DeviceBindModal 解耦 showOfflineSwitch 与 allowClose，且 skipSuccessDelay=true 时无 1200ms 延迟、下一微任务即关闭', async () => {
      vi.useFakeTimers()
      try {
        const { regionMock, deviceBindMock } = installRegionBridge(
          createRegionState({ activeRegion: 'intl', confirmed: false, canSwitchInAuth: true })
        )
        regionMock.confirmAndActivate.mockResolvedValueOnce({
          ok: true,
          status: 'activated',
          region: 'intl'
        })
        deviceBindMock.startIntlOAuth.mockResolvedValueOnce({
          success: true,
          status: 'bound',
          user: { id: 'intl-fast-1' }
        })

        const onOpenChange = vi.fn()
        const onLoginSuccess = vi.fn()
        const onSwitchToOfflineLicense = vi.fn()

        render(
          <DeviceBindModal
            open={true}
            onOpenChange={onOpenChange}
            allowClose={true}
            showOfflineSwitch={true}
            skipSuccessDelay={true}
            onLoginSuccess={onLoginSuccess}
            onSwitchToOfflineLicense={onSwitchToOfflineLicense}
          />
        )

        // 等待区域状态快照完成水合后再切换到国际版 Tab，验证 allowClose=true 与 showOfflineSwitch=true 同时展示两个底部按钮
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        fireEvent.click(screen.getByTestId('region-tab-intl'))
        expect(screen.getByTestId('cancel-purchase-login-btn')).toBeTruthy()
        expect(screen.getByTestId('switch-to-offline-license-btn')).toBeTruthy()

        await act(async () => {
          fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
          await Promise.resolve()
          await Promise.resolve()
          await Promise.resolve()
          await Promise.resolve()
        })

        // 零定时器推进下（未 advanceTimersByTime(1200)）已在下一微任务触发关闭与续接
        expect(onLoginSuccess).toHaveBeenCalledTimes(1)
        expect(onOpenChange).toHaveBeenCalledWith(false)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('9. V4.1.3 AC-9: 渲染层冷启动水合超时拆分（10s/60s）与仅限超时态的就绪自愈', () => {
    it('resolveHydrationTimeoutMs：已水合且已确权/激活的 running 态返回 60_000，其余场景严格返回 10_000', () => {
      expect(
        resolveHydrationTimeoutMs({
          regionStateHydrated: true,
          regionConfirmed: true,
          activationEstablished: true,
          startupPhase: 'running'
        })
      ).toBe(HYDRATION_TIMEOUT_RUNNING_MS)
      expect(HYDRATION_TIMEOUT_RUNNING_MS).toBe(60_000)
      expect(HYDRATION_TIMEOUT_DEFAULT_MS).toBe(10_000)

      // IPC 未水合：即便处于 running 态也必须维持 10s fail-closed
      expect(
        resolveHydrationTimeoutMs({
          regionStateHydrated: false,
          regionConfirmed: true,
          activationEstablished: true,
          startupPhase: 'running'
        })
      ).toBe(10_000)

      // 未确权或未激活：维持 10s
      expect(
        resolveHydrationTimeoutMs({
          regionStateHydrated: true,
          regionConfirmed: false,
          activationEstablished: true,
          startupPhase: 'running'
        })
      ).toBe(10_000)
      expect(
        resolveHydrationTimeoutMs({
          regionStateHydrated: true,
          regionConfirmed: true,
          activationEstablished: false,
          startupPhase: 'running'
        })
      ).toBe(10_000)

      // 非 running 态（idle / ready / degraded）：维持 10s
      for (const phase of ['idle', 'ready', 'degraded', '']) {
        expect(
          resolveHydrationTimeoutMs({
            regionStateHydrated: true,
            regionConfirmed: true,
            activationEstablished: true,
            startupPhase: phase
          })
        ).toBe(10_000)
      }
    })

    it('nextHydrationFailedReason & shouldAutoRecoverHydrationFailure：error 单向锁定，仅 timeout 态允许就绪自愈', () => {
      // 纯超时 -> 允许自愈 -> reset 归零
      const afterTimeout = nextHydrationFailedReason('none', 'timeout')
      expect(afterTimeout).toBe('timeout')
      expect(
        shouldAutoRecoverHydrationFailure({
          hydrationFailed: true,
          reason: afterTimeout,
          startupGateHydrated: true
        })
      ).toBe(true)
      expect(
        shouldAutoRecoverHydrationFailure({
          hydrationFailed: true,
          reason: afterTimeout,
          startupGateHydrated: false
        })
      ).toBe(false)
      expect(nextHydrationFailedReason(afterTimeout, 'reset')).toBe('none')

      // 先 error 再 timeout：绝不降级，绝不自愈
      const afterError = nextHydrationFailedReason('none', 'error')
      expect(afterError).toBe('error')
      const afterLateTimeout = nextHydrationFailedReason(afterError, 'timeout')
      expect(afterLateTimeout).toBe('error')
      expect(
        shouldAutoRecoverHydrationFailure({
          hydrationFailed: true,
          reason: afterLateTimeout,
          startupGateHydrated: true
        })
      ).toBe(false)

      // 先 timeout 再 error：单向升级锁定为 error，绝不自愈
      const upgradedToError = nextHydrationFailedReason('timeout', 'error')
      expect(upgradedToError).toBe('error')
      expect(
        shouldAutoRecoverHydrationFailure({
          hydrationFailed: true,
          reason: upgradedToError,
          startupGateHydrated: true
        })
      ).toBe(false)

      // 人工重试 reset 后允许从头记录
      expect(nextHydrationFailedReason('error', 'reset')).toBe('none')
    })

    it('冷启动 10s~60s 等待 running -> ready 期间不误报超时，进入 ready 后立即 teardown 且不再新挂 10s 定时器', () => {
      vi.useFakeTimers()
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      try {
        interface HarnessProps {
          regionState: AppRegionStateSnapshot
          onDispatch?: (action: AuthGateAction) => void
          exposeErrorTrigger?: (trigger: () => void) => void
          exposeResetTrigger?: (trigger: () => void) => void
        }

        const HydrationHarness: React.FC<HarnessProps> = ({
          regionState,
          onDispatch,
          exposeErrorTrigger,
          exposeResetTrigger
        }) => {
          const [hydrationFailed, setHydrationFailed] = React.useState(false)
          const hydrationFailedRef = React.useRef(hydrationFailed)
          hydrationFailedRef.current = hydrationFailed
          const [hydrationFailedReason, setHydrationFailedReason] =
            React.useState<HydrationFailedReason>('none')
          const hydrationFailedReasonRef =
            React.useRef<HydrationFailedReason>(hydrationFailedReason)
          hydrationFailedReasonRef.current = hydrationFailedReason

          const applyHydrationFailure = React.useCallback((event: 'timeout' | 'error') => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, event)
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = true
            setHydrationFailed(true)
          }, [])

          const resetHydrationFailure = React.useCallback(() => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, 'reset')
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = false
            setHydrationFailed(false)
          }, [])
          const [hydrationAttempt] = React.useState(1)
          const hydrationAttemptRef = React.useRef(hydrationAttempt)
          hydrationAttemptRef.current = hydrationAttempt
          const isMountedRef = React.useRef(true)
          const [authSession, setAuthSession] = React.useState<AuthGateSession>({
            mode: 'mandatory',
            phase: 'editing',
            reason: 'has_workspace',
            view: 'online'
          })

          const gateFlags = computeStartupGateFlags({
            hasDeterminedPhase: true,
            regionStateHydrated: regionState.hydrated,
            workspaceDirsHydrated: true,
            licenseStatusHydrated: true,
            hydrationFailed,
            regionConfirmed: regionState.confirmed,
            activationEstablished: regionState.activationEstablished,
            offlineLicenseEvidence: false,
            mountedDbRegion: regionState.mountedDbRegion,
            startupPhase: regionState.startupPhase,
            startupDegraded: regionState.startupDegraded,
            hasWorkspaceDirectories: true,
            isAuthenticatedBound: true,
            licenseStatus: 'AUTHORIZED',
            licenseSource: 'online'
          })
          const startupGateHydratedRef = React.useRef(gateFlags.startupGateHydrated)
          startupGateHydratedRef.current = gateFlags.startupGateHydrated

          const dispatchAuthGate = React.useCallback(
            (action: AuthGateAction) => {
              onDispatch?.(action)
              setAuthSession(prev =>
                reduceAuthGateSession(prev, action, {
                  hydrationFailed: hydrationFailedRef.current
                })
              )
            },
            [onDispatch]
          )

          React.useEffect(() => {
            isMountedRef.current = true
            return () => {
              isMountedRef.current = false
            }
          }, [])

          React.useEffect(() => {
            exposeErrorTrigger?.(() => {
              applyHydrationFailure('error')
            })
          }, [applyHydrationFailure, exposeErrorTrigger])

          React.useEffect(() => {
            exposeResetTrigger?.(() => {
              resetHydrationFailure()
            })
          }, [exposeResetTrigger, resetHydrationFailure])

          React.useEffect(() => {
            if (gateFlags.startupGateHydrated || hydrationFailed) {
              return
            }
            const timeoutMs = resolveHydrationTimeoutMs({
              regionStateHydrated: regionState.hydrated,
              regionConfirmed: regionState.confirmed,
              activationEstablished: regionState.activationEstablished,
              startupPhase: regionState.startupPhase
            })
            const attemptAtStart = hydrationAttempt
            const timer = window.setTimeout(() => {
              if (
                isMountedRef.current &&
                hydrationAttemptRef.current === attemptAtStart &&
                !startupGateHydratedRef.current &&
                !hydrationFailedRef.current
              ) {
                logger.warn(
                  LogCategory.RENDERER,
                  `[App] 冷启动水合超时 (startupPhase=${regionState.startupPhase ?? 'unknown'}, timeoutMs=${timeoutMs})`
                )
                applyHydrationFailure('timeout')
              }
            }, timeoutMs)
            return () => window.clearTimeout(timer)
          }, [
            applyHydrationFailure,
            gateFlags.startupGateHydrated,
            hydrationAttempt,
            hydrationFailed,
            regionState.activationEstablished,
            regionState.confirmed,
            regionState.hydrated,
            regionState.startupPhase
          ])

          React.useEffect(() => {
            if (
              shouldAutoRecoverHydrationFailure({
                hydrationFailed,
                reason: hydrationFailedReason,
                startupGateHydrated: gateFlags.startupGateHydrated
              })
            ) {
              resetHydrationFailure()
              dispatchAuthGate({ type: 'HYDRATION_RETRY' })
            }
          }, [
            dispatchAuthGate,
            gateFlags.startupGateHydrated,
            hydrationFailed,
            hydrationFailedReason,
            resetHydrationFailure
          ])

          return (
            <div>
              <span data-testid="hydration-failed">{String(hydrationFailed)}</span>
              <span data-testid="hydration-failed-reason">{hydrationFailedReason}</span>
              <span data-testid="hydration-hydrated">{String(gateFlags.startupGateHydrated)}</span>
              <span data-testid="auth-mode">{authSession.mode}</span>
              {hydrationFailed && (
                <div data-testid="startup-gate-hydration-failed-panel">
                  <h2 data-testid="hydration-failed-title">
                    {hydrationFailedReason === 'timeout' ? '应用准备耗时较长' : '应用初始化失败'}
                  </h2>
                  <p data-testid="hydration-failed-desc">
                    {hydrationFailedReason === 'timeout'
                      ? '后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。'
                      : '未能读取启动状态，请点击下方按钮重新加载。'}
                  </p>
                </div>
              )}
            </div>
          )
        }

        // 场景 1：26.8s 慢冷启动（running -> ready）在 10s~60s 期间不误报超时，就绪后立即 teardown
        const runningState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'running',
          mountedDbRegion: 'cn',
          accountLinked: true
        })
        const readyState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'ready',
          mountedDbRegion: 'cn',
          accountLinked: true
        })

        const { rerender, unmount } = render(<HydrationHarness regionState={runningState} />)
        act(() => {
          vi.advanceTimersByTime(10_500)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')

        act(() => {
          vi.advanceTimersByTime(16_300) // 累计 26.8s
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')

        // 主进程广播 ready，startupGateHydrated 变为 true 并立即 teardown
        rerender(<HydrationHarness regionState={readyState} />)
        expect(screen.getByTestId('hydration-hydrated').textContent).toBe('true')
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')

        // 继续推进 60s，绝不再新挂 10s 定时器或触发超时
        act(() => {
          vi.advanceTimersByTime(60_000)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        expect(warnSpy).not.toHaveBeenCalled()
        unmount()

        // 场景 2：极端慢启动超过 60s 触发纯超时，随后 ready 到达自动恢复并派发 HYDRATION_RETRY
        const dispatchSpy = vi.fn()
        const view2 = render(
          <HydrationHarness regionState={runningState} onDispatch={dispatchSpy} />
        )
        act(() => {
          vi.advanceTimersByTime(59_999)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')

        act(() => {
          vi.advanceTimersByTime(1)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        expect(screen.getByTestId('hydration-failed-reason').textContent).toBe('timeout')
        expect(screen.getByTestId('hydration-failed-title').textContent).toBe('应用准备耗时较长')
        expect(screen.getByTestId('hydration-failed-desc').textContent).toBe(
          '后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。'
        )
        expect(warnSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('startupPhase=running')
        )
        expect(warnSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('timeoutMs=60000')
        )

        // 随后广播 ready，自动恢复进入主界面
        view2.rerender(<HydrationHarness regionState={readyState} onDispatch={dispatchSpy} />)
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        expect(screen.getByTestId('hydration-failed-reason').textContent).toBe('none')
        expect(screen.getByTestId('auth-mode').textContent).toBe('idle')
        expect(dispatchSpy).toHaveBeenCalledWith({ type: 'HYDRATION_RETRY' })
        view2.unmount()

        // 场景 3：极端慢启动超过 60s 触发纯超时，随后 degraded 到达同样使 startupGateHydrated=true 并自动恢复
        const degradedState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'degraded',
          startupDegraded: true,
          mountedDbRegion: null,
          accountLinked: true
        })
        const dispatchSpyDegraded = vi.fn()
        const view3 = render(
          <HydrationHarness regionState={runningState} onDispatch={dispatchSpyDegraded} />
        )
        act(() => {
          vi.advanceTimersByTime(60_000)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        view3.rerender(
          <HydrationHarness regionState={degradedState} onDispatch={dispatchSpyDegraded} />
        )
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        expect(dispatchSpyDegraded).toHaveBeenCalledWith({ type: 'HYDRATION_RETRY' })
        view3.unmount()

        // 场景 4：先 timeout 再发生真实 error -> error 单向锁定，随后 ready 到达绝不清除错误页
        let triggerError: (() => void) | null = null
        const dispatchSpyLocked = vi.fn()
        const view4 = render(
          <HydrationHarness
            regionState={runningState}
            onDispatch={dispatchSpyLocked}
            exposeErrorTrigger={fn => {
              triggerError = fn
            }}
          />
        )
        act(() => {
          vi.advanceTimersByTime(60_000)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        act(() => {
          triggerError?.()
        })
        view4.rerender(<HydrationHarness regionState={readyState} onDispatch={dispatchSpyLocked} />)
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        expect(dispatchSpyLocked).not.toHaveBeenCalled()
        view4.unmount()

        // 场景 5：先发生真实 error 再推进 60s -> error 单向锁定，随后 ready 到达绝不清除错误页
        let triggerErrorFirst: (() => void) | null = null
        const dispatchSpyErrorFirst = vi.fn()
        const view5 = render(
          <HydrationHarness
            regionState={runningState}
            onDispatch={dispatchSpyErrorFirst}
            exposeErrorTrigger={fn => {
              triggerErrorFirst = fn
            }}
          />
        )
        act(() => {
          triggerErrorFirst?.()
        })
        act(() => {
          vi.advanceTimersByTime(60_000)
        })
        view5.rerender(
          <HydrationHarness regionState={readyState} onDispatch={dispatchSpyErrorFirst} />
        )
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        expect(dispatchSpyErrorFirst).not.toHaveBeenCalled()
        view5.unmount()

        // 场景 6：IPC 未水合时严格维持 10s fail-closed
        const unhydratedState = createRegionState({
          hydrated: false,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'idle'
        })
        const view6 = render(<HydrationHarness regionState={unhydratedState} />)
        act(() => {
          vi.advanceTimersByTime(9_999)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        act(() => {
          vi.advanceTimersByTime(1)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        view6.unmount()

        // 场景 7：前 5s 未水合（10s 档）-> 第 5s 进入 running（60s 档）时清理旧 10s 定时器，11s 不误报
        const view7 = render(<HydrationHarness regionState={unhydratedState} />)
        act(() => {
          vi.advanceTimersByTime(5_000)
        })
        view7.rerender(<HydrationHarness regionState={runningState} />)
        act(() => {
          vi.advanceTimersByTime(6_000) // 累计 11s
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        view7.unmount()

        // 场景 8：error -> 人工重试 reset -> 再次纯超时 -> ready 到达可正常自愈
        let triggerErr8: (() => void) | null = null
        let triggerReset8: (() => void) | null = null
        const dispatchSpy8 = vi.fn()
        const view8 = render(
          <HydrationHarness
            regionState={runningState}
            onDispatch={dispatchSpy8}
            exposeErrorTrigger={fn => {
              triggerErr8 = fn
            }}
            exposeResetTrigger={fn => {
              triggerReset8 = fn
            }}
          />
        )
        act(() => {
          triggerErr8?.()
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        act(() => {
          triggerReset8?.()
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        act(() => {
          vi.advanceTimersByTime(60_000)
        })
        expect(screen.getByTestId('hydration-failed').textContent).toBe('true')
        view8.rerender(<HydrationHarness regionState={readyState} onDispatch={dispatchSpy8} />)
        expect(screen.getByTestId('hydration-failed').textContent).toBe('false')
        expect(dispatchSpy8).toHaveBeenCalledTimes(1)
        expect(dispatchSpy8).toHaveBeenCalledWith({ type: 'HYDRATION_RETRY' })
        view8.unmount()
      } finally {
        warnSpy.mockRestore()
        vi.useRealTimers()
      }
    })
  })

  describe('10. 冷启动壳秒开渲染层闭环：首次 loadDirectories 快败、文案分流与授权强锁零重载 (AC-5 / AC-6 / AC-8(b) / AC-10)', () => {
    it('AC-5：冷启动首次 loadDirectories() 失败立即进入 error 态（无需等 60s）且后续 ready 不静默自愈；运行期 onWorkspaceDirectoriesUpdated 失败不触碰 hydrationFailed', async () => {
      vi.useFakeTimers()
      try {
        interface InitialDirHarnessProps {
          regionState: AppRegionStateSnapshot
          getAllWorkspaceDirectories: () => Promise<unknown[]>
          onDispatch?: (action: AuthGateAction) => void
          exposeUpdatedEvent?: (trigger: () => Promise<void>) => void
        }

        const InitialDirHarness: React.FC<InitialDirHarnessProps> = ({
          regionState,
          getAllWorkspaceDirectories,
          onDispatch,
          exposeUpdatedEvent
        }) => {
          const [workspaceDirsHydrated, setWorkspaceDirsHydrated] = React.useState(false)
          const [hydrationFailed, setHydrationFailed] = React.useState(false)
          const hydrationFailedRef = React.useRef(hydrationFailed)
          hydrationFailedRef.current = hydrationFailed
          const [hydrationFailedReason, setHydrationFailedReason] =
            React.useState<HydrationFailedReason>('none')
          const hydrationFailedReasonRef =
            React.useRef<HydrationFailedReason>(hydrationFailedReason)
          hydrationFailedReasonRef.current = hydrationFailedReason
          const hydrationAttemptRef = React.useRef(1)
          const isMountedRef = React.useRef(true)

          const applyHydrationFailure = React.useCallback((event: 'timeout' | 'error') => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, event)
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = true
            setHydrationFailed(true)
          }, [])

          const resetHydrationFailure = React.useCallback(() => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, 'reset')
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = false
            setHydrationFailed(false)
          }, [])

          const gateFlags = computeStartupGateFlags({
            hasDeterminedPhase: true,
            regionStateHydrated: regionState.hydrated,
            workspaceDirsHydrated,
            licenseStatusHydrated: true,
            hydrationFailed,
            regionConfirmed: regionState.confirmed,
            activationEstablished: regionState.activationEstablished,
            offlineLicenseEvidence: false,
            mountedDbRegion: regionState.mountedDbRegion,
            startupPhase: regionState.startupPhase,
            startupDegraded: regionState.startupDegraded,
            hasWorkspaceDirectories: true,
            isAuthenticatedBound: true,
            licenseStatus: 'AUTHORIZED',
            licenseSource: 'online'
          })
          const startupGateHydratedRef = React.useRef(gateFlags.startupGateHydrated)
          startupGateHydratedRef.current = gateFlags.startupGateHydrated

          React.useEffect(() => {
            isMountedRef.current = true
            return () => {
              isMountedRef.current = false
            }
          }, [])

          const getAllRef = React.useRef(getAllWorkspaceDirectories)
          getAllRef.current = getAllWorkspaceDirectories

          React.useEffect(() => {
            const loadDirectories = async (
              attempt = hydrationAttemptRef.current
            ): Promise<boolean> => {
              try {
                await getAllRef.current()
                if (attempt !== hydrationAttemptRef.current) return false
                if (attempt === hydrationAttemptRef.current && isMountedRef.current) {
                  setWorkspaceDirsHydrated(true)
                }
                return true
              } catch {
                return false
              }
            }

            // 冷启动首次挂载调用处（与 App.tsx:1085 对齐）：失败立即锁定 'error'
            const initialLoadAttempt = hydrationAttemptRef.current
            void loadDirectories(initialLoadAttempt).then(ok => {
              if (
                !ok &&
                initialLoadAttempt === hydrationAttemptRef.current &&
                isMountedRef.current &&
                !startupGateHydratedRef.current
              ) {
                applyHydrationFailure('error')
              }
            })

            // 运行期目录更新事件（与 App.tsx:1089 对齐）：失败绝不触碰 hydrationFailed
            exposeUpdatedEvent?.(async () => {
              await loadDirectories(hydrationAttemptRef.current)
            })
          }, [applyHydrationFailure, exposeUpdatedEvent])

          React.useEffect(() => {
            if (
              shouldAutoRecoverHydrationFailure({
                hydrationFailed,
                reason: hydrationFailedReason,
                startupGateHydrated: gateFlags.startupGateHydrated
              })
            ) {
              resetHydrationFailure()
              onDispatch?.({ type: 'HYDRATION_RETRY' })
            }
          }, [
            gateFlags.startupGateHydrated,
            hydrationFailed,
            hydrationFailedReason,
            onDispatch,
            resetHydrationFailure
          ])

          return (
            <div>
              <span data-testid="ac5-failed">{String(hydrationFailed)}</span>
              <span data-testid="ac5-reason">{hydrationFailedReason}</span>
              {hydrationFailed && (
                <div>
                  <h2 data-testid="ac5-title">
                    {hydrationFailedReason === 'timeout' ? '应用准备耗时较长' : '应用初始化失败'}
                  </h2>
                  <p data-testid="ac5-desc">
                    {hydrationFailedReason === 'timeout'
                      ? '后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。'
                      : '未能读取启动状态，请点击下方按钮重新加载。'}
                  </p>
                </div>
              )}
            </div>
          )
        }

        const runningState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'running',
          mountedDbRegion: 'cn',
          accountLinked: true
        })
        const readyState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'ready',
          mountedDbRegion: 'cn',
          accountLinked: true
        })

        // 1) 冷启动首次 loadDirectories() 抛错（即使主进程处于 running 态）：0ms 立即进入 error 态
        const dispatchSpy = vi.fn()
        const viewFail = render(
          <InitialDirHarness
            regionState={runningState}
            getAllWorkspaceDirectories={vi.fn().mockRejectedValue(new Error('IPC failure'))}
            onDispatch={dispatchSpy}
          />
        )
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(screen.getByTestId('ac5-failed').textContent).toBe('true')
        expect(screen.getByTestId('ac5-reason').textContent).toBe('error')
        expect(screen.getByTestId('ac5-title').textContent).toBe('应用初始化失败')
        expect(screen.getByTestId('ac5-desc').textContent).toBe(
          '未能读取启动状态，请点击下方按钮重新加载。'
        )

        // 随后主进程广播 ready，绝不静默自愈
        viewFail.rerender(
          <InitialDirHarness
            regionState={readyState}
            getAllWorkspaceDirectories={vi.fn().mockResolvedValue([])}
            onDispatch={dispatchSpy}
          />
        )
        expect(screen.getByTestId('ac5-failed').textContent).toBe('true')
        expect(screen.getByTestId('ac5-reason').textContent).toBe('error')
        expect(dispatchSpy).not.toHaveBeenCalled()
        viewFail.unmount()

        // 2) 运行期 onWorkspaceDirectoriesUpdated 触发的 loadDirectories() 失败：绝不触碰 hydrationFailed
        let triggerRuntimeUpdate: (() => Promise<void>) | null = null
        let callIndex = 0
        const mockGetDirs = vi.fn().mockImplementation(() => {
          callIndex += 1
          if (callIndex === 1) return Promise.resolve([{ id: '1', path: 'D:\\docs' }])
          return Promise.reject(new Error('runtime IPC jitter'))
        })
        const viewRuntime = render(
          <InitialDirHarness
            regionState={readyState}
            getAllWorkspaceDirectories={mockGetDirs}
            exposeUpdatedEvent={fn => {
              triggerRuntimeUpdate = fn
            }}
          />
        )
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(screen.getByTestId('ac5-failed').textContent).toBe('false')
        expect(screen.getByTestId('ac5-reason').textContent).toBe('none')

        await act(async () => {
          await triggerRuntimeUpdate?.()
        })
        expect(screen.getByTestId('ac5-failed').textContent).toBe('false')
        expect(screen.getByTestId('ac5-reason').textContent).toBe('none')
        viewRuntime.unmount()
      } finally {
        vi.useRealTimers()
      }
    })

    it('AC-6 & AC-5：先 timeout 后硬错误单向升级切换文案且不自愈；手动 retry 重置后过期 attempt 迟到失败不污染状态', async () => {
      vi.useFakeTimers()
      try {
        let resolveFirstAttempt!: (value: unknown[]) => void
        let rejectFirstAttempt!: (reason?: unknown) => void
        const firstAttemptPromise = new Promise<unknown[]>((resolve, reject) => {
          resolveFirstAttempt = resolve
          rejectFirstAttempt = reject
        })
        void resolveFirstAttempt

        let triggerTimeout!: () => void
        let triggerRetry!: () => void

        const UpgradeAndRetryHarness: React.FC<{
          regionState: AppRegionStateSnapshot
          onDispatch?: (action: AuthGateAction) => void
        }> = ({ regionState, onDispatch }) => {
          const [hydrationFailed, setHydrationFailed] = React.useState(false)
          const hydrationFailedRef = React.useRef(hydrationFailed)
          const [hydrationFailedReason, setHydrationFailedReason] =
            React.useState<HydrationFailedReason>('none')
          const hydrationFailedReasonRef =
            React.useRef<HydrationFailedReason>(hydrationFailedReason)
          const hydrationAttemptRef = React.useRef(1)
          const isMountedRef = React.useRef(true)

          const applyHydrationFailure = React.useCallback((event: 'timeout' | 'error') => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, event)
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = true
            setHydrationFailed(true)
          }, [])

          const resetHydrationFailure = React.useCallback(() => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, 'reset')
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = false
            setHydrationFailed(false)
          }, [])

          const gateFlags = computeStartupGateFlags({
            hasDeterminedPhase: true,
            regionStateHydrated: regionState.hydrated,
            workspaceDirsHydrated: false,
            licenseStatusHydrated: true,
            hydrationFailed,
            regionConfirmed: regionState.confirmed,
            activationEstablished: regionState.activationEstablished,
            offlineLicenseEvidence: false,
            mountedDbRegion: regionState.mountedDbRegion,
            startupPhase: regionState.startupPhase,
            startupDegraded: regionState.startupDegraded,
            hasWorkspaceDirectories: false,
            isAuthenticatedBound: true,
            licenseStatus: 'AUTHORIZED',
            licenseSource: 'online'
          })
          const startupGateHydratedRef = React.useRef(gateFlags.startupGateHydrated)
          startupGateHydratedRef.current = gateFlags.startupGateHydrated

          React.useEffect(() => {
            isMountedRef.current = true
            return () => {
              isMountedRef.current = false
            }
          }, [])

          React.useEffect(() => {
            triggerTimeout = () => applyHydrationFailure('timeout')
            triggerRetry = () => {
              hydrationAttemptRef.current += 1
              resetHydrationFailure()
              onDispatch?.({ type: 'HYDRATION_RETRY' })
            }
            const initialLoadAttempt = hydrationAttemptRef.current
            void firstAttemptPromise
              .then(() => true)
              .catch(() => false)
              .then(ok => {
                if (
                  !ok &&
                  initialLoadAttempt === hydrationAttemptRef.current &&
                  isMountedRef.current &&
                  !startupGateHydratedRef.current
                ) {
                  applyHydrationFailure('error')
                }
              })
          }, [applyHydrationFailure, onDispatch, resetHydrationFailure])

          React.useEffect(() => {
            if (
              shouldAutoRecoverHydrationFailure({
                hydrationFailed,
                reason: hydrationFailedReason,
                startupGateHydrated: gateFlags.startupGateHydrated
              })
            ) {
              resetHydrationFailure()
              onDispatch?.({ type: 'HYDRATION_RETRY' })
            }
          }, [
            gateFlags.startupGateHydrated,
            hydrationFailed,
            hydrationFailedReason,
            onDispatch,
            resetHydrationFailure
          ])

          return (
            <div>
              <span data-testid="u-failed">{String(hydrationFailed)}</span>
              <span data-testid="u-reason">{hydrationFailedReason}</span>
              {hydrationFailed && (
                <div>
                  <h2 data-testid="u-title">
                    {hydrationFailedReason === 'timeout' ? '应用准备耗时较长' : '应用初始化失败'}
                  </h2>
                  <p data-testid="u-desc">
                    {hydrationFailedReason === 'timeout'
                      ? '后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。'
                      : '未能读取启动状态，请点击下方按钮重新加载。'}
                  </p>
                </div>
              )}
            </div>
          )
        }

        const runningState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'running',
          mountedDbRegion: 'cn',
          accountLinked: true
        })
        const readyState = createRegionState({
          hydrated: true,
          confirmed: true,
          activationEstablished: true,
          startupPhase: 'ready',
          mountedDbRegion: 'cn',
          accountLinked: true
        })

        // 1) 先 timeout -> 呈现耗时较长文案，再收到硬错误 -> 单向升级为 error 并切换失败文案，后续 ready 不自愈
        const dispatchSpy = vi.fn()
        const view = render(
          <UpgradeAndRetryHarness regionState={runningState} onDispatch={dispatchSpy} />
        )
        act(() => {
          triggerTimeout()
        })
        expect(screen.getByTestId('u-reason').textContent).toBe('timeout')
        expect(screen.getByTestId('u-title').textContent).toBe('应用准备耗时较长')
        expect(screen.getByTestId('u-desc').textContent).toBe(
          '后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。'
        )

        // 首次 loadDirectories 抛错：timeout -> error 单向升级
        await act(async () => {
          rejectFirstAttempt(new Error('IPC hard error'))
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(screen.getByTestId('u-reason').textContent).toBe('error')
        expect(screen.getByTestId('u-title').textContent).toBe('应用初始化失败')
        expect(screen.getByTestId('u-desc').textContent).toBe(
          '未能读取启动状态，请点击下方按钮重新加载。'
        )
        view.rerender(<UpgradeAndRetryHarness regionState={readyState} onDispatch={dispatchSpy} />)
        expect(screen.getByTestId('u-failed').textContent).toBe('true')
        expect(screen.getByTestId('u-reason').textContent).toBe('error')
        expect(dispatchSpy).not.toHaveBeenCalled()
        view.unmount()

        // 2) 手动 retry 重置后，旧 attempt 的迟到失败回调绝不把状态打回 error
        let rejectStaleAttempt!: (reason?: unknown) => void
        const stalePromise = new Promise<unknown[]>((_resolve, reject) => {
          rejectStaleAttempt = reject
        })
        let triggerRetry2!: () => void
        const StaleAttemptHarness: React.FC = () => {
          const [hydrationFailed, setHydrationFailed] = React.useState(false)
          const hydrationFailedRef = React.useRef(hydrationFailed)
          const [hydrationFailedReason, setHydrationFailedReason] =
            React.useState<HydrationFailedReason>('none')
          const hydrationFailedReasonRef =
            React.useRef<HydrationFailedReason>(hydrationFailedReason)
          const hydrationAttemptRef = React.useRef(1)
          const applyHydrationFailure = React.useCallback((event: 'timeout' | 'error') => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, event)
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = true
            setHydrationFailed(true)
          }, [])
          const resetHydrationFailure = React.useCallback(() => {
            const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, 'reset')
            hydrationFailedReasonRef.current = nextReason
            setHydrationFailedReason(nextReason)
            hydrationFailedRef.current = false
            setHydrationFailed(false)
          }, [])
          React.useEffect(() => {
            triggerRetry2 = () => {
              hydrationAttemptRef.current += 1
              resetHydrationFailure()
            }
            const initialLoadAttempt = hydrationAttemptRef.current
            void stalePromise
              .then(() => true)
              .catch(() => false)
              .then(ok => {
                if (!ok && initialLoadAttempt === hydrationAttemptRef.current) {
                  applyHydrationFailure('error')
                }
              })
          }, [applyHydrationFailure, resetHydrationFailure])
          return (
            <div>
              <span data-testid="s-failed">{String(hydrationFailed)}</span>
              <span data-testid="s-reason">{hydrationFailedReason}</span>
            </div>
          )
        }
        const viewStale = render(<StaleAttemptHarness />)
        act(() => {
          triggerRetry2()
        })
        await act(async () => {
          rejectStaleAttempt(new Error('stale attempt error'))
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(screen.getByTestId('s-failed').textContent).toBe('false')
        expect(screen.getByTestId('s-reason').textContent).toBe('none')
        viewStale.unmount()
      } finally {
        vi.useRealTimers()
      }
    })

    it('AC-8(b) & AC-10：正式主界面态收到 license:unauthorized 直接派发 LICENSE_HARD_BLOCK 且零重载；guest preview 与未水合态不误锁', () => {
      const reloadSpy = vi.fn()
      const originalLocation = window.location
      const originalLocationDesc = Object.getOwnPropertyDescriptor(window, 'location')
      const mockedLocation = Object.create(Object.getPrototypeOf(originalLocation), {
        ...Object.getOwnPropertyDescriptors(originalLocation),
        reload: { configurable: true, writable: true, value: reloadSpy }
      })
      Object.defineProperty(window, 'location', {
        configurable: true,
        writable: true,
        value: mockedLocation
      })
      try {
        let unauthorizedCb: ((result: { status: string; message?: string }) => void) | null = null

        const UnauthorizedHarness: React.FC<{
          regionConfirmed?: boolean
          workspaceDirsHydrated?: boolean
          activationEstablished?: boolean
          isAuthenticatedBound?: boolean
          hasWorkspaceDirectories?: boolean
        }> = ({
          regionConfirmed = true,
          workspaceDirsHydrated = true,
          activationEstablished = true,
          isAuthenticatedBound = true,
          hasWorkspaceDirectories = true
        }) => {
          const [licenseInfo, setLicenseInfo] = React.useState<{ status: string } | null>({
            status: 'LOCAL_GRACE_PENDING'
          })
          const [authSession, setAuthSession] = React.useState<AuthGateSession>({ mode: 'idle' })

          const gateFlags = computeStartupGateFlags({
            hasDeterminedPhase: true,
            regionStateHydrated: true,
            workspaceDirsHydrated,
            licenseStatusHydrated: true,
            hydrationFailed: false,
            regionConfirmed,
            activationEstablished,
            offlineLicenseEvidence: false,
            mountedDbRegion: 'cn',
            startupPhase: 'ready',
            startupDegraded: false,
            hasWorkspaceDirectories,
            isAuthenticatedBound,
            licenseStatus: licenseInfo?.status,
            licenseSource: 'online'
          })

          const dispatchAuthGate = React.useCallback((action: AuthGateAction) => {
            setAuthSession(prev => reduceAuthGateSession(prev, action, { hydrationFailed: false }))
          }, [])

          React.useEffect(() => {
            unauthorizedCb = result => {
              if (result?.status === 'LOCAL_GRACE_PENDING') return
              if (gateFlags.isGuestPreviewAllowed || !gateFlags.startupGateHydrated) {
                setLicenseInfo(result)
                return
              }
              // 与 App.tsx:1637-1643 对齐：统一强锁零重载
              setLicenseInfo(result)
              dispatchAuthGate({ type: 'LICENSE_HARD_BLOCK', view: 'offline' })
            }
            return () => {
              unauthorizedCb = null
            }
          }, [dispatchAuthGate, gateFlags.isGuestPreviewAllowed, gateFlags.startupGateHydrated])

          const derived = deriveAuthGateProps(authSession)
          return (
            <div>
              <span data-testid="ac8-formal">{String(gateFlags.isAuthorizedFormalState)}</span>
              <span data-testid="ac8-guest">{String(gateFlags.isGuestPreviewAllowed)}</span>
              <span data-testid="ac8-hydrated">{String(gateFlags.startupGateHydrated)}</span>
              <span data-testid="ac8-mode">{authSession.mode}</span>
              <span data-testid="ac8-reason">
                {authSession.mode === 'mandatory' ? authSession.reason : 'none'}
              </span>
              <span data-testid="ac8-gateway">{String(derived.showLicenseGateway)}</span>
              <span data-testid="ac8-license">{licenseInfo?.status ?? 'none'}</span>
            </div>
          )
        }

        // 1) 正式主界面态：直接派发 LICENSE_HARD_BLOCK 且零重载
        const view = render(<UnauthorizedHarness />)
        expect(screen.getByTestId('ac8-formal').textContent).toBe('true')
        expect(screen.getByTestId('ac8-mode').textContent).toBe('idle')
        expect(screen.getByTestId('ac8-gateway').textContent).toBe('false')

        act(() => {
          unauthorizedCb?.({ status: 'UNAUTHORIZED', message: 'offline probe failed' })
        })
        expect(screen.getByTestId('ac8-license').textContent).toBe('UNAUTHORIZED')
        expect(screen.getByTestId('ac8-mode').textContent).toBe('mandatory')
        expect(screen.getByTestId('ac8-reason').textContent).toBe('license_hard_block')
        expect(screen.getByTestId('ac8-gateway').textContent).toBe('true')
        expect(reloadSpy).toHaveBeenCalledTimes(0)
        view.unmount()

        // 2) 未水合态（workspaceDirsHydrated=false）：仅更新 licenseInfo，不得派发 LICENSE_HARD_BLOCK
        const viewUnhydrated = render(<UnauthorizedHarness workspaceDirsHydrated={false} />)
        expect(screen.getByTestId('ac8-hydrated').textContent).toBe('false')
        act(() => {
          unauthorizedCb?.({ status: 'UNAUTHORIZED', message: 'early broadcast' })
        })
        expect(screen.getByTestId('ac8-license').textContent).toBe('UNAUTHORIZED')
        expect(screen.getByTestId('ac8-mode').textContent).toBe('idle')
        expect(screen.getByTestId('ac8-gateway').textContent).toBe('false')
        expect(reloadSpy).toHaveBeenCalledTimes(0)
        viewUnhydrated.unmount()

        // 3) 访客预览态（未激活未绑定且无工作目录）：不得派发 LICENSE_HARD_BLOCK
        const viewGuest = render(
          <UnauthorizedHarness
            regionConfirmed={false}
            activationEstablished={false}
            isAuthenticatedBound={false}
            hasWorkspaceDirectories={false}
          />
        )
        expect(screen.getByTestId('ac8-guest').textContent).toBe('true')
        act(() => {
          unauthorizedCb?.({ status: 'UNAUTHORIZED', message: 'guest broadcast' })
        })
        expect(screen.getByTestId('ac8-license').textContent).toBe('UNAUTHORIZED')
        expect(screen.getByTestId('ac8-mode').textContent).toBe('idle')
        expect(screen.getByTestId('ac8-gateway').textContent).toBe('false')
        expect(reloadSpy).toHaveBeenCalledTimes(0)
        viewGuest.unmount()
      } finally {
        if (originalLocationDesc) {
          Object.defineProperty(window, 'location', originalLocationDesc)
        } else {
          Object.defineProperty(window, 'location', {
            configurable: true,
            value: originalLocation
          })
        }
      }
    })

    it('源码接线契约校验：App.tsx 统一经薄封装管理 hydrationFailedReason、按分支内联静态 t() 且 onUnauthorized 零 reload', () => {
      const appSource = fs.readFileSync(path.resolve(__dirname, '../../App.tsx'), 'utf-8')
      const appSourceNoComments = appSource
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '')

      // 1. 必须存在响应式 state 与两个薄封装，且 render 体不覆盖 ref
      expect(appSourceNoComments).toContain(
        'const [hydrationFailedReason, setHydrationFailedReason] ='
      )
      expect(appSourceNoComments).toContain('const applyHydrationFailure = useCallback(')
      expect(appSourceNoComments).toContain('const resetHydrationFailure = useCallback(')
      expect(appSourceNoComments).not.toContain(
        'hydrationFailedReasonRef.current = hydrationFailedReason'
      )

      // 2. 去注释后全文件 nextHydrationFailedReason 仅由两个薄封装调用（调用点恰好 2 处）
      const nextReasonCalls = appSourceNoComments.match(/nextHydrationFailedReason\s*\(/g) ?? []
      expect(nextReasonCalls.length).toBe(2)

      // 3. 失败兜底面板按条件分支内联静态 t('...') 字面量
      expect(appSource).toContain("t('应用准备耗时较长')")
      expect(appSource).toContain(
        "'后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。'"
      )
      expect(appSource).toContain("t('应用初始化失败')")
      expect(appSource).toContain("t('未能读取启动状态，请点击下方按钮重新加载。')")

      // 4. license:unauthorized 监听器内保留防误锁守卫、严禁调用 window.location.reload()，统一派发 LICENSE_HARD_BLOCK
      const onUnauthorizedMatch = appSource.match(
        /window\.electronAPI\.license\.onUnauthorized\([\s\S]*?\n\s*\}\)/
      )
      expect(onUnauthorizedMatch).not.toBeNull()
      expect(onUnauthorizedMatch![0]).toContain('isGuestPreviewAllowedRef.current')
      expect(onUnauthorizedMatch![0]).toContain('startupGateHydratedRef.current')
      expect(onUnauthorizedMatch![0]).not.toContain('window.location.reload')
      expect(onUnauthorizedMatch![0]).toContain(
        "dispatchAuthGate({ type: 'LICENSE_HARD_BLOCK', view: 'offline' })"
      )
    })

    it('Ticket 04 (v1.7): shouldTriggerStartupProbe 支持未激活 app_env_file 放开探针，且三处弹窗在冲突态统一渲染零术语 RegionConflictNotice', async () => {
      // 1. shouldTriggerStartupProbe: regionConfirmed=true 默认阻断，allowAppEnvConflictProbe=true 时放行
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: true,
          regionConfirmed: true,
          startupPhase: 'ready',
          hasStartedProbe: false
        })
      ).toBe(false)
      expect(
        shouldTriggerStartupProbe({
          hasDeterminedPhase: true,
          regionConfirmed: true,
          allowAppEnvConflictProbe: true,
          startupPhase: 'ready',
          hasStartedProbe: false
        })
      ).toBe(true)

      const conflictState = createRegionState({
        activeRegion: 'cn',
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: false,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'intl'
      })

      const assertNoJargon = (el: HTMLElement) => {
        const text = el.textContent || ''
        expect(text.length).toBeGreaterThan(0)
        expect(text).not.toMatch(/app_env\.json|RegionProbe|overrideAppEnv/i)
      }

      // 2. DeviceBindModal 冲突态：默认落在建议区域（intl）时不重复提示；切到非建议 Tab（cn）后展示零术语提示
      installRegionBridge(conflictState)
      const view1 = render(<DeviceBindModal open={true} onOpenChange={vi.fn()} allowClose={true} />)
      await waitFor(() => {
        expect(screen.getByTestId('region-tab-cn')).toBeTruthy()
      })
      expect(screen.queryByTestId('region-conflict-notice')).toBeNull()
      fireEvent.click(screen.getByTestId('region-tab-cn'))
      await waitFor(() => {
        expect(screen.getByTestId('region-conflict-notice')).toBeTruthy()
      })
      assertNoJargon(screen.getByTestId('region-conflict-notice'))
      fireEvent.click(screen.getByTestId('region-tab-intl'))
      await waitFor(() => {
        expect(screen.queryByTestId('region-conflict-notice')).toBeNull()
      })
      view1.unmount()

      // 3. LicenseGateway 冲突态：仅在非建议 Tab 下渲染 data-testid="region-conflict-notice"
      _resetAppRegionStoreForTesting()
      installRegionBridge(conflictState)
      const view2 = render(<LicenseGateway status="UNAUTHORIZED" onActivated={vi.fn()} />)
      await waitFor(() => {
        expect(screen.getByTestId('license-region-tab-cn')).toBeTruthy()
      })
      expect(screen.queryByTestId('region-conflict-notice')).toBeNull()
      fireEvent.click(screen.getByTestId('license-region-tab-cn'))
      await waitFor(() => {
        expect(screen.getByTestId('region-conflict-notice')).toBeTruthy()
      })
      assertNoJargon(screen.getByTestId('region-conflict-notice'))
      view2.unmount()

      // 4. ActivationCodeDialog 冲突态：仅在非建议 Tab 下渲染 data-testid="region-conflict-notice"
      _resetAppRegionStoreForTesting()
      installRegionBridge(conflictState)
      const view3 = render(<ActivationCodeDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(screen.getByTestId('activation-region-tab-cn')).toBeTruthy()
      })
      expect(screen.queryByTestId('region-conflict-notice')).toBeNull()
      fireEvent.click(screen.getByTestId('activation-region-tab-cn'))
      await waitFor(() => {
        expect(screen.getByTestId('region-conflict-notice')).toBeTruthy()
      })
      assertNoJargon(screen.getByTestId('region-conflict-notice'))
      view3.unmount()
    })

    it('Ticket 06 (v1.9.1): 同帧 openOptionalAuth 与 DeviceBindModal 均传 { force: true } 共享单次 force 探针并动态露出冲突 Tab', async () => {
      const initialNoConflict = createRegionState({
        activeRegion: 'intl',
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: false,
        canSwitchInAuth: false,
        hasAppEnvProbeConflict: false,
        suggestedRegion: 'intl'
      })
      const { regionMock, emitState } = installRegionBridge(initialNoConflict)

      let resolveForceProbe!: (val: {
        ok: true
        result: { online: boolean; suggestedRegion: 'cn' | 'intl' }
      }) => void
      regionMock.probe.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveForceProbe = resolve
          })
      )

      // 模拟 openOptionalAuth 同帧发起 { force: true } 补探
      const sharedFromOpenOptional = runSharedRegionProbe(() => regionMock.probe({ force: true }), {
        timeoutMs: RENDERER_PROBE_TIMEOUT_MS,
        force: true
      })

      const view = render(<DeviceBindModal open={true} onOpenChange={vi.fn()} allowClose={true} />)
      await waitFor(() => {
        expect(screen.getByTestId('device-bind-modal')).toBeTruthy()
      })
      // 同帧双入口共享同一个 force Promise，主进程 probe({ force: true }) 仅触发 1 次
      expect(regionMock.probe).toHaveBeenCalledTimes(1)
      expect(regionMock.probe).toHaveBeenCalledWith({ force: true })

      // 补探返回并触发主进程 region:stateChanged 广播冲突
      resolveForceProbe({ ok: true, result: { online: true, suggestedRegion: 'cn' } })
      await sharedFromOpenOptional
      emitState({
        ...initialNoConflict,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'cn'
      })

      expect(await screen.findByTestId('region-tabs')).toBeTruthy()
      expect(await screen.findByTestId('region-conflict-notice')).toBeTruthy()
      view.unmount()
    })
  })
})
