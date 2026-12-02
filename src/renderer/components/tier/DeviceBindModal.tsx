import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import {
  Smartphone,
  RefreshCw,
  CheckCircle2,
  ShieldCheck,
  Laptop,
  AlertCircle,
  Mail,
  Gift,
  MessageSquareText,
  ArrowLeft,
  ExternalLink,
  Globe
} from 'lucide-react'
import { useTierStore } from '../../stores/tier-store'
import { useConfigStore } from '../../stores/config-store'
import { toast } from '../common/Toast'
import { DeviceEvictDialog } from './DeviceEvictDialog'
import { extractInvitationCodeInput } from '../../lib/marketing-link'
import { getAppRegion } from '../../lib/app-region'
import { t } from '@app/languages'

const oaQrImageUrl = new URL('../../assets/official-account-qr.jpg', import.meta.url).href
const OA_ACCOUNT_NAME = '萤核智能文件夹'
const OA_FOLLOW_PASSCODE = '7394'
// Phase 1 国内版聚焦公众号口令单一流；邮箱验证码保留在代码中供 Phase 2 阿里云 DirectMail 就绪后开启
const ENABLE_EMAIL_BINDING = false

interface DeviceBindModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

interface BindCodeData {
  code: string
  pollSecret: string
  imageDataUrl: string
  deviceLabel?: string
  platform?: string
  machineIdTail?: string
  expiresAt?: string
}

type BindStep = 'qr_loading' | 'qr_polling' | 'contact_input' | 'submitting' | 'success'
type Stage2ContactTab = 'wechat_oa' | 'email'
type IntlOAuthProvider = 'google' | 'azure' | 'github'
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

function formatIntlErrorMessage(err?: string, fallbackMessage?: string): string {
  if (!err && !fallbackMessage) return t('网络开小差了，请稍后重试')
  if (err === 'INVALID_EMAIL') return t('请输入格式正确的邮箱地址')
  if (err === 'DISPOSABLE_EMAIL_REJECTED' || err === 'DISPOSABLE_DOMAIN') {
    return t('请使用常用个人或工作邮箱，暂不支持临时邮箱')
  }
  if (err === 'EMAIL_UNAVAILABLE') return t('该邮箱当前不可用，请更换其他邮箱或登录方式')
  if (err === 'USER_DELETED') return t('该账号已注销，无法继续登录')
  if (err === 'USER_SUSPENDED') return t('该账号已被停用，如有疑问请联系客服协助')
  if (err === 'EMAIL_ALREADY_BOUND' || err === 'EMAIL_OCCUPIED') {
    return t('该邮箱已被其他账号使用，请使用原登录方式或联系客服协助')
  }
  if (err === 'IDENTITY_CONFLICT') {
    return t('该登录方式与现有账号存在冲突，请使用原登录方式或联系客服协助')
  }
  if (err === 'EMAIL_REQUIRED') {
    return t('未获取到账号邮箱，请使用邮箱验证码或更换其他登录方式')
  }
  if (err === 'LOGIN_SESSION_EXPIRED' || err === 'SESSION_EXPIRED') {
    return t('登录已失效，请重新登录')
  }
  if (err === 'BUSY' || err === 'CONCURRENT_LOCK_RETRY') return t('登录处理中，请稍候')
  if (
    err === 'RATE_LIMIT_EXCEEDED' ||
    err === 'SMTP_RATE_LIMITED' ||
    err === 'SMTP_UNAVAILABLE' ||
    err === 'RESEND_RATE_LIMITED' ||
    err === 'EMAIL_SERVICE_BUSY' ||
    (err && /^(429|5\d\d)$/.test(err))
  ) {
    return t('验证码发送服务暂时繁忙，建议直接使用 Google、Microsoft 或 GitHub 登录')
  }
  if (err === 'ACCESS_DENIED' || err === 'OAUTH_CANCELLED' || err === 'TIMEOUT') {
    return t('登录未完成，请重试或换一种方式登录')
  }
  if (err === 'BROWSER_LOGIN_UNAVAILABLE' || err === 'LOOPBACK_AND_DEEPLINK_UNAVAILABLE') {
    return t('浏览器快捷登录受当前系统环境限制，请改用下方邮箱验证码登录')
  }
  if (
    err === 'INVALID_CODE' ||
    err === 'CODE_EXPIRED' ||
    err === 'INVALID_OTP' ||
    err === 'OTP_EXPIRED'
  ) {
    return t('验证码不正确或已过期，请重新获取')
  }
  if (err === 'EMAIL_MISMATCH') {
    return t('当前输入的邮箱与获取验证码的邮箱不一致，请核对后重试')
  }
  if (err === 'MAX_ATTEMPTS_EXCEEDED') return t('验证码错误次数过多，请稍后再试')
  if (err === 'NEED_SEAT' || err === 'SLOT_LIMIT_REACHED') {
    return t('当前账号下的登录设备已达上限，请先移除一台不常用的旧设备')
  }
  if (err === 'EVICT_QUOTA_EXCEEDED') {
    return t('本月自助换绑次数已用完，请替换闲置超过 90 天的旧电脑或联系客服')
  }
  return fallbackMessage || t('网络开小差了，请稍后重试')
}

