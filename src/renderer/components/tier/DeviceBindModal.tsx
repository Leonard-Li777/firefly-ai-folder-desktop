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
  ArrowLeft,
  ArrowRight,
  Check
} from 'lucide-react'
import { useTierStore } from '../../stores/tier-store'
import { toast } from '../common/Toast'
import { DeviceEvictDialog } from './DeviceEvictDialog'
import { IntlDeviceBindModal, type RegionConfirmOutcome } from './IntlDeviceBindModal'
import { extractInvitationCodeInput } from '../../lib/marketing-link'
import { formatCampaignBenefitMessage } from './campaign-benefit-toast'
import { getAppRegion, type AppRegion } from '../../lib/app-region'
import { useVoerkaI18n } from '@voerkai18n/react'
import { API_ERROR_CODES } from '@firefly/shared'
import {
  useRegionAuthSwitcher,
  type PendingRegionSyncResult
} from '../../hooks/useRegionAuthSwitcher'
import { RegionConflictNotice } from './RegionConflictNotice'
import { i18nScope } from '@app/languages'
import { translateApiError } from '../../constants/api-error-i18n'

const oaQrImageUrl = new URL('../../assets/official-account-qr.jpg', import.meta.url).href
const OA_ACCOUNT_NAME = '萤核智能文件夹'
const OA_FOLLOW_PASSCODE = '7394'
// Phase 1 国内版聚焦公众号口令单一流；邮箱验证码保留在代码中供 Phase 2 阿里云 DirectMail 就绪后开启
const ENABLE_EMAIL_BINDING = false

export interface DeviceBindModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  allowClose?: boolean
  showOfflineSwitch?: boolean
  skipSuccessDelay?: boolean
  onLoginSuccess?: () => void
  onPhaseChange?: (phase: 'editing' | 'submitting' | 'succeeded') => void
  onSwitchToOfflineLicense?: () => void
  suggestedRegion?: AppRegion | null
}

