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
import { getOfficialSiteOrigin } from '@/renderer/lib/marketing-link'
import { compareVersions, LogCategory, logger } from '@firefly/shared'
import { canUseStandaloneUpdater, type UpdateStatePayload } from '@/shared/types/update-state'

export interface NextVersionInfo {
  version?: string
  releaseNotes?: string[]
}

export interface FooterUpdateStatusProps {
  /** 来自配置同步的新版本元数据 */
  nextVersion?: NextVersionInfo | null
  /** 当前活跃区域（用于拼接官网下载页地址） */
  activeRegion: 'cn' | 'intl'
}

/**
 * Footer 右下角常驻更新状态与更新日志弹窗子组件
 *
 * 独立承载主进程自动更新状态订阅（下载中/待重启/发现新版本）与更新日志弹窗，
 * 避免状态更新触发整个 Footer 状态栏重渲染。
 */
export function FooterUpdateStatus({ nextVersion, activeRegion }: FooterUpdateStatusProps) {
  const { t } = useVoerkaI18n(i18nScope)
  const [showUpdateModal, setShowUpdateModal] = useState(false)
  const currentVersion = __APP_VERSION__

  // 订阅主进程自动更新状态，在 Footer 右下角常驻展示下载进度与「立即重启更新」入口
  const [appUpdateState, setAppUpdateState] = useState<UpdateStatePayload | null>(null)

  useEffect(() => {
    if (!window.electronAPI?.update) return
    let active = true
    window.electronAPI.update
      .getState()
      .then(state => {
        if (active && state) setAppUpdateState(state)
      })
      .catch(err => {
        logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 获取自动更新状态失败:', err)
      })
    const unsubscribe = window.electronAPI.update.onStatusChanged(state => {
      if (active) setAppUpdateState(state)
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  // Fail-Closed：首帧未拉到更新策略（null）或商店托管渠道（MSIX / Flatpak）静默不展示更新角标与弹窗
  if (!canUseStandaloneUpdater(appUpdateState)) {
    return null
  }

  // 检查是否有新版本 (nextVersion > currentVersion)
  const hasUpdate = !!(
    nextVersion &&
    nextVersion.version &&
    compareVersions(nextVersion.version, currentVersion) === 1
  )

  const renderBadge = () => {
    if (appUpdateState?.status === 'downloading') {
      return (
        <span
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-full border border-blue-500/20 text-xs font-medium"
          title={
            appUpdateState.latestVersion
              ? t('正在后台下载新版本 v{version}', { version: appUpdateState.latestVersion })
              : t('正在后台下载新版本')
          }
        >
          <MaterialIcon icon="downloading" className="text-sm animate-pulse" />
          <span>
            {t('下载更新中{percent}%', {
              percent: Math.round(appUpdateState.progress?.percent ?? 0)
            })}
          </span>
        </span>
      )
    }

    if (appUpdateState?.status === 'downloaded' || appUpdateState?.status === 'installing') {
      const isInstalling = appUpdateState.status === 'installing'
      return (
        <button
          onClick={() => {
            if (!isInstalling) {
              void window.electronAPI?.update?.quitAndInstall().catch(err => {
                logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 触发重启安装失败:', err)
              })
            }
          }}
          disabled={isInstalling}
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-primary/15 hover:bg-primary/25 text-primary rounded-full transition-colors border border-primary/30 text-xs font-medium cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <MaterialIcon
            icon={isInstalling ? 'sync' : 'restart_alt'}
            className={`text-sm ${isInstalling ? 'animate-spin' : ''}`}
          />
          <span>{isInstalling ? t('正在准备安装...') : t('立即重启更新')}</span>
        </button>
      )
    }

    if (hasUpdate && nextVersion?.version) {
      return (
        <button
          onClick={() => setShowUpdateModal(true)}
          className="flex items-center gap-1.5 px-3 py-1 bg-blue-500/10 hover:bg-blue-500/20 text-blue-500 rounded-full transition-all duration-300 animate-pulse border border-blue-500/20 group cursor-pointer"
        >
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500"></span>
          </span>
          <span className="font-medium">
            ⚡️ {t('发现新版本 v{version}', { version: nextVersion.version })}
          </span>
        </button>
      )
    }

    return null
  }

  return (
    <>
      {renderBadge()}
      <Dialog open={showUpdateModal} onOpenChange={setShowUpdateModal}>
        <DialogContent className="max-w-[650px] w-full">
          <DialogHeader className="text-foreground/80">
            <DialogTitle className="flex items-center gap-2">
              <MaterialIcon icon="update" className="text-blue-500" />
              {t('萤核智能文件夹 - 更新日志')}
            </DialogTitle>
            <DialogDescription>
              {t('最新版本: v{version}', { version: nextVersion?.version })}
            </DialogDescription>
          </DialogHeader>

          <div className="py-4">
            <div className="rounded-md border p-4 bg-muted/30 text-sm">
              <ul className="space-y-2 list-disc pl-4 text-foreground/80">
                {nextVersion?.releaseNotes?.map((note: string, index: number) => (
                  <li key={index} className="leading-relaxed">
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <DialogFooter className="flex gap-2 sm:justify-end">
            <Button
              variant="ghost"
              onClick={() => setShowUpdateModal(false)}
              className="text-foreground/80"
            >
              {t('稍后再说')}
            </Button>
            <Button
              className="bg-blue-600 hover:bg-blue-700 text-white"
              onClick={() => {
                openExternalLink(`${getOfficialSiteOrigin(activeRegion)}/download`, {
                  errorTitle: t('无法打开下载页面')
                })
                setShowUpdateModal(false)
              }}
            >
              <MaterialIcon icon="download" className="mr-2 h-4 w-4" />
              {t('去官网下载新版')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
