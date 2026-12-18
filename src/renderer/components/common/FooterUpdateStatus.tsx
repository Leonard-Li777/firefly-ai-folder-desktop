import React, { useEffect, useRef, useState } from 'react'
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
import { buildOfficialUpdatesUrl, getOfficialSiteOrigin } from '@/renderer/lib/marketing-link'
import { compareVersions, LogCategory, logger } from '@firefly/shared'
import { canUseStandaloneUpdater, type UpdateStatePayload } from '@/shared/types/update-state'

export const UPDATE_POPOVER_AUTO_HIDE_MS = 6000

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`
}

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
 * Footer 右下角常驻更新状态、轻量气泡弹层与更新日志弹窗子组件
 *
 * 独立承载主进程自动更新状态订阅（下载中/待重启/发现新版本）：
 * - 常规差分下载与就绪提示以锚定在进度胶囊上方的轻量气泡弹层呈现，自动展示数秒后收起，避免打扰用户；
 * - 用户点击进度/就绪胶囊可随时再次展开气泡查看进度、查看官网更新日志或触发重启安装；
 * - 强制更新仍由 UpdateNotification 全屏阻断遮罩独占承接。
 */
export function FooterUpdateStatus({ nextVersion, activeRegion }: FooterUpdateStatusProps) {
  const { t } = useVoerkaI18n(i18nScope)
  const [showUpdateModal, setShowUpdateModal] = useState(false)
  const currentVersion = __APP_VERSION__

  // 订阅主进程自动更新状态，在 Footer 右下角常驻展示下载进度与「立即重启更新」入口
  const [appUpdateState, setAppUpdateState] = useState<UpdateStatePayload | null>(null)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [autoHideActive, setAutoHideActive] = useState(false)
  const [isHoveringPopover, setIsHoveringPopover] = useState(false)
  const [downloadPlatform, setDownloadPlatform] = useState<string>('win32')

  const containerRef = useRef<HTMLDivElement | null>(null)
  const prevStatusRef = useRef<UpdateStatePayload['status'] | null>(null)

  // 是否为需覆盖安装引导的平台（macOS .dmg / Linux .deb/.rpm/.AppImage）
  const isOverwriteGuidePlatform = downloadPlatform === 'darwin' || downloadPlatform === 'linux'

  useEffect(() => {
    try {
      const p = window.electronAPI?.utils?.getPlatform?.()
      if (p) setDownloadPlatform(p)
    } catch {
      // 检测失败按默认 win32 走 quitAndInstall 分支
    }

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

  const updateStatus = appUpdateState?.status ?? null
  const isMandatory = Boolean(appUpdateState?.isMandatory)

  // 状态跃迁到 downloading / downloaded（非强更）时自动弹出轻量气泡，并在一段时间后自动收起
  useEffect(() => {
    const prevStatus = prevStatusRef.current
    prevStatusRef.current = updateStatus

    if (isMandatory || (updateStatus !== 'downloading' && updateStatus !== 'downloaded')) {
      setPopoverOpen(false)
      setAutoHideActive(false)
      return
    }

    if (prevStatus !== updateStatus) {
      setPopoverOpen(true)
      setAutoHideActive(true)
    }
  }, [updateStatus, isMandatory])

  // 自动弹出的气泡在倒计时结束后自动收起；悬停期间暂停计时，避免阅读或点击时突然消失
  useEffect(() => {
    if (!popoverOpen || !autoHideActive || isHoveringPopover) {
      return undefined
    }
    const timer = setTimeout(() => {
      setPopoverOpen(false)
      setAutoHideActive(false)
    }, UPDATE_POPOVER_AUTO_HIDE_MS)
    return () => clearTimeout(timer)
  }, [popoverOpen, autoHideActive, isHoveringPopover])

  // 气泡展开时监听外部点击与 Escape 键收起
  useEffect(() => {
    if (!popoverOpen) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setPopoverOpen(false)
        setAutoHideActive(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPopoverOpen(false)
        setAutoHideActive(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [popoverOpen])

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

  const handleTogglePopover = () => {
    setPopoverOpen(prev => {
      const next = !prev
      // 手动点击展开时取消自动隐藏，由用户自主操作或点击外部收起
      setAutoHideActive(false)
      return next
    })
  }

  const handleClosePopover = () => {
    setPopoverOpen(false)
    setAutoHideActive(false)
  }

  const handleViewChangelog = () => {
    void openExternalLink(
      buildOfficialUpdatesUrl(appUpdateState?.latestVersion, { region: activeRegion })
    )
  }

  const renderPopover = () => {
    if (!popoverOpen || !appUpdateState || isMandatory) {
      return null
    }
    const { status, latestVersion, progress } = appUpdateState
    if (status !== 'downloading' && status !== 'downloaded') {
      return null
    }

    return (
      <div
        role="dialog"
        aria-label={status === 'downloaded' ? t('新版本已就绪') : t('正在后台下载新版本')}
        data-testid="footer-update-popover"
        onMouseEnter={() => setIsHoveringPopover(true)}
        onMouseLeave={() => setIsHoveringPopover(false)}
        className="absolute bottom-full right-0 mb-2.5 z-50 w-80 rounded-xl border border-border/80 bg-card/95 backdrop-blur-md p-4 shadow-xl transition-all duration-200 animate-in fade-in slide-in-from-bottom-2"
      >
        <div className="flex items-start justify-between space-x-3">
          <div className="flex items-center space-x-2 text-primary font-semibold text-sm">
            <MaterialIcon
              icon={status === 'downloaded' ? 'system_update' : 'downloading'}
              className={status === 'downloading' ? 'animate-pulse' : ''}
            />
            <span>{status === 'downloaded' ? t('新版本已就绪') : t('正在后台下载新版本')}</span>
          </div>
          <button
            type="button"
            onClick={handleClosePopover}
            className="text-muted-foreground hover:text-foreground text-sm p-1 rounded-md transition-colors cursor-pointer"
            title={t('关闭')}
            aria-label={t('关闭')}
          >
            <MaterialIcon icon="close" className="text-base" />
          </button>
        </div>

        <div className="mt-2 text-xs text-muted-foreground leading-relaxed">
          {status === 'downloaded' ? (
            <p>
              {t('萤核智能文件夹 v{version} 已下载完成，可立即重启更新或在下次启动时自动应用。', {
                version: latestVersion || ''
              })}
            </p>
          ) : (
            <p>
              {t('正在为您拉取最新版本 v{version} 增量差分更新包...', {
                version: latestVersion || ''
              })}
            </p>
          )}
        </div>

        {/* 下载进度条 */}
        {status === 'downloading' && progress && (
          <div className="mt-3 space-y-1">
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>{progress.percent}%</span>
              <span>{formatBytes(progress.bytesPerSecond)}/s</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full bg-primary transition-all duration-200 ease-out"
                style={{ width: `${progress.percent}%` }}
              />
            </div>
          </div>
        )}

        {/* 操作按钮 */}
        {status === 'downloading' && (
          <div className="mt-3 flex items-center justify-end">
            <Button
              size="sm"
              variant="outline"
              className="text-xs h-7 px-2.5"
              onClick={handleViewChangelog}
            >
              <MaterialIcon icon="open_in_new" className="mr-1 text-sm" />
              {t('查看更新')}
            </Button>
          </div>
        )}

        {status === 'downloaded' && (
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="text-xs h-7 px-2 text-muted-foreground hover:text-foreground mr-auto"
              onClick={handleViewChangelog}
            >
              <MaterialIcon icon="open_in_new" className="mr-1 text-sm" />
              {t('查看更新')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="text-xs h-7 px-2.5"
              onClick={handleClosePopover}
            >
              {t('下次启动生效')}
            </Button>
            {isOverwriteGuidePlatform ? (
              <Button
                size="sm"
                variant="default"
                className="text-xs h-7 px-2.5"
                onClick={() => {
                  // 工单04 AC4.3：macOS/Linux 气泡引导打开安装包覆盖安装
                  if (appUpdateState.downloadedFilePath) {
                    window.electronAPI?.utils?.openFileWithDefaultApp?.(
                      appUpdateState.downloadedFilePath
                    )
                  }
                }}
              >
                <MaterialIcon icon="open_in_new" className="mr-1 text-sm" />
                {t('打开安装包完成更新')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="default"
                className="text-xs h-7 px-2.5"
                onClick={() => {
                  void window.electronAPI?.update?.quitAndInstall().catch(err => {
                    logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 触发重启安装失败:', err)
                  })
                }}
              >
                <MaterialIcon icon="restart_alt" className="mr-1 text-sm" />
                {t('立即重启更新')}
              </Button>
            )}
          </div>
        )}

        {/* 气泡底部指向胶囊的小三角 */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-[5px] right-6 h-2.5 w-2.5 rotate-45 border-r border-b border-border/80 bg-card/95"
        />
      </div>
    )
  }

  const renderBadge = () => {
    if (appUpdateState?.status === 'downloading') {
      const percent = Math.round(appUpdateState.progress?.percent ?? 0)
      return (
        <button
          type="button"
          data-testid="footer-update-downloading-badge"
          aria-expanded={popoverOpen}
          onClick={handleTogglePopover}
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-blue-500/10 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400 rounded-full border border-blue-500/20 text-xs font-medium transition-colors cursor-pointer"
          title={
            appUpdateState.latestVersion
              ? t('正在后台下载新版本 v{version}', { version: appUpdateState.latestVersion })
              : t('正在后台下载新版本')
          }
        >
          <MaterialIcon icon="downloading" className="text-sm animate-pulse" />
          <span>
            {t('下载更新中{percent}%', {
              percent
            })}
          </span>
        </button>
      )
    }

    if (appUpdateState?.status === 'downloaded' || appUpdateState?.status === 'installing') {
      const isInstalling = appUpdateState.status === 'installing'
      return (
        <button
          type="button"
          data-testid="footer-update-ready-badge"
          aria-expanded={popoverOpen}
          onClick={() => {
            if (!isInstalling) {
              handleTogglePopover()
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
          type="button"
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
    <div ref={containerRef} className="relative inline-flex items-center">
      {renderPopover()}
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
    </div>
  )
}
