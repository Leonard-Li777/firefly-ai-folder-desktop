import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '@app/languages'
import { MaterialIcon, cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Switch } from '../ui/switch'
import { Label } from '../ui/label'
import {
  usePreviewOverlayStore,
  getCurrentVideoPlaybackTime,
  VIDEO_PLAYBACK_RATES,
  formatPlaybackRateLabel,
  normalizeMediaPlaybackRate,
  type MediaFitMode
} from '../../stores/preview-overlay-store'
import { TTSActionGroup } from '../common/TTSActionGroup'
import { resolvePreviewExtension } from '../../lib/preview-utils'
import {
  isCategory,
  FileCategory,
  logger,
  LogCategory,
  DIMENSION_CODES,
  SENSITIVE_TAG_CODES,
  isSensitiveSubDimensionCode,
  isSubLevelSensitiveTag
} from '@firefly/shared'
import { getEditionPolicy } from '../../../shared/edition/index'
import { resolveFullEditionWebsiteUrl } from '../../../shared/full-edition-url'
import { getAppRegion } from '../../lib/app-region'
import { openExternalLink } from '../../lib/external-link'
import { toast } from '../common/Toast'

function hasSensitiveTagsInAnalysisResult(result: any): boolean {
  if (!result || typeof result !== 'object') return false
  if (Array.isArray(result.dimensionTags)) {
    for (const group of result.dimensionTags) {
      const dim = typeof group?.dimension === 'string' ? group.dimension : ''
      const tags = Array.isArray(group?.tags) ? group.tags : []
      if (tags.length === 0) continue
      if (dim === DIMENSION_CODES.SENSITIVE_CONTENT || isSensitiveSubDimensionCode(dim)) {
        return true
      }
      for (const tag of tags) {
        const tagId = typeof tag?.id === 'string' ? tag.id : ''
        if (
          (tagId && SENSITIVE_TAG_CODES.has(tagId)) ||
          isSubLevelSensitiveTag({ tagCode: tagId, tagName: tag?.name, viaParentCode: dim })
        ) {
          return true
        }
      }
    }
  }
  if (Array.isArray(result.tagGroups)) {
    for (const group of result.tagGroups) {
      const tags = Array.isArray(group?.tags) ? group.tags : []
      for (const tag of tags) {
        const tagId = typeof tag?.id === 'string' ? tag.id : ''
        if (
          (tagId && SENSITIVE_TAG_CODES.has(tagId)) ||
          isSubLevelSensitiveTag({ tagCode: tagId, tagName: tag?.name })
        ) {
          return true
        }
      }
    }
  }
  return false
}

interface PreviewToolbarProps {
  /** 页面标识，用于操作对应页面的预览状态 */
  pageId: string
  /** 当前预览文件路径（可选），优先用于新窗口打开/默认程序打开，避免使用全局残留路径 */
  filePath?: string
  /** 文件名 */
  fileName: string
  /** 是否显示原文/预览切换开关 */
  showSwitch: boolean
  /** 是否显示原文内容 */
  showRawText: boolean
  /** 切换原文/预览显示 */
  onToggleRawText: (show: boolean) => void
  /** 是否为分栏模式（控制额外提示文字显示） */
  showHint?: boolean
  /** 额外提示文字 */
  hint?: string
  /** 是否显示模式切换按钮（全屏/分栏），新窗口模式不显示 */
  showModeToggle?: boolean
  /** 当前预览的文本内容（若有则展示TTS朗读胶囊） */
  textContent?: string | null
  /** 关闭按钮回调（可选），提供时优先调用，否则回退到 store 的 closePreview */
  onClose?: () => void
}

/**
 * 公共预览工具栏组件
 * 用于分栏模式和全屏模式，统一管理预览工具栏的UI和交互
 */
