import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { RefreshCw, CheckCircle2, AlertCircle, Mail, ExternalLink, Globe, Gift } from 'lucide-react'
import { useTierStore } from '../../stores/tier-store'
import { useConfigStore } from '../../stores/config-store'
import { toast } from '../common/Toast'
import { DeviceEvictDialog } from './DeviceEvictDialog'
import { extractInvitationCodeInput } from '../../lib/marketing-link'
import { t } from '@app/languages'

export type RegionConfirmOutcome = 'ok' | 'switching' | 'error'

export interface IntlDeviceBindModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  allowClose?: boolean
  regionTabHeader?: React.ReactNode
  footerExtra?: React.ReactNode
  switchingNotice?: React.ReactNode
  isRegionSubmitting?: boolean
  onAuthCompleted?: () => Promise<RegionConfirmOutcome> | RegionConfirmOutcome
}

type IntlOAuthProvider = 'google' | 'azure' | 'github'

/** 暂时关闭 Microsoft 账号注册/登录入口（保留底层 OAuth 链路，恢复时置为 true） */
const INTL_MICROSOFT_OAUTH_ENABLED = false
type IntlAuthPhase = 'idle' | 'waiting' | 'committing' | 'unknown'
type IntlBindStep = 'select' | 'waiting' | 'success'

interface IntlAuthResult {
  success: boolean
  requestId?: string
  status?: 'bound' | 'need_evict' | 'cancelled' | 'superseded' | 'timeout' | 'unknown' | 'error'
  user?: {
    id: string
    ref_code?: string
    display_name?: string
    email_canonical?: string
  }
  error?: string
  message?: string
}

interface IntlAuthEventPayload {
  requestId?: string
  phase?: 'waiting' | 'committing' | 'unknown'
  status?: 'bound' | 'need_evict' | 'cancelled' | 'superseded' | 'timeout' | 'unknown' | 'error'
  error?: string
  message?: string
}

interface IntlDeviceBindBridge {
  getUnseatedSession?: () => Promise<{ unseated?: boolean; sessionToken?: string }>
  startIntlOAuth?: (payload: {
    provider: IntlOAuthProvider
    forceAccountPicker?: boolean
  }) => Promise<IntlAuthResult>
  reopenIntlOAuthBrowser?: () => Promise<{ success: boolean; error?: string; message?: string }>
  cancelIntlOAuth?: () => Promise<{ success: boolean }>
  sendIntlEmailOtp?: (payload: {
    email: string
  }) => Promise<{ success: boolean; cooldown_seconds?: number; error?: string; message?: string }>
  verifyIntlEmailOtp?: (payload: { email: string; code: string }) => Promise<IntlAuthResult>
  clearDeviceToken?: () => Promise<{ success: boolean }>
  onIntlAuthEvent?: (cb: (event: IntlAuthEventPayload) => void) => () => void
}

