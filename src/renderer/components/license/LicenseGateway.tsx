import React, { useState, useEffect, useCallback } from 'react'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../ui/card'
import { Button } from '../ui/button'
import { Alert, AlertDescription, AlertTitle } from '../ui/alert'
import { Key, ShieldAlert, Wifi, Loader2, RefreshCw, X } from 'lucide-react'
import { toast } from '../common/Toast'
import { t } from '@app/languages'
import type { AppRegion } from '../../lib/app-region'
import { useRegionAuthSwitcher } from '../../hooks/useRegionAuthSwitcher'
import { RegionConflictNotice } from '../tier/RegionConflictNotice'
import { validateIdentCode } from '../../lib/marketing-link'
import { EnterpriseLicenseForm, type IdentCodeState } from './EnterpriseLicenseForm'

export type LicenseView = 'choice' | 'enterprise'

export type LicenseActivationOutcome = 'entered' | 'require_login' | void

export interface LicenseActivationInfo {
  status?: string
  source?: string
}

interface LicenseGatewayProps {
  onActivated: (
    info?: LicenseActivationInfo
  ) => LicenseActivationOutcome | Promise<LicenseActivationOutcome>
  status: 'UNAUTHORIZED' | 'EXPIRED' | 'TIME_TAMPERED' | 'AUTHORIZED'
  error?: string
  canOffline?: boolean
  allowClose?: boolean
  onClose?: () => void
  skipSuccessDelay?: boolean
  onPhaseChange?: (phase: 'editing' | 'submitting' | 'succeeded') => void
  onSwitchToOnlineLogin?: () => void
  suggestedRegion?: AppRegion | null
  initialView?: LicenseView
}

