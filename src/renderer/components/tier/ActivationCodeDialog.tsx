import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { Button } from '../ui/button'
import { t } from '@app/languages'
import { KeyRound, RefreshCw } from 'lucide-react'
import { ActivationCodeSection } from './ActivationCodeSection'
import { useAppRegion, type AppRegion } from '../../lib/app-region'
import { toast } from '../common/Toast'

interface ActivationCodeDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onActivated?: () => void
  onSwitchToOnlineLogin?: () => void
}

export const ActivationCodeDialog: React.FC<ActivationCodeDialogProps> = ({
  open,
  onOpenChange,
  onActivated,
  onSwitchToOnlineLogin
}) => {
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
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [selectedRegion, setSelectedRegion] = useState<AppRegion>(
    () => regionState.pendingAuthRegion ?? regionState.activeRegion
  )
  const [isRegionSubmitting, setIsRegionSubmitting] = useState(false)
  const [isSwitching, setIsSwitching] = useState(false)

  useEffect(() => {
    if (!canShowRegionTabs) {
      userPickedRegionRef.current = null
      setSelectedRegion(regionState.activeRegion)
      return
    }
    if (userPickedRegionRef.current) return
    setSelectedRegion(regionState.pendingAuthRegion ?? regionState.activeRegion)
  }, [canShowRegionTabs, regionState.activeRegion, regionState.pendingAuthRegion])

  useEffect(() => {
    if (!hasRegionBridge) return
    if (!open) {
      userPickedRegionRef.current = null
      submittingRef.current = false
      setIsRegionSubmitting(false)
      setIsSwitching(false)
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
  }, [hasRegionBridge, open])

  const handleSelectRegionTab = useCallback(
    (nextRegion: AppRegion) => {
      if (submittingRef.current || isRegionSubmitting || isSwitching) return
      userPickedRegionRef.current = nextRegion
      setSelectedRegion(nextRegion)
      void window.electronAPI?.region?.setPendingAuthRegion?.(nextRegion)
    },
    [isRegionSubmitting, isSwitching]
  )

  const handleConfirmRegion = useCallback(async (): Promise<'ok' | 'switching' | 'error'> => {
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
        confirmedBy: 'offline_license'
      })
      if (!res?.ok) {
        submittingRef.current = false
        setIsRegionSubmitting(false)
        toast.error(t('区域确认失败，请稍后重试'))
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
      console.warn('[ActivationCodeDialog] 离线授权区域确认失败:', err)
      submittingRef.current = false
      setIsRegionSubmitting(false)
      toast.error(t('区域确认失败，请稍后重试'))
      return 'error'
    }
  }, [isSwitching, selectedRegion])

  const handleActivated = useCallback(() => {
    onActivated?.()
    closeTimerRef.current = setTimeout(() => onOpenChange(false), 2000)
  }, [onActivated, onOpenChange])

  if (!open) return null

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen && isSwitching) return
        onOpenChange(nextOpen)
      }}
    >
      <DialogContent
        className={`max-w-2xl p-0 overflow-hidden border border-border/80 shadow-2xl rounded-3xl bg-background/95 backdrop-blur-2xl no-drag [&>button]:w-8 [&>button]:h-8 [&>button]:flex [&>button]:items-center [&>button]:justify-center [&>button_svg]:w-4 [&>button_svg]:h-4 [&>button]:top-4 [&>button]:right-4 [&>button]:rounded-full [&>button]:bg-muted/50 hover:[&>button]:bg-muted ${
          isSwitching ? '[&>button:last-child]:hidden' : ''
        }`}
        onPointerDownOutside={e => {
          if (isSwitching) e.preventDefault()
        }}
        onEscapeKeyDown={e => {
          if (isSwitching) e.preventDefault()
        }}
      >
        {/* 顶部企业版紫罗兰与深色渐变微光背景 */}
        <div className="absolute top-0 left-1/2 -translate-x-1/2 w-96 h-28 bg-gradient-to-r from-violet-500/15 via-purple-500/15 to-indigo-500/15 blur-3xl pointer-events-none rounded-full" />

        <DialogHeader className="p-6 pb-2 text-center space-y-2 relative z-10">
          <div className="flex flex-col items-center justify-center gap-2 mb-1">
            <div className="p-3 bg-gradient-to-br from-violet-500/15 via-purple-500/10 to-indigo-500/15 rounded-2xl ring-1 ring-violet-500/30 text-violet-500 shadow-inner">
              <KeyRound className="w-7 h-7" />
            </div>
            <span className="text-[10px] uppercase font-black tracking-widest px-2.5 py-0.5 rounded-full bg-violet-500/10 text-violet-600 dark:text-violet-400 border border-violet-500/20">
              {t('企业版专属')}
            </span>
          </div>
          <DialogTitle className="text-2xl font-black tracking-tight text-foreground leading-tight text-center">
            {t('兑换授权激活码')}
          </DialogTitle>
          <DialogDescription className="text-xs font-semibold text-muted-foreground max-w-md mx-auto leading-relaxed text-center">
            {t('在官网购买离线企业授权后，在此输入专属授权码，即时在本地离线校验激活')}
          </DialogDescription>
        </DialogHeader>

        <div className="px-6 pb-6 relative z-10">
          {canShowRegionTabs && !isSwitching && (
            <div className="space-y-1.5 mb-4" data-testid="activation-region-tabs">
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-muted/60 border border-border/60">
                <Button
                  type="button"
                  size="sm"
                  variant={selectedRegion === 'cn' ? 'default' : 'ghost'}
                  data-testid="activation-region-tab-cn"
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
                  data-testid="activation-region-tab-intl"
                  disabled={isRegionSubmitting || isSwitching}
                  className="h-8 text-xs font-semibold rounded-lg"
                  onClick={() => handleSelectRegionTab('intl')}
                >
                  {t('国际版')}
                </Button>
              </div>
              <p
                data-testid="activation-region-hint"
                className="text-xs text-muted-foreground text-center"
              >
                {t('激活后将使用该版本的账号体系')}
              </p>
            </div>
          )}

          {isSwitching ? (
            <div
              data-testid="activation-switching-notice"
              className="flex flex-col items-center justify-center py-8 space-y-2.5 text-center rounded-xl bg-primary/5 border border-primary/20 px-4"
            >
              <RefreshCw className="w-7 h-7 animate-spin text-primary" />
              <p className="text-sm font-semibold text-foreground">
                {t('正在为您切换至目标区域版本，应用即将自动重启...')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('如果长时间未自动重启，请手动关闭并重新打开应用。')}
              </p>
            </div>
          ) : (
            <>
              <ActivationCodeSection
                tier="enterprise"
                disabled={isRegionSubmitting || isSwitching}
                onConfirmRegion={handleConfirmRegion}
                onActivated={handleActivated}
              />
              {onSwitchToOnlineLogin && (
                <div className="pt-3 flex justify-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="activation-switch-to-online-btn"
                    disabled={isRegionSubmitting}
                    className="text-xs text-muted-foreground hover:text-foreground"
                    onClick={onSwitchToOnlineLogin}
                  >
                    {t('切换到在线账号登录')}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