export function formatIntlErrorMessage(err?: string, fallbackMessage?: string): string {
  const code = (err || '').trim().toUpperCase()
  if (!code && !fallbackMessage) return t('网络开小差了，请稍后重试')
  if (code === 'INVALID_EMAIL') return t('请输入格式正确的邮箱地址')
  if (code === 'DISPOSABLE_EMAIL_REJECTED' || code === 'DISPOSABLE_DOMAIN') {
    return t('请使用常用个人或工作邮箱，暂不支持临时邮箱')
  }
  if (code === 'EMAIL_UNAVAILABLE') return t('该邮箱当前不可用，请更换其他邮箱或登录方式')
  if (code === 'USER_DELETED') return t('该账号已注销，无法继续登录')
  if (code === 'USER_SUSPENDED') return t('该账号已被停用，如有疑问请联系客服协助')
  if (code === 'EMAIL_ALREADY_BOUND' || code === 'EMAIL_OCCUPIED') {
    return t('该邮箱已被其他账号使用，请使用原登录方式或联系客服协助')
  }
  if (code === 'IDENTITY_CONFLICT') {
    return t('该登录方式与现有账号存在冲突，请使用原登录方式或联系客服协助')
  }
  if (code === 'EMAIL_REQUIRED') {
    return t('未获取到账号邮箱，请使用邮箱验证码或更换其他登录方式')
  }
  if (code === 'LOGIN_SESSION_EXPIRED' || code === 'SESSION_EXPIRED') {
    return t('登录已失效，请重新登录')
  }
  if (code === 'BUSY' || code === 'CONCURRENT_LOCK_RETRY') return t('登录处理中，请稍候')
  if (code === 'OTP_COOLDOWN') return t('验证码发送过于频繁，请稍后再试')
  if (
    code === 'RATE_LIMITED' ||
    code === 'OTP_SERVICE_UNAVAILABLE' ||
    code === 'RATE_LIMIT_EXCEEDED' ||
    code === 'SMTP_RATE_LIMITED' ||
    code === 'SMTP_UNAVAILABLE' ||
    code === 'RESEND_RATE_LIMITED' ||
    code === 'EMAIL_SERVICE_BUSY' ||
    /^(429|5\d\d)$/.test(code)
  ) {
    return t('验证码发送服务暂时繁忙，建议直接使用 Google 或 GitHub 登录')
  }
  if (
    code === 'ACCESS_DENIED' ||
    code === 'OAUTH_CANCELLED' ||
    code === 'LOGIN_TIMEOUT' ||
    code === 'TIMEOUT'
  ) {
    return t('登录未完成，请重试或换一种方式登录')
  }
  if (code === 'DEVICE_LOCKED_BY_OTHER') {
    return t('当前设备已被其他账号锁定，请更换设备或联系管理员协助')
  }
  if (code === 'BROWSER_LOGIN_UNAVAILABLE' || code === 'LOOPBACK_AND_DEEPLINK_UNAVAILABLE') {
    return t('浏览器快捷登录受当前系统环境限制，请改用下方邮箱验证码登录')
  }
  if (
    code === 'INVALID_CODE' ||
    code === 'CODE_EXPIRED' ||
    code === 'INVALID_OTP' ||
    code === 'OTP_EXPIRED'
  ) {
    return t('验证码不正确或已过期，请重新获取')
  }
  if (code === 'EMAIL_MISMATCH') {
    return t('当前输入的邮箱与获取验证码的邮箱不一致，请核对后重试')
  }
  if (code === 'MAX_ATTEMPTS_EXCEEDED') return t('验证码错误次数过多，请稍后再试')
  if (code === 'NEED_SEAT' || code === 'SLOT_LIMIT_REACHED') {
    return t('当前账号下的登录设备已达上限，请先移除一台不常用的旧设备')
  }
  if (code === 'EVICT_QUOTA_EXCEEDED') {
    return t('本月自助换绑次数已用完，请替换闲置超过 90 天的旧电脑或联系客服')
  }
  if (code === 'INVALID_INVITATION_CODE') return t('这个邀请码无效，请核对后再试')
  if (code === 'SELF_INVITATION_FORBIDDEN') return t('不能使用自己的邀请码哦')
  if (code === 'MUTUAL_INVITATION_FORBIDDEN') return t('你和该好友已经互相邀请过，不能重复兑换')
  if (code === 'ALREADY_INVITED') return t('这个账号已经使用过邀请资格了')
  if (code === 'DEVICE_GRAPH_OVERLAP_FORBIDDEN' || code === 'DEVICE_ALREADY_CONSUMED') {
    return t('当前设备已使用过邀请奖励或与对方设备存在关联，暂不支持此次兑换')
  }
  if (code === 'INVITATION_CAP_REACHED') return t('该好友的邀请名额已用完')
  if (code === 'INVITER_INACTIVE' || code === 'INVITEE_INACTIVE') {
    return t('账号状态异常，暂不支持此次兑换')
  }
  return fallbackMessage || t('网络开小差了，请稍后重试')
}

