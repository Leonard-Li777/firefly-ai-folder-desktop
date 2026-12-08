/**
 * 文件预览分类渲染子组件（不支持预览 / 图片 / 音频 / 文本）
 * 大文件模块化拆分：从 FilePreview.tsx 原样迁出
 */

import { logger,LogCategory } from '@firefly/shared'
import React from 'react'
import { Button } from '../../ui/button'
import { EmptyState } from '../../common/EmptyState'
import { MaterialIcon,cn } from '../../../lib/utils'
import { t } from '@app/languages'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import type { MediaFitMode } from '../../../stores/preview-overlay-store'
import { computeMediaMultimodalSideBySide,MEDIA_LAYOUT_BY_MODE } from './layout-utils'

export interface UnsupportedPreviewProps {
  fileExt: string
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

export const UnsupportedPreview: React.FC<UnsupportedPreviewProps> = ({
  fileExt,
  handleOpenExternal,
  handleShowInFolder
}) => {
  return (
    <EmptyState
      icon="visibility_off"
      title={t('当前文件类型（.{ext}）暂不支持预览', { ext: fileExt })}
      description={t(
        '该格式暂无内置预览插件，我们将持续拓展支持的类型。建议您使用外部默认关联程序打开查看。'
      )}
    >
      <div className="flex items-center gap-3">
        <Button
          onClick={handleOpenExternal}
          variant="outline"
          className="font-bold rounded-xl shadow-md"
        >
          <MaterialIcon icon="open_in_new" className="mr-1.5 text-sm" />
          {t('用系统默认程序打开')}
        </Button>
        <Button onClick={handleShowInFolder} variant="outline" className="font-bold rounded-xl">
          <MaterialIcon icon="folder_open" className="mr-1.5 text-sm" />
          {t('在文件夹中定位')}
        </Button>
      </div>
    </EmptyState>
  )
}

export interface ImagePreviewSectionProps {
  containerRef: React.RefObject<HTMLDivElement | null>
  containerSize: { width: number; height: number }
  imageNaturalSize: { width: number; height: number } | null
  setImageNaturalSize: (size: { width: number; height: number } | null) => void
  mediaFitMode: MediaFitMode
  multimodalContent?: string | null
  isPrivate: boolean
  fileUrl: string
  fileName: string
  filePath: string
  verticalMultimodalMaxHeight: number
  maxVerticalMediaHeight: number | undefined
}

export const ImagePreviewSection: React.FC<ImagePreviewSectionProps> = ({
  containerRef,
  containerSize,
  imageNaturalSize,
  setImageNaturalSize,
  mediaFitMode,
  multimodalContent,
  isPrivate,
  fileUrl,
  fileName,
  filePath,
  verticalMultimodalMaxHeight,
  maxVerticalMediaHeight
}) => {
      const mediaLayout = MEDIA_LAYOUT_BY_MODE[mediaFitMode]
      const isSideBySide = computeMediaMultimodalSideBySide({
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        naturalWidth: imageNaturalSize?.width,
        naturalHeight: imageNaturalSize?.height,
        mediaFitMode,
        hasMultimodalContent: Boolean(multimodalContent)
      })

      const innerClasses =
        isSideBySide === true
          ? 'flex-1 min-h-0 min-w-0 w-full flex flex-row items-stretch justify-center gap-4'
          : isSideBySide === false
            ? 'my-auto max-h-full min-h-0 min-w-0 w-full flex flex-col items-center justify-center gap-3'
            : mediaLayout.inner

      const bodyClasses =
        isSideBySide === true
          ? 'flex-1 min-h-0 min-w-0 w-full h-full flex flex-col items-center justify-center overflow-hidden gap-2'
          : isSideBySide === false
            ? 'min-h-0 max-h-full max-w-full flex flex-col items-center justify-center gap-2 shrink'
            : mediaLayout.body

      const multimodalBoxClasses =
        isSideBySide === true
          ? 'w-72 sm:w-80 max-w-[42%] h-full flex flex-col overflow-hidden px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0'
          : isSideBySide === false
            ? 'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 flex flex-col overflow-hidden'
            : mediaLayout.multimodalBox

      return (
        <div ref={containerRef} className={mediaLayout.outer}>
          <div
            data-testid="preview-media-inner"
            data-layout-direction={
              isSideBySide === true ? 'row' : isSideBySide === false ? 'col' : 'auto'
            }
            className={innerClasses}
          >
            {/* 预览内容的正文区 */}
            <div className={cn(bodyClasses, isPrivate && 'ph-no-capture')}>
              <img
                src={fileUrl}
                alt={fileName}
                className={mediaLayout.mediaElement}
                style={
                  !isSideBySide && maxVerticalMediaHeight
                    ? { maxHeight: `${maxVerticalMediaHeight}px` }
                    : undefined
                }
                onLoad={e => {
                  const { naturalWidth, naturalHeight } = e.currentTarget
                  if (naturalWidth && naturalHeight) {
                    setImageNaturalSize({ width: naturalWidth, height: naturalHeight })
                  }
                }}
              />
            </div>
            {/* 多模态描述文本区 */}
            {multimodalContent && (
              <div
                data-testid="preview-multimodal-box"
                className={cn(multimodalBoxClasses, isPrivate && 'ph-mask')}
                style={
                  !isSideBySide ? { maxHeight: `${verticalMultimodalMaxHeight}px` } : undefined
                }
              >
                <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5 shrink-0">
                  <p className="text-[11px] text-muted-foreground font-medium">{t('多模态描述')}</p>
                  <TTSActionGroup
                    text={multimodalContent}
                    textId={`image-multimodal-${filePath}`}
                    filePath={filePath}
                    fieldName="multimodalContent"
                    defaultFileName={`${fileName}-description.wav`}
                    compact
                  />
                </div>
                <p
                  className={cn(
                    'text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed flex-1 min-h-0 overflow-y-auto preview-scrollbar pr-1',
                    isPrivate && 'ph-mask'
                  )}
                >
                  {multimodalContent}
                </p>
              </div>
            )}
          </div>
        </div>
      )
}

export interface AudioPreviewSectionProps {
  audioRef: React.RefObject<HTMLAudioElement | null>
  fileUrl: string
  isPrivate: boolean
  isMediaMuted: boolean
  handleAudioPlay: (e: React.SyntheticEvent<HTMLAudioElement>) => void
  handleAudioVolumeChange: (e: React.SyntheticEvent<HTMLAudioElement>) => void
  multimodalContent?: string | null
}

export const AudioPreviewSection: React.FC<AudioPreviewSectionProps> = ({
  audioRef,
  fileUrl,
  isPrivate,
  isMediaMuted,
  handleAudioPlay,
  handleAudioVolumeChange,
  multimodalContent
}) => {
      return (
        <div className="h-full w-full overflow-y-auto p-4 flex flex-col items-center preview-scrollbar">
          <div className="my-auto flex flex-col items-center gap-4 max-w-full w-full">
            {/* 预览内容的正文区 */}
            <div
              className={cn(
                'flex flex-col items-center gap-2 max-w-md w-full shrink-0',
                isPrivate && 'ph-no-capture'
              )}
            >
              <MaterialIcon icon="audiotrack" className="text-8xl text-primary mb-2 shrink-0" />
              <audio
                ref={audioRef}
                src={fileUrl}
                controls
                muted={isMediaMuted}
                onPlay={handleAudioPlay}
                onVolumeChange={handleAudioVolumeChange}
                className="w-full shrink-0"
              >
                {t('您的浏览器不支持音频播放')}
              </audio>
            </div>
            {/* 多模态描述文本区 */}
            {multimodalContent && (
              <div
                className={cn(
                  'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 h-auto',
                  isPrivate && 'ph-mask'
                )}
              >
                <p className="text-[11px] text-muted-foreground mb-1 font-medium">
                  {t('多模态描述')}
                </p>
                <p
                  className={cn(
                    'text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed',
                    isPrivate && 'ph-mask'
                  )}
                >
                  {multimodalContent}
                </p>
              </div>
            )}
          </div>
        </div>
      )
}

export interface TextPreviewSectionProps {
  textContent: string
  isTruncated: boolean
  fileSize: number
  fileName: string
  filePath: string
  isPrivate: boolean
  formatSize: (bytes: number) => string
  handleOpenExternal: () => void
}

export const TextPreviewSection: React.FC<TextPreviewSectionProps> = ({
  textContent,
  isTruncated,
  fileSize,
  fileName,
  filePath,
  isPrivate,
  formatSize,
  handleOpenExternal
}) => {
        return (
    <div className="h-full flex flex-col overflow-hidden">
            {isTruncated && (
              <div className="flex items-center justify-between px-6 py-2.5 bg-amber-500/10 border-b border-amber-500/20 text-[11px] text-amber-700 font-medium shrink-0">
                <div className="flex items-center min-w-0">
                  <MaterialIcon
                    icon="warning"
                    className="mr-2 text-sm text-amber-600 animate-bounce"
                  />
                  <span className="truncate">
                    {t(
                      '当前文本文件体积较大（{size}），为保证流畅度系统已截断展示前 100,000 字。',
                      {
                        size: formatSize(fileSize)
                      }
                    )}
                  </span>
                </div>
                <button
                  onClick={handleOpenExternal}
                  className="px-3 py-1 bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors shadow-sm font-bold ml-3 shrink-0"
                >
                  {t('打开完整文件')}
                </button>
              </div>
            )}
            <div className="flex items-center justify-between px-4 py-2 border-b border-border/40 bg-muted/10 shrink-0">
              <span className="text-xs text-muted-foreground font-mono truncate max-w-xs">
                {fileName}
              </span>
              <TTSActionGroup
                text={textContent}
                textId={`filepreview-${filePath}`}
                filePath={filePath}
                fieldName="textContent"
                defaultFileName={`${fileName}.wav`}
              />
            </div>
            {/* 预览内容的正文区 */}
            <div
              className={cn('flex-1 overflow-auto p-4 bg-muted/20', isPrivate && 'ph-no-capture')}
            >
              <pre className="text-[15px] whitespace-pre-wrap break-words text-foreground/90 dark:text-foreground/70 leading-8 tracking-wide font-sans selection:bg-primary/20">
                {textContent}
              </pre>
        </div>
      </div>
    )
}

export interface VideoDecodeFallbackProps {
  mediaLayout: { decodeFailedWrapper: string; mediaElement: string }
  staticFrameUrl: string | null
  staticFrameBroken: boolean
  setStaticFrameBroken: (broken: boolean) => void
  fileName: string
  isSideBySide: boolean | null
  maxVerticalMediaHeight: number | undefined
  handleExternalSeek: () => void
}

export const VideoDecodeFallback: React.FC<VideoDecodeFallbackProps> = ({
  mediaLayout,
  staticFrameUrl,
  staticFrameBroken,
  setStaticFrameBroken,
  fileName,
  isSideBySide,
  maxVerticalMediaHeight,
  handleExternalSeek
}) => (
  <div className={mediaLayout.decodeFailedWrapper}>
    {staticFrameUrl && !staticFrameBroken ? (
      <img
        src={staticFrameUrl}
        alt={fileName}
        className={mediaLayout.mediaElement}
        style={
          !isSideBySide && maxVerticalMediaHeight
            ? { maxHeight: `${maxVerticalMediaHeight}px` }
            : undefined
        }
        onError={() => {
          // WebP 头合法不代表整帧完整；渲染失败时回退占位图标且不立即重试同一坏帧
          logger.warn(LogCategory.RENDERER, '[视频预览] 静态帧渲染失败，回退占位图标')
          setStaticFrameBroken(true)
        }}
      />
    ) : (
      <div className="w-72 h-40 flex items-center justify-center bg-muted/40 rounded shrink-0">
        <MaterialIcon icon="movie" className="text-5xl text-muted-foreground/50" />
      </div>
    )}
    <div className="flex flex-col items-center gap-2 text-center shrink-0">
      <p className="text-xs text-muted-foreground">
        {t('无法在应用内播放此文件，可尝试在外部播放器中打开查看。')}
      </p>
      <Button onClick={handleExternalSeek} variant="outline" className="font-bold rounded-xl">
        <MaterialIcon icon="play_arrow" className="mr-1.5 text-sm" />
        {t('在外部播放器播放此片段')}
      </Button>
    </div>
  </div>
)

export interface VideoMultimodalBoxProps {
  multimodalContent: string
  multimodalBoxClasses: string
  isPrivate: boolean
  isSideBySide: boolean | null
  verticalMultimodalMaxHeight: number
  filePath: string
  fileName: string
}

export const VideoMultimodalBox: React.FC<VideoMultimodalBoxProps> = ({
  multimodalContent,
  multimodalBoxClasses,
  isPrivate,
  isSideBySide,
  verticalMultimodalMaxHeight,
  filePath,
  fileName
}) => (
  <div
    data-testid="preview-multimodal-box"
    className={cn(multimodalBoxClasses, isPrivate && 'ph-mask')}
    style={!isSideBySide ? { maxHeight: `${verticalMultimodalMaxHeight}px` } : undefined}
  >
    <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5 shrink-0">
      <p className="text-[11px] text-muted-foreground font-medium">{t('多模态描述')}</p>
      <TTSActionGroup
        text={multimodalContent}
        textId={`video-multimodal-${filePath}`}
        filePath={filePath}
        fieldName="multimodalContent"
        defaultFileName={`${fileName}-description.wav`}
        compact
      />
    </div>
    <p
      className={cn(
        'text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed flex-1 min-h-0 overflow-y-auto preview-scrollbar pr-1',
        isPrivate && 'ph-mask'
      )}
    >
      {multimodalContent}
    </p>
  </div>
)
