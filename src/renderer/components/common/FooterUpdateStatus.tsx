import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@/renderer/components/ui/button'
import { MaterialIcon } from '@/renderer/lib/utils'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { openExternalLink } from '@/renderer/lib/external-link'
import { ALIGHT_SITE_ORIGIN, buildOfficialUpdatesUrl } from '@/renderer/lib/marketing-link'
import { getEditionPolicy } from '@/shared/edition'
import { compareVersions, LogCategory, logger } from '@firefly/shared'
import type { NextVersionInfo as ConfigNextVersionInfo } from '@firefly/types'
import {
  canUseStandaloneUpdater,
  deriveFooterUpdateViewModel,
  type DistributionChannel,
  type NextVersionChannelInput,
  type UpdateStatePayload
} from '@/shared/types/update-state'
import { UpdateChangelogDialog } from '@/renderer/components/update/UpdateChangelogDialog'

export const UPDATE_POPOVER_AUTO_HIDE_MS = 6000

export function getDismissedV3UpdateVersionKey(channel: DistributionChannel): string {
  return `firefly_dismissed_v3_update_version_${channel}`
}

function readDismissedVersion(channel: DistributionChannel): string | null {
  try {
    return window.localStorage.getItem(getDismissedV3UpdateVersionKey(channel))
  } catch (err) {
    logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 读取已读更新版本失败:', err)
    return null
  }
}

function writeDismissedVersion(channel: DistributionChannel, version: string): void {
  try {
    window.localStorage.setItem(getDismissedV3UpdateVersionKey(channel), version)
  } catch (err) {
    logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 写入已读更新版本失败:', err)
  }
}