export const LicenseGateway: React.FC<LicenseGatewayProps> = ({
  onActivated,
  status,
  error: initialError,
  canOffline = false,
  allowClose = false,
  onClose,
  skipSuccessDelay = false,
  onPhaseChange,
  onSwitchToOnlineLogin,
  suggestedRegion,
  initialView = 'choice'
}) => {
  const [currentView, setCurrentView] = useState<LicenseView>(initialView)
  const [isActivating, setIsActivating] = useState(false)
  const [error, setError] = useState<string | null>(initialError || null)
  const [licenseDraft, setLicenseDraft] = useState<string>('')
  const [identState, setIdentState] = useState<IdentCodeState>({ status: 'loading' })

  const {
    canShowRegionTabs,
    showConflictNotice,
    conflictSuggestedRegion,
    selectedRegion,
    isRegionSubmitting,
    isSwitching,
    selectRegionTab: handleSelectRegionTab,
    waitPendingRegionSync,
    confirmRegion
  } = useRegionAuthSwitcher({
    open: true,
    suggestedRegion,
    logPrefix: 'LicenseGateway'
  })

  const handleConfirmOfflineRegion = useCallback(async () => {
    const outcome = await confirmRegion('offline_license')
    if (outcome === 'error') {
      toast.error(t('区域确认失败，请稍后重试'))
    }
    return outcome
  }, [confirmRegion])

  const region = selectedRegion

  const fetchIdentCode = useCallback(async () => {
    setIdentState({ status: 'loading' })
    try {
      let code = ''
      if (window.electronAPI?.license?.getIdentCode) {
        code = await window.electronAPI.license.getIdentCode()
      }
      if (!code && window.electronAPI?.getMachineId) {
        const machineId = await window.electronAPI.getMachineId()
        if (machineId) {
          const { encodeMachineIdToBase64 } = await import('@firefly/shared')
          code = encodeMachineIdToBase64(machineId)
        }
      }

      const valid = validateIdentCode(code)
      if (valid) {
        setIdentState({ status: 'ready', identCode: valid })
      } else {
        setIdentState({ status: 'error', reason: code ? 'invalid-format' : 'empty' })
      }
    } catch (err) {
      console.error('[LicenseGateway] Failed to fetch ident code:', err)
      setIdentState({ status: 'error', reason: 'ipc-failed' })
    }
  }, [])

  useEffect(() => {
    void fetchIdentCode()
  }, [fetchIdentCode])

  useEffect(() => {
    if (!allowClose || !onClose) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isActivating && !isRegionSubmitting && !isSwitching) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [allowClose, isActivating, isRegionSubmitting, isSwitching, onClose])

  const handleRetryOnline = async () => {
    setIsActivating(true)
    setError(null)
    onPhaseChange?.('submitting')
    try {
      const result = await window.electronAPI!.license.checkOnline()
      if (result.status === 'AUTHORIZED') {
        // 仅当调用方确认已登录放行进入应用时提示「在线验证成功」；未登录用户将转入登录弹窗
        const outcome = await onActivated({
          status: result.status,
          source: result.source
        })
        if (outcome === 'require_login') {
          onPhaseChange?.('editing')
        } else {
          onPhaseChange?.('succeeded')
          toast.success(t('在线验证成功！'))
        }
      } else {
        setError(result.error || t('网络连接失败，请检查设置'))
        onPhaseChange?.('editing')
      }
    } catch (e) {
      setError(t('在线验证过程中发生错误'))
      onPhaseChange?.('editing')
    } finally {
      setIsActivating(false)
    }
  }

  const isChoiceView = currentView === 'choice'

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-background/95 backdrop-blur-sm p-4 overflow-y-auto">
      <Card
        className={`relative w-full max-w-2xl shadow-2xl border-2 border-primary/20 transition-all duration-300 ${
          isChoiceView ? '' : 'p-2 sm:p-4'
        }`}
      >
        {allowClose && onClose && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="license-gateway-close-btn"
            aria-label={t('关闭')}
            disabled={isActivating || isRegionSubmitting || isSwitching}
            className="absolute right-3 top-3 h-8 w-8 text-muted-foreground hover:text-foreground"
            onClick={onClose}
          >
            <X className="w-4 h-4" />
          </Button>
        )}
        {/* 第一屏独占：Header 区域。进入企业离线屏时彻底条件卸载，释放空间 */}
        {isChoiceView && (
          <CardHeader className="text-center space-y-4">
            <div className="mx-auto bg-primary/10 w-16 h-16 rounded-full flex items-center justify-center">
              <Key className="w-8 h-8 text-primary" />
            </div>
            <div>
              <CardTitle className="text-3xl font-bold">{t('软件授权验证')}</CardTitle>
              <CardDescription className="text-lg mt-2">
                {status === 'TIME_TAMPERED'
                  ? t('检测到系统时间异常，请校准时间后再运行。')
                  : error
                    ? error
                    : t(
                        '当前处于离线环境，个人版最长允许离线使用 3 天，请联网刷新授权；企业版可输入离线授权码使用。'
                      )}
              </CardDescription>
            </div>
          </CardHeader>
        )}

        <CardContent className={isChoiceView ? 'space-y-6' : 'p-2 sm:p-3'}>
          {canShowRegionTabs && !isSwitching && (
            <div
              className={`space-y-1.5 mb-3 ${!isChoiceView && allowClose && onClose ? 'mt-8' : ''}`}
              data-testid="license-region-tabs"
            >
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-muted/60 border border-border/60">
                <Button
                  type="button"
                  size="sm"
                  variant={selectedRegion === 'cn' ? 'default' : 'ghost'}
                  data-testid="license-region-tab-cn"
                  disabled={isActivating || isRegionSubmitting || isSwitching}
                  className="h-8 text-xs font-semibold rounded-lg"
                  onClick={() => handleSelectRegionTab('cn')}
                >
                  {t('中国大陆版')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedRegion === 'intl' ? 'default' : 'ghost'}
                  data-testid="license-region-tab-intl"
                  disabled={isActivating || isRegionSubmitting || isSwitching}
                  className="h-8 text-xs font-semibold rounded-lg"
                  onClick={() => handleSelectRegionTab('intl')}
                >
                  {t('国际版')}
                </Button>
              </div>
              <p
                data-testid="license-region-hint"
                className="text-xs text-muted-foreground text-center"
              >
                {t('激活后将使用该版本的账号体系')}
              </p>
              <RegionConflictNotice
                visible={showConflictNotice}
                suggestedRegion={conflictSuggestedRegion}
              />
            </div>
          )}

          {isSwitching ? (
            <div
              data-testid="license-switching-notice"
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
          ) : isChoiceView ? (
            <>
              {error && (
                <Alert variant="destructive">
                  <ShieldAlert className="h-4 w-4" />
                  <AlertTitle>{t('授权验证失败')}</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Button
                  size="lg"
                  className="min-h-14 h-auto py-3 px-4 text-sm font-semibold gap-2 cursor-pointer whitespace-normal leading-snug text-center"
                  onClick={handleRetryOnline}
                  disabled={isActivating || isRegionSubmitting}
                >
                  {isActivating ? (
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  ) : (
                    <Wifi className="w-4 h-4 shrink-0" />
                  )}
                  <span className="min-w-0 i18n-wrap-text">{t('个人，我已打开网络')}</span>
                </Button>
                <Button
                  size="lg"
                  variant="outline"
                  data-testid="license-enter-enterprise-btn"
                  className="min-h-14 h-auto py-3 px-4 text-sm font-semibold gap-2 cursor-pointer whitespace-normal leading-snug text-center"
                  onClick={() => {
                    setCurrentView('enterprise')
                    setError(null)
                  }}
                  disabled={isActivating || isRegionSubmitting}
                >
                  <ShieldAlert className="w-4 h-4 shrink-0" />
                  <span className="min-w-0 i18n-wrap-text">{t('企业，离线授权使用')}</span>
                </Button>
              </div>
              {onSwitchToOnlineLogin && (
                <div className="flex justify-center pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="switch-to-online-login-btn"
                    disabled={isActivating || isRegionSubmitting}
                    className="text-xs text-muted-foreground hover:text-foreground"
                    onClick={onSwitchToOnlineLogin}
                  >
                    {t('切换到在线账号登录')}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <EnterpriseLicenseForm
              region={region}
              identState={identState}
              onRetryIdent={fetchIdentCode}
              licenseDraft={licenseDraft}
              onDraftChange={setLicenseDraft}
              onBack={() => setCurrentView('choice')}
              onBeforeActivate={waitPendingRegionSync}
              onConfirmRegion={handleConfirmOfflineRegion}
              isRegionSubmitting={isRegionSubmitting || isSwitching}
              skipSuccessDelay={skipSuccessDelay}
              onPhaseChange={onPhaseChange}
              onActivated={() => {
                void onActivated({ status: 'AUTHORIZED', source: 'offline_file' })
              }}
            />
          )}
        </CardContent>

        {/* 第一屏独占：底部版权与说明。第二屏彻底卸载以消除双重返回与纵向挤压 */}
        {isChoiceView && (
          <CardFooter className="flex flex-col gap-4">
            <p className="text-xs text-center text-muted-foreground px-8 italic">
              {t('本软件受版权保护，合法授权后方可解锁。')}
            </p>
          </CardFooter>
        )}
      </Card>
    </div>
  )
}
