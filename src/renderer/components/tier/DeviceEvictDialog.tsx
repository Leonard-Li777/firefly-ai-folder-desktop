import React, { useState, useEffect, useCallback, useRef } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { Button } from '../ui/button'
import {
  Laptop,
  ShieldAlert,
  Clock,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  PlusCircle
} from 'lucide-react'
import { useVoerkaI18n } from '@voerkai18n/react'
import { API_ERROR_CODES } from '@firefly/shared'
import { toast } from '../common/Toast'
import { i18nScope } from '@app/languages'
import { translateApiError } from '../../constants/api-error-i18n'
import { useTierStore } from '../../stores/tier-store'

export interface SeatedDevice {
  id: string
  machine_id_tail: string
  slot_index: number
  device_label: string
  platform: string
  is_locked: boolean
  bound_at: string
  last_seen_at?: string
  is_current_machine?: boolean
}

function createClientOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`
}

interface DeviceEvictDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionToken?: string
  onEvictedSuccess?: () => void
  onSwitchAccount?: () => void
}

interface ApiErrorState {
  code: string
  params?: Record<string, string | number>
}

export const DeviceEvictDialog: React.FC<DeviceEvictDialogProps> = ({
  open,
  onOpenChange,
  sessionToken,
  onEvictedSuccess,
  onSwitchAccount
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  const [loading, setLoading] = useState<boolean>(false)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [buyingSlot, setBuyingSlot] = useState<boolean>(false)
  const [switchingAccount, setSwitchingAccount] = useState<boolean>(false)
  const [devices, setDevices] = useState<SeatedDevice[]>([])
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<ApiErrorState | null>(null)
  const [slotLimit, setSlotLimit] = useState<number>(2)
  const [unbindCost, setUnbindCost] = useState<number | null>(null)
  const [slotAddonCost, setSlotAddonCost] = useState<number | null>(null)
  const [accountLocked, setAccountLocked] = useState<boolean>(false)

  // 单意图幂等流水号：仅在结果不确定的网络/并发锁异常时保留重试，确定性业务错误与关闭弹窗时清空
  const evictOpIdRef = useRef<string | null>(null)
  const buyOpIdRef = useRef<string | null>(null)

  const isRetryableError = (code: string) =>
    code === API_ERROR_CODES.NETWORK_ERROR ||
    code === API_ERROR_CODES.CONCURRENT_LOCK_RETRY ||
    code === API_ERROR_CODES.INTERNAL_ERROR

  useEffect(() => {
    if (!open) {
      evictOpIdRef.current = null
      buyOpIdRef.current = null
    }
  }, [open])

  useEffect(() => {
    evictOpIdRef.current = null
    buyOpIdRef.current = null
  }, [sessionToken])

  const errorMessage = errorState ? translateApiError(errorState.code, errorState.params, t) : null
  const hasPaidUnbindCapability = typeof unbindCost === 'number'
  const hasFreeSlot = devices.length < slotLimit
  const canBuySlotAddon =
    !hasFreeSlot &&
    hasPaidUnbindCapability &&
    !accountLocked &&
    slotLimit < 3 &&
    typeof slotAddonCost === 'number' &&
    slotAddonCost > 0

  const refreshWalletAndProfile = useCallback(() => {
    try {
      const store = useTierStore.getState()
      if (typeof store.syncFromCloud === 'function') {
        store.syncFromCloud().catch(() => {})
      } else if (typeof store.fetchProfile === 'function') {
        store.fetchProfile().catch(() => {})
      }
    } catch {}
  }, [])

  const loadDevices = useCallback(async () => {
    setLoading(true)
    setErrorState(null)
    try {
      if (!window.electronAPI?.deviceBind?.listSeatedDevices) {
        console.warn('[DeviceEvictDialog] listSeatedDevices 接口未就绪')
        setErrorState({ code: API_ERROR_CODES.INTERNAL_ERROR })
        return
      }
      const res = await window.electronAPI.deviceBind.listSeatedDevices({ sessionToken })
      if (res.success && Array.isArray(res.devices)) {
        setDevices(res.devices)
        if (typeof (res as any).slot_limit === 'number') {
          setSlotLimit((res as any).slot_limit)
        }
        setUnbindCost(
          typeof (res as any).unbind_cost === 'number' ? (res as any).unbind_cost : null
        )
        setSlotAddonCost(
          typeof (res as any).slot_addon_cost === 'number' ? (res as any).slot_addon_cost : null
        )
        setAccountLocked(Boolean((res as any).is_locked))
        // 默认不主动选中锁定的设备
        const firstReplaceable = res.devices.find(
          (d: SeatedDevice) => !d.is_locked && !d.is_current_machine
        )
        if (firstReplaceable) {
          setSelectedDeviceId(firstReplaceable.id)
        }
      } else {
        console.warn('[DeviceEvictDialog] 获取已绑定设备列表失败:', res?.error_code, res?.message)
        setErrorState({
          code: res?.error_code || API_ERROR_CODES.LIST_DEVICES_FAILED,
          params: res?.params
        })
      }
    } catch (err) {
      console.warn('[DeviceEvictDialog] 获取已绑定设备列表异常:', err)
      setErrorState({ code: API_ERROR_CODES.NETWORK_ERROR })
    } finally {
      setLoading(false)
    }
  }, [sessionToken])

  useEffect(() => {
    if (open) {
      loadDevices()
    } else {
      setDevices([])
      setSelectedDeviceId(null)
      setErrorState(null)
      setSlotLimit(2)
      setUnbindCost(null)
      setSlotAddonCost(null)
      setAccountLocked(false)
      evictOpIdRef.current = null
      buyOpIdRef.current = null
    }
  }, [open, loadDevices])

  // 格式化时间展示
  const formatDate = (dateStr?: string): string => {
    if (!dateStr) return t('未知时间')
    try {
      const d = new Date(dateStr)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    } catch {
      return dateStr
    }
  }

  // 直接入座（当检测到已有空闲席位时，0 萤火）
  const handleDirectSeat = async () => {
    setSubmitting(true)
    setErrorState(null)
    try {
      if (!window.electronAPI?.deviceBind?.seatDevice) {
        setErrorState({ code: API_ERROR_CODES.INTERNAL_ERROR })
        return
      }
      const res = await window.electronAPI.deviceBind.seatDevice({
        sessionToken,
        evictDeviceId: null
      })
      if (res.success && res.seated) {
        toast.success(t('设备入座成功，已完成登录！'))
        refreshWalletAndProfile()
        onEvictedSuccess?.()
        onOpenChange(false)
      } else {
        const errCode = (res?.error_code || '').trim().toUpperCase()
        setErrorState({ code: errCode || API_ERROR_CODES.SEAT_FAILED, params: res?.params })
        await loadDevices()
      }
    } catch {
      setErrorState({ code: API_ERROR_CODES.NETWORK_ERROR })
    } finally {
      setSubmitting(false)
    }
  }

  // 购买永久设备席位并原地入座（buy_and_seat）
  const handleBuySlotAndSeat = async () => {
    if (buyingSlot || submitting) return
    setBuyingSlot(true)
    setErrorState(null)
    try {
      const buyApi = window.electronAPI?.deviceBind?.buySlotAddon
      if (!buyApi) {
        setErrorState({ code: API_ERROR_CODES.INTERNAL_ERROR })
        return
      }
      if (!buyOpIdRef.current) {
        buyOpIdRef.current = createClientOpId()
      }
      const res = await buyApi({
        sessionToken,
        clientOpId: buyOpIdRef.current,
        mode: 'buy_and_seat'
      })
      const errCode = (res?.error_code || '').trim().toUpperCase()
      if (res?.success && res?.seated) {
        buyOpIdRef.current = null
        if (res.replayed || res.already_seated) {
          await loadDevices()
        }
        refreshWalletAndProfile()
        toast.success(
          res.already_seated
            ? t('当前设备已在席位中，已完成登录！')
            : t('已成功加购永久设备席位并完成登录！')
        )
        onEvictedSuccess?.()
        onOpenChange(false)
      } else if (
        errCode === API_ERROR_CODES.SESSION_EXPIRED ||
        errCode === API_ERROR_CODES.LOGIN_SESSION_EXPIRED ||
        errCode === API_ERROR_CODES.UNAUTHORIZED
      ) {
        buyOpIdRef.current = null
        toast.error(translateApiError(errCode, res?.params, t))
        onOpenChange(false)
      } else {
        if (!isRetryableError(errCode)) {
          buyOpIdRef.current = null
        }
        if (
          errCode === API_ERROR_CODES.SLOT_LIMIT_REACHED ||
          errCode === API_ERROR_CODES.DEVICE_LOCKED ||
          errCode === API_ERROR_CODES.DEVICE_LOCKED_BY_OTHER
        ) {
          await loadDevices()
        }
        setErrorState({ code: errCode || API_ERROR_CODES.SEAT_FAILED, params: res?.params })
      }
    } catch {
      setErrorState({ code: API_ERROR_CODES.NETWORK_ERROR })
    } finally {
      setBuyingSlot(false)
    }
  }

  // 执行换绑踢线
  const handleConfirmEvict = async () => {
    if (submitting || buyingSlot) return
    if (hasFreeSlot) {
      await handleDirectSeat()
      return
    }
    if (!selectedDeviceId) {
      toast.error(t('请先选择一台需要替换的旧电脑'))
      return
    }

    const targetDevice = devices.find(d => d.id === selectedDeviceId)
    if (targetDevice?.is_locked) {
      toast.error(t('该设备已被企业策略锁定，无法自助替换'))
      return
    }

    setSubmitting(true)
    setErrorState(null)
    try {
      if (!window.electronAPI?.deviceBind?.seatDevice) {
        console.warn('[DeviceEvictDialog] seatDevice 接口未就绪')
        setErrorState({ code: API_ERROR_CODES.INTERNAL_ERROR })
        return
      }

      if (!evictOpIdRef.current) {
        evictOpIdRef.current = createClientOpId()
      }

      const res = await window.electronAPI.deviceBind.seatDevice({
        sessionToken,
        evictDeviceId: selectedDeviceId,
        idempotencyKey: evictOpIdRef.current
      })

      const errCode = (res?.error_code || '').trim().toUpperCase()
      if (res.success && res.seated) {
        evictOpIdRef.current = null
        if (res.replayed || res.already_seated) {
          await loadDevices()
        }
        refreshWalletAndProfile()
        toast.success(t('设备替换成功，已完成登录！'))
        onEvictedSuccess?.()
        onOpenChange(false)
      } else if (errCode === API_ERROR_CODES.EVICT_TARGET_INVALID) {
        evictOpIdRef.current = null
        toast.warning(translateApiError(errCode, res?.params, t))
        await loadDevices()
      } else if (
        errCode === API_ERROR_CODES.DEVICE_LOCKED ||
        errCode === API_ERROR_CODES.DEVICE_LOCKED_BY_OTHER
      ) {
        evictOpIdRef.current = null
        toast.error(translateApiError(errCode, res?.params, t))
        await loadDevices()
      } else if (errCode === API_ERROR_CODES.CONCURRENT_LOCK_RETRY) {
        setErrorState({ code: errCode, params: res?.params })
      } else if (
        errCode === API_ERROR_CODES.SESSION_EXPIRED ||
        errCode === API_ERROR_CODES.LOGIN_SESSION_EXPIRED ||
        errCode === API_ERROR_CODES.UNAUTHORIZED
      ) {
        evictOpIdRef.current = null
        toast.error(translateApiError(errCode, res?.params, t))
        onOpenChange(false)
      } else {
        if (!isRetryableError(errCode)) {
          evictOpIdRef.current = null
        }
        console.warn('[DeviceEvictDialog] 换绑失败:', res?.error_code, res?.message)
        setErrorState({
          code: errCode || API_ERROR_CODES.SEAT_FAILED,
          params: res?.params
        })
      }
    } catch (err) {
      console.warn('[DeviceEvictDialog] 换绑异常:', err)
      setErrorState({ code: API_ERROR_CODES.NETWORK_ERROR })
    } finally {
      setSubmitting(false)
    }
  }

  // 清理本地未入座凭据并切回登录选型页
  const handleSwitchAccount = async () => {
    setSwitchingAccount(true)
    try {
      const deviceBindApi = window.electronAPI?.deviceBind as any
      if (deviceBindApi?.clearDeviceToken) {
        await deviceBindApi.clearDeviceToken()
      }
    } catch (err) {
      console.warn('[DeviceEvictDialog] 清理本地未入座凭据失败:', err)
    } finally {
      setSwitchingAccount(false)
      onSwitchAccount?.()
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg p-6 bg-card text-card-foreground border-border/80 shadow-2xl rounded-2xl select-none"
        onPointerDownOutside={e => e.preventDefault()}
      >
        <DialogHeader className="text-center sm:text-center space-y-1">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-500/10 text-amber-500 flex items-center justify-center mb-1">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <DialogTitle className="text-lg font-bold tracking-tight">
            {t('设备绑定席位已满（{count} / {limit} 台）', {
              count: devices.length,
              limit: slotLimit
            })}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {t(
              '您的账号最多支持在 {limit} 台电脑上同时登录。请选择一台旧电脑移出席位，以激活当前电脑。',
              {
                limit: slotLimit
              }
            )}
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex flex-col items-center justify-center py-10 space-y-2 text-muted-foreground text-xs">
            <RefreshCw className="w-6 h-6 animate-spin text-primary" />
            <span>{t('正在读取已绑定的设备清单...')}</span>
          </div>
        ) : errorMessage && devices.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 space-y-3">
            <AlertCircle className="w-8 h-8 text-destructive" />
            <span className="text-xs text-destructive text-center font-medium">{errorMessage}</span>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" className="text-xs h-8" onClick={loadDevices}>
                <RefreshCw className="w-3.5 h-3.5 mr-1.5" /> {t('重新加载')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="evict-switch-account-btn"
                className="text-xs h-8 text-muted-foreground hover:text-foreground"
                onClick={handleSwitchAccount}
                disabled={switchingAccount}
              >
                {t('改用其他账号登录')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 py-2">
            {errorMessage && (
              <div className="p-2.5 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
              {devices.map(device => {
                const isSelected = selectedDeviceId === device.id
                const isLocked = device.is_locked

                return (
                  <div
                    key={device.id}
                    onClick={() => {
                      if (!isLocked && !submitting && !buyingSlot) {
                        if (selectedDeviceId !== device.id) {
                          evictOpIdRef.current = null
                        }
                        setSelectedDeviceId(device.id)
                      }
                    }}
                    className={`flex items-center justify-between p-3 rounded-xl border transition-all ${
                      isLocked
                        ? 'opacity-60 bg-muted/30 border-border/40 cursor-not-allowed'
                        : isSelected
                          ? 'bg-primary/5 border-primary shadow-sm cursor-pointer'
                          : 'bg-card hover:bg-muted/40 border-border/60 cursor-pointer'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div
                        className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                          isSelected
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        <Laptop className="w-5 h-5" />
                      </div>
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-foreground">
                            {device.device_label || t('常用电脑')}
                          </span>
                          {isLocked && (
                            <span className="px-1.5 py-0.2 rounded text-[10px] bg-purple-500/10 text-purple-600 dark:text-purple-400 font-semibold border border-purple-500/20">
                              {t('已被锁定 · 禁止替换')}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                          <span>
                            {t('尾号: ...')}
                            {device.machine_id_tail}
                          </span>
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {t('最近使用:')} {formatDate(device.last_seen_at || device.bound_at)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="pl-2">
                      <div
                        className={`w-5 h-5 rounded-full border flex items-center justify-center ${
                          isSelected
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-muted-foreground/30'
                        }`}
                      >
                        {isSelected && <CheckCircle2 className="w-3.5 h-3.5" />}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            {canBuySlotAddon && (
              <div className="p-3 rounded-xl bg-primary/5 border border-primary/20 space-y-2">
                <Button
                  type="button"
                  className="w-full text-xs h-9 font-bold"
                  data-testid="evict-buy-slot-btn"
                  onClick={handleBuySlotAndSeat}
                  disabled={buyingSlot || submitting || switchingAccount}
                >
                  {buyingSlot ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                      {t('正在加购永久席位并登录...')}
                    </>
                  ) : (
                    <>
                      <PlusCircle className="w-3.5 h-3.5 mr-1.5" />
                      {t('购买永久席位并继续（{cost} 萤火）', { cost: slotAddonCost })}
                    </>
                  )}
                </Button>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  {t(
                    '永久增加 1 个设备席位（最多绑定 3 台设备，达上限后仅支持消耗 100 萤火解绑旧设备；不可退换或转移，并发释放席位不自动撤销）。'
                  )}
                </p>
              </div>
            )}

            <div className="pt-1 flex gap-2">
              <Button
                type="button"
                variant="outline"
                className="flex-1 text-xs h-9"
                onClick={() => onOpenChange(false)}
                disabled={submitting || buyingSlot || switchingAccount}
              >
                {t('取消')}
              </Button>
              <Button
                type="button"
                variant={canBuySlotAddon ? 'secondary' : 'default'}
                className="flex-1 text-xs h-9 font-bold"
                onClick={handleConfirmEvict}
                disabled={
                  submitting ||
                  buyingSlot ||
                  switchingAccount ||
                  (!hasFreeSlot && !selectedDeviceId)
                }
              >
                {submitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                    {hasFreeSlot ? t('正在入座...') : t('正在替换并登录...')}
                  </>
                ) : hasFreeSlot ? (
                  t('直接入座（0 萤火）')
                ) : hasPaidUnbindCapability && (unbindCost ?? 0) > 0 ? (
                  t('消耗 {cost} 萤火解绑旧设备', { cost: unbindCost })
                ) : (
                  t('替换所选设备并登录')
                )}
              </Button>
            </div>

            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="evict-switch-account-btn"
                className="text-xs text-muted-foreground hover:text-foreground h-8"
                onClick={handleSwitchAccount}
                disabled={submitting || switchingAccount}
              >
                {t('改用其他账号登录')}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