export const PreviewToolbar: React.FC<PreviewToolbarProps> = ({
  pageId,
  filePath: currentFilePath,
  fileName,
  showSwitch,
  showRawText,
  onToggleRawText,
  showHint = false,
  hint,
  showModeToggle = true,
  textContent,
  onClose
}) => {
  // R-20：整店订阅改稳定细粒度 selector，无关预览 store 字段更新不再触发工具栏重渲染
  const storeFilePath = usePreviewOverlayStore(s => s.filePath)
  const pageStates = usePreviewOverlayStore(s => s.pageStates)
  const mediaFitMode = usePreviewOverlayStore(s => s.mediaFitMode)
  const cycleMediaFitMode = usePreviewOverlayStore(s => s.cycleMediaFitMode)
  const mediaPlaybackRate = usePreviewOverlayStore(s => s.mediaPlaybackRate)
  const setMediaPlaybackRate = usePreviewOverlayStore(s => s.setMediaPlaybackRate)
  const togglePreviewMode = usePreviewOverlayStore(s => s.togglePreviewMode)
  const closePreview = usePreviewOverlayStore(s => s.closePreview)
  const pageMode = pageStates[pageId]?.mode || 'split'

  const [rateMenuOpen, setRateMenuOpen] = useState(false)
  const [rateMenuPos, setRateMenuPos] = useState<{ top: number; left: number } | null>(null)
  const rateButtonRef = useRef<HTMLButtonElement>(null)
  const rateMenuRef = useRef<HTMLDivElement>(null)
  const [hasSensitiveTag, setHasSensitiveTag] = useState(false)
  const showFineGrainedNsfwUpgrade = !getEditionPolicy().hasCapability(
    'perception_nsfw_fine_grained'
  )

  // 优先使用当前预览文件路径，避免 store 中残留其他页面的文件路径导致打开错误文件
  const targetFilePath = currentFilePath || storeFilePath

  useEffect(() => {
    if (!showFineGrainedNsfwUpgrade || !targetFilePath) {
      setHasSensitiveTag(false)
      return
    }
    let cancelled = false
    const checkSensitiveTags = async () => {
      try {
        const result = await window.electronAPI?.getFileAnalysisResult?.(targetFilePath)
        if (!cancelled) {
          setHasSensitiveTag(hasSensitiveTagsInAnalysisResult(result))
        }
      } catch {
        if (!cancelled) {
          setHasSensitiveTag(false)
        }
      }
    }
    void checkSensitiveTags()

    const handleRefresh = () => {
      void checkSensitiveTags()
    }
    window.addEventListener('files-updated', handleRefresh)
    window.addEventListener('smartname-updated', handleRefresh)
    const cleanupQueue = window.electronAPI?.onAnalysisQueueUpdated?.(() => {
      void checkSensitiveTags()
    })
    return () => {
      cancelled = true
      window.removeEventListener('files-updated', handleRefresh)
      window.removeEventListener('smartname-updated', handleRefresh)
      cleanupQueue?.()
    }
  }, [showFineGrainedNsfwUpgrade, targetFilePath])

  const handleOpenSensitiveUpgradeWebsite = useCallback(() => {
    void openExternalLink(
      resolveFullEditionWebsiteUrl({ region: getAppRegion(), utmMedium: 'upgrade_banner' })
    )
  }, [])
  const resolvedExt = resolvePreviewExtension({ filePath: targetFilePath, fileName })
  const hasReadableText = useMemo(
    () => Boolean(textContent && /\S/.test(textContent)),
    [textContent]
  )
  const isVideoFile =
    Boolean(targetFilePath || fileName) &&
    isCategory(targetFilePath || fileName, FileCategory.VIDEO)
  const isMediaFile =
    Boolean(targetFilePath || fileName) &&
    (isCategory(targetFilePath || fileName, FileCategory.IMAGE) || isVideoFile)
  const safePlaybackRate = normalizeMediaPlaybackRate(mediaPlaybackRate)

  useEffect(() => {
    if (!isVideoFile) {
      setRateMenuOpen(false)
    }
  }, [isVideoFile, targetFilePath])

  useEffect(() => {
    if (!rateMenuOpen) return
    const updatePosition = () => {
      const rect = rateButtonRef.current?.getBoundingClientRect()
      if (!rect) return
      const menuWidth = rateMenuRef.current?.offsetWidth || 72
      const clampedLeft = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8))
      setRateMenuPos({ top: rect.bottom + 4, left: clampedLeft })
    }
    updatePosition()
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (rateButtonRef.current?.contains(target) || rateMenuRef.current?.contains(target)) {
        return
      }
      setRateMenuOpen(false)
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setRateMenuOpen(false)
      }
    }
    window.addEventListener('resize', updatePosition)
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [rateMenuOpen])

  const handleOpenNewWindow = useCallback(() => {
    if (targetFilePath) {
      window.electronAPI?.preview.openNewWindow(targetFilePath)
    }
  }, [targetFilePath])

  const handleLaunch = useCallback(async () => {
    if (!targetFilePath) return

    const state = usePreviewOverlayStore.getState()
    const pageFile = pageId ? state.pageStates[pageId] : undefined
    const liveTime = getCurrentVideoPlaybackTime()
    const effectiveCurrentTime = liveTime ?? pageFile?.currentTime ?? state.currentTime

    const isVideo = isCategory(targetFilePath, FileCategory.VIDEO)
    const isAudio = isCategory(targetFilePath, FileCategory.AUDIO)
    const category = isVideo ? 'video' : isAudio ? 'audio' : ''

    try {
      if (
        typeof effectiveCurrentTime === 'number' &&
        Number.isFinite(effectiveCurrentTime) &&
        effectiveCurrentTime > 0 &&
        (isVideo || isAudio) &&
        window.electronAPI?.utils?.launchExternalDeepLink
      ) {
        const outcome = await window.electronAPI.utils.launchExternalDeepLink({
          filePath: targetFilePath,
          category,
          seekSeconds: effectiveCurrentTime
        })
        if (outcome?.fallbackToDefault) {
          toast.info(t('未检测到支持精准定位的外部应用，已按默认方式打开'))
        }
      } else {
        await window.electronAPI?.utils.openFileWithDefaultApp(targetFilePath)
      }
    } catch (err: unknown) {
      logger.error(LogCategory.RENDERER, '外部应用打开失败:', err)
      toast.error(t('打开文件失败'))
    }
  }, [targetFilePath, pageId])

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose()
    } else {
      closePreview(pageId)
    }
  }, [onClose, closePreview, pageId])

  const handleToggleMode = useCallback(() => {
    togglePreviewMode(pageId)
  }, [togglePreviewMode, pageId])

  return (
    <div className="flex items-center px-3 py-1 border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] shrink-0 min-w-0 min-h-[34px] h-[34px] overflow-hidden">
      {/* 左侧文件名与提示：flex-1 + min-w-0（flex-basis: 0%）确保空间不足时优先自适应收缩直至 0px 完全不显示，间距随内层一并归零 */}
      <div className="flex-1 min-w-0 overflow-hidden">
        <div className="flex items-center gap-2 pr-2 min-w-0">
          {showFineGrainedNsfwUpgrade && hasSensitiveTag ? (
            <button
              type="button"
              data-testid="search-free-sensitive-classification-cta"
              onClick={handleOpenSensitiveUpgradeWebsite}
              className="text-xs font-semibold text-amber-600 dark:text-amber-400 hover:underline truncate min-w-0 cursor-pointer text-left"
              title={t('需要精细化敏感内容分类？')}
            >
              {t('需要精细化敏感内容分类？')}
            </button>
          ) : (
            <span
              data-testid="preview-toolbar-filename"
              className="text-xs font-semibold text-foreground/90 truncate min-w-0"
              title={fileName}
            >
              {fileName}
            </span>
          )}
          {/* 提示文字 - 小屏隐藏，空间不足时同样允许截断收缩 */}
          {showHint && hint && (
            <span className="text-[11px] text-muted-foreground/60 shrink min-w-0 truncate hidden lg:inline whitespace-nowrap">
              ({hint})
            </span>
          )}
        </div>
      </div>
      {/* 右侧核心区：原文/预览开关与 TTS 朗读胶囊保持 shrink-0，极窄宽度下不被次要按钮挤压或裁切 */}
      <div className="flex items-center gap-1 shrink min-w-0">
        {showSwitch && (
          <div className="flex items-center gap-1 mr-1 border-r border-border pr-1 shrink-0">
            <Label
              htmlFor="preview-raw-toggle"
              className="text-[11px] cursor-pointer text-muted-foreground select-none hidden sm:inline i18n-expand-fit"
            >
              {t('原文')}
            </Label>
            <Switch
              id="preview-raw-toggle"
              checked={!showRawText}
              onCheckedChange={checked => onToggleRawText(!checked)}
              className="scale-75"
            />
            <Label
              htmlFor="preview-raw-toggle"
              className="text-[11px] cursor-pointer text-muted-foreground select-none hidden sm:inline i18n-expand-fit"
            >
              {t('预览')}
            </Label>
          </div>
        )}
        {/* TTS 语音朗读胶囊（纯文本文件在预览与原文模式均常驻呈现；内置门控隐藏时 empty:hidden 消除幽灵间距） */}
        {hasReadableText && textContent && (
          <div className="mr-1 shrink-0 empty:hidden" data-testid="preview-toolbar-tts">
            <TTSActionGroup
              text={textContent}
              textId={targetFilePath || fileName}
              filePath={targetFilePath}
              fieldName="textContent"
              defaultFileName={fileName ? `${fileName}.wav` : undefined}
              isLrc={resolvedExt === 'lrc'}
            />
          </div>
        )}

        {/* 次要操作按钮组：文件名归零后优先收缩此区域，不反向裁切左侧开关与 TTS */}
        <div className="flex items-center gap-1 shrink min-w-0 overflow-hidden">
          {/* 视频播放倍速切换（原生播放器与软解流式播放统一生效，联动时间轴标签与音画同步） */}
          {isVideoFile && (
            <>
              <Button
                ref={rateButtonRef}
                variant="ghost"
                onClick={() => setRateMenuOpen(prev => !prev)}
                size="sm"
                data-testid="preview-video-playback-rate-toggle"
                data-playback-rate={safePlaybackRate}
                aria-haspopup="menu"
                aria-expanded={rateMenuOpen}
                aria-label={t('播放倍速')}
                title={t('播放倍速')}
                className={cn(
                  'h-7 px-2 text-xs font-mono tabular-nums shrink-0 transition-colors gap-1',
                  safePlaybackRate !== 1 ? 'bg-primary/15 text-primary font-medium' : 'font-normal'
                )}
              >
                <MaterialIcon icon="speed" className="text-sm shrink-0" />
                <span>{formatPlaybackRateLabel(safePlaybackRate)}</span>
              </Button>
              {rateMenuOpen &&
                rateMenuPos &&
                typeof document !== 'undefined' &&
                createPortal(
                  <div
                    ref={rateMenuRef}
                    role="menu"
                    data-testid="preview-video-playback-rate-menu"
                    style={{ top: rateMenuPos.top, left: rateMenuPos.left }}
                    className="fixed z-[9999] min-w-[72px] rounded-md border border-border bg-popover p-1 shadow-lg text-xs flex flex-col gap-0.5"
                  >
                    {VIDEO_PLAYBACK_RATES.map(rate => {
                      const active = Math.abs(safePlaybackRate - rate) < 0.001
                      return (
                        <button
                          key={rate}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          data-testid={`preview-video-playback-rate-option-${rate}`}
                          onClick={() => {
                            setMediaPlaybackRate(rate)
                            setRateMenuOpen(false)
                          }}
                          className={cn(
                            'w-full px-2 py-1 text-center font-mono text-[11px] tabular-nums rounded-sm hover:bg-accent transition-colors cursor-pointer',
                            active && 'bg-primary/15 text-primary font-semibold'
                          )}
                        >
                          {formatPlaybackRateLabel(rate)}
                        </button>
                      )
                    })}
                  </div>,
                  document.body
                )}
            </>
          )}
          {/* 固定宽高媒体文件（图片/视频）三态缩放切换：等比全显 -> 原始尺寸 -> 适应宽度 */}
          {isMediaFile &&
            (() => {
              const fitMeta: Record<
                MediaFitMode,
                { icon: string; label: string; title: string; className: string }
              > = {
                contain: {
                  icon: 'fit_screen',
                  label: t('等比全显'),
                  title: t('当前：等比全显（自适应窗口无滚动条，点击切换为原始尺寸）'),
                  className: 'bg-primary/15 text-primary font-medium'
                },
                original: {
                  icon: 'photo_size_select_actual',
                  label: t('原始尺寸'),
                  title: t('当前：原始尺寸（按原分辨率居中显示，超出可滚动，点击切换为适应宽度）'),
                  className: 'bg-accent/70 text-primary font-medium'
                },
                'fit-width': {
                  icon: 'width_normal',
                  label: t('适应宽度'),
                  title: t('当前：适应宽度（宽度铺满，点击切换为等比全显）'),
                  className: ''
                }
              }
              const currentMeta = fitMeta[mediaFitMode]

              return (
                <Button
                  variant="ghost"
                  onClick={cycleMediaFitMode}
                  size="sm"
                  data-testid="preview-media-fit-toggle"
                  data-fit-mode={mediaFitMode}
                  aria-pressed={mediaFitMode !== 'fit-width'}
                  title={currentMeta.title}
                  className={cn(
                    'h-7 px-2 text-xs font-normal shrink min-w-0 overflow-hidden group/btn transition-colors gap-1',
                    currentMeta.className
                  )}
                >
                  <MaterialIcon icon={currentMeta.icon} className="text-sm shrink-0" />
                  <span className="truncate min-w-0 hidden md:inline ml-0.5 i18n-truncate">
                    {currentMeta.label}
                  </span>
                </Button>
              )
            })()}

          {/* 可收缩按钮组 */}
          <Button
            variant="ghost"
            onClick={handleOpenNewWindow}
            size="sm"
            title={t('在新窗口打开')}
            className="h-7 px-2 text-xs font-normal shrink min-w-0 overflow-hidden group/btn gap-1"
          >
            <MaterialIcon icon="open_in_new" className="text-sm shrink-0" />
            <span className="truncate min-w-0 hidden md:inline ml-0.5 i18n-truncate">
              {t('在新窗口打开')}
            </span>
          </Button>
          <Button
            variant="ghost"
            onClick={handleLaunch}
            size="sm"
            title={t('默认程序打开')}
            className="h-7 px-2 text-xs font-normal shrink min-w-0 overflow-hidden group/btn gap-1"
          >
            <MaterialIcon icon="open_in_browser" className="text-sm shrink-0" />
            <span className="truncate min-w-0 hidden md:inline ml-0.5 i18n-truncate">
              {t('默认程序打开')}
            </span>
          </Button>
          {showModeToggle && (
            <Button
              variant="ghost"
              onClick={handleToggleMode}
              size="sm"
              title={pageMode === 'split' ? t('全屏模式') : t('分栏模式')}
              className="h-7 px-2 text-xs font-normal shrink min-w-0 overflow-hidden group/btn gap-1"
            >
              <MaterialIcon
                icon={pageMode === 'split' ? 'fullscreen' : 'view_column'}
                className="text-sm shrink-0"
              />
              <span className="truncate min-w-0 hidden lg:inline ml-0.5 i18n-truncate">
                {pageMode === 'split' ? t('全屏模式') : t('分栏模式')}
              </span>
            </Button>
          )}
        </div>
        {/* 关闭按钮 - 不收缩 */}
        <Button
          variant="ghost"
          data-testid="preview-close-button"
          onClick={handleClose}
          title={t('关闭预览')}
          className="h-7 w-7 p-0 shrink-0 text-muted-foreground/70 hover:text-foreground"
        >
          <MaterialIcon icon="close" className="text-sm" />
        </Button>
      </div>
    </div>
  )
}

export default PreviewToolbar
