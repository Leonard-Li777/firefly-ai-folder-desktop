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
  Gift,
  MessageSquareText,
  ArrowLeft
} from 'lucide-react'
import { useTierStore } from '../../stores/tier-store'
import { toast } from '../common/Toast'
import { DeviceEvictDialog } from './DeviceEvictDialog'
import { IntlDeviceBindModal, type RegionConfirmOutcome } from './IntlDeviceBindModal'
import { extractInvitationCodeInput } from '../../lib/marketing-link'
import { getAppRegion, useAppRegion, type AppRegion } from '../../lib/app-region'
import { t } from '@app/languages'

const oaQrImageUrl = new URL('../../assets/official-account-qr.jpg', import.meta.url).href
const OA_ACCOUNT_NAME = '萤核智能文件夹'
const OA_FOLLOW_PASSCODE = '7394'
// Phase 1 国内版聚焦公众号口令单一流；邮箱验证码保留在代码中供 Phase 2 阿里云 DirectMail 就绪后开启
const ENABLE_EMAIL_BINDING = false

export interface DeviceBindModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  allowClose?: boolean
  onSwitchToOfflineLicense?: () => void
  suggestedRegion?: AppRegion | null
}

interface CnDeviceBindModalProps extends DeviceBindModalProps {
  regionTabHeader?: React.ReactNode
  footerExtra?: React.ReactNode
  switchingNotice?: React.ReactNode
  isRegionSubmitting?: boolean
  onAuthCompleted?: () => Promise<RegionConfirmOutcome> | RegionConfirmOutcome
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

const CnDeviceBindModal: React.FC<CnDeviceBindModalProps> = ({
  open,
  onOpenChange,
  allowClose = false,
  regionTabHeader,
  footerExtra,
  switchingNotice,
  isRegionSubmitting = false,
  onAuthCompleted
}) => {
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
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadRequestIdRef = useRef<number>(0)

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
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
                if (onAuthCompleted) {
                  const outcome = await onAuthCompleted()
                  if (outcome === 'switching') {
                    return
                  }
                  if (outcome === 'error') {
                    const errMsg = t('区域确认失败，请稍后重试')
                    setError(errMsg)
                    toast.error(errMsg)
                    return
                  }
                }
                setStep('success')
                toast.success(t('微信设备绑定成功！'))
                if (pollRes.user?.ref_code) {
                  useTierStore.setState({ refCode: pollRes.user.ref_code })
                }
                await syncFromCloud().catch(syncErr => {
                  console.warn('[DeviceBindModal] 绑定成功后同步云端权益失败:', syncErr)
                })
                closeTimerRef.current = setTimeout(() => {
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
    [onAuthCompleted, open, onOpenChange, stopPolling, syncFromCloud]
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
      if (onAuthCompleted) {
        const outcome = await onAuthCompleted()
        if (outcome === 'switching') {
          return
        }
        if (outcome === 'error') {
          const errMsg = t('区域确认失败，请稍后重试')
          setError(errMsg)
          setStep('contact_input')
          toast.error(errMsg)
          return
        }
      }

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
      closeTimerRef.current = setTimeout(() => {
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
        // 严格硬门控守则：未绑定成功前严禁通过任何外部途径关闭（离线后置购买登录 allowClose 除外）
        if (!nextOpen && (step === 'success' || (allowClose && !switchingNotice))) {
          onOpenChange(false)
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
        {!switchingNotice && (step === 'qr_loading' || step === 'qr_polling') && (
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
                isRegionSubmitting ||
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

        {switchingNotice}

        {/* 阶段三：激活成功过渡 */}
        {step === 'success' && !switchingNotice && (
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

        {step !== 'success' && !switchingNotice && footerExtra}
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
          if (onAuthCompleted) {
            const outcome = await onAuthCompleted()
            if (outcome === 'switching') {
              return
            }
            if (outcome === 'error') {
              const errMsg = t('区域确认失败，请稍后重试')
              setError(errMsg)
              toast.error(errMsg)
              return
            }
          }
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
          closeTimerRef.current = setTimeout(() => {
            onOpenChange(false)
          }, 1200)
        }}
      />
    </Dialog>
  )
}

export const DeviceBindModal: React.FC<DeviceBindModalProps> = props => {
  const regionState = useAppRegion()
  const hasRegionBridge =
    typeof window !== 'undefined' && Boolean((window as any).electronAPI?.region)

  const canShowRegionTabs =
    hasRegionBridge &&
    regionState.canSwitchInAuth === true &&
    regionState.source !== 'app_env_file' &&
    regionState.source !== 'env_override'

  const userPickedRegionRef = useRef<AppRegion | null>(null)
  const submittingRef = useRef(false)
  const [selectedRegion, setSelectedRegion] = useState<AppRegion>(() => {
    if (!hasRegionBridge) return getAppRegion()
    if (canShowRegionTabs) {
      return regionState.pendingAuthRegion ?? props.suggestedRegion ?? regionState.activeRegion
    }
    return regionState.activeRegion
  })
  const [isRegionSubmitting, setIsRegionSubmitting] = useState(false)
  const [isSwitching, setIsSwitching] = useState(false)

  // ADR-0062：用户手动切 Tab 后严禁探针建议或后台状态回填覆盖用户意图
  useEffect(() => {
    if (!hasRegionBridge) {
      setSelectedRegion(getAppRegion())
      return
    }
    if (!canShowRegionTabs) {
      userPickedRegionRef.current = null
      setSelectedRegion(regionState.activeRegion)
      return
    }
    if (userPickedRegionRef.current) {
      return
    }
    const nextRegion =
      regionState.pendingAuthRegion ?? props.suggestedRegion ?? regionState.activeRegion
    setSelectedRegion(nextRegion)
  }, [
    canShowRegionTabs,
    hasRegionBridge,
    props.suggestedRegion,
    regionState.activeRegion,
    regionState.pendingAuthRegion
  ])

  // 关闭或卸载时清理主进程 pendingAuthRegion
  useEffect(() => {
    if (!hasRegionBridge) return
    if (!props.open) {
      userPickedRegionRef.current = null
      submittingRef.current = false
      setIsRegionSubmitting(false)
      setIsSwitching(false)
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
    return () => {
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
  }, [hasRegionBridge, props.open])

  const handleSelectRegionTab = useCallback(
    (nextRegion: AppRegion) => {
      if (submittingRef.current || isRegionSubmitting || isSwitching) return
      userPickedRegionRef.current = nextRegion
      setSelectedRegion(nextRegion)
      void window.electronAPI?.region?.setPendingAuthRegion?.(nextRegion)
    },
    [isRegionSubmitting, isSwitching]
  )

  const handleAuthCompleted = useCallback(async (): Promise<RegionConfirmOutcome> => {
    const regionApi = window.electronAPI?.region
    if (!regionApi?.confirmAndActivate) {
      return 'ok'
    }
    if (submittingRef.current || isSwitching) {
      return isSwitching ? 'switching' : 'error'
    }
    submittingRef.current = true
    setIsRegionSubmitting(true)
    try {
      const res = await regionApi.confirmAndActivate({
        region: selectedRegion,
        confirmedBy: 'login'
      })
      if (!res?.ok) {
        submittingRef.current = false
        setIsRegionSubmitting(false)
        return 'error'
      }
      if (res.status === 'switching') {
        setIsSwitching(true)
        await regionApi.acknowledgeRestart?.()
        return 'switching'
      }
      submittingRef.current = false
      setIsRegionSubmitting(false)
      return 'ok'
    } catch (err) {
      console.warn('[DeviceBindModal] 区域确认提交失败:', err)
      submittingRef.current = false
      setIsRegionSubmitting(false)
      return 'error'
    }
  }, [isSwitching, selectedRegion])

  if (!hasRegionBridge) {
    if (getAppRegion() === 'intl') {
      return <IntlDeviceBindModal open={props.open} onOpenChange={props.onOpenChange} />
    }
    return <CnDeviceBindModal open={props.open} onOpenChange={props.onOpenChange} />
  }

  const regionTabHeader = canShowRegionTabs ? (
    <div
      data-testid="region-tabs"
      className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-muted/60 border border-border/60 mb-2"
    >
      <Button
        type="button"
        size="sm"
        variant={selectedRegion === 'cn' ? 'default' : 'ghost'}
        data-testid="region-tab-cn"
        disabled={isRegionSubmitting || isSwitching}
        className="h-8 text-xs font-semibold rounded-lg"
        onClick={() => handleSelectRegionTab('cn')}
      >
        {t('中国大陆版')}
      </Button>
      <Button
        type="button"
        size="sm"
        variant={selectedRegion === 'intl' ? 'default' : 'ghost'}
        data-testid="region-tab-intl"
        disabled={isRegionSubmitting || isSwitching}
        className="h-8 text-xs font-semibold rounded-lg"
        onClick={() => handleSelectRegionTab('intl')}
      >
        {t('国际版')}
      </Button>
    </div>
  ) : null

  const switchingNotice = isSwitching ? (
    <div
      data-testid="region-switching-notice"
      className="flex flex-col items-center justify-center py-6 space-y-2.5 text-center rounded-xl bg-primary/5 border border-primary/20 px-4"
    >
      <RefreshCw className="w-7 h-7 animate-spin text-primary" />
      <p className="text-sm font-semibold text-foreground">
        {t('正在为您切换至目标区域版本，应用即将自动重启...')}
      </p>
      <p className="text-xs text-muted-foreground">
        {t('如果长时间未自动重启，请手动关闭并重新打开应用。')}
      </p>
    </div>
  ) : null

  const footerExtra =
    props.onSwitchToOfflineLicense || props.allowClose ? (
      <div className="pt-2 border-t border-border/50 flex items-center justify-center gap-3">
        {props.allowClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="cancel-purchase-login-btn"
            disabled={isRegionSubmitting || isSwitching}
            className="text-xs text-muted-foreground hover:text-foreground h-8"
            onClick={() => props.onOpenChange(false)}
          >
            {t('暂不登录')}
          </Button>
        )}
        {props.onSwitchToOfflineLicense && !props.allowClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="switch-to-offline-license-btn"
            disabled={isRegionSubmitting || isSwitching}
            className="text-xs text-muted-foreground hover:text-foreground h-8"
            onClick={() => props.onSwitchToOfflineLicense?.()}
          >
            {t('使用企业离线授权码激活')}
          </Button>
        )}
      </div>
    ) : null

  if (selectedRegion === 'intl') {
    return (
      <IntlDeviceBindModal
        open={props.open}
        onOpenChange={props.onOpenChange}
        allowClose={props.allowClose}
        regionTabHeader={regionTabHeader}
        footerExtra={footerExtra}
        switchingNotice={switchingNotice}
        isRegionSubmitting={isRegionSubmitting || isSwitching}
        onAuthCompleted={handleAuthCompleted}
      />
    )
  }

  return (
    <CnDeviceBindModal
      {...props}
      regionTabHeader={regionTabHeader}
      footerExtra={footerExtra}
      switchingNotice={switchingNotice}
      isRegionSubmitting={isRegionSubmitting || isSwitching}
      onAuthCompleted={handleAuthCompleted}
    />
  )
}