interface CnDeviceBindModalProps extends DeviceBindModalProps {
  regionTabHeader?: React.ReactNode
  footerExtra?: React.ReactNode
  switchingNotice?: React.ReactNode
  isRegionSubmitting?: boolean
  onBeforeAuthRequest?: () => Promise<PendingRegionSyncResult>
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

type BindStep =
  | 'qr_loading'
  | 'qr_polling'
  | 'contact_input'
  | 'invite_input'
  | 'submitting'
  | 'success'
type Stage2ContactTab = 'wechat_oa' | 'email'

interface ApiErrorState {
  code: string
  params?: Record<string, string | number>
}

const CnDeviceBindModal: React.FC<CnDeviceBindModalProps> = ({
  open,
  onOpenChange,
  allowClose = false,
  skipSuccessDelay = false,
  onLoginSuccess,
  onPhaseChange,
  regionTabHeader,
  footerExtra,
  switchingNotice,
  isRegionSubmitting = false,
  onBeforeAuthRequest,
  onAuthCompleted
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  // R-20：整店订阅改稳定细粒度 selector（action 引用稳定）
  const syncFromCloud = useTierStore(s => s.syncFromCloud)
  const [step, setStep] = useState<BindStep>('qr_loading')
  const [bindData, setBindData] = useState<BindCodeData | null>(null)
  const [error, setError] = useState<ApiErrorState | null>(null)
  const [oaPasscodeError, setOaPasscodeError] = useState<boolean>(false)
  const [inviteFormatError, setInviteFormatError] = useState<boolean>(false)
  const [submittingAction, setSubmittingAction] = useState<'contact' | 'invite' | 'skip' | null>(
    null
  )
  const [deviceConsumedInvitation, setDeviceConsumedInvitation] = useState<boolean>(false)
  const [evictOpen, setEvictOpen] = useState<boolean>(false)
  const [pendingSessionToken, setPendingSessionToken] = useState<string>('')

  const errorMessage = inviteFormatError
    ? t('邀请码格式不正确，请输入有效的 8 位或 16 位邀请码或邀请链接')
    : oaPasscodeError
      ? t('口令不正确，请扫码关注公众号「{name}」后输入自动回复中的 4 位数字口令', {
          name: OA_ACCOUNT_NAME
        })
      : error
        ? translateApiError(error.code, error.params, t)
        : null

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
  const isSubmittingRef = useRef<boolean>(false)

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
      isSubmittingRef.current = false
      setSubmittingAction(null)
      setStep('qr_loading')
      setError(null)
      setOaPasscodeError(false)
      stopPolling()

      try {
        if (onBeforeAuthRequest) {
          const syncRes = await onBeforeAuthRequest()
          if (currentRequestId !== loadRequestIdRef.current || !open) {
            return
          }
          if (syncRes.status !== 'ok') {
            if (syncRes.status === 'failed') {
              setError({ code: syncRes.code || API_ERROR_CODES.INTERNAL_ERROR })
            }
            setStep('qr_polling')
            return
          }
        }

        if (!window.electronAPI?.deviceBind?.createCode) {
          setError({ code: API_ERROR_CODES.INTERNAL_ERROR })
          setStep('qr_polling')
          return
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
          setError({
            code: res.error_code || API_ERROR_CODES.BIND_QR_CREATE_FAILED,
            params: res.params
          })
          setStep('qr_polling')
          return
        }

        if (!res.imageDataUrl || !res.imageDataUrl.startsWith('data:image/')) {
          setError({ code: API_ERROR_CODES.WX_QRCODE_UNAVAILABLE })
          setStep('qr_polling')
          return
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
                onPhaseChange?.('submitting')
                if (onAuthCompleted) {
                  const outcome = await onAuthCompleted()
                  if (outcome === 'switching') {
                    return
                  }
                  if (outcome === 'degraded') {
                    onPhaseChange?.('editing')
                    return
                  }
                  if (outcome === 'error') {
                    setError({ code: API_ERROR_CODES.INTERNAL_ERROR })
                    toast.error(translateApiError(API_ERROR_CODES.INTERNAL_ERROR, undefined, t))
                    onPhaseChange?.('editing')
                    return
                  }
                }
                onPhaseChange?.('succeeded')
                setStep('success')
                toast.success(t('微信设备绑定成功！'))
                if (pollRes.user?.ref_code) {
                  useTierStore.setState({ refCode: pollRes.user.ref_code })
                }
                if (skipSuccessDelay) {
                  void syncFromCloud().catch(syncErr => {
                    console.warn('[DeviceBindModal] 绑定成功后同步云端权益失败:', syncErr)
                  })
                  void Promise.resolve().then(() => {
                    onLoginSuccess?.()
                    onOpenChange(false)
                  })
                  return
                }
                await syncFromCloud().catch(syncErr => {
                  console.warn('[DeviceBindModal] 绑定成功后同步云端权益失败:', syncErr)
                })
                closeTimerRef.current = setTimeout(() => {
                  onLoginSuccess?.()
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
            } else if (
              pollRes?.error_code === API_ERROR_CODES.BIND_QR_EXPIRED ||
              pollRes?.status === 'expired'
            ) {
              stopPolling()
              setError({ code: API_ERROR_CODES.BIND_QR_EXPIRED })
            } else if (pollRes?.status === 'error' || pollRes?.error_code) {
              stopPolling()
              setError({
                code: pollRes.error_code || API_ERROR_CODES.UNKNOWN_ERROR,
                params: pollRes.params
              })
            }
          } catch (pollErr) {
            console.warn('[DeviceBindModal] 轮询绑定状态网络波动，将自动重试:', pollErr)
          }
        }, 2500)
      } catch {
        if (currentRequestId === loadRequestIdRef.current && open) {
          setError({ code: API_ERROR_CODES.NETWORK_ERROR })
          setStep('qr_polling')
        }
      }
    },
    [
      onAuthCompleted,
      onBeforeAuthRequest,
      onLoginSuccess,
      onOpenChange,
      onPhaseChange,
      open,
      skipSuccessDelay,
      stopPolling,
      syncFromCloud,
      t
    ]
  )

  const loadBindCodeRef = useRef(loadBindCode)
  loadBindCodeRef.current = loadBindCode

  useEffect(() => {
    let cancelled = false
    if (open) {
      checkInitialSession().then(resumed => {
        if (!cancelled && !resumed) {
          void loadBindCodeRef.current()
        }
      })
    } else {
      stopPolling()
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      loadRequestIdRef.current += 1
      isSubmittingRef.current = false
      setBindData(null)
      setError(null)
      setOaPasscodeError(false)
      setInviteFormatError(false)
      setSubmittingAction(null)
      setStep('qr_loading')
      setContactTab('wechat_oa')
      setOaPasscode('')
      setOaQrLoadFailed(false)
      setInvitationCode('')
    }
    return () => {
      cancelled = true
      stopPolling()
    }
  }, [open, stopPolling, checkInitialSession])

  // 发送邮箱验证码
  const handleSendOtp = async () => {
    const cleanEmail = email.trim()
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      toast.error(t('请输入格式正确的邮箱地址'))
      return
    }

    setSendingOtp(true)
    setError(null)
    setOaPasscodeError(false)
    try {
      if (onBeforeAuthRequest) {
        const syncRes = await onBeforeAuthRequest()
        if (syncRes.status !== 'ok') {
          if (syncRes.status === 'failed') {
            toast.error(t('区域切换校验失败，请重试'))
          }
          return
        }
      }
      const res = await window.electronAPI.deviceBind.sendEmailOtp({ email: cleanEmail })
      if (res?.success) {
        toast.success(t('验证码已发送至您的邮箱，请注意查收'))
        setCooldown(res.cooldown_seconds || 60)
      } else {
        const errCode = (res?.error_code || '').trim().toUpperCase()
        if (
          errCode === API_ERROR_CODES.SESSION_EXPIRED ||
          errCode === API_ERROR_CODES.BIND_SESSION_EXPIRED ||
          errCode === API_ERROR_CODES.UNAUTHORIZED
        ) {
          toast.error(translateApiError(errCode, res?.params, t))
          setError({ code: errCode, params: res?.params })
          if (window.electronAPI?.deviceBind?.resetToQr) {
            await window.electronAPI.deviceBind.resetToQr()
          }
          loadBindCode(true)
          return
        }
        const finalCode = errCode || API_ERROR_CODES.SEND_OTP_FAILED
        toast.error(translateApiError(finalCode, res?.params, t))
        setError({ code: finalCode, params: res?.params })
      }
    } catch {
      toast.error(translateApiError(API_ERROR_CODES.NETWORK_ERROR, undefined, t))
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
          error_code?: string
          params?: Record<string, string | number>
          message?: string
          invitation_result?: {
            success?: boolean
            error_code?: string
            params?: Record<string, string | number>
            message?: string
          }
        }
      | null
      | undefined,
    cleanInvite: string,
    _successPrefix: string,
    returnStep: 'contact_input' | 'invite_input',
    requestGen: number
  ) => {
    if (res?.success && res.status === 'need_evict') {
      setSubmittingAction(null)
      setPendingSessionToken(res.device_token || '')
      setStep('qr_polling')
      setEvictOpen(true)
      onPhaseChange?.('editing')
      return
    }

    if (res?.success && res.status === 'active') {
      onPhaseChange?.('submitting')
      if (onAuthCompleted) {
        const outcome = await onAuthCompleted()
        if (outcome === 'switching') {
          setSubmittingAction(null)
          return
        }
        if (outcome === 'degraded') {
          setSubmittingAction(null)
          setStep(returnStep)
          onPhaseChange?.('editing')
          return
        }
        if (outcome === 'error') {
          setSubmittingAction(null)
          setError({ code: API_ERROR_CODES.INTERNAL_ERROR })
          setStep(returnStep)
          toast.error(translateApiError(API_ERROR_CODES.INTERNAL_ERROR, undefined, t))
          onPhaseChange?.('editing')
          return
        }
        if (requestGen !== loadRequestIdRef.current) {
          // GATE_RECONCILED 可能在 onAuthCompleted 广播 region:stateChanged 后已提前关闭弹窗，
          // 此时账号已激活成功，仍必须主动触发云端权益同步，避免用户信息停留在登出态
          void syncFromCloud().catch(syncErr => {
            console.warn('[DeviceBindModal] 激活后同步云端权益失败:', syncErr)
          })
          return
        }
      }

      setSubmittingAction(null)
      onPhaseChange?.('succeeded')
      if (cleanInvite && res.invitation_result) {
        if (res.invitation_result.success) {
          toast.success(t('账号激活成功！好友邀请奖励已发放至您的账户'))
        } else {
          const invMsg = translateApiError(
            res.invitation_result.error_code || API_ERROR_CODES.UNKNOWN_ERROR,
            res.invitation_result.params,
            t
          )
          toast.warning(t('账号激活成功，但{msg}', { msg: invMsg }))
        }
      } else {
        toast.success(t('账号激活与设备绑定成功！'))
      }

      setStep('success')
      if (skipSuccessDelay) {
        void syncFromCloud().catch(syncErr => {
          console.warn('[DeviceBindModal] 激活后同步云端权益失败:', syncErr)
        })
        void Promise.resolve().then(() => {
          onLoginSuccess?.()
          onOpenChange(false)
        })
        return
      }
      await syncFromCloud().catch(syncErr => {
        console.warn('[DeviceBindModal] 激活后同步云端权益失败:', syncErr)
      })
      if (requestGen !== loadRequestIdRef.current) return
      closeTimerRef.current = setTimeout(() => {
        onLoginSuccess?.()
        onOpenChange(false)
      }, 1200)
      return
    }

    const errCode = (res?.error_code || '').trim().toUpperCase()
    setSubmittingAction(null)
    if (
      errCode === API_ERROR_CODES.SESSION_EXPIRED ||
      errCode === API_ERROR_CODES.BIND_SESSION_EXPIRED
    ) {
      toast.error(translateApiError(errCode, res?.params, t))
      setError({ code: errCode, params: res?.params })
      if (window.electronAPI?.deviceBind?.resetToQr) {
        await window.electronAPI.deviceBind.resetToQr()
      }
      if (requestGen !== loadRequestIdRef.current) return
      loadBindCode(true)
      onPhaseChange?.('editing')
      return
    }

    setError({
      code: errCode || API_ERROR_CODES.BIND_FAILED,
      params: res?.params
    })
    setStep(returnStep)
    onPhaseChange?.('editing')
  }

  // 返回重新扫码（重置会话并刷新二维码）
  const handleResetToQr = async () => {
    stopPolling()
    const resetGen = ++loadRequestIdRef.current
    isSubmittingRef.current = false
    setError(null)
    setOaPasscodeError(false)
    setInviteFormatError(false)
    setSubmittingAction(null)
    setOaPasscode('')
    setOtpCode('')
    setInvitationCode('')
    if (window.electronAPI?.deviceBind?.resetToQr) {
      await window.electronAPI.deviceBind.resetToQr()
    }
    if (resetGen !== loadRequestIdRef.current) return
    loadBindCode(true)
  }

  // 调用后端完成公众号渠道激活（第 2 步老设备直通 / 第 3 步填码或跳过共用）
  const submitOaActivation = async (rawInvite: string, action: 'contact' | 'invite' | 'skip') => {
    if (isSubmittingRef.current) return

    const originStep: 'contact_input' | 'invite_input' =
      action === 'contact' ? 'contact_input' : 'invite_input'
    const cleanInvite = action === 'invite' ? extractInvitationCodeInput(rawInvite) || '' : ''

    if (action === 'invite' && !cleanInvite) {
      setError(null)
      setInviteFormatError(true)
      toast.error(t('邀请码格式不正确，请输入有效的 8 位或 16 位邀请码或邀请链接'))
      return
    }

    const requestGen = loadRequestIdRef.current
    isSubmittingRef.current = true
    setSubmittingAction(action)
    setStep('submitting')
    onPhaseChange?.('submitting')
    setError(null)
    setOaPasscodeError(false)
    setInviteFormatError(false)

    try {
      if (onBeforeAuthRequest) {
        const syncRes = await onBeforeAuthRequest()
        if (requestGen !== loadRequestIdRef.current) return
        if (syncRes.status !== 'ok') {
          setSubmittingAction(null)
          setStep(originStep)
          onPhaseChange?.('editing')
          if (syncRes.status === 'failed') {
            toast.error(t('区域切换校验失败，请重试'))
          }
          return
        }
      }
      const res = await window.electronAPI.deviceBind.completeOaContactBinding({
        invitationCode: cleanInvite || undefined
      })
      if (requestGen !== loadRequestIdRef.current) return
      await finishStage2Activation(res, cleanInvite, t('公众号验证成功！'), originStep, requestGen)
    } catch {
      if (requestGen !== loadRequestIdRef.current) return
      setSubmittingAction(null)
      setError({ code: API_ERROR_CODES.NETWORK_ERROR })
      setStep(originStep)
      onPhaseChange?.('editing')
    } finally {
      if (requestGen === loadRequestIdRef.current) {
        isSubmittingRef.current = false
      }
    }
  }

  // 第 2 步：校验公众号 4 位口令（新设备进入第 3 步填邀请码；已参与过邀请的设备直接激活）
  const handleSubmitOaContact = async () => {
    if (isSubmittingRef.current) return
    const cleanPasscode = oaPasscode.replace(/\s+/g, '')

    if (cleanPasscode !== OA_FOLLOW_PASSCODE) {
      setError(null)
      setOaPasscodeError(true)
      toast.error(t('口令不正确，请核对公众号自动回复'))
      return
    }

    setError(null)
    setOaPasscodeError(false)
    setInviteFormatError(false)

    if (!deviceConsumedInvitation) {
      setStep('invite_input')
      return
    }

    await submitOaActivation('', 'contact')
  }

  // 提交完成绑定
  const handleSubmitEmailBinding = async () => {
    if (isSubmittingRef.current) return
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

    const requestGen = loadRequestIdRef.current
    isSubmittingRef.current = true
    setSubmittingAction('contact')
    setStep('submitting')
    onPhaseChange?.('submitting')
    setError(null)
    setOaPasscodeError(false)
    setInviteFormatError(false)

    try {
      if (onBeforeAuthRequest) {
        const syncRes = await onBeforeAuthRequest()
        if (requestGen !== loadRequestIdRef.current) return
        if (syncRes.status !== 'ok') {
          setSubmittingAction(null)
          setStep('contact_input')
          onPhaseChange?.('editing')
          if (syncRes.status === 'failed') {
            toast.error(t('区域切换校验失败，请重试'))
          }
          return
        }
      }
      const res = await window.electronAPI.deviceBind.completeEmailBinding({
        email: cleanEmail,
        code: cleanOtp,
        invitationCode: cleanInvite || undefined
      })
      if (requestGen !== loadRequestIdRef.current) return
      await finishStage2Activation(
        res,
        cleanInvite,
        t('邮箱绑定成功！'),
        'contact_input',
        requestGen
      )
    } catch {
      if (requestGen !== loadRequestIdRef.current) return
      setSubmittingAction(null)
      setError({ code: API_ERROR_CODES.NETWORK_ERROR })
      setStep('contact_input')
      onPhaseChange?.('editing')
    } finally {
      if (requestGen === loadRequestIdRef.current) {
        isSubmittingRef.current = false
      }
    }
  }

  const isOaChannel = !ENABLE_EMAIL_BINDING || contactTab === 'wechat_oa'
  const isContactStep =
    step === 'contact_input' || (step === 'submitting' && submittingAction === 'contact')
  const isInviteStep =
    step === 'invite_input' ||
    (step === 'submitting' && (submittingAction === 'invite' || submittingAction === 'skip'))
  const activeWizardStep = isInviteStep ? 3 : isContactStep ? 2 : 1
  const showInviteStepInWizard = isOaChannel && !deviceConsumedInvitation
  const wizardSteps = showInviteStepInWizard
    ? [
        { num: 1, label: t('微信扫码') },
        { num: 2, label: t('关注公众号') },
        { num: 3, label: t('邀请码（选填）') }
      ]
    : [
        { num: 1, label: t('微信扫码') },
        { num: 2, label: isOaChannel ? t('关注公众号') : t('验证邮箱') }
      ]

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
        className={`sm:max-w-md max-h-[90vh] overflow-y-auto p-6 bg-card text-card-foreground border-border/80 shadow-2xl select-none ${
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

        {/* 步骤进度条：清晰区分第 1 步小程序扫码、第 2 步公众号关注、第 3 步邀请码（选填） */}
        {!switchingNotice && step !== 'success' && (
          <div
            data-testid="cn-bind-stepper"
            className="flex items-center justify-center px-2 pt-0.5 pb-1"
          >
            {wizardSteps.map((item, idx) => {
              const isCompleted = activeWizardStep > item.num
              const isCurrent = activeWizardStep === item.num
              return (
                <React.Fragment key={item.num}>
                  {idx > 0 && (
                    <div
                      className={`h-0.5 w-8 mx-1.5 rounded-full transition-colors ${
                        activeWizardStep >= item.num ? 'bg-emerald-500' : 'bg-border'
                      }`}
                    />
                  )}
                  <div
                    className="flex items-center gap-1.5 shrink-0"
                    aria-current={isCurrent ? 'step' : undefined}
                  >
                    <span
                      className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center transition-colors ${
                        isCompleted
                          ? 'bg-emerald-500 text-white'
                          : isCurrent
                            ? 'bg-primary text-primary-foreground ring-4 ring-primary/15'
                            : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {isCompleted ? <Check className="w-3 h-3 stroke-[3]" /> : item.num}
                    </span>
                    <span
                      className={`text-xs transition-colors ${
                        isCompleted
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : isCurrent
                            ? 'text-foreground font-semibold'
                            : 'text-muted-foreground'
                      }`}
                    >
                      {item.label}
                    </span>
                  </div>
                </React.Fragment>
              )
            })}
          </div>
        )}

        <DialogHeader className="text-center sm:text-center space-y-1">
          <div className="mx-auto w-10 h-10 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-0.5">
            {isInviteStep ? (
              <Gift className="w-5 h-5 text-primary" />
            ) : isContactStep ? (
              <MessageSquareText className="w-5 h-5 text-primary" />
            ) : (
              <Smartphone className="w-5 h-5" />
            )}
          </div>
          <DialogTitle className="text-lg font-bold tracking-tight">
            {isInviteStep
              ? t('填写好友邀请码 · 领取萤火奖励')
              : isContactStep
                ? ENABLE_EMAIL_BINDING
                  ? t('关注公众号或绑定邮箱 · 完成账号激活')
                  : t('关注公众号 · 完成账号激活')
                : t('微信扫码登录 · 绑定当前电脑')}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {isInviteStep
              ? t('公众号口令已验证通过！填写好友邀请码，双方均可额外获赠萤火奖励')
              : isContactStep
                ? ENABLE_EMAIL_BINDING
                  ? t('微信已扫码成功！任选一种方式即可完成激活，后续升级与福利不错过')
                  : t('微信已扫码成功！请扫码关注官方公众号获取 4 位数字口令')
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

              {step === 'qr_polling' && errorMessage && (
                <div className="flex flex-col items-center p-4 text-center gap-2">
                  <AlertCircle className="w-8 h-8 text-destructive" />
                  <span className="text-xs text-destructive font-medium">{errorMessage}</span>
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

              {step === 'qr_polling' && !errorMessage && bindData?.imageDataUrl && (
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

        {/* 阶段二：关注公众号领 4 位口令（Phase 2 备选：邮箱验证码） */}
        {!switchingNotice && isContactStep && (
          <div className="flex flex-col py-1 space-y-3.5">
            {errorMessage && (
              <div className="p-2.5 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMessage}</span>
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

            {isOaChannel && (
              <div className="space-y-3.5" data-testid="panel-wechat-oa">
                {/* 居中大号公众号二维码：与第 1 步小程序码保持一致的扫码体感 */}
                <div className="flex flex-col items-center p-4 rounded-2xl bg-muted/40 border border-border/60 space-y-3">
                  <div className="w-48 h-48 rounded-2xl bg-white p-2 border border-border/60 shadow-inner flex items-center justify-center overflow-hidden">
                    {oaQrLoadFailed ? (
                      <div className="text-xs text-center text-muted-foreground leading-relaxed px-2">
                        {t('二维码加载失败，请在微信搜索关注“{name}”', { name: OA_ACCOUNT_NAME })}
                      </div>
                    ) : (
                      <img
                        data-testid="oa-qr-image"
                        src={oaQrImageUrl}
                        alt={t('{name}公众号二维码', { name: OA_ACCOUNT_NAME })}
                        className="w-full h-full object-contain"
                        onError={() => {
                          setOaQrLoadFailed(true)
                        }}
                      />
                    )}
                  </div>
                  <div className="text-center space-y-1">
                    <div className="text-xs font-semibold text-foreground">
                      {t('微信扫一扫关注「{name}」', { name: OA_ACCOUNT_NAME })}
                    </div>
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      {t('关注后点「私信」查看欢迎语中的 4 位数字口令（也可回复“口令”获取）')}
                    </p>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-foreground">
                    {t('输入 4 位数字口令')}
                  </label>
                  <Input
                    data-testid="oa-passcode-input"
                    type="text"
                    inputMode="numeric"
                    maxLength={4}
                    placeholder={t('输入公众号回复的 4 位数字口令')}
                    value={oaPasscode}
                    onChange={e => {
                      setOaPasscode(e.target.value.replace(/\D/g, '').slice(0, 4))
                      if (oaPasscodeError) setOaPasscodeError(false)
                    }}
                    onKeyDown={e => {
                      if (
                        e.key === 'Enter' &&
                        !e.nativeEvent.isComposing &&
                        oaPasscode.trim() &&
                        step !== 'submitting' &&
                        !isRegionSubmitting
                      ) {
                        void handleSubmitOaContact()
                      }
                    }}
                    disabled={step === 'submitting'}
                    className="text-center text-base h-10 font-mono tracking-[0.35em]"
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

                {/* Phase 2 邮箱模式内联保留好友邀请码 */}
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
                    data-testid="cn-invitation-code-input"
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
                </div>
              </div>
            )}

            {/* 阶段二主按钮：新设备校验口令后进入第 3 步填邀请码；老设备或邮箱模式直接完成激活 */}
            <Button
              type="button"
              data-testid="stage2-submit-btn"
              onClick={isOaChannel ? handleSubmitOaContact : handleSubmitEmailBinding}
              disabled={
                step === 'submitting' ||
                isRegionSubmitting ||
                (isOaChannel ? !oaPasscode.trim() : !email.trim() || !otpCode.trim())
              }
              className="w-full h-10 text-xs font-bold"
            >
              {step === 'submitting' ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                  {t('正在激活账号...')}
                </>
              ) : showInviteStepInWizard ? (
                <>
                  {t('下一步')}
                  <ArrowRight className="w-3.5 h-3.5 ml-1.5" />
                </>
              ) : (
                t('完成绑定并进入软件')
              )}
            </Button>

            {/* 弱化切换账号入口，避免文案误导用户退回重扫小程序码 */}
            <div className="flex items-center justify-center">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="back-to-qr-btn"
                className="text-[11px] text-muted-foreground/75 hover:text-foreground h-7 px-3"
                onClick={handleResetToQr}
                disabled={step === 'submitting' || isRegionSubmitting}
              >
                {t('更换其他微信账号')}
              </Button>
            </div>
          </div>
        )}

        {/* 阶段三：填写好友邀请码（独立步骤，突出邀请奖励并支持一键跳过） */}
        {!switchingNotice && isInviteStep && (
          <div className="flex flex-col py-2 space-y-4" data-testid="panel-invite-step">
            {errorMessage && (
              <div className="p-2.5 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            <div className="rounded-2xl bg-primary/5 border border-primary/20 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Gift className="w-4 h-4 text-primary shrink-0" />
                  {t('好友邀请码（选填）')}
                </label>
                <span className="text-[11px] text-primary font-medium px-2 py-0.5 rounded-full bg-primary/10">
                  {t('双方均可获赠萤火奖励')}
                </span>
              </div>
              <Input
                type="text"
                data-testid="cn-invitation-code-input"
                placeholder={t('输入好友的 8 位或 16 位邀请码或邀请链接')}
                value={invitationCode}
                onChange={e => {
                  setInvitationCode(e.target.value)
                  if (inviteFormatError) setInviteFormatError(false)
                }}
                onKeyDown={e => {
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    invitationCode.trim() &&
                    step !== 'submitting' &&
                    !isRegionSubmitting
                  ) {
                    void submitOaActivation(invitationCode, 'invite')
                  }
                }}
                disabled={step === 'submitting'}
                className="text-xs h-10 font-mono bg-background"
              />
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {t('支持直接粘贴好友分享的邀请链接，系统会自动提取邀请码')}
              </p>
            </div>

            <div className="space-y-2">
              <Button
                type="button"
                data-testid="stage3-submit-with-invite-btn"
                onClick={() => void submitOaActivation(invitationCode, 'invite')}
                disabled={step === 'submitting' || isRegionSubmitting || !invitationCode.trim()}
                className="w-full h-10 text-xs font-bold"
              >
                {step === 'submitting' && submittingAction === 'invite' ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                    {t('正在激活账号...')}
                  </>
                ) : (
                  t('使用邀请码并进入软件')
                )}
              </Button>

              <Button
                type="button"
                variant="outline"
                data-testid="stage3-skip-invite-btn"
                onClick={() => void submitOaActivation('', 'skip')}
                disabled={step === 'submitting' || isRegionSubmitting}
                className="w-full h-9 text-xs font-medium"
              >
                {step === 'submitting' && submittingAction === 'skip' ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                    {t('正在进入软件...')}
                  </>
                ) : (
                  t('暂无邀请码，跳过并进入软件')
                )}
              </Button>
            </div>

            <div className="flex items-center justify-center">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="stage3-back-to-oa-btn"
                className="text-[11px] text-muted-foreground/80 hover:text-foreground h-7 px-3"
                onClick={() => {
                  setError(null)
                  setInviteFormatError(false)
                  setStep('contact_input')
                }}
                disabled={step === 'submitting' || isRegionSubmitting}
              >
                <ArrowLeft className="w-3.5 h-3.5 mr-1" />
                {t('返回上一步')}
              </Button>
            </div>
          </div>
        )}

        {switchingNotice}

        {/* 激活成功过渡 */}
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
          onPhaseChange?.('submitting')
          if (onAuthCompleted) {
            const outcome = await onAuthCompleted()
            if (outcome === 'switching') {
              return
            }
            if (outcome === 'degraded') {
              onPhaseChange?.('editing')
              return
            }
            if (outcome === 'error') {
              setError({ code: API_ERROR_CODES.INTERNAL_ERROR })
              toast.error(translateApiError(API_ERROR_CODES.INTERNAL_ERROR, undefined, t))
              onPhaseChange?.('editing')
              return
            }
          }
          onPhaseChange?.('succeeded')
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
                const benefitMsg = formatCampaignBenefitMessage(redeemRes.campaign_benefit, t)
                toast.success(benefitMsg || t('好友邀请奖励兑换成功！'))
              } else if (redeemRes && redeemRes.success === false) {
                const warnMsg = translateApiError(
                  redeemRes.error_code || API_ERROR_CODES.UNKNOWN_ERROR,
                  redeemRes.params,
                  t
                )
                toast.warning(t('换绑成功，但{msg}', { msg: warnMsg }))
              }
            } catch (redeemErr: any) {
              console.warn('[DeviceBindModal] 换绑后置补兑邀请码异常:', redeemErr)
            }
          }
          if (skipSuccessDelay) {
            void syncFromCloud().catch(syncErr => {
              console.warn('[DeviceBindModal] 设备替换后同步云端权益失败:', syncErr)
            })
            void Promise.resolve().then(() => {
              onLoginSuccess?.()
              onOpenChange(false)
            })
            return
          }
          await syncFromCloud().catch(syncErr => {
            console.warn('[DeviceBindModal] 设备替换后同步云端权益失败:', syncErr)
          })
          closeTimerRef.current = setTimeout(() => {
            onLoginSuccess?.()
            onOpenChange(false)
          }, 1200)
        }}
      />
    </Dialog>
  )
}

export const DeviceBindModal: React.FC<DeviceBindModalProps> = props => {
  const { t } = useVoerkaI18n(i18nScope)
  const {
    hasRegionBridge,
    canShowRegionTabs,
    showConflictNotice,
    conflictSuggestedRegion,
    selectedRegion,
    isRegionSubmitting,
    isSwitching,
    selectRegionTab,
    waitPendingRegionSync,
    confirmRegion
  } = useRegionAuthSwitcher({
    open: props.open,
    suggestedRegion: props.suggestedRegion,
    logPrefix: 'DeviceBindModal'
  })

  const handleAuthCompleted = useCallback(() => confirmRegion('login'), [confirmRegion])

  const regionTabHeader = canShowRegionTabs ? (
    <div className={`space-y-2 mb-2 ${props.allowClose && !isSwitching ? 'mt-8' : ''}`}>
      <div
        data-testid="region-tabs"
        className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-muted/60 border border-border/60"
      >
        <Button
          type="button"
          size="sm"
          variant={selectedRegion === 'cn' ? 'default' : 'ghost'}
          data-testid="region-tab-cn"
          disabled={isRegionSubmitting || isSwitching}
          className="h-8 text-xs font-semibold rounded-lg"
          onClick={() => selectRegionTab('cn')}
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
          onClick={() => selectRegionTab('intl')}
        >
          {t('国际版')}
        </Button>
      </div>
      <RegionConflictNotice
        visible={showConflictNotice}
        suggestedRegion={conflictSuggestedRegion}
      />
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

  const showOfflineSwitch = props.showOfflineSwitch ?? true
  const footerExtra =
    (props.onSwitchToOfflineLicense && showOfflineSwitch) || props.allowClose ? (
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
        {props.onSwitchToOfflineLicense && showOfflineSwitch && (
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

  if (!hasRegionBridge) {
    if (getAppRegion() === 'intl') {
      return (
        <IntlDeviceBindModal
          open={props.open}
          onOpenChange={props.onOpenChange}
          allowClose={props.allowClose}
          skipSuccessDelay={props.skipSuccessDelay}
          onLoginSuccess={props.onLoginSuccess}
          onPhaseChange={props.onPhaseChange}
          footerExtra={footerExtra}
        />
      )
    }
    return <CnDeviceBindModal {...props} footerExtra={footerExtra} />
  }

  if (selectedRegion === 'intl') {
    return (
      <IntlDeviceBindModal
        open={props.open}
        onOpenChange={props.onOpenChange}
        allowClose={props.allowClose}
        skipSuccessDelay={props.skipSuccessDelay}
        onLoginSuccess={props.onLoginSuccess}
        onPhaseChange={props.onPhaseChange}
        regionTabHeader={regionTabHeader}
        footerExtra={footerExtra}
        switchingNotice={switchingNotice}
        isRegionSubmitting={isRegionSubmitting || isSwitching}
        onBeforeAuthRequest={waitPendingRegionSync}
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
      onBeforeAuthRequest={waitPendingRegionSync}
      onAuthCompleted={handleAuthCompleted}
    />
  )
}
