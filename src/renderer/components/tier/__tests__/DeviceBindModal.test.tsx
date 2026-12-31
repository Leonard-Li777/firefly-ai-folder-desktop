// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const mockSyncFromCloud = vi.fn().mockResolvedValue(undefined)
const mockSetTierState = vi.fn()
let mockAppConfig: Record<string, unknown> | null = null
let mockLang: 'zh-CN' | 'en-US' = 'zh-CN'

function interpolateMockT(template: string, params?: Record<string, string | number>): string {
  const base = mockLang === 'en-US' ? `[EN] ${template}` : template
  if (!params) return base
  return base.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{${key}}`
  )
}

vi.mock('@voerkai18n/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@voerkai18n/react')>()
  return {
    ...actual,
    useVoerkaI18n: () => ({
      t: interpolateMockT,
      activeLanguage: mockLang
    })
  }
})

vi.mock('../../../stores/tier-store', () => ({
  useTierStore: Object.assign(
    (selector?: (s: { syncFromCloud: typeof mockSyncFromCloud }) => unknown) => {
      const state = { syncFromCloud: mockSyncFromCloud }
      return selector ? selector(state) : state
    },
    { setState: (...args: any[]) => mockSetTierState(...args) }
  )
}))

vi.mock('../../../stores/config-store', () => ({
  useConfigStore: (selector?: (s: { config: Record<string, unknown> | null }) => unknown) => {
    const state = { config: mockAppConfig }
    return selector ? selector(state) : state
  }
}))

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

vi.mock('../DeviceEvictDialog', () => ({
  DeviceEvictDialog: ({
    open,
    sessionToken,
    onOpenChange,
    onSwitchAccount
  }: {
    open: boolean
    sessionToken?: string
    onOpenChange?: (open: boolean) => void
    onSwitchAccount?: () => void
  }) =>
    open ? (
      <div data-testid="device-evict-dialog-stub" data-session-token={sessionToken || ''}>
        <button
          type="button"
          data-testid="stub-evict-switch-account"
          onClick={async () => {
            await (window as any).electronAPI?.deviceBind?.clearDeviceToken?.()
            onSwitchAccount?.()
            onOpenChange?.(false)
          }}
        >
          改用其他账号登录
        </button>
        <button type="button" data-testid="stub-evict-close" onClick={() => onOpenChange?.(false)}>
          关闭
        </button>
      </div>
    ) : null
}))

import { DeviceBindModal } from '../DeviceBindModal'

describe('DeviceBindModal (Stage 2 关注公众号填口令 / 邮箱验证码二选一)', () => {
  const mockGetUnseatedSession = vi.fn()
  const mockHasActiveBindSession = vi.fn()
  const mockGetStatus = vi.fn()
  const mockSendEmailOtp = vi.fn()
  const mockCompleteEmailBinding = vi.fn()
  const mockCompleteOaContactBinding = vi.fn()
  const mockCreateCode = vi.fn()
  const mockPollResult = vi.fn()
  const mockResetToQr = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as any).__APP_REGION__ = 'cn'
    mockAppConfig = null
    mockGetUnseatedSession.mockResolvedValue({ unseated: false })
    mockHasActiveBindSession.mockResolvedValue(true)
    mockGetStatus.mockResolvedValue({ device_consumed_invitation: false })
    mockResetToQr.mockResolvedValue({ success: true })
    mockCreateCode.mockResolvedValue({
      success: true,
      code: 'MOCK_CODE',
      pollSecret: 'MOCK_SECRET',
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo='
    })
    mockPollResult.mockResolvedValue({ success: true, status: 'pending' })
    ;(window as any).electronAPI = {
      deviceBind: {
        getUnseatedSession: mockGetUnseatedSession,
        hasActiveBindSession: mockHasActiveBindSession,
        getStatus: mockGetStatus,
        sendEmailOtp: mockSendEmailOtp,
        completeEmailBinding: mockCompleteEmailBinding,
        completeOaContactBinding: mockCompleteOaContactBinding,
        createCode: mockCreateCode,
        pollResult: mockPollResult,
        resetToQr: mockResetToQr
      }
    }
  })

  afterEach(() => {
    delete (window as any).__APP_REGION__
    cleanup()
  })

  it('Phase 1 默认纯净展示公众号关注与 4 位口令输入，显示三步进度条与居中大二维码', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('panel-wechat-oa')).toBeDefined()
    })

    // Phase 1 收敛：隐藏二选一 Tab 栏，独立展示三步引导与大号公众号二维码
    expect(screen.queryByTestId('tab-wechat-oa')).toBeNull()
    expect(screen.queryByTestId('tab-email-otp')).toBeNull()
    const stepper = screen.getByTestId('cn-bind-stepper')
    expect(stepper).toBeDefined()
    expect(stepper.textContent).toContain('邀请码（选填）')
    expect(stepper.textContent).not.toContain('好友邀请')
    expect(screen.getByTestId('oa-qr-image')).toBeDefined()
    expect(screen.getByAltText('萤核智能文件夹公众号二维码')).toBeDefined()
    expect(screen.getByTestId('oa-passcode-input')).toBeDefined()
    expect(screen.queryByTestId('panel-email-otp')).toBeNull()
    expect(screen.queryByTestId('panel-invite-step')).toBeNull()
    expect(screen.getByText('关注公众号 · 完成账号激活')).toBeDefined()
    expect(screen.getByTestId('stage2-submit-btn').textContent).toContain('下一步')
    expect(screen.getByTestId('back-to-qr-btn').textContent).toContain('更换其他微信账号')
  })

  it('输入错误口令时直接在前端拦截，不进入第 3 步也不调用 completeOaContactBinding', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '1234' } })

    const submitBtn = screen.getByTestId('stage2-submit-btn')
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled()
    })
    expect(mockCompleteOaContactBinding).not.toHaveBeenCalled()
    expect(screen.queryByTestId('panel-invite-step')).toBeNull()
    expect(screen.getByText(/口令不正确/)).toBeDefined()
  })

  it('输入正确口令 7394 进入第 3 步填写邀请码，提交后调用 completeOaContactBinding 并激活成功', async () => {
    mockCompleteOaContactBinding.mockResolvedValue({
      success: true,
      status: 'active',
      seated: true,
      contact_channel: 'wechat_oa',
      invitation_result: { success: true }
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    // 第 3 步：好友邀请码独立步骤
    const inviteInput = await screen.findByTestId('cn-invitation-code-input')
    expect(screen.getByTestId('panel-invite-step')).toBeDefined()
    expect(
      (screen.getByTestId('stage3-submit-with-invite-btn') as HTMLButtonElement).disabled
    ).toBe(true)

    fireEvent.change(inviteInput, { target: { value: 'AB3K7MPQ' } })
    fireEvent.click(screen.getByTestId('stage3-submit-with-invite-btn'))

    await waitFor(() => {
      expect(mockCompleteOaContactBinding).toHaveBeenCalledWith({
        invitationCode: 'AB3K7MPQ'
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
    expect(mockToastSuccess).toHaveBeenCalledWith('账号激活成功！好友邀请奖励已发放至您的账户')
    expect(mockSyncFromCloud).toHaveBeenCalledTimes(1)
  })

  it('第 3 步支持一键跳过邀请码直接激活，也支持返回第 2 步而不清空小程序会话', async () => {
    mockCompleteOaContactBinding.mockResolvedValue({
      success: true,
      status: 'active',
      seated: true,
      contact_channel: 'wechat_oa'
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    await screen.findByTestId('panel-invite-step')

    // 返回上一步回到第 2 步，不触发 resetToQr
    fireEvent.click(screen.getByTestId('stage3-back-to-oa-btn'))
    await screen.findByTestId('panel-wechat-oa')
    expect(mockResetToQr).not.toHaveBeenCalled()

    // 再次进入第 3 步并点击跳过
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))
    await screen.findByTestId('panel-invite-step')
    fireEvent.click(screen.getByTestId('stage3-skip-invite-btn'))

    await waitFor(() => {
      expect(mockCompleteOaContactBinding).toHaveBeenCalledWith({
        invitationCode: undefined
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
  })

  it('本机已参与过好友邀请时跳过第 3 步，第 2 步口令通过后直接激活', async () => {
    mockGetStatus.mockResolvedValue({ device_consumed_invitation: true })
    mockCompleteOaContactBinding.mockResolvedValue({
      success: true,
      status: 'active',
      seated: true,
      contact_channel: 'wechat_oa'
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    expect(screen.getByTestId('stage2-submit-btn').textContent).toContain('完成绑定并进入软件')

    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    await waitFor(() => {
      expect(mockCompleteOaContactBinding).toHaveBeenCalledWith({
        invitationCode: undefined
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
  })

  it('口令输入框为空时，提交激活按钮保持禁用状态', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    expect((passcodeInput as HTMLInputElement).value).toBe('')

    const submitBtn = screen.getByTestId('stage2-submit-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
  })

  it('当 completeOaContactBinding 返回 need_evict 时打开换绑弹窗', async () => {
    mockCompleteOaContactBinding.mockResolvedValue({
      success: true,
      status: 'need_evict',
      need_evict: true,
      seated: false,
      device_token: 'session-tok-oa-99'
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    await screen.findByTestId('panel-invite-step')
    fireEvent.click(screen.getByTestId('stage3-skip-invite-btn'))

    await waitFor(() => {
      const evictStub = screen.getByTestId('device-evict-dialog-stub')
      expect(evictStub.getAttribute('data-session-token')).toBe('session-tok-oa-99')
    })
  })

  it('点击「更换其他微信账号」按钮调用 resetToQr 并重新生成二维码', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const backBtn = await screen.findByTestId('back-to-qr-btn')
    fireEvent.click(backBtn)

    await waitFor(() => {
      expect(mockResetToQr).toHaveBeenCalled()
      expect(mockCreateCode).toHaveBeenCalledWith({ forceRefresh: true })
    })
  })

  it('当 completeOaContactBinding 返回 SESSION_EXPIRED 时调用 resetToQr 并回退重新扫码', async () => {
    mockCompleteOaContactBinding.mockResolvedValue({
      success: false,
      error_code: 'SESSION_EXPIRED'
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    await screen.findByTestId('panel-invite-step')
    fireEvent.click(screen.getByTestId('stage3-skip-invite-btn'))

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('登录状态已过期，请重新登录')
      expect(mockResetToQr).toHaveBeenCalled()
      expect(mockCreateCode).toHaveBeenCalledWith({ forceRefresh: true })
    })
  })

  it('第 3 步输入无效格式邀请码时在前端拦截并提示，严禁静默降级为跳过激活', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    const inviteInput = await screen.findByTestId('cn-invitation-code-input')
    fireEvent.change(inviteInput, { target: { value: '###无效字符###' } })
    fireEvent.click(screen.getByTestId('stage3-submit-with-invite-btn'))

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled()
    })
    expect(mockCompleteOaContactBinding).not.toHaveBeenCalled()
    expect(screen.getByText(/邀请码格式不正确/)).toBeDefined()
  })

  it('第 3 步提交失败时停留在第 3 步展示错误，用户可改点跳过完成激活', async () => {
    mockCompleteOaContactBinding
      .mockResolvedValueOnce({
        success: false,
        error_code: 'BIND_FAILED'
      })
      .mockResolvedValueOnce({
        success: true,
        status: 'active',
        seated: true,
        contact_channel: 'wechat_oa'
      })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    const inviteInput = await screen.findByTestId('cn-invitation-code-input')
    fireEvent.change(inviteInput, { target: { value: 'AB3K7MPQ' } })
    fireEvent.click(screen.getByTestId('stage3-submit-with-invite-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('panel-invite-step')).toBeDefined()
      expect(mockCompleteOaContactBinding).toHaveBeenCalledTimes(1)
    })

    // 改点跳过直接激活成功
    fireEvent.click(screen.getByTestId('stage3-skip-invite-btn'))
    await waitFor(() => {
      expect(mockCompleteOaContactBinding).toHaveBeenCalledTimes(2)
      expect(mockCompleteOaContactBinding).toHaveBeenLastCalledWith({
        invitationCode: undefined
      })
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
  })

  it('第 3 步提交在途时禁用双按钮与返回按钮，防并发重复提交且仅触发方展示 loading', async () => {
    let resolveBind: ((v: any) => void) | null = null
    mockCompleteOaContactBinding.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveBind = resolve
        })
    )

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    const passcodeInput = await screen.findByTestId('oa-passcode-input')
    fireEvent.change(passcodeInput, { target: { value: '7394' } })
    fireEvent.click(screen.getByTestId('stage2-submit-btn'))

    const inviteInput = await screen.findByTestId('cn-invitation-code-input')
    fireEvent.change(inviteInput, { target: { value: 'AB3K7MPQ' } })

    const submitBtn = screen.getByTestId('stage3-submit-with-invite-btn') as HTMLButtonElement
    const skipBtn = screen.getByTestId('stage3-skip-invite-btn') as HTMLButtonElement
    const backBtn = screen.getByTestId('stage3-back-to-oa-btn') as HTMLButtonElement

    fireEvent.click(submitBtn)
    fireEvent.click(skipBtn)

    await waitFor(() => {
      expect(submitBtn.disabled).toBe(true)
      expect(skipBtn.disabled).toBe(true)
      expect(backBtn.disabled).toBe(true)
      expect(submitBtn.textContent).toContain('正在激活账号')
      expect(skipBtn.textContent).toContain('暂无邀请码，跳过并进入软件')
    })
    expect(mockCompleteOaContactBinding).toHaveBeenCalledTimes(1)

    resolveBind?.({
      success: true,
      status: 'active',
      seated: true,
      contact_channel: 'wechat_oa'
    })
    await waitFor(() => {
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
  })

  it('扫码页统一隐藏 Stepper；当未注册新微信扫码进入第 2 步后按需渐进展示', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockHasActiveBindSession.mockResolvedValue(false)
      mockGetStatus.mockResolvedValue({
        status: 'unclaimed',
        device_consumed_invitation: false
      })
      mockPollResult.mockResolvedValueOnce({
        success: true,
        status: 'requires_email_binding'
      })

      render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

      // 扫码页不显示 Stepper（无论新旧设备）
      await screen.findByTestId('bind-qr-image')
      expect(screen.queryByTestId('cn-bind-stepper')).toBeNull()

      // 扫码后后端判定为未注册新账号（requires_email_binding），进入第 2 步后按需展示 Stepper
      await vi.advanceTimersByTimeAsync(2600)

      await waitFor(() => {
        expect(screen.getByTestId('oa-passcode-input')).toBeDefined()
        const stepper = screen.getByTestId('cn-bind-stepper')
        expect(stepper).toBeDefined()
        expect(stepper.textContent).toContain('微信扫码')
        expect(stepper.textContent).toContain('关注公众号')
        expect(stepper.textContent).toContain('邀请码（选填）')
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('已消耗邀请资格的设备在换新微信进入第 2 步后仅展示 2 步 Stepper（不含邀请码）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockHasActiveBindSession.mockResolvedValue(false)
      mockGetStatus.mockResolvedValue({
        status: 'unbound',
        device_consumed_invitation: true
      })
      mockPollResult.mockResolvedValueOnce({
        success: true,
        status: 'requires_email_binding'
      })

      render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

      await screen.findByTestId('bind-qr-image')
      expect(screen.queryByTestId('cn-bind-stepper')).toBeNull()

      await vi.advanceTimersByTimeAsync(2600)

      await waitFor(() => {
        expect(screen.getByTestId('oa-passcode-input')).toBeDefined()
        const stepper = screen.getByTestId('cn-bind-stepper')
        expect(stepper).toBeDefined()
        expect(stepper.textContent).toContain('微信扫码')
        expect(stepper.textContent).toContain('关注公众号')
        expect(stepper.textContent).not.toContain('邀请码（选填）')
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('DeviceBindModal (intl 国际版 OAuth 与邮箱验证码登录)', () => {
  const mockGetUnseatedSession = vi.fn()
  const mockHasActiveBindSession = vi.fn()
  const mockCreateCode = vi.fn()
  const mockStartIntlOAuth = vi.fn()
  const mockReopenIntlOAuthBrowser = vi.fn()
  const mockCancelIntlOAuth = vi.fn()
  const mockSendIntlEmailOtp = vi.fn()
  const mockVerifyIntlEmailOtp = vi.fn()
  const mockClearDeviceToken = vi.fn()
  const mockUnsubscribe = vi.fn()
  let intlAuthEventListener: ((event: any) => void) | null = null
  const mockOnIntlAuthEvent = vi.fn((cb: (event: any) => void) => {
    intlAuthEventListener = cb
    return mockUnsubscribe
  })

  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as any).__APP_REGION__ = 'intl'
    mockAppConfig = null
    intlAuthEventListener = null
    mockGetUnseatedSession.mockResolvedValue({ unseated: false })
    mockHasActiveBindSession.mockResolvedValue(true)
    mockCreateCode.mockResolvedValue({ success: true })
    mockStartIntlOAuth.mockResolvedValue({
      success: true,
      requestId: 'req-1',
      status: 'bound',
      user: { id: 'u-intl-1', ref_code: 'INTLREF1' }
    })
    mockReopenIntlOAuthBrowser.mockResolvedValue({ success: true })
    mockCancelIntlOAuth.mockResolvedValue({ success: true })
    mockSendIntlEmailOtp.mockResolvedValue({ success: true, cooldown_seconds: 60 })
    mockVerifyIntlEmailOtp.mockResolvedValue({
      success: true,
      requestId: 'req-otp-1',
      status: 'bound',
      user: { id: 'u-intl-2' }
    })
    mockClearDeviceToken.mockResolvedValue({ success: true })
    ;(window as any).electronAPI = {
      deviceBind: {
        getUnseatedSession: mockGetUnseatedSession,
        hasActiveBindSession: mockHasActiveBindSession,
        createCode: mockCreateCode,
        startIntlOAuth: mockStartIntlOAuth,
        reopenIntlOAuthBrowser: mockReopenIntlOAuthBrowser,
        cancelIntlOAuth: mockCancelIntlOAuth,
        sendIntlEmailOtp: mockSendIntlEmailOtp,
        verifyIntlEmailOtp: mockVerifyIntlEmailOtp,
        clearDeviceToken: mockClearDeviceToken,
        onIntlAuthEvent: mockOnIntlAuthEvent
      }
    }
  })

  afterEach(() => {
    delete (window as any).__APP_REGION__
    mockAppConfig = null
    cleanup()
  })

  it('国际版打开时仅查 getUnseatedSession，绝不调用 hasActiveBindSession 或 createCode，展示登录按钮、邮箱验证码与选填邀请码框', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    await waitFor(() => {
      expect(mockGetUnseatedSession).toHaveBeenCalledTimes(1)
    })
    expect(mockHasActiveBindSession).not.toHaveBeenCalled()
    expect(mockCreateCode).not.toHaveBeenCalled()

    expect(screen.getByText('登录以同步您的权益与多台设备')).toBeDefined()
    expect(screen.getByText('使用 Google 账号继续')).toBeDefined()
    expect(screen.queryByTestId('intl-oauth-azure-btn')).toBeNull()
    expect(screen.getByText('使用 GitHub 账号继续')).toBeDefined()
    expect(screen.getByTestId('intl-email-otp-section')).toBeDefined()
    expect(screen.getByTestId('intl-invitation-code-input')).toBeDefined()
    expect(screen.queryByTestId('panel-wechat-oa')).toBeNull()
  })

  it('国际版填写好友邀请码后 OAuth 登录成功时自动调用 invitation.redeem 兑换奖励', async () => {
    const mockRedeem = vi.fn().mockResolvedValue({ success: true })
    ;(window as any).electronAPI.invitation = { redeem: mockRedeem }
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: true,
      status: 'bound',
      user: { id: 'intl-u-inv', ref_code: 'MYREF123' }
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    fireEvent.change(screen.getByTestId('intl-invitation-code-input'), {
      target: { value: 'AB3K7MPQ' }
    })
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))

    await waitFor(() => {
      expect(mockRedeem).toHaveBeenCalledWith('AB3K7MPQ')
    })
    expect(await screen.findByTestId('bind-success-badge')).toBeDefined()
  })

  it('国际版填写格式无效的邀请码时不阻断登录成功，仅温和提示', async () => {
    const mockRedeem = vi.fn()
    ;(window as any).electronAPI.invitation = { redeem: mockRedeem }
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: true,
      status: 'bound',
      user: { id: 'intl-u-badinv' }
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    fireEvent.change(screen.getByTestId('intl-invitation-code-input'), {
      target: { value: 'bad' }
    })
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))

    expect(await screen.findByTestId('bind-success-badge')).toBeDefined()
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('国际版兑换邀请码返回 DEVICE_GRAPH_OVERLAP_FORBIDDEN 时准确提示设备关联原因而非误报邀请码未生效', async () => {
    const mockRedeem = vi.fn().mockResolvedValue({
      success: false,
      error_code: 'DEVICE_GRAPH_OVERLAP_FORBIDDEN',
      message: '检测到设备重合，无法建立邀请关联'
    })
    ;(window as any).electronAPI.invitation = { redeem: mockRedeem }
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: true,
      status: 'bound',
      user: { id: 'intl-u-overlap' }
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    fireEvent.change(screen.getByTestId('intl-invitation-code-input'), {
      target: { value: 'RXU33UBX' }
    })
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))

    await waitFor(() => {
      expect(mockRedeem).toHaveBeenCalledWith('RXU33UBX')
    })
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith(
        '当前设备与对方账号存在使用关联，暂不支持此次邀请兑换'
      )
    })
    expect(await screen.findByTestId('bind-success-badge')).toBeDefined()
  })

  it('RemoteConfig INTL_EMAIL_OTP_ENABLED 为 false 时隐藏邮箱验证码表单，缺失时默认开启', () => {
    mockAppConfig = { INTL_EMAIL_OTP_ENABLED: false }
    const { rerender } = render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    expect(screen.queryByTestId('intl-email-otp-section')).toBeNull()
    expect(screen.getByTestId('intl-oauth-google-btn')).toBeDefined()

    mockAppConfig = {}
    rerender(<DeviceBindModal open={false} onOpenChange={vi.fn()} />)
    rerender(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    expect(screen.getByTestId('intl-email-otp-section')).toBeDefined()
  })

  it('点击 Google / Microsoft / GitHub 按钮发起对应 OAuth 登录，bound 成功后同步云端权益', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
    await waitFor(() => {
      expect(mockStartIntlOAuth).toHaveBeenCalledWith({ provider: 'google' })
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
    expect(mockSyncFromCloud).toHaveBeenCalledTimes(1)
    expect(mockSetTierState).toHaveBeenCalledWith({ refCode: 'INTLREF1' })
  })

  it('等待浏览器授权态支持「重新打开浏览器」与「取消」按钮，并正确调用对应 IPC', async () => {
    mockStartIntlOAuth.mockImplementation(() => new Promise(() => {}))
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
    expect(await screen.findByTestId('intl-oauth-waiting-panel')).toBeDefined()
    expect(mockStartIntlOAuth).toHaveBeenCalledWith({ provider: 'google' })

    fireEvent.click(screen.getByTestId('intl-reopen-browser-btn'))
    await waitFor(() => {
      expect(mockReopenIntlOAuthBrowser).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByTestId('intl-cancel-oauth-btn'))
    await waitFor(() => {
      expect(mockCancelIntlOAuth).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('intl-login-select-panel')).toBeDefined()
    })
  })

  it('弹窗关闭（open: true -> false）时主动调用 cancelIntlOAuth 释放挂起端口', async () => {
    mockStartIntlOAuth.mockImplementation(() => new Promise(() => {}))
    const { rerender } = render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.click(screen.getByTestId('intl-oauth-github-btn'))
    expect(await screen.findByTestId('intl-oauth-waiting-panel')).toBeDefined()

    rerender(<DeviceBindModal open={false} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mockCancelIntlOAuth).toHaveBeenCalledTimes(1)
    })
  })

  it('收到 status === superseded 结果时静默忽略，不弹错也不回退选型页', async () => {
    mockStartIntlOAuth.mockResolvedValue({
      success: false,
      requestId: 'req-old',
      status: 'superseded'
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))

    await waitFor(() => {
      expect(mockStartIntlOAuth).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByTestId('intl-oauth-waiting-panel')).toBeDefined()
    expect(screen.queryByTestId('intl-auth-error')).toBeNull()
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('订阅 onIntlAuthEvent 响应 committing / unknown 阶段提示与孤立深链 LOGIN_SESSION_EXPIRED 事件', async () => {
    mockStartIntlOAuth.mockImplementation(() => new Promise(() => {}))
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
    expect(await screen.findByTestId('intl-oauth-waiting-panel')).toBeDefined()
    expect(intlAuthEventListener).not.toBeNull()

    intlAuthEventListener?.({ requestId: 'req-1', phase: 'committing' })
    await waitFor(() => {
      expect(screen.getByTestId('intl-phase-title').textContent).toBe('登录处理中，请稍候')
    })
    expect((screen.getByTestId('intl-cancel-oauth-btn') as HTMLButtonElement).disabled).toBe(true)

    intlAuthEventListener?.({ requestId: 'req-1', phase: 'unknown' })
    await waitFor(() => {
      expect(screen.getByTestId('intl-phase-title').textContent).toBe('网络较慢，正在确认登录结果')
    })

    intlAuthEventListener?.({ status: 'error', error_code: 'LOGIN_SESSION_EXPIRED' })
    await waitFor(() => {
      expect(screen.getByTestId('intl-login-select-panel')).toBeDefined()
      expect(screen.getByTestId('intl-auth-error').textContent).toBe('登录已失效，请重新发起登录')
    })
    expect(mockToastError).toHaveBeenCalledWith('登录已失效，请重新发起登录')
  })

  it('Email OTP 60 秒冷却、验证登录成功及错误文案映射（无微信扫码与技术术语）', async () => {
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.change(screen.getByTestId('intl-email-input'), {
      target: { value: 'alice@example.com' }
    })
    fireEvent.click(screen.getByTestId('intl-send-otp-btn'))

    await waitFor(() => {
      expect(mockSendIntlEmailOtp).toHaveBeenCalledWith({ email: 'alice@example.com' })
      expect(screen.getByTestId('intl-send-otp-btn').textContent).toContain('60')
    })
    expect((screen.getByTestId('intl-send-otp-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByTestId('intl-otp-input'), { target: { value: '123456' } })
    fireEvent.click(screen.getByTestId('intl-verify-otp-btn'))

    await waitFor(() => {
      expect(mockVerifyIntlEmailOtp).toHaveBeenCalledWith({
        email: 'alice@example.com',
        code: '123456'
      })
      expect(screen.getByTestId('bind-success-badge')).toBeDefined()
    })
    expect(mockSyncFromCloud).toHaveBeenCalledTimes(1)
  })

  it('Email OTP 遇 OTP_SERVICE_UNAVAILABLE 返回大白话提示，验证码错误时清空验证码框', async () => {
    mockSendIntlEmailOtp.mockResolvedValueOnce({
      success: false,
      error_code: 'OTP_SERVICE_UNAVAILABLE'
    })
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.change(screen.getByTestId('intl-email-input'), {
      target: { value: 'alice@example.com' }
    })
    fireEvent.click(screen.getByTestId('intl-send-otp-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe(
        '验证码发送服务暂时繁忙，请稍后再试或更换其他登录方式'
      )
    })

    mockVerifyIntlEmailOtp.mockResolvedValueOnce({
      success: false,
      error_code: 'EMAIL_OTP_INVALID'
    })
    fireEvent.change(screen.getByTestId('intl-otp-input'), { target: { value: '654321' } })
    fireEvent.click(screen.getByTestId('intl-verify-otp-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe('验证码不正确，请重新输入')
      expect((screen.getByTestId('intl-otp-input') as HTMLInputElement).value).toBe('')
    })
  })

  it('遇 need_evict 拉起 DeviceEvictDialog，点击「改用其他账号登录」调用 clearDeviceToken 并为下一次 Google/Microsoft 附加 forceAccountPicker: true', async () => {
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: true,
      requestId: 'req-evict',
      status: 'need_evict'
    })

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('device-evict-dialog-stub')).toBeDefined()
    })

    fireEvent.click(screen.getByTestId('stub-evict-switch-account'))

    await waitFor(() => {
      expect(mockClearDeviceToken).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('device-evict-dialog-stub')).toBeNull()
    })
    expect(mockCreateCode).not.toHaveBeenCalled()
    expect(screen.getByTestId('intl-github-switch-hint').textContent).toBe(
      '如仍进入原账号，请先在浏览器退出该账号或换一个浏览器'
    )

    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
    await waitFor(() => {
      expect(mockStartIntlOAuth).toHaveBeenLastCalledWith({
        provider: 'google',
        forceAccountPicker: true
      })
    })
  })

  it('错误码归一化覆盖 RATE_LIMITED、OTP_SERVICE_UNAVAILABLE、ACCESS_DENIED、LOGIN_TIMEOUT 与 DEVICE_LOCKED_BY_OTHER，且切语言时实时刷新', async () => {
    mockLang = 'zh-CN'
    const { rerender } = render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    // RATE_LIMITED
    mockSendIntlEmailOtp.mockResolvedValueOnce({ success: false, error_code: 'RATE_LIMITED' })
    fireEvent.change(screen.getByTestId('intl-email-input'), {
      target: { value: 'alice@example.com' }
    })
    fireEvent.click(screen.getByTestId('intl-send-otp-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe('操作过于频繁，请稍后再试')
    })

    // 切换语言后，已展示的结构化错误状态立即以新语言重新求值
    mockLang = 'en-US'
    rerender(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    expect(screen.getByTestId('intl-auth-error').textContent).toBe('[EN] 操作过于频繁，请稍后再试')
    mockLang = 'zh-CN'
    rerender(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    // OTP_SERVICE_UNAVAILABLE
    mockSendIntlEmailOtp.mockResolvedValueOnce({
      success: false,
      error_code: 'OTP_SERVICE_UNAVAILABLE'
    })
    fireEvent.click(screen.getByTestId('intl-send-otp-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe(
        '验证码发送服务暂时繁忙，请稍后再试或更换其他登录方式'
      )
    })

    // ACCESS_DENIED
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: false,
      status: 'error',
      error_code: 'ACCESS_DENIED'
    })
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe(
        '登录授权未完成或无访问权限，请重试'
      )
    })

    // LOGIN_TIMEOUT
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: false,
      status: 'error',
      error_code: 'LOGIN_TIMEOUT'
    })
    fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe('登录等待超时，请重新发起登录')
    })

    // DEVICE_LOCKED_BY_OTHER
    mockStartIntlOAuth.mockResolvedValueOnce({
      success: false,
      status: 'error',
      error_code: 'DEVICE_LOCKED_BY_OTHER'
    })
    fireEvent.click(screen.getByTestId('intl-oauth-github-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe(
        '当前设备已被其他企业账号锁定，请更换设备或联系管理员协助'
      )
    })
  })

  it('Email OTP 遇 OTP_COOLDOWN 展示大白话提示并同步服务端 cooldown_seconds 倒计时', async () => {
    mockSendIntlEmailOtp.mockResolvedValueOnce({
      success: false,
      error_code: 'OTP_COOLDOWN',
      params: { cooldown_seconds: 42 },
      cooldown_seconds: 42
    })
    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

    fireEvent.change(screen.getByTestId('intl-email-input'), {
      target: { value: 'alice@example.com' }
    })
    fireEvent.click(screen.getByTestId('intl-send-otp-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('intl-auth-error').textContent).toBe(
        '验证码发送过于频繁，请等待 42 秒后再试'
      )
      expect(screen.getByTestId('intl-send-otp-btn').textContent).toContain('42')
    })
    expect((screen.getByTestId('intl-send-otp-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  it('OAuth 与 Email OTP 的 catch 异常不向 UI 泄露底层 err.message', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)

      mockStartIntlOAuth.mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:54321'))
      fireEvent.click(screen.getByTestId('intl-oauth-google-btn'))
      await waitFor(() => {
        expect(screen.getByTestId('intl-auth-error').textContent).toBe(
          '网络连接失败，请检查网络设置后再试'
        )
      })
      expect(screen.getByTestId('intl-auth-error').textContent).not.toContain('ECONNREFUSED')

      mockSendIntlEmailOtp.mockRejectedValueOnce(new Error('IPC_CHANNEL_DISCONNECTED_SECRET'))
      fireEvent.change(screen.getByTestId('intl-email-input'), {
        target: { value: 'alice@example.com' }
      })
      fireEvent.click(screen.getByTestId('intl-send-otp-btn'))
      await waitFor(() => {
        expect(screen.getByTestId('intl-auth-error').textContent).toBe(
          '网络连接失败，请检查网络设置后再试'
        )
      })
      expect(screen.getByTestId('intl-auth-error').textContent).not.toContain('IPC_CHANNEL')

      mockVerifyIntlEmailOtp.mockRejectedValueOnce(new Error('SQLITE_BUSY_INTERNAL'))
      fireEvent.change(screen.getByTestId('intl-otp-input'), { target: { value: '123456' } })
      fireEvent.click(screen.getByTestId('intl-verify-otp-btn'))
      await waitFor(() => {
        expect(screen.getByTestId('intl-auth-error').textContent).toBe(
          '网络连接失败，请检查网络设置后再试'
        )
      })
      expect(screen.getByTestId('intl-auth-error').textContent).not.toContain('SQLITE_BUSY')
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('Email OTP 提交态（verifyingOtp）遇 phase === unknown 显示「网络较慢，正在确认登录结果」，结束后重置 phase', async () => {
    let resolveVerify!: (val: any) => void
    mockVerifyIntlEmailOtp.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveVerify = resolve
        })
    )

    render(<DeviceBindModal open={true} onOpenChange={vi.fn()} />)
    fireEvent.change(screen.getByTestId('intl-email-input'), {
      target: { value: 'alice@example.com' }
    })
    fireEvent.change(screen.getByTestId('intl-otp-input'), { target: { value: '123456' } })
    fireEvent.click(screen.getByTestId('intl-verify-otp-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('intl-verify-otp-btn').textContent).toContain('正在登录...')
    })

    intlAuthEventListener?.({ requestId: 'req-otp-slow', phase: 'unknown' })
    await waitFor(() => {
      expect(screen.getByTestId('intl-verify-otp-btn').textContent).toContain(
        '网络较慢，正在确认登录结果'
      )
    })

    resolveVerify({ success: false, error_code: 'EMAIL_OTP_INVALID' })
    await waitFor(() => {
      expect(screen.getByTestId('intl-verify-otp-btn').textContent).toBe('登录')
    })
  })
})

describe('DeviceEvictDialog (真实组件换绑与改用其他账号登录)', () => {
  const mockListSeatedDevices = vi.fn()
  const mockSeatDevice = vi.fn()
  const mockClearDeviceToken = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockListSeatedDevices.mockResolvedValue({
      success: true,
      slot_limit: 1,
      devices: [
        {
          id: 'dev-1',
          machine_id_tail: 'a1b2',
          slot_index: 1,
          device_label: 'Old MacBook',
          platform: 'darwin',
          is_locked: false,
          bound_at: '2026-01-01T00:00:00Z'
        }
      ]
    })
    mockSeatDevice.mockResolvedValue({ success: false, error_code: 'SESSION_EXPIRED' })
    mockClearDeviceToken.mockResolvedValue({ success: true })
    ;(window as any).electronAPI = {
      deviceBind: {
        listSeatedDevices: mockListSeatedDevices,
        seatDevice: mockSeatDevice,
        clearDeviceToken: mockClearDeviceToken
      }
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('点击「改用其他账号登录」调用 clearDeviceToken、onSwitchAccount 并关闭弹窗，过期提示不含「扫码」', async () => {
    const { DeviceEvictDialog: RealDeviceEvictDialog } =
      await vi.importActual<typeof import('../DeviceEvictDialog')>('../DeviceEvictDialog')
    const onOpenChange = vi.fn()
    const onSwitchAccount = vi.fn()

    render(
      <RealDeviceEvictDialog
        open={true}
        onOpenChange={onOpenChange}
        onSwitchAccount={onSwitchAccount}
      />
    )

    const switchBtn = await screen.findByTestId('evict-switch-account-btn')
    fireEvent.click(switchBtn)

    await waitFor(() => {
      expect(mockClearDeviceToken).toHaveBeenCalledTimes(1)
      expect(onSwitchAccount).toHaveBeenCalledTimes(1)
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })

    cleanup()
    vi.clearAllMocks()

    render(<RealDeviceEvictDialog open={true} onOpenChange={onOpenChange} />)
    const confirmBtn = await screen.findByText('替换所选设备并登录')
    fireEvent.click(confirmBtn)

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('登录状态已过期，请重新登录')
    })
  })
})
