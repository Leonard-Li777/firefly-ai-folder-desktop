import React, { useEffect, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/renderer/components/ui/dialog'
import { Button } from '@/renderer/components/ui/button'
import { MaterialIcon } from '@/renderer/lib/utils'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { openExternalLink } from '@/renderer/lib/external-link'
import { ALIGHT_SITE_ORIGIN, getOfficialSiteOrigin } from '@/renderer/lib/marketing-link'
import { getEditionPolicy } from '@/shared/edition'
import { LogCategory, logger } from '@firefly/shared'
import {
  MS_STORE_PDP_URI,
  MS_STORE_WEB_URL,
  type DistributionChannel,
  type UpdateStatePayload
} from '@/shared/types/update-state'

export type UpdateChangelogModalSource = 'v3-capsule' | 'about-review'

export interface UpdateChangelogDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  modalSource: UpdateChangelogModalSource
  channel: DistributionChannel
  targetVersion: string
  releaseNotes: string[] | null
  appUpdateState: UpdateStatePayload | null
  activeRegion: 'cn' | 'intl'
  onAutoUpdateEnabled?: (nextState: UpdateStatePayload) => void
  onEnableAutoUpdateFailed?: () => void
}

/**
 * 共享更新日志弹窗组件
 *
 * 供 FooterUpdateStatus（v3-capsule）与 AboutDialog（about-review）共同复用，
 * 严格按分发渠道（standalone / msix / flatpak）× 自动更新开关 × 打开来源分流合规按钮矩阵。
 */
export function UpdateChangelogDialog({
  open,
  onOpenChange,
  modalSource,
  channel,
  targetVersion,
  releaseNotes,
  appUpdateState,
  activeRegion,
  onAutoUpdateEnabled,
  onEnableAutoUpdateFailed
}: UpdateChangelogDialogProps) {
  const { t } = useVoerkaI18n(i18nScope)
  const [isEnablingAutoUpdate, setIsEnablingAutoUpdate] = useState(false)
  const [enableAutoUpdateError, setEnableAutoUpdateError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setEnableAutoUpdateError(null)
    }
  }, [open])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setEnableAutoUpdateError(null)
    }
    onOpenChange(nextOpen)
  }

  const handleEnableAutoUpdate = async () => {
    if (isEnablingAutoUpdate) return
    setIsEnablingAutoUpdate(true)
    setEnableAutoUpdateError(null)
    try {
      const setAutoUpdateEnabled = window.electronAPI?.update?.setAutoUpdateEnabled
      if (!setAutoUpdateEnabled) {
        throw new Error('setAutoUpdateEnabled is unavailable')
      }
      const next = await setAutoUpdateEnabled(true, { triggerCheck: true })
      onAutoUpdateEnabled?.(next)
      handleOpenChange(false)
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[UpdateChangelogDialog] 启动自动更新失败:', err)
      setEnableAutoUpdateError(t('开启自动更新失败，请稍后重试'))
      onEnableAutoUpdateFailed?.()
    } finally {
      setIsEnablingAutoUpdate(false)
    }
  }

  const handleOpenMsStore = async () => {
    try {
      const result = await window.electronAPI?.utils?.openExternal?.(MS_STORE_PDP_URI)
      if (!result?.success) {
        await openExternalLink(MS_STORE_WEB_URL)
      }
    } catch {
      await openExternalLink(MS_STORE_WEB_URL)
    } finally {
      handleOpenChange(false)
    }
  }

  const hasReleaseNotes = Array.isArray(releaseNotes) && releaseNotes.length > 0
  const isStoreChannel = channel === 'msix' || channel === 'flatpak'
  const isStandaloneManagedFallback = Boolean(appUpdateState?.managedByStore)
  const isStandaloneAutoEnabledReadOnly =
    channel === 'standalone' &&
    !isStandaloneManagedFallback &&
    modalSource === 'about-review' &&
    Boolean(appUpdateState?.autoUpdateEnabled)
  const isStandaloneManualMode =
    channel === 'standalone' &&
    !isStandaloneManagedFallback &&
    appUpdateState?.autoUpdateEnabled === false

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-[650px] w-full">
        <DialogHeader className="text-foreground/80">
          <DialogTitle className="flex items-center gap-2">
            <MaterialIcon icon="update" className="text-blue-500" />
            {getEditionPolicy().isSearchFree
              ? t('萤核千寻 - 更新日志')
              : t('萤核智能文件夹 - 更新日志')}
          </DialogTitle>
          <DialogDescription>
            {t('最新版本: v{version}', { version: targetVersion })}
          </DialogDescription>
        </DialogHeader>

        <div className="py-4 space-y-3">
          <div className="rounded-md border p-4 bg-muted/30 text-sm">
            {hasReleaseNotes ? (
              <ul className="space-y-2 list-disc pl-4 text-foreground/80">
                {releaseNotes.map((note, index) => (
                  <li key={index} className="leading-relaxed">
                    {note}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-foreground/80 leading-relaxed">
                {isStoreChannel
                  ? t('应用商店已发布新版本，请前往商店查看更新说明并升级')
                  : t('包含多项性能优化与问题修复')}
              </p>
            )}

            {channel === 'flatpak' && (
              <p className="mt-3 pt-3 border-t border-border/60 text-xs text-muted-foreground">
                {t('请通过系统软件中心或 Flatpak 获取此版本更新')}
              </p>
            )}
          </div>

          {enableAutoUpdateError && (
            <p role="alert" className="text-xs font-medium text-destructive">
              {enableAutoUpdateError}
            </p>
          )}
        </div>

        <DialogFooter className="flex gap-2 sm:justify-end">
          {channel === 'msix' ? (
            <>
              <Button
                variant="ghost"
                onClick={() => handleOpenChange(false)}
                className="text-foreground/80"
              >
                {t('关闭')}
              </Button>
              <Button
                variant="default"
                onClick={() => {
                  void handleOpenMsStore()
                }}
              >
                <MaterialIcon icon="open_in_new" className="mr-2 h-4 w-4" />
                {t('前往 Microsoft Store 更新')}
              </Button>
            </>
          ) : channel === 'flatpak' ? (
            <Button variant="default" onClick={() => handleOpenChange(false)}>
              {t('知道了')}
            </Button>
          ) : isStandaloneManualMode ? (
            <>
              <Button
                variant="ghost"
                onClick={() => handleOpenChange(false)}
                className="text-foreground/80"
              >
                {t('关闭')}
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  const downloadUrl = getEditionPolicy().isSearchFree
                    ? ALIGHT_SITE_ORIGIN
                    : `${getOfficialSiteOrigin(activeRegion)}/download`
                  openExternalLink(downloadUrl, {
                    errorTitle: t('无法打开下载页面')
                  })
                  handleOpenChange(false)
                }}
              >
                <MaterialIcon icon="download" className="mr-2 h-4 w-4" />
                {t('去官网下载新版')}
              </Button>
              <Button
                variant="default"
                disabled={isEnablingAutoUpdate}
                onClick={() => {
                  void handleEnableAutoUpdate()
                }}
              >
                <MaterialIcon icon="autorenew" className="mr-2 h-4 w-4" />
                {t('启动自动更新')}
              </Button>
            </>
          ) : isStandaloneAutoEnabledReadOnly || isStandaloneManagedFallback ? (
            <Button variant="outline" onClick={() => handleOpenChange(false)}>
              {t('关闭')}
            </Button>
          ) : (
            <Button variant="outline" onClick={() => handleOpenChange(false)}>
              {t('关闭')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