function formatErrorMessage(err?: string, fallbackMessage?: string): string {
  if (!err && !fallbackMessage) return t('网络开小差了，请点击重试')
  // §3.4 UI 大白话文案映射表（严禁技术术语）
  if (err === 'INVALID_INVITATION_CODE') return t('这个邀请码无效，请核对后再试')
  if (err === 'SELF_INVITATION_FORBIDDEN') return t('不能使用自己的邀请码哦')
  if (err === 'MUTUAL_INVITATION_FORBIDDEN') return t('你和该好友已经互相邀请过，不能重复兑换')
  if (err === 'ALREADY_INVITED') return t('这个账号已经使用过邀请资格了')
  if (err === 'DEVICE_GRAPH_OVERLAP_FORBIDDEN' || err === 'DEVICE_ALREADY_CONSUMED') {
    return t('当前设备已使用过邀请奖励或与对方设备存在关联，暂不支持此次兑换')
  }
  if (err === 'INVITATION_CAP_REACHED') return t('该好友的邀请名额已用完')
  if (err === 'INVALID_CODE') return t('验证码不正确，请重新输入')
  if (err === 'CODE_EXPIRED') return t('邮箱验证码已过期，请重新获取')
  if (err === 'SESSION_EXPIRED' || err === 'BIND_SESSION_EXPIRED') {
    return t('微信扫码登录状态已过期，请重新扫码登录')
  }
  if (err === 'REDISPATCH_EXHAUSTED') return t('操作过于频繁或重试次数已达上限，请重新扫码获取')
  if (err === 'MAX_ATTEMPTS_EXCEEDED') return t('验证码错误次数过多，请稍后再试')
  if (err === 'EMAIL_ALREADY_BOUND' || err === 'EMAIL_OCCUPIED')
    return t('该邮箱已绑定其他账号，请更换邮箱后重试')
  if (err === 'NEED_SEAT') return t('当前电脑账号下的登录设备已达上限，请先移除一台不常用的旧设备')
  if (err === 'DEVICE_UNBOUND' || err === 'SESSION_INVALID' || err === 'UNAUTHORIZED') {
    return t('登录状态已失效，请重新登录')
  }
  if (err === 'INVITER_INACTIVE' || err === 'INVITEE_INACTIVE')
    return t('账号状态异常，暂不支持此次兑换')
  if (err === 'RETRY_LATER' || err === 'CONCURRENT_LOCK_RETRY') return t('系统繁忙，请稍后再试')

  // 其他常见错误的大白话处理
  if (err === 'RATE_LIMIT_EXCEEDED') return t('操作过于频繁，请 1 分钟后再试')
  if (err === 'machine_id_missing') return t('未检测到当前电脑硬件标识')
  if (err === 'CLAIM_PENDING') return t('当前二维码正在被其他手机确认，请稍等或点击刷新二维码')
  if (err === 'DISPOSABLE_DOMAIN') return t('请使用常见的个人邮箱，暂不支持临时或一次性邮箱')
  if (err === 'SEAT_FAILED' || err === 'MISSING_SESSION_TOKEN') {
    return fallbackMessage || t('当前电脑登录席位激活失败，请点击重试或刷新二维码')
  }
  if (err === 'EVICT_QUOTA_EXCEEDED') {
    return fallbackMessage || t('本月自助换绑次数已用完，请替换闲置超过 90 天的旧电脑或联系客服')
  }
  return fallbackMessage || err || t('网络开小差了，请点击重试')
}