function removeDismissedVersion(channel: DistributionChannel): void {
  try {
    window.localStorage.removeItem(getDismissedV3UpdateVersionKey(channel))
  } catch (err) {
    logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 清除已读更新版本失败:', err)
  }
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`
}

export type NextVersionInfo = Partial<
  Pick<
    ConfigNextVersionInfo,
    | 'version'
    | 'msixVersion'
    | 'flatpakVersion'
    | 'releaseNotes'
    | 'msixReleaseNotes'
    | 'flatpakReleaseNotes'
  >
>

export interface FooterUpdateStatusProps {
  /** 来自配置同步的新版本元数据 */
  nextVersion?: NextVersionInfo | NextVersionChannelInput | null
  /** 当前活跃区域（用于拼接官网下载页地址） */
  activeRegion: 'cn' | 'intl'
}

interface V3ModalSnapshot {
  channel: DistributionChannel
  targetVersion: string
  releaseNotes: string[] | null
}

/**
 * Footer 右下角常驻更新状态、轻量气泡弹层与更新日志弹窗子组件
 *
 * 独立承载主进程自动更新状态订阅（下载中/待重启/发现新版本）：
 * - 常规差分下载与就绪提示以锚定在进度胶囊上方的轻量气泡弹层呈现，自动展示数秒后收起，避免打扰用户；
 * - 用户点击进度/就绪胶囊可随时再次展开气泡查看进度、查看官网更新日志或触发重启安装；
 * - V3/V4 渲染严格由 deriveFooterUpdateViewModel 视图模型互斥驱动；
 * - 强制更新仍由 UpdateNotification 全屏阻断遮罩独占承接。
 */
export function FooterUpdateStatus({ nextVersion, activeRegion }: FooterUpdateStatusProps) {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [showUpdateModal, setShowUpdateModal] = useState(false)
  const [v3ModalSnapshot, setV3ModalSnapshot] = useState<V3ModalSnapshot | null>(null)
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null)
  const [openPackageError, setOpenPackageError] = useState<string | null>(null)
  const currentVersion = __APP_VERSION__

  // 订阅主进程自动更新状态，在 Footer 右下角常驻展示下载进度与「立即重启更新」入口
  const [appUpdateState, setAppUpdateState] = useState<UpdateStatePayload | null>(null)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [autoHideActive, setAutoHideActive] = useState(false)
  const [isHoveringPopover, setIsHoveringPopover] = useState(false)
  const [downloadPlatform, setDownloadPlatform] = useState<string>('win32')

  const containerRef = useRef<HTMLDivElement | null>(null)
  const prevV4StatusRef = useRef<'downloading' | 'downloaded' | 'installing' | null>(null)
  const prevDismissedRef = useRef<{
    channel: DistributionChannel
    previousValue: string | null
  } | null>(null)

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
    let receivedPush = false
    window.electronAPI.update
      .getState()
      .then(state => {
        if (active && !receivedPush && state) setAppUpdateState(state)
      })
      .catch(err => {
        logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 获取自动更新状态失败:', err)
      })
    const unsubscribe = window.electronAPI.update.onStatusChanged(state => {
      if (active) {
        receivedPush = true
        setAppUpdateState(state)
      }
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  // 渠道晚到恢复已读版本（严禁首帧 appUpdateState === null 时读 ..._undefined 键）
  const channel = appUpdateState?.distributionChannel ?? null
  useEffect(() => {
    if (!channel) return
    setDismissedVersion(readDismissedVersion(channel))
  }, [channel])

  const vm = deriveFooterUpdateViewModel({
    appUpdateState,
    nextVersion,
    currentVersion,
    dismissedVersion,
    compareVersions
  })

  const isMandatory = Boolean(appUpdateState?.isMandatory)
  const v4Status = vm.kind === 'v4' ? vm.status : null

  // 仅当视图模型处于 v4（独立版 downloading / downloaded，非强更）时自动弹出轻量气泡
  useEffect(() => {
    const prevStatus = prevV4StatusRef.current
    prevV4StatusRef.current = v4Status

    if (isMandatory || (v4Status !== 'downloading' && v4Status !== 'downloaded')) {
      setPopoverOpen(false)
      setAutoHideActive(false)
      setIsHoveringPopover(false)
      setOpenPackageError(null)
      return
    }

    if (prevStatus !== v4Status) {
      setPopoverOpen(true)
      setAutoHideActive(true)
      setIsHoveringPopover(false)
      setOpenPackageError(null)
    }
  }, [v4Status, isMandatory])

  // 气泡关闭或卸载时必须归零悬停状态，避免 onMouseLeave 未触发导致下次自动收起卡死
  useEffect(() => {
    if (!popoverOpen) {
      setIsHoveringPopover(false)
    }
  }, [popoverOpen])

  // V3 胶囊弹窗打开期间若独立版切回自动更新或进入 V4 态，自动收口关闭弹窗
  const modalSource = 'v3-capsule' as const
  useEffect(() => {
    if (
      modalSource === 'v3-capsule' &&
      showUpdateModal &&
      appUpdateState &&
      canUseStandaloneUpdater(appUpdateState) &&
      (appUpdateState.autoUpdateEnabled || vm.kind === 'v4')
    ) {
      setShowUpdateModal(false)
    }
  }, [showUpdateModal, appUpdateState, vm.kind])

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

  if (vm.kind === 'hidden' && !showUpdateModal) {
    return null
  }

  const handleTogglePopover = () => {
    const next = !popoverOpen
    setPopoverOpen(next)
    // 手动点击展开时取消自动隐藏，由用户自主操作或点击外部收起
    setAutoHideActive(false)
    if (!next) {
      setOpenPackageError(null)
    }
  }

  const handleClosePopover = () => {
    setPopoverOpen(false)
    setAutoHideActive(false)
    setIsHoveringPopover(false)
    setOpenPackageError(null)
  }

  const handleViewChangelog = () => {
    void openExternalLink(
      getEditionPolicy().isSearchFree
        ? ALIGHT_SITE_ORIGIN
        : buildOfficialUpdatesUrl(appUpdateState?.latestVersion, {
            region: activeRegion,
            activeLanguage
          })
    )
  }

  const handleOpenV3Modal = (v3Vm: Extract<typeof vm, { kind: 'v3' }>) => {
    prevDismissedRef.current = {
      channel: v3Vm.channel,
      previousValue: dismissedVersion
    }
    setV3ModalSnapshot({
      channel: v3Vm.channel,
      targetVersion: v3Vm.targetVersion,
      releaseNotes: v3Vm.releaseNotes
    })
    setDismissedVersion(v3Vm.targetVersion)
    writeDismissedVersion(v3Vm.channel, v3Vm.targetVersion)
    setShowUpdateModal(true)
  }

  const handleEnableAutoUpdateFailed = () => {
    const prev = prevDismissedRef.current
    if (!prev) return
    setDismissedVersion(prev.previousValue)
    if (prev.previousValue === null) {
      removeDismissedVersion(prev.channel)
    } else {
      writeDismissedVersion(prev.channel, prev.previousValue)
    }
    prevDismissedRef.current = null
  }

  const handleOpenDownloadedPackage = async () => {
    setOpenPackageError(null)
    let filePath = appUpdateState?.downloadedFilePath ?? null
    if (!filePath) {
      try {
        const latest = await window.electronAPI?.update?.getState?.()
        if (latest) {
          setAppUpdateState(latest)
          filePath = latest.downloadedFilePath ?? null
        }
      } catch (err) {
        logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 反拉安装包路径失败:', err)
        setOpenPackageError(t('未找到安装包，请重新下载'))
        return
      }
    }

    if (filePath) {
      window.electronAPI?.utils?.openFileWithDefaultApp?.(filePath)
    } else {
      logger.warn(LogCategory.RENDERER, '[FooterUpdateStatus] 未找到已下载安装包路径，跳过打开操作')
      setOpenPackageError(t('未找到安装包，请重新下载'))
    }
  }

  const renderPopover = () => {
    if (vm.kind !== 'v4' || !popoverOpen || !appUpdateState || isMandatory) {
      return null
    }
    const { latestVersion, progress } = appUpdateState
    const status = vm.status
    if (status !== 'downloading' && status !== 'downloaded') {
      return null
    }
    const displayVersion = (latestVersion ?? '').trim().replace(/^[vV]+/, '')
    const clampedPercent = progress ? Math.min(100, Math.max(0, Math.round(progress.percent))) : 0

    return (
      <div
        role="dialog"
        aria-label={status === 'downloaded' ? t('新版本已就绪') : t('正在后台下载新版本')}
        data-testid="footer-update-popover"
        onMouseEnter={() => setIsHoveringPopover(true)}
        onMouseLeave={() => setIsHoveringPopover(false)}
        className="absolute bottom-full right-0 mb-2.5 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border/80 bg-card/95 backdrop-blur-md p-4 shadow-xl transition-all duration-200 animate-in fade-in slide-in-from-bottom-2"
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
              {displayVersion
                ? getEditionPolicy().isSearchFree
                  ? t('萤核千寻 v{version} 已下载完成，可立即重启更新或在下次启动时自动应用。', {
                      version: displayVersion
                    })
                  : t(
                      '萤核智能文件夹 v{version} 已下载完成，可立即重启更新或在下次启动时自动应用。',
                      {
                        version: displayVersion
                      }
                    )
                : t('新版本已下载完成，可立即重启更新或在下次启动时自动应用。')}
            </p>
          ) : (
            <p>
              {displayVersion
                ? t('正在为您拉取最新版本 v{version} 增量差分更新包...', {
                    version: displayVersion
                  })
                : t('正在为您拉取最新版本增量差分更新包...')}
            </p>
          )}
        </div>

        {/* 下载进度条 */}
        {status === 'downloading' && progress && (
          <div className="mt-3 space-y-1">
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>{clampedPercent}%</span>
              <span>{formatBytes(progress.bytesPerSecond)}/s</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full bg-primary transition-all duration-200 ease-out"
                style={{ width: `${clampedPercent}%` }}
              />
            </div>
          </div>
        )}

        {openPackageError && (
          <p role="alert" className="mt-2 text-xs font-medium text-destructive">
            {openPackageError}
          </p>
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
                onClick={async () => {
                  await handleOpenDownloadedPackage()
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
    if (vm.kind === 'v4' && vm.status === 'downloading') {
      const percent = Math.min(100, Math.max(0, Math.round(appUpdateState?.progress?.percent ?? 0)))
      const badgeVersion = (appUpdateState?.latestVersion ?? '').trim().replace(/^[vV]+/, '')
      return (
        <button
          type="button"
          data-testid="footer-update-downloading-badge"
          aria-expanded={popoverOpen}
          onClick={handleTogglePopover}
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-blue-500/10 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400 rounded-full border border-blue-500/20 text-xs font-medium transition-colors cursor-pointer"
          title={
            badgeVersion
              ? t('正在后台下载新版本 v{version}', { version: badgeVersion })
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

    if (vm.kind === 'v4' && (vm.status === 'downloaded' || vm.status === 'installing')) {
      const isInstalling = vm.status === 'installing'
      const readyLabel = isInstalling
        ? t('正在准备安装...')
        : isOverwriteGuidePlatform
          ? t('新版本已就绪')
          : t('立即重启更新')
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
            icon={
              isInstalling ? 'sync' : isOverwriteGuidePlatform ? 'system_update' : 'restart_alt'
            }
            className={`text-sm ${isInstalling ? 'animate-spin' : ''}`}
          />
          <span>{readyLabel}</span>
        </button>
      )
    }

    if (vm.kind === 'v3' && vm.showBadge) {
      return (
        <button
          type="button"
          data-testid="footer-update-v3-badge"
          onClick={() => handleOpenV3Modal(vm)}
          className="flex items-center gap-1.5 px-3 py-1 bg-blue-500/10 hover:bg-blue-500/20 text-blue-500 rounded-full transition-all duration-300 animate-pulse border border-blue-500/20 group cursor-pointer"
        >
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500"></span>
          </span>
          <span className="font-medium">
            ⚡️ {t('发现新版本 v{version}', { version: vm.targetVersion })}
          </span>
        </button>
      )
    }

    return null
  }

  const activeModalData =
    v3ModalSnapshot ??
    (vm.kind === 'v3'
      ? {
          channel: vm.channel,
          targetVersion: vm.targetVersion,
          releaseNotes: vm.releaseNotes
        }
      : null)

  return (
    <div ref={containerRef} className="relative inline-flex items-center">
      {renderPopover()}
      {renderBadge()}
      {activeModalData && (
        <UpdateChangelogDialog
          open={showUpdateModal}
          onOpenChange={setShowUpdateModal}
          modalSource={modalSource}
          channel={activeModalData.channel}
          targetVersion={activeModalData.targetVersion}
          releaseNotes={activeModalData.releaseNotes}
          appUpdateState={appUpdateState}
          activeRegion={activeRegion}
          onAutoUpdateEnabled={next => {
            prevDismissedRef.current = null
            setAppUpdateState(next)
          }}
          onEnableAutoUpdateFailed={handleEnableAutoUpdateFailed}
        />
      )}
    </div>
  )
}
