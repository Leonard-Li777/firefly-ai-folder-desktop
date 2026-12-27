import React, { useEffect, useState } from 'react'
import { Button } from '../ui/button'
import { MaterialIcon } from '../../lib/utils'
import { openExternalLink } from '../../lib/external-link'
import { ALIGHT_SITE_ORIGIN, getOfficialSiteDomain } from '../../lib/marketing-link'
import { getEditionPolicy } from '../../../shared/edition/index'
import { t } from '@app/languages'
import { LogCategory, logger } from '@firefly/shared'
import {
  canUseStandaloneUpdater,
  type UpdateStatePayload
} from '../../../shared/types/update-state'

export type { UpdateStatePayload }

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`
}

export const UpdateNotification: React.FC = () => {
  const [updateState, setUpdateState] = useState<UpdateStatePayload | null>(null)
  const [isRetrying, setIsRetrying] = useState(false)
  const [openPackageError, setOpenPackageError] = useState<string | null>(null)
  // 工单04 AC4.3：跨平台引导覆盖 —— macOS/Linux 下载就绪后走「打开安装包完成更新」
  const [downloadPlatform, setDownloadPlatform] = useState<string>('win32')
  // 是否为需覆盖安装引导的平台（macOS .dmg / Linux .deb/.rpm/.AppImage）
  const isOverwriteGuidePlatform = downloadPlatform === 'darwin' || downloadPlatform === 'linux'

  useEffect(() => {
    // 复用 renderer 既有 getPlatform 范式，避免自然语言硬编码平台
    try {
      const p = window.electronAPI?.utils?.getPlatform?.()
      if (p) setDownloadPlatform(p)
    } catch {
      // 检测失败按默认 win32 走 quitAndInstall 分支
    }

    if (!window.electronAPI?.update) {
      return
    }

    let active = true
    let receivedPush = false

    // 初始化获取主进程当前更新状态
    window.electronAPI.update
      .getState()
      .then(state => {
        if (active && !receivedPush && state) setUpdateState(state)
      })
      .catch(err => {
        logger.warn(LogCategory.RENDERER, '[UpdateNotification] 获取自动更新状态失败:', err)
      })

    // 订阅主进程更新状态变更广播
    const unsubscribe = window.electronAPI.update.onStatusChanged(state => {
      if (active) {
        receivedPush = true
        setUpdateState(state)
      }
    })

    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  // Fail-Closed：未获取到状态（null）或商店托管渠道（MSIX / Flatpak）静默不渲染浮窗及强制更新遮罩
  if (!canUseStandaloneUpdater(updateState)) {
    return null
  }

  const { status, isMandatory, latestVersion, progress, error, releaseNotes } = updateState

  // --------------------------------------------------------------------------
  // 1. 强制更新场景：全屏不可关闭阻断遮罩 (含逃生通道)
  // --------------------------------------------------------------------------
  if (isMandatory && status !== 'not-available') {
    const isDownloaded = status === 'downloaded'
    const isDownloading = status === 'downloading'
    const isInstalling = status === 'installing'
    const isError = status === 'error'

    return (
      <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-background/95 backdrop-blur-md p-6 select-none">
        <div className="w-full max-w-lg rounded-2xl border border-destructive/30 bg-card p-8 shadow-2xl space-y-6">
          <div className="flex items-center space-x-3 text-destructive">
            <MaterialIcon icon="warning" className="text-3xl text-destructive" />
            <h2 className="text-2xl font-bold tracking-tight">{t('重要版本更新提示')}</h2>
          </div>

          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              {t(
                '检测到应用存在重大架构或协议演进，当前版本已无法继续提供基础服务，必须升级至 v{version} 即可恢复使用。',
                {
                  version: latestVersion || t('最新版本')
                }
              )}
            </p>
            {releaseNotes && (
              <div className="mt-3 max-h-32 overflow-y-auto rounded-lg bg-muted/40 p-3 text-xs text-foreground/80 font-mono whitespace-pre-wrap">
                {releaseNotes}
              </div>
            )}
          </div>

          {/* 进度条展示 */}
          {isDownloading && progress && (
            <div className="space-y-2">
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{t('正在差分增量下载...')}</span>
                <span>
                  {progress.percent}% ({formatBytes(progress.transferred)} /{' '}
                  {formatBytes(progress.total)})
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                <div
                  className="h-full bg-primary transition-all duration-300 ease-out"
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
              <div className="text-right text-[11px] text-muted-foreground/70">
                {t('速度: {speed}/s', { speed: formatBytes(progress.bytesPerSecond) })}
              </div>
            </div>
          )}

          {/* 错误提示 */}
          {isError && (
            <div className="rounded-lg bg-destructive/10 border border-destructive/20 p-3 text-xs text-destructive flex items-start space-x-2">
              <MaterialIcon icon="error" className="text-base shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-medium">{t('更新包下载遇到网络障碍')}</p>
                <p className="opacity-80 mt-0.5">{error || t('网络连接超时或不可达')}</p>
              </div>
            </div>
          )}

          {/* 安装包路径缺失提示 */}
          {openPackageError && (
            <div
              role="alert"
              className="rounded-lg bg-destructive/10 border border-destructive/20 p-3 text-xs text-destructive flex items-start space-x-2"
            >
              <MaterialIcon icon="error" className="text-base shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-medium">{openPackageError}</p>
              </div>
            </div>
          )}

          {/* 交互按钮与逃生通道 */}
          <div className="flex flex-col sm:flex-row items-center gap-3 pt-2">
            {isDownloaded ? (
              isOverwriteGuidePlatform ? (
                <Button
                  className="w-full sm:flex-1 bg-primary text-primary-foreground font-semibold"
                  size="lg"
                  onClick={async () => {
                    // 工单04 AC4.3 + 动作时反拉：macOS/Linux 走覆盖安装引导，广播空路径时按需反拉权威状态
                    setOpenPackageError(null)
                    let filePath = updateState?.downloadedFilePath ?? null
                    if (!filePath) {
                      try {
                        const latest = await window.electronAPI?.update?.getState?.()
                        if (latest) {
                          setUpdateState(latest)
                          filePath = latest.downloadedFilePath ?? null
                        }
                      } catch (err) {
                        logger.warn(
                          LogCategory.RENDERER,
                          '[UpdateNotification] 反拉安装包路径失败:',
                          err
                        )
                        setOpenPackageError(t('未找到安装包，请重新下载'))
                        return
                      }
                    }

                    if (filePath) {
                      window.electronAPI?.utils?.openFileWithDefaultApp?.(filePath)
                    } else {
                      logger.warn(
                        LogCategory.RENDERER,
                        '[UpdateNotification] 未找到已下载安装包路径，跳过打开操作'
                      )
                      setOpenPackageError(t('未找到安装包，请重新下载'))
                    }
                  }}
                >
                  <MaterialIcon icon="open_in_new" className="mr-2" />
                  {t('打开安装包完成更新')}
                </Button>
              ) : (
                <Button
                  className="w-full sm:flex-1 bg-primary text-primary-foreground font-semibold"
                  size="lg"
                  disabled={isInstalling}
                  onClick={() => {
                    window.electronAPI?.update?.quitAndInstall()
                  }}
                >
                  <MaterialIcon icon="restart_alt" className="mr-2" />
                  {isInstalling ? t('正在准备覆盖安装...') : t('立即重启并生效')}
                </Button>
              )
            ) : isError ? (
              <Button
                className="w-full sm:flex-1"
                variant="default"
                disabled={isRetrying}
                onClick={async () => {
                  setIsRetrying(true)
                  try {
                    await window.electronAPI?.update?.check(true)
                  } finally {
                    setIsRetrying(false)
                  }
                }}
              >
                <MaterialIcon icon="refresh" className="mr-2" />
                {isRetrying ? t('正在重新探测...') : t('重试连接')}
              </Button>
            ) : (
              <Button className="w-full sm:flex-1" disabled variant="secondary">
                <MaterialIcon icon="downloading" className="mr-2 animate-pulse" />
                {t('正在高速下载更新包...')}
              </Button>
            )}

            {/* 官网手动下载逃生通道 */}
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() =>
                openExternalLink(
                  getEditionPolicy().isSearchFree ? ALIGHT_SITE_ORIGIN : getOfficialSiteDomain()
                )
              }
            >
              <MaterialIcon icon="open_in_new" className="mr-2" />
              {t('官网手动下载')}
            </Button>

            {/* 退出应用 */}
            <Button
              variant="ghost"
              className="w-full sm:w-auto text-muted-foreground hover:text-destructive"
              onClick={async () => {
                try {
                  if (window.electronAPI?.update?.exitApp) {
                    await window.electronAPI.update.exitApp()
                  } else {
                    window.close()
                  }
                } catch {
                  window.close()
                }
              }}
            >
              <MaterialIcon icon="power_settings_new" className="mr-1" />
              {t('退出应用')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  // 常规非强制更新已统一收口至 FooterUpdateStatus 右侧更新进度胶囊的轻量气泡弹层，
  // 此处不再弹出独立全屏外浮窗，避免打扰用户。
  return null
}