const IntlDeviceBindModal: React.FC<DeviceBindModalProps> = ({ open, onOpenChange }) => {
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

  // 邮箱验证码状态
  const [email, setEmail] = useState<string>('')
  const [otpCode, setOtpCode] = useState<string>('')
  const [sendingOtp, setSendingOtp] = useState<boolean>(false)
  const [verifyingOtp, setVerifyingOtp] = useState<boolean>(false)
  const [cooldown, setCooldown] = useState<number>(0)

  const cooldownTimerRef = useRef<NodeJS.Timeout | null>(null)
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
        console.warn('[DeviceBindModal] 关闭弹窗释放登录端口失败:', err)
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
            console.warn('[DeviceBindModal] 检查国际版未入座会话失败:', err)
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
      if (event.error === 'LOGIN_SESSION_EXPIRED' || event.status === 'error') {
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

  const completeIntlLogin = useCallback(
    async (user?: IntlAuthResult['user']) => {
      setForceAccountPicker(false)
      setStep('success')
      setPhase('idle')
      toast.success(t('登录成功！'))
      if (user?.ref_code) {
        useTierStore.setState({ refCode: user.ref_code })
      }
      await syncFromCloud().catch(syncErr => {
        console.warn('[DeviceBindModal] 国际版登录后同步云端权益失败:', syncErr)
      })
      setTimeout(() => {
        onOpenChange(false)
      }, 1200)
    },
    [onOpenChange, syncFromCloud]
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
    } catch (err: any) {
      if (seq !== clientSeqRef.current) return
      setStep('select')
      setPhase('idle')
      setError(formatIntlErrorMessage(undefined, err?.message))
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
    } catch (err: any) {
      setError(formatIntlErrorMessage(undefined, err?.message))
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
        console.warn('[DeviceBindModal] 取消国际版浏览器登录失败:', err)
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
        const msg = formatIntlErrorMessage(res?.error, res?.message)
        setError(msg)
        toast.error(msg)
      }
    } catch (err: any) {
      const msg = formatIntlErrorMessage(undefined, err?.message)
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

      if (
        res?.error === 'INVALID_CODE' ||
        res?.error === 'CODE_EXPIRED' ||
        res?.error === 'INVALID_OTP' ||
        res?.error === 'OTP_EXPIRED'
      ) {
        setOtpCode('')
      }
      const msg = formatIntlErrorMessage(res?.error, res?.message)
      setError(msg)
    } catch (err: any) {
      if (seq !== clientSeqRef.current) return
      setError(formatIntlErrorMessage(undefined, err?.message))
    } finally {
      setVerifyingOtp(false)
    }
  }

  const isCommittingOrUnknown = phase === 'committing' || phase === 'unknown'

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) {
          cancelPendingOAuthOnClose()
          if (step === 'success') {
            onOpenChange(false)
          }
        }
      }}
    >
      <DialogContent
        data-testid="device-bind-modal"
        className="sm:max-w-md p-6 bg-card text-card-foreground border-border/80 shadow-2xl [&>button:last-child]:hidden select-none"
        onPointerDownOutside={e => e.preventDefault()}
        onEscapeKeyDown={e => e.preventDefault()}
      >
        <DialogHeader className="text-center sm:text-center space-y-1">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-1">
            <Globe className="w-6 h-6" />
          </div>
          <DialogTitle className="text-lg font-bold tracking-tight">{t('登录账号')}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {t('登录以同步您的权益与多台设备')}
          </DialogDescription>
        </DialogHeader>

        {step === 'select' && (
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
                className="w-full h-10 text-xs font-semibold justify-center"
                onClick={() => handleStartIntlOAuth('google')}
                disabled={verifyingOtp}
              >
                {t('使用 Google 账号继续')}
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid="intl-oauth-azure-btn"
                className="w-full h-10 text-xs font-semibold justify-center"
                onClick={() => handleStartIntlOAuth('azure')}
                disabled={verifyingOtp}
              >
                {t('使用 Microsoft 账号继续')}
              </Button>
              <div className="space-y-1">
                <Button
                  type="button"
                  variant="outline"
                  data-testid="intl-oauth-github-btn"
                  className="w-full h-10 text-xs font-semibold justify-center"
                  onClick={() => handleStartIntlOAuth('github')}
                  disabled={verifyingOtp}
                >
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
                    disabled={verifyingOtp || !email.trim() || otpCode.trim().length < 6}
                    className="w-full h-9 text-xs font-bold"
                  >
                    {verifyingOtp ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                        {t('正在登录...')}
                      </>
                    ) : (
                      t('登录')
                    )}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {step === 'waiting' && (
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

        {step === 'success' && (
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
          setForceAccountPicker(false)
          setStep('success')
          setPhase('idle')
          toast.success(t('设备替换成功，已完成登录！'))
          await syncFromCloud().catch(syncErr => {
            console.warn('[DeviceBindModal] 设备替换后同步云端权益失败:', syncErr)
          })
          setTimeout(() => {
            onOpenChange(false)
          }, 1200)
        }}
      />
    </Dialog>
  )
}

const CnDeviceBindModal: React.FC<DeviceBindModalProps> = ({ open, onOpenChange }) => {
  // R-20：整店订阅改稳定细粒度 selector（action 引用稳定）
  const syncFromCloud = useTierStore(s => s.syncFromCloud)
  const [step, setStep] = useState<BindStep>('qr_loading')
  const [bindData, setBindData] = useState<BindCodeData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [deviceConsumedInvitation, setDeviceConsumedInvitation] = useState<boolean>(false)
  const [evictOpen, setEvictOpen] = useState<boolean>(false)
  const [pendingSessionToken, setPendingSessionToken] = useState<string>('')

  // 阶段二：二选一联系方式与邀请码输入状态（默认展示「关注公众号填口令」）
  const [contactTab, setContactTab] = useState<Stage2ContactTab>('wechat_oa')
  const [oaPasscode, setOaPasscode] = useState<string>('')
  const [oaQrLoadFailed, setOaQrLoadFailed] = useState<boolean>(false)
  const [email, setEmail] = useState<string>('')
  const [otpCode, setOtpCode] = useState<string>('')
  const [invitationCode, setInvitationCode] = useState<string>('')
  const [sendingOtp, setSendingOtp] = useState<boolean>(false)
  const [cooldown, setCooldown] = useState<number>(0)

  const pollTimerRef = useRef<NodeJS.Timeout | null>(null)
  const cooldownTimerRef = useRef<NodeJS.Timeout | null>(null)
  const loadRequestIdRef = useRef<number>(0)

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  // 倒计时管理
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

  // 启动时检查是否有未完成的断点会话（先查未入席会话，再查待补绑邮箱会话）
  const checkInitialSession = useCallback(async () => {
    try {
      if (window.electronAPI?.deviceBind?.getUnseatedSession) {
        const unseatedRes = await window.electronAPI.deviceBind.getUnseatedSession()
        if (unseatedRes?.unseated && unseatedRes?.sessionToken) {
          setPendingSessionToken(unseatedRes.sessionToken)
          setStep('qr_polling')
          setEvictOpen(true)
          return true
        }
      }
      if (window.electronAPI?.deviceBind?.hasActiveBindSession) {
        const hasSession = await window.electronAPI.deviceBind.hasActiveBindSession()
        if (hasSession) {
          // 查询本机是否已参加过好友邀请活动
          try {
            if (window.electronAPI?.deviceBind?.getStatus) {
              const statusRes = await window.electronAPI.deviceBind.getStatus()
              setDeviceConsumedInvitation(!!statusRes?.device_consumed_invitation)
            }
          } catch (statusErr) {
            console.warn('[DeviceBindModal] 查询设备绑定状态失败:', statusErr)
          }
          setStep('contact_input')
          return true
        }
      }
    } catch (err) {
      console.warn('[DeviceBindModal] 检查初始绑定会话失败，回退为扫码登录:', err)
    }
    return false
  }, [])

  // 获取绑定短凭据与微信官方小程序码
  const loadBindCode = useCallback(
    async (forceRefresh = false) => {
      const currentRequestId = ++loadRequestIdRef.current
      setStep('qr_loading')
      setError(null)
      stopPolling()

      try {
        if (!window.electronAPI?.deviceBind?.createCode) {
          throw new Error('设备绑定接口未就绪')
        }

        // 先查询本机是否已参与过好友邀请活动
        try {
          const statusRes = await window.electronAPI.deviceBind.getStatus()
          setDeviceConsumedInvitation(!!statusRes?.device_consumed_invitation)
        } catch (statusErr) {
          console.warn('[DeviceBindModal] 查询邀请资格状态警告:', statusErr)
        }

        const res = await window.electronAPI.deviceBind.createCode({ forceRefresh })
        if (currentRequestId !== loadRequestIdRef.current || !open) {
          return
        }

        if (!res.success || !res.code || !res.pollSecret) {
          throw new Error(formatErrorMessage(res.error))
        }

        if (!res.imageDataUrl || !res.imageDataUrl.startsWith('data:image/')) {
          throw new Error('微信二维码生成未完成，请点击刷新重试')
        }

        setBindData({
          code: res.code,
          pollSecret: res.pollSecret,
          imageDataUrl: res.imageDataUrl,
          deviceLabel: res.deviceLabel,
          platform: res.platform,
          machineIdTail: res.machineIdTail,
          expiresAt: res.expiresAt
        })
        setStep('qr_polling')

        // 启动轮询检查设备认领与席位入座结果
        pollTimerRef.current = setInterval(async () => {
          if (currentRequestId !== loadRequestIdRef.current || !open) {
            stopPolling()
            return
          }
          try {
            if (!window.electronAPI?.deviceBind?.pollResult) return
            const pollRes = await window.electronAPI.deviceBind.pollResult({
              code: res.code!,
              pollSecret: res.pollSecret!
            })

            if (pollRes?.success) {
              if (pollRes.status === 'bound' && pollRes.seated !== false) {
                stopPolling()
                setStep('success')
                toast.success(t('微信设备绑定成功！'))
                if (pollRes.user?.ref_code) {
                  useTierStore.setState({ refCode: pollRes.user.ref_code })
                }
                await syncFromCloud().catch(syncErr => {
                  console.warn('[DeviceBindModal] 绑定成功后同步云端权益失败:', syncErr)
                })
                setTimeout(() => {
                  onOpenChange(false)
                }, 1200)
              } else if (pollRes.status === 'need_evict') {
                stopPolling()
                setPendingSessionToken(pollRes.device_token || '')
                setEvictOpen(true)
              } else if (pollRes.status === 'requires_email_binding') {
                stopPolling()
                setStep('contact_input')
              }
            } else if (pollRes?.error === 'CODE_EXPIRED' || pollRes?.status === 'expired') {
              stopPolling()
              setError(t('二维码已过期，请点击刷新二维码重试'))
            } else if (pollRes?.status === 'error' || pollRes?.error) {
              stopPolling()
              setError(formatErrorMessage(pollRes.error, pollRes.message))
            }
          } catch (pollErr) {
            console.warn('[DeviceBindModal] 轮询绑定状态网络波动，将自动重试:', pollErr)
          }
        }, 2500)
      } catch (err: any) {
        if (currentRequestId === loadRequestIdRef.current && open) {
          setError(formatErrorMessage(undefined, err?.message))
          setStep('qr_polling')
        }
      }
    },
    [open, onOpenChange, stopPolling, syncFromCloud]
  )

  useEffect(() => {
    if (open) {
      checkInitialSession().then(resumed => {
        if (!resumed) {
          loadBindCode()
        }
      })
    } else {
      stopPolling()
      setBindData(null)
      setError(null)
      setStep('qr_loading')
      setContactTab('wechat_oa')
      setOaPasscode('')
      setOaQrLoadFailed(false)
    }
    return () => {
      stopPolling()
    }
  }, [open, loadBindCode, stopPolling, checkInitialSession])

  // 发送邮箱验证码
  const handleSendOtp = async () => {
    const cleanEmail = email.trim()
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      toast.error(t('请输入格式正确的邮箱地址'))
      return
    }

    setSendingOtp(true)
    setError(null)
    try {
      const res = await window.electronAPI.deviceBind.sendEmailOtp({ email: cleanEmail })
      if (res?.success) {
        toast.success(t('验证码已发送至您的邮箱，请注意查收'))
        setCooldown(res.cooldown_seconds || 60)
      } else {
        if (
          res?.error === 'SESSION_EXPIRED' ||
          res?.error === 'BIND_SESSION_EXPIRED' ||
          res?.error === 'UNAUTHORIZED'
        ) {
          toast.error(t('微信扫码状态已过期，请重新扫码登录'))
          setError(t('微信扫码状态已过期，请重新扫码登录'))
          if (window.electronAPI?.deviceBind?.resetToQr) {
            await window.electronAPI.deviceBind.resetToQr()
          }
          loadBindCode(true)
          return
        }
        toast.error(formatErrorMessage(res?.error, res?.message))
        setError(formatErrorMessage(res?.error, res?.message))
      }
    } catch (err: any) {
      toast.error(formatErrorMessage(err?.message))
    } finally {
      setSendingOtp(false)
    }
  }

  // 统一处理阶段二激活结果（公众号口令 / 邮箱验证共用）
  const finishStage2Activation = async (
    res:
      | {
          success?: boolean
          status?: string
          device_token?: string
          error?: string
          message?: string
          invitation_result?: { success?: boolean; message?: string }
        }
      | null
      | undefined,
    cleanInvite: string,
    successPrefix: string
  ) => {
    if (res?.success && res.status === 'need_evict') {
      setPendingSessionToken(res.device_token || '')
      setStep('qr_polling')
      setEvictOpen(true)
      return
    }

    if (res?.success && res.status === 'active') {
      if (cleanInvite && res.invitation_result) {
        if (res.invitation_result.success) {
          toast.success(t('账号激活成功！好友邀请奖励已发放至您的账户'))
        } else {
          const invMsg = formatErrorMessage(
            (res.invitation_result as any)?.code,
            res.invitation_result.message || t('邀请码未生效')
          )
          toast.warning(t('账号激活成功，但{msg}', { msg: invMsg }))
        }
      } else {
        toast.success(t('账号激活与设备绑定成功！'))
      }

      setStep('success')
      await syncFromCloud().catch(syncErr => {
        console.warn('[DeviceBindModal] 激活后同步云端权益失败:', syncErr)
      })
      setTimeout(() => {
        onOpenChange(false)
      }, 1200)
      return
    }

    if (res?.error === 'SESSION_EXPIRED' || res?.error === 'BIND_SESSION_EXPIRED') {
      toast.error(t('微信扫码状态已过期，请重新扫码登录'))
      setError(t('微信扫码状态已过期，请重新扫码登录'))
      if (window.electronAPI?.deviceBind?.resetToQr) {
        await window.electronAPI.deviceBind.resetToQr()
      }
      loadBindCode(true)
      return
    }

    setError(formatErrorMessage(res?.error, res?.message))
    setStep('contact_input')
  }

  // 返回重新扫码（重置会话并刷新二维码）
  const handleResetToQr = async () => {
    stopPolling()
    setError(null)
    setOaPasscode('')
    setOtpCode('')
    if (window.electronAPI?.deviceBind?.resetToQr) {
      await window.electronAPI.deviceBind.resetToQr()
    }
    loadBindCode(true)
  }

  // 提交公众号口令完成激活
  const handleSubmitOaContact = async () => {
    const cleanPasscode = oaPasscode.replace(/\s+/g, '')
    const cleanInvite = extractInvitationCodeInput(invitationCode) || ''

    if (cleanPasscode !== OA_FOLLOW_PASSCODE) {
      setError(
        t('口令不正确，请扫码关注公众号「{name}」后输入自动回复中的 4 位数字口令', {
          name: OA_ACCOUNT_NAME
        })
      )
      toast.error(t('口令不正确，请核对公众号自动回复'))
      return
    }

    setStep('submitting')
    setError(null)

    try {
      const res = await window.electronAPI.deviceBind.completeOaContactBinding({
        invitationCode: cleanInvite || undefined
      })
      await finishStage2Activation(res, cleanInvite, t('公众号验证成功！'))
    } catch (err: any) {
      setError(formatErrorMessage(err?.message))
      setStep('contact_input')
    }
  }

  // 提交完成绑定
  const handleSubmitEmailBinding = async () => {
    const cleanEmail = email.trim()
    const cleanOtp = otpCode.trim()
    const cleanInvite = extractInvitationCodeInput(invitationCode) || ''

    if (!cleanEmail || !cleanEmail.includes('@')) {
      toast.error(t('请输入正确的常用邮箱'))
      return
    }
    if (!cleanOtp || cleanOtp.length < 6) {
      toast.error(t('请输入 6 位邮箱验证码'))
      return
    }

    setStep('submitting')
    setError(null)

    try {
      const res = await window.electronAPI.deviceBind.completeEmailBinding({
        email: cleanEmail,
        code: cleanOtp,
        invitationCode: cleanInvite || undefined
      })
      await finishStage2Activation(res, cleanInvite, t('邮箱绑定成功！'))
    } catch (err: any) {
      setError(formatErrorMessage(err?.message))
      setStep('contact_input')
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        // 严格硬门控守则：未绑定成功前严禁通过任何外部途径关闭
        if (step === 'success' && !nextOpen) {
          onOpenChange(false)
        }
      }}
    >
      <DialogContent
        data-testid="device-bind-modal"
        className="sm:max-w-md p-6 bg-card text-card-foreground border-border/80 shadow-2xl [&>button:last-child]:hidden select-none"
        onPointerDownOutside={e => e.preventDefault()}
        onEscapeKeyDown={e => e.preventDefault()}
      >
        <DialogHeader className="text-center sm:text-center space-y-1">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-1">
            {step === 'contact_input' || step === 'submitting' ? (
              <MessageSquareText className="w-6 h-6 text-primary" />
            ) : (
              <Smartphone className="w-6 h-6" />
            )}
          </div>
          <DialogTitle className="text-lg font-bold tracking-tight">
            {step === 'contact_input' || step === 'submitting'
              ? ENABLE_EMAIL_BINDING
                ? t('关注公众号或绑定邮箱 · 完成账号激活')
                : t('关注公众号 · 完成账号激活')
              : t('微信扫码登录 · 绑定当前电脑')}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {step === 'contact_input' || step === 'submitting'
              ? ENABLE_EMAIL_BINDING
                ? t('任选一种方式即可进入软件，后续重要升级与福利通知不错过')
                : t('关注官方公众号获取 4 位数字口令，重要升级与福利通知不错过')
              : t('使用微信扫描小程序码，同一账号支持在多台设备间共享权益')}
          </DialogDescription>
        </DialogHeader>

        {/* 阶段一：微信小程序扫码 */}
        {(step === 'qr_loading' || step === 'qr_polling') && (
          <div className="flex flex-col items-center justify-center py-2 space-y-4">
            <div className="relative w-64 h-64 rounded-2xl border border-border/60 bg-white flex items-center justify-center overflow-hidden shadow-inner p-2">
              {step === 'qr_loading' && (
                <div className="flex flex-col items-center gap-2 text-muted-foreground text-xs">
                  <RefreshCw className="w-6 h-6 animate-spin text-primary" />
                  <span>{t('正在生成微信专属二维码...')}</span>
                </div>
              )}

              {step === 'qr_polling' && error && (
                <div className="flex flex-col items-center p-4 text-center gap-2">
                  <AlertCircle className="w-8 h-8 text-destructive" />
                  <span className="text-xs text-destructive font-medium">{error}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2 text-xs h-8"
                    onClick={() => loadBindCode(true)}
                  >
                    <RefreshCw className="w-3.5 h-3.5 mr-1" /> {t('重试')}
                  </Button>
                </div>
              )}

              {step === 'qr_polling' && !error && bindData?.imageDataUrl && (
                <div className="flex flex-col items-center justify-center w-full h-full">
                  <img
                    data-testid="bind-qr-image"
                    src={bindData.imageDataUrl}
                    alt={t('微信扫码绑定')}
                    className="w-56 h-56 object-contain"
                  />
                </div>
              )}
            </div>

            {bindData?.code && (
              <div className="w-full space-y-2">
                <div className="flex items-center justify-between px-3 py-2 bg-muted/40 rounded-lg border border-border/50 text-xs">
                  <div className="flex items-center gap-1.5 text-muted-foreground">
                    <ShieldCheck className="w-4 h-4 text-primary" />
                    <span>{t('设备校验码:')}</span>
                  </div>
                  <span
                    data-testid="bind-code-text"
                    className="font-mono font-bold tracking-widest text-primary text-sm"
                  >
                    {bindData.code}
                  </span>
                </div>

                <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-muted-foreground/80">
                  <div className="flex items-center gap-1">
                    <Laptop className="w-3.5 h-3.5" />
                    <span>{bindData.deviceLabel || t('当前电脑')}</span>
                  </div>
                  <span>
                    {t('尾号: ...')}
                    {bindData.machineIdTail || '----'}
                  </span>
                </div>
              </div>
            )}

            <div className="flex flex-col items-center justify-center pt-2 border-t border-border/40 gap-2 w-full">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-xs text-muted-foreground hover:text-foreground h-8 px-4"
                onClick={() => loadBindCode(true)}
                disabled={step === 'qr_loading'}
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 mr-1.5 ${step === 'qr_loading' ? 'animate-spin' : ''}`}
                />
                {t('刷新二维码')}
              </Button>
            </div>
          </div>
        )}

        {/* 阶段二：二选一联系方式激活（默认：关注公众号填口令 / 备选：邮箱验证码）与邀请码填报 */}
        {(step === 'contact_input' || step === 'submitting') && (
          <div className="flex flex-col py-2 space-y-3.5">
            {error && (
              <div className="p-2.5 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* 联系方式二选一切换栏 (Phase 2 待阿里云 DirectMail 就绪后开启) */}
            {ENABLE_EMAIL_BINDING && (
              <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-muted/70 border border-border/60">
                <button
                  type="button"
                  data-testid="tab-wechat-oa"
                  disabled={step === 'submitting'}
                  onClick={() => {
                    setContactTab('wechat_oa')
                    setError(null)
                  }}
                  className={`h-8 rounded-md text-xs font-semibold transition-all ${
                    contactTab === 'wechat_oa'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('关注公众号填口令')}
                </button>
                <button
                  type="button"
                  data-testid="tab-email-otp"
                  disabled={step === 'submitting'}
                  onClick={() => {
                    setContactTab('email')
                    setError(null)
                  }}
                  className={`h-8 rounded-md text-xs font-semibold transition-all ${
                    contactTab === 'email'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('邮箱验证码')}
                </button>
              </div>
            )}

            {(!ENABLE_EMAIL_BINDING || contactTab === 'wechat_oa') && (
              <div className="space-y-3" data-testid="panel-wechat-oa">
                <div className="flex items-center gap-3.5 p-3 rounded-xl bg-muted/40 border border-border/60">
                  <div className="w-28 h-28 shrink-0 rounded-lg bg-white p-1.5 border border-border/50 flex items-center justify-center overflow-hidden">
                    {oaQrLoadFailed ? (
                      <div className="text-[11px] text-center text-muted-foreground leading-snug px-1">
                        {t('二维码加载失败，请在微信搜索关注“{name}”', { name: OA_ACCOUNT_NAME })}
                      </div>
                    ) : (
                      <img
                        src={oaQrImageUrl}
                        alt={t('{name}公众号二维码', { name: OA_ACCOUNT_NAME })}
                        className="w-full h-full object-contain"
                        onError={() => {
                          setOaQrLoadFailed(true)
                        }}
                      />
                    )}
                  </div>
                  <div className="space-y-1.5 text-xs leading-relaxed">
                    <div className="font-semibold text-foreground">
                      {t('微信扫码关注「{name}」', { name: OA_ACCOUNT_NAME })}
                    </div>
                    <p className="text-muted-foreground text-[11px]">
                      {t(
                        '关注后点击：私信，查看欢迎消息中的 4 位数字口令（也可在公众号内回复“口令”获取）'
                      )}
                    </p>
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-semibold text-foreground">
                    {t('4 位数字口令')}
                  </label>
                  <Input
                    data-testid="oa-passcode-input"
                    type="text"
                    inputMode="numeric"
                    maxLength={4}
                    placeholder={t('输入公众号回复的 4 位数字口令')}
                    value={oaPasscode}
                    onChange={e => setOaPasscode(e.target.value.replace(/\D/g, '').slice(0, 4))}
                    disabled={step === 'submitting'}
                    className="text-xs h-9 font-mono tracking-widest"
                  />
                </div>
              </div>
            )}

            {ENABLE_EMAIL_BINDING && contactTab === 'email' && (
              <div className="space-y-3" data-testid="panel-email-otp">
                {/* 邮箱输入 */}
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-foreground">{t('常用邮箱')}</label>
                  <Input
                    type="email"
                    placeholder={t('例如 yourname@qq.com / 163.com')}
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    disabled={step === 'submitting'}
                    className="text-xs h-9"
                  />
                </div>

                {/* 验证码输入与获取按钮 */}
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-foreground">{t('邮箱验证码')}</label>
                  <div className="flex gap-2">
                    <Input
                      type="text"
                      maxLength={6}
                      placeholder={t('6 位数字')}
                      value={otpCode}
                      onChange={e => setOtpCode(e.target.value)}
                      disabled={step === 'submitting'}
                      className="text-xs h-9 font-mono tracking-widest flex-1"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleSendOtp}
                      disabled={sendingOtp || cooldown > 0 || step === 'submitting'}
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
              </div>
            )}

            {/* 好友邀请码 (智能墓碑感知) */}
            <div className="space-y-1.5 pt-1 border-t border-border/40">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-foreground flex items-center gap-1">
                  <Gift className="w-3.5 h-3.5 text-primary" />
                  {t('好友邀请码 (选填)')}
                </label>
                {deviceConsumedInvitation ? (
                  <span className="text-[11px] text-muted-foreground">{t('本机已参与过')}</span>
                ) : (
                  <span className="text-[11px] text-primary font-medium">
                    {t('填写可获专属赠送奖励')}
                  </span>
                )}
              </div>
              <Input
                type="text"
                placeholder={
                  deviceConsumedInvitation
                    ? t('本机已参与过好友邀请，无需重复填写')
                    : t('选填：输入好友的 8 位或 16 位邀请码或邀请链接')
                }
                value={invitationCode}
                onChange={e => setInvitationCode(e.target.value)}
                disabled={deviceConsumedInvitation || step === 'submitting'}
                className="text-xs h-9 font-mono"
              />
              {!deviceConsumedInvitation && (
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  {t('填写好友邀请码，双方均可额外获赠萤火奖励')}
                </p>
              )}
            </div>

            {/* 提交激活按钮 */}
            <Button
              type="button"
              data-testid="stage2-submit-btn"
              onClick={
                !ENABLE_EMAIL_BINDING || contactTab === 'wechat_oa'
                  ? handleSubmitOaContact
                  : handleSubmitEmailBinding
              }
              disabled={
                step === 'submitting' ||
                (!ENABLE_EMAIL_BINDING || contactTab === 'wechat_oa'
                  ? !oaPasscode.trim()
                  : !email.trim() || !otpCode.trim())
              }
              className="w-full h-9 mt-2 text-xs font-bold"
            >
              {step === 'submitting' ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                  {t('正在激活账号...')}
                </>
              ) : (
                t('完成绑定并进入软件')
              )}
            </Button>

            {/* 返回重新扫码入口 */}
            <div className="flex items-center justify-center pt-0.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="back-to-qr-btn"
                className="text-xs text-muted-foreground hover:text-foreground h-7 px-3"
                onClick={handleResetToQr}
                disabled={step === 'submitting'}
              >
                <ArrowLeft className="w-3.5 h-3.5 mr-1" />
                {t('返回重新扫码')}
              </Button>
            </div>
          </div>
        )}

        {/* 阶段三：激活成功过渡 */}
        {step === 'success' && (
          <div
            data-testid="bind-success-badge"
            className="flex flex-col items-center justify-center py-8 space-y-3 animate-in fade-in zoom-in-95"
          >
            <CheckCircle2 className="w-16 h-16 text-emerald-500" />
            <span className="text-base font-bold text-foreground">{t('绑定与账号激活成功')}</span>
            <span className="text-xs text-muted-foreground">
              {t('正在同步会员资产并进入软件...')}
            </span>
          </div>
        )}
      </DialogContent>

      {/* 席位已满换绑弹窗 */}
      <DeviceEvictDialog
        open={evictOpen}
        onOpenChange={nextOpen => {
          setEvictOpen(nextOpen)
          if (!nextOpen && step !== 'success' && !bindData) {
            loadBindCode(false)
          }
        }}
        sessionToken={pendingSessionToken}
        onEvictedSuccess={async () => {
          setStep('success')
          toast.success(t('设备替换成功，已完成登录！'))
          const codeCandidate = extractInvitationCodeInput(invitationCode)
          if (codeCandidate) {
            try {
              const redeemRes =
                (await (window.electronAPI as any)?.tier?.redeemInvitationCode?.(codeCandidate)) ??
                (await (window.electronAPI as any)?.userTier?.redeemInvitationCode?.(
                  codeCandidate
                )) ??
                (await window.electronAPI.invitation?.redeem?.(codeCandidate))
              if (redeemRes?.success) {
                toast.success(t('好友邀请奖励兑换成功！'))
              } else if (redeemRes && redeemRes.success === false) {
                const warnMsg = formatErrorMessage(
                  redeemRes.error || (redeemRes as any).code,
                  redeemRes.message || t('邀请奖励兑换未生效')
                )
                toast.warning(t('换绑成功，但{msg}', { msg: warnMsg }))
              }
            } catch (redeemErr: any) {
              console.warn('[DeviceBindModal] 换绑后置补兑邀请码异常:', redeemErr)
            }
          }
          await syncFromCloud().catch(syncErr => {
            console.warn('[DeviceBindModal] 设备替换后同步云端权益失败:', syncErr)
          })
          setTimeout(() => {
            onOpenChange(false)
          }, 1200)
        }}
      />
    </Dialog>
  )
}

export const DeviceBindModal: React.FC<DeviceBindModalProps> = props => {
  if (getAppRegion() === 'intl') {
    return <IntlDeviceBindModal {...props} />
  }
  return <CnDeviceBindModal {...props} />
}