export const IntlDeviceBindModal: React.FC<IntlDeviceBindModalProps> = ({
  open,
  onOpenChange,
  allowClose = false,
  regionTabHeader,
  footerExtra,
  switchingNotice,
  isRegionSubmitting = false,
  onAuthCompleted
}) => {
  const syncFromCloud = useTierStore(s => s.syncFromCloud)
  const appConfig = useConfigStore(s => s.config)

  const rawEmailOtpEnabled = (appConfig as Record<string, unknown> | null)?.INTL_EMAIL_OTP_ENABLED
  const isEmailOtpEnabled =
    rawEmailOtpEnabled === undefined || rawEmailOtpEnabled === null
      ? true
      : rawEmailOtpEnabled === false || rawEmailOtpEnabled === 'false'
        ? false
        : Boolean(rawEmailOtpEnabled)

  const [step, setStep] = useState<IntlBindStep>('select')
  const [phase, setPhase] = useState<IntlAuthPhase>('idle')
  const [error, setError] = useState<string | null>(null)
  const [evictOpen, setEvictOpen] = useState<boolean>(false)
  const [forceAccountPicker, setForceAccountPicker] = useState<boolean>(false)

  // 邮箱验证码与选填好友邀请码状态
  const [email, setEmail] = useState<string>('')
  const [otpCode, setOtpCode] = useState<string>('')
  const [invitationCode, setInvitationCode] = useState<string>('')
  const [sendingOtp, setSendingOtp] = useState<boolean>(false)
  const [verifyingOtp, setVerifyingOtp] = useState<boolean>(false)
  const [cooldown, setCooldown] = useState<number>(0)

  const cooldownTimerRef = useRef<NodeJS.Timeout | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clientSeqRef = useRef<number>(0)
  const latestRequestIdRef = useRef<string | null>(null)
  const wasOpenRef = useRef<boolean>(false)
  const hasCancelledForCloseRef = useRef<boolean>(false)

  const getIntlBridge = (): IntlDeviceBindBridge | undefined =>
    window.electronAPI?.deviceBind as unknown as IntlDeviceBindBridge | undefined

  const cancelPendingOAuthOnClose = useCallback(() => {
    if (hasCancelledForCloseRef.current) return
    hasCancelledForCloseRef.current = true
    const bridge = getIntlBridge()
    if (bridge?.cancelIntlOAuth) {
      Promise.resolve(bridge.cancelIntlOAuth()).catch(err => {
        console.warn('[IntlDeviceBindModal] 关闭弹窗释放登录端口失败:', err)
      })
    }
  }, [])

  // 验证码 60 秒冷却倒计时
  useEffect(() => {
    if (cooldown > 0) {
      cooldownTimerRef.current = setTimeout(() => {
        setCooldown(c => c - 1)
      }, 1000)
    }
    return () => {
      if (cooldownTimerRef.current) {
        clearTimeout(cooldownTimerRef.current)
      }
    }
  }, [cooldown])

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
    }
  }, [])

  // 国际版初始化：仅查未入座会话，严禁查 hasActiveBindSession 或调用国内 loadBindCode
  useEffect(() => {
    let active = true
    if (open) {
      wasOpenRef.current = true
      hasCancelledForCloseRef.current = false
      const bridge = getIntlBridge()
      if (bridge?.getUnseatedSession) {
        Promise.resolve(bridge.getUnseatedSession())
          .then(unseatedRes => {
            if (!active) return
            if (unseatedRes?.unseated) {
              setEvictOpen(true)
            }
          })
          .catch(err => {
            console.warn('[IntlDeviceBindModal] 检查国际版未入座会话失败:', err)
          })
      }
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false
      clientSeqRef.current += 1
      latestRequestIdRef.current = null
      cancelPendingOAuthOnClose()
      setStep('select')
      setPhase('idle')
      setError(null)
      setOtpCode('')
      setInvitationCode('')
      setSendingOtp(false)
      setVerifyingOtp(false)
    }
    return () => {
      active = false
    }
  }, [open, cancelPendingOAuthOnClose])

  // 组件卸载时若仍处于打开状态，主动释放挂起端口
  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        cancelPendingOAuthOnClose()
      }
    }
  }, [cancelPendingOAuthOnClose])

  // 订阅主进程推送的国际版登录阶段事件与孤立深链失效事件
  useEffect(() => {
    if (!open) return
    const bridge = getIntlBridge()
    if (!bridge?.onIntlAuthEvent) return

    const unsubscribe = bridge.onIntlAuthEvent(event => {
      if (!event) return
      if (event.status === 'superseded') return

      if (event.requestId) {
        latestRequestIdRef.current = event.requestId
      }

      if (event.phase === 'committing') {
        setPhase('committing')
        return
      }
      if (event.phase === 'unknown') {
        setPhase('unknown')
        return
      }
      const eventErrCode = (event.error || '').trim().toUpperCase()
      if (eventErrCode === 'LOGIN_SESSION_EXPIRED' || event.status === 'error') {
        const msg = formatIntlErrorMessage(event.error, event.message)
        setStep('select')
        setPhase('idle')
        setError(msg)
        toast.error(msg)
      }
    })

    return () => {
      unsubscribe?.()
    }
  }, [open])

  const redeemPendingInvitationCode = useCallback(async () => {
    const rawInvite = invitationCode.trim()
    if (!rawInvite) return
    const codeCandidate = extractInvitationCodeInput(rawInvite)
    if (!codeCandidate) {
      toast.warning(t('登录成功，但邀请码格式无效，您可以在萤火规则中重新输入'))
      return
    }
    try {
      const redeemRes =
        (await (window.electronAPI as any)?.invitation?.redeem?.(codeCandidate)) ??
        (await (window.electronAPI as any)?.tier?.redeemInvitationCode?.(codeCandidate)) ??
        (await (window.electronAPI as any)?.userTier?.redeemInvitationCode?.(codeCandidate))
      if (redeemRes?.success) {
        toast.success(t('好友邀请奖励兑换成功！'))
      } else if (redeemRes && redeemRes.success === false) {
        const warnMsg = formatIntlErrorMessage(
          redeemRes.error || (redeemRes as any).code,
          redeemRes.message || t('邀请码未生效')
        )
        toast.warning(t('登录成功，但{msg}', { msg: warnMsg }))
      }
    } catch (redeemErr) {
      console.warn('[IntlDeviceBindModal] 登录后自动兑换邀请码异常:', redeemErr)
    }
  }, [invitationCode])

  const completeIntlLogin = useCallback(
    async (user?: IntlAuthResult['user']) => {
      if (onAuthCompleted) {
        const outcome = await onAuthCompleted()
        if (outcome === 'switching') {
          setForceAccountPicker(false)
          setPhase('idle')
          return
        }
        if (outcome === 'error') {
          setStep('select')
          setPhase('idle')
          const errMsg = t('区域确认失败，请稍后重试')
          setError(errMsg)
          toast.error(errMsg)
          return
        }
      }
      setForceAccountPicker(false)
      setStep('success')
      setPhase('idle')
      toast.success(t('登录成功！'))
      if (user?.ref_code) {
        useTierStore.setState({ refCode: user.ref_code })
      }
      await redeemPendingInvitationCode()
      await syncFromCloud().catch(syncErr => {
        console.warn('[IntlDeviceBindModal] 国际版登录后同步云端权益失败:', syncErr)
      })
      closeTimerRef.current = setTimeout(() => {
        onOpenChange(false)
      }, 1200)
    },
    [onAuthCompleted, onOpenChange, redeemPendingInvitationCode, syncFromCloud]
  )

  const handleStartIntlOAuth = async (provider: IntlOAuthProvider) => {
    const bridge = getIntlBridge()
    if (!bridge?.startIntlOAuth) {
      setError(t('登录服务暂未就绪，请稍后重试'))
      return
    }

    const seq = ++clientSeqRef.current
    latestRequestIdRef.current = null
    setStep('waiting')
    setPhase('waiting')
    setError(null)

    const shouldForcePicker = forceAccountPicker && (provider === 'google' || provider === 'azure')

    try {
      const res = await bridge.startIntlOAuth(
        shouldForcePicker ? { provider, forceAccountPicker: true } : { provider }
      )

      if (res?.status === 'superseded') {
        return
      }
      if (seq !== clientSeqRef.current) {
        return
      }
      if (
        res?.requestId &&
        latestRequestIdRef.current &&
        res.requestId !== latestRequestIdRef.current
      ) {
        return
      }
      if (res?.requestId) {
        latestRequestIdRef.current = res.requestId
      }

      if (res?.status === 'cancelled') {
        setStep('select')
        setPhase('idle')
        return
      }

      if (res?.status === 'need_evict') {
        setForceAccountPicker(false)
        setStep('select')
        setPhase('idle')
        setEvictOpen(true)
        return
      }

      if (res?.success && res.status === 'bound') {
        await completeIntlLogin(res.user)
        return
      }

      setStep('select')
      setPhase('idle')
      const msg = formatIntlErrorMessage(
        res?.error || (res?.status === 'timeout' ? 'TIMEOUT' : undefined),
        res?.message
      )
      setError(msg)
    } catch (err) {
      console.warn('[IntlDeviceBindModal] 发起国际版 OAuth 登录异常:', err)
      if (seq !== clientSeqRef.current) return
      setStep('select')
      setPhase('idle')
      setError(formatIntlErrorMessage(undefined))
    }
  }

  const handleReopenBrowser = async () => {
    const bridge = getIntlBridge()
    if (!bridge?.reopenIntlOAuthBrowser) return
    try {
      const res = await bridge.reopenIntlOAuthBrowser()
      if (res && !res.success) {
        const msg = formatIntlErrorMessage(res.error || 'LOGIN_SESSION_EXPIRED', res.message)
        setStep('select')
        setPhase('idle')
        setError(msg)
      }
    } catch (err) {
      console.warn('[IntlDeviceBindModal] 重新打开国际版登录浏览器异常:', err)
      setError(formatIntlErrorMessage(undefined))
    }
  }

  const handleCancelWaiting = async () => {
    clientSeqRef.current += 1
    latestRequestIdRef.current = null
    setStep('select')
    setPhase('idle')
    setError(null)
    const bridge = getIntlBridge()
    if (bridge?.cancelIntlOAuth) {
      try {
        await bridge.cancelIntlOAuth()
      } catch (err) {
        console.warn('[IntlDeviceBindModal] 取消国际版浏览器登录失败:', err)
      }
    }
  }

  const handleSendIntlOtp = async () => {
    const cleanEmail = email.trim()
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      const msg = t('请输入格式正确的邮箱地址')
      setError(msg)
      toast.error(msg)
      return
    }

    const bridge = getIntlBridge()
    if (!bridge?.sendIntlEmailOtp) {
      setError(t('登录服务暂未就绪，请稍后重试'))
      return
    }

    setSendingOtp(true)
    setError(null)
    try {
      const res = await bridge.sendIntlEmailOtp({ email: cleanEmail })
      if (res?.success) {
        toast.success(t('验证码已发送至您的邮箱，请注意查收'))
        setCooldown(res.cooldown_seconds || 60)
      } else {
        const errCode = (res?.error || '').trim().toUpperCase()
        if (
          errCode === 'OTP_COOLDOWN' &&
          typeof res?.cooldown_seconds === 'number' &&
          res.cooldown_seconds > 0
        ) {
          setCooldown(res.cooldown_seconds)
        }
        const msg = formatIntlErrorMessage(res?.error, res?.message)
        setError(msg)
        toast.error(msg)
      }
    } catch (err) {
      console.warn('[IntlDeviceBindModal] 发送国际版邮箱验证码异常:', err)
      const msg = formatIntlErrorMessage(undefined)
      setError(msg)
      toast.error(msg)
    } finally {
      setSendingOtp(false)
    }
  }

  const handleVerifyIntlOtp = async () => {
    const cleanEmail = email.trim()
    const cleanOtp = otpCode.trim()

    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      const msg = t('请输入格式正确的邮箱地址')
      setError(msg)
      toast.error(msg)
      return
    }
    if (!cleanOtp || cleanOtp.length < 6) {
      const msg = t('请输入 6 位数字验证码')
      setError(msg)
      toast.error(msg)
      return
    }

    const bridge = getIntlBridge()
    if (!bridge?.verifyIntlEmailOtp) {
      setError(t('登录服务暂未就绪，请稍后重试'))
      return
    }

    const seq = ++clientSeqRef.current
    setVerifyingOtp(true)
    setError(null)
    try {
      const res = await bridge.verifyIntlEmailOtp({ email: cleanEmail, code: cleanOtp })
      if (res?.status === 'superseded' || seq !== clientSeqRef.current) {
        return
      }
      if (res?.status === 'need_evict') {
        setForceAccountPicker(false)
        setEvictOpen(true)
        return
      }
      if (res?.success && res.status === 'bound') {
        await completeIntlLogin(res.user)
        return
      }

      const errCode = (res?.error || '').trim().toUpperCase()
      if (
        errCode === 'INVALID_CODE' ||
        errCode === 'CODE_EXPIRED' ||
        errCode === 'INVALID_OTP' ||
        errCode === 'OTP_EXPIRED'
      ) {
        setOtpCode('')
      }
      const msg = formatIntlErrorMessage(res?.error, res?.message)
      setError(msg)
    } catch (err) {
      console.warn('[IntlDeviceBindModal] 校验国际版邮箱验证码异常:', err)
      if (seq !== clientSeqRef.current) return
      setError(formatIntlErrorMessage(undefined))
    } finally {
      setVerifyingOtp(false)
      setPhase('idle')
    }
  }

  const isCommittingOrUnknown = phase === 'committing' || phase === 'unknown'

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) {
          cancelPendingOAuthOnClose()
          if (step === 'success' || (allowClose && !switchingNotice)) {
            onOpenChange(false)
          }
        }
      }}
    >
      <DialogContent
        data-testid="device-bind-modal"
        className={`sm:max-w-md p-6 bg-card text-card-foreground border-border/80 shadow-2xl select-none ${
          allowClose && !switchingNotice ? '' : '[&>button:last-child]:hidden'
        }`}
        onPointerDownOutside={e => {
          if (!allowClose || switchingNotice) e.preventDefault()
        }}
        onEscapeKeyDown={e => {
          if (!allowClose || switchingNotice) e.preventDefault()
        }}
      >
        {regionTabHeader}
        <DialogHeader className="text-center sm:text-center space-y-1">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-1">
            <Globe className="w-6 h-6" />
          </div>
          <DialogTitle className="text-lg font-bold tracking-tight">{t('登录账号')}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {t('登录以同步您的权益与多台设备')}
          </DialogDescription>
        </DialogHeader>

        {!switchingNotice && step === 'select' && (
          <div className="flex flex-col py-2 space-y-3" data-testid="intl-login-select-panel">
            {error && (
              <div
                data-testid="intl-auth-error"
                className="p-2.5 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="space-y-2">
              <Button
                type="button"
                variant="outline"
                data-testid="intl-oauth-google-btn"
                className="w-full h-10 text-xs font-semibold justify-center gap-2"
                onClick={() => handleStartIntlOAuth('google')}
                disabled={verifyingOtp || isRegionSubmitting}
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                  />
                </svg>
                {t('使用 Google 账号继续')}
              </Button>
              {INTL_MICROSOFT_OAUTH_ENABLED && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid="intl-oauth-azure-btn"
                  className="w-full h-10 text-xs font-semibold justify-center gap-2"
                  onClick={() => handleStartIntlOAuth('azure')}
                  disabled={verifyingOtp || isRegionSubmitting}
                >
                  <svg className="w-4 h-4 shrink-0" viewBox="0 0 21 21" aria-hidden="true">
                    <rect x="1" y="1" width="9" height="9" fill="#F25022" />
                    <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
                    <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
                    <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
                  </svg>
                  {t('使用 Microsoft 账号继续')}
                </Button>
              )}
              <div className="space-y-1">
                <Button
                  type="button"
                  variant="outline"
                  data-testid="intl-oauth-github-btn"
                  className="w-full h-10 text-xs font-semibold justify-center gap-2"
                  onClick={() => handleStartIntlOAuth('github')}
                  disabled={verifyingOtp || isRegionSubmitting}
                >
                  <svg
                    className="w-4 h-4 shrink-0"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      clipRule="evenodd"
                      d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
                    />
                  </svg>
                  {t('使用 GitHub 账号继续')}
                </Button>
                {forceAccountPicker && (
                  <p
                    data-testid="intl-github-switch-hint"
                    className="text-[11px] text-muted-foreground text-center px-1"
                  >
                    {t('如仍进入原账号，请先在浏览器退出该账号或换一个浏览器')}
                  </p>
                )}
              </div>
            </div>

            {isEmailOtpEnabled && (
              <div className="space-y-3 pt-1" data-testid="intl-email-otp-section">
                <div className="relative flex items-center py-1">
                  <div className="flex-grow border-t border-border/60" />
                  <span className="mx-3 shrink-0 text-[11px] text-muted-foreground">
                    {t('使用邮箱验证码登录')}
                  </span>
                  <div className="flex-grow border-t border-border/60" />
                </div>

                <div className="space-y-2.5">
                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      <Mail className="w-3.5 h-3.5 text-muted-foreground" />
                      {t('邮箱地址')}
                    </label>
                    <Input
                      data-testid="intl-email-input"
                      type="email"
                      placeholder={t('请输入常用邮箱地址')}
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      disabled={verifyingOtp}
                      className="text-xs h-9"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-foreground">
                      {t('邮箱验证码')}
                    </label>
                    <div className="flex gap-2">
                      <Input
                        data-testid="intl-otp-input"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        placeholder={t('6 位数字验证码')}
                        value={otpCode}
                        onChange={e => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        disabled={verifyingOtp}
                        className="text-xs h-9 font-mono tracking-widest flex-1"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="intl-send-otp-btn"
                        onClick={handleSendIntlOtp}
                        disabled={sendingOtp || cooldown > 0 || verifyingOtp}
                        className="text-xs h-9 shrink-0 px-3"
                      >
                        {sendingOtp ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1" />
                        ) : cooldown > 0 ? (
                          t('{count} 秒后重发', { count: cooldown })
                        ) : (
                          t('获取验证码')
                        )}
                      </Button>
                    </div>
                  </div>

                  <Button
                    type="button"
                    data-testid="intl-verify-otp-btn"
                    onClick={handleVerifyIntlOtp}
                    disabled={
                      verifyingOtp ||
                      isRegionSubmitting ||
                      !email.trim() ||
                      otpCode.trim().length < 6
                    }
                    className="w-full h-9 text-xs font-bold"
                  >
                    {verifyingOtp ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                        {phase === 'unknown' ? t('网络较慢，正在确认登录结果') : t('正在登录...')}
                      </>
                    ) : (
                      t('登录')
                    )}
                  </Button>
                </div>
              </div>
            )}

            {/* 好友邀请码（选填，对齐国内版体验；登录成功后自动兑换，失败不阻断登录） */}
            <div className="space-y-1.5 pt-2 border-t border-border/40">
              <label className="text-xs font-semibold text-foreground flex items-center gap-1">
                <Gift className="w-3.5 h-3.5 text-primary" />
                {t('好友邀请码 (选填)')}
              </label>
              <Input
                data-testid="intl-invitation-code-input"
                type="text"
                placeholder={t('选填：输入好友的 8 位或 16 位邀请码或邀请链接')}
                value={invitationCode}
                onChange={e => setInvitationCode(e.target.value)}
                disabled={verifyingOtp || isRegionSubmitting}
                className="text-xs h-9 font-mono"
              />
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {t('填写好友邀请码，双方均可额外获赠萤火奖励')}
              </p>
            </div>
          </div>
        )}

        {!switchingNotice && step === 'waiting' && (
          <div
            data-testid="intl-oauth-waiting-panel"
            className="flex flex-col items-center justify-center py-6 space-y-4 text-center"
          >
            <RefreshCw className="w-8 h-8 animate-spin text-primary" />
            <div className="space-y-1">
              <div className="text-sm font-semibold text-foreground" data-testid="intl-phase-title">
                {phase === 'unknown'
                  ? t('网络较慢，正在确认登录结果')
                  : phase === 'committing'
                    ? t('登录处理中，请稍候')
                    : t('正在等待浏览器完成登录...')}
              </div>
              <p className="text-xs text-muted-foreground">
                {phase === 'unknown'
                  ? t('请稍候，正在自动确认您的登录状态...')
                  : phase === 'committing'
                    ? t('已收到浏览器授权，正在完成账号登录...')
                    : t('请在已打开的浏览器窗口中完成授权，完成后将自动返回应用')}
              </p>
            </div>

            <div className="flex items-center gap-2 pt-2 w-full">
              <Button
                type="button"
                variant="outline"
                data-testid="intl-cancel-oauth-btn"
                className="flex-1 text-xs h-9"
                onClick={handleCancelWaiting}
                disabled={isCommittingOrUnknown}
              >
                {t('取消')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                data-testid="intl-reopen-browser-btn"
                className="flex-1 text-xs h-9"
                onClick={handleReopenBrowser}
                disabled={isCommittingOrUnknown}
              >
                <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
                {t('重新打开浏览器')}
              </Button>
            </div>
          </div>
        )}

        {switchingNotice}

        {step === 'success' && !switchingNotice && (
          <div
            data-testid="bind-success-badge"
            className="flex flex-col items-center justify-center py-8 space-y-3 animate-in fade-in zoom-in-95"
          >
            <CheckCircle2 className="w-16 h-16 text-emerald-500" />
            <span className="text-base font-bold text-foreground">{t('登录成功')}</span>
            <span className="text-xs text-muted-foreground">
              {t('正在同步您的权益并进入软件...')}
            </span>
          </div>
        )}

        {step !== 'success' && !switchingNotice && footerExtra}
      </DialogContent>

      {/* 席位已满换绑弹窗（国际版绝不调用国内 loadBindCode） */}
      <DeviceEvictDialog
        open={evictOpen}
        onOpenChange={nextOpen => {
          setEvictOpen(nextOpen)
        }}
        onSwitchAccount={() => {
          setForceAccountPicker(true)
          setStep('select')
          setPhase('idle')
          setError(null)
        }}
        onEvictedSuccess={async () => {
          if (onAuthCompleted) {
            const outcome = await onAuthCompleted()
            if (outcome === 'switching') {
              setForceAccountPicker(false)
              setPhase('idle')
              return
            }
            if (outcome === 'error') {
              setStep('select')
              setPhase('idle')
              const errMsg = t('区域确认失败，请稍后重试')
              setError(errMsg)
              toast.error(errMsg)
              return
            }
          }
          setForceAccountPicker(false)
          setStep('success')
          setPhase('idle')
          toast.success(t('设备替换成功，已完成登录！'))
          await redeemPendingInvitationCode()
          await syncFromCloud().catch(syncErr => {
            console.warn('[IntlDeviceBindModal] 设备替换后同步云端权益失败:', syncErr)
          })
          closeTimerRef.current = setTimeout(() => {
            onOpenChange(false)
          }, 1200)
        }}
      />
    </Dialog>
  )
}
