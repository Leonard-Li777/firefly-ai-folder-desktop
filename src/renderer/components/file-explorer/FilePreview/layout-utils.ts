/**
 * 文件预览响应式布局计算、样式映射与类型定义
 * 大文件模块化拆分：从 FilePreview.tsx 原样迁出
 */

import type { MediaFitMode } from '../../../stores/preview-overlay-store'

export interface MediaLayoutClasses {
  outer: string
  inner: string
  body: string
  streamWrapper: string
  decodeFailedWrapper: string
  mediaElement: string
  multimodalBox: string
}

export interface ComputeSideBySideParams {
  containerWidth: number
  containerHeight: number
  naturalWidth?: number | null
  naturalHeight?: number | null
  mediaFitMode: MediaFitMode
  hasMultimodalContent: boolean
}

/**
 * 计算多媒体（图片/视频）预览区块是否应当与多模态描述左右分栏
 *
 * 判定原则：
 * 1. 结合外层容器宽高与多媒体本身原始尺寸/宽高比；
 * 2. 在 contain（等比全显）模式下，若图片缩放后水平宽度较窄（如竖图或小图），
 *    右侧留白空间充足（>= 200px~230px），即使容器总宽度未达 600px（如 460px~580px），亦果断切换为左右分栏；
 * 3. 若图片为横屏宽图（横向充满容器），为防止横图被左右分栏挤成细条，保持上下排布；
 * 4. 容器超宽（>= 720px）时始终左右分栏；容器极窄（< 440px）时始终上下排布；
 * 5. 尺寸尚未获取（SSR / 初始挂载阶段）返回 null，由 CSS 容器查询兜底。
 */
export function computeMediaMultimodalSideBySide({
  containerWidth,
  containerHeight,
  naturalWidth,
  naturalHeight,
  mediaFitMode,
  hasMultimodalContent
}: ComputeSideBySideParams): boolean | null {
  if (!hasMultimodalContent) return false
  if (containerWidth <= 0 || containerHeight <= 0) return null

  if (mediaFitMode === 'fit-width') {
    return containerWidth >= 720
  }

  if (mediaFitMode === 'original') {
    return false
  }

  // contain 模式
  if (!naturalWidth || !naturalHeight) {
    return containerWidth >= 600
  }

  const effectiveWidth = Math.max(80, containerWidth - 32)
  const effectiveHeight = Math.max(80, containerHeight - 32)
  // CSS: max-w-full max-h-full w-auto h-auto object-contain
  // 遵循只缩小不拉伸放大的渲染物理规律，真实还原图片在视口中所占宽度
  const scale = Math.min(1, effectiveWidth / naturalWidth, effectiveHeight / naturalHeight)
  const fittedImageWidth = Math.round(naturalWidth * scale)
  const remainingWidth = containerWidth - fittedImageWidth
  const aspectRatio = naturalWidth / naturalHeight

  // 1. 容器总宽度极窄 (< 440px)，左右并排会导致两边都极度拥挤，保持上下
  if (containerWidth < 440) {
    return false
  }

  // 2. 容器极宽 (>= 720px)，空间充裕，左右并排
  if (containerWidth >= 720) {
    return true
  }

  // 3. 竖图/窄图 (aspectRatio <= 0.85)：在容器高度下图片很窄，右侧空余空间充裕
  // 只要右侧富余空间 >= 200px 且容器 >= 460px，果断开启左右分栏
  if (aspectRatio <= 0.85 && containerWidth >= 460 && remainingWidth >= 200) {
    return true
  }

  // 4. 图片实际占用宽度较小 (fittedImageWidth <= containerWidth * 0.52 且 remainingWidth >= 230px)
  // 常见于小图或较窄图片，右侧留白充足，允许左右分栏
  if (fittedImageWidth <= containerWidth * 0.52 && remainingWidth >= 230) {
    return true
  }

  // 5. 横图/宽图 (aspectRatio >= 1.15)：横向占用较大
  // 若强行分栏会导致横图缩成细条，因此除非总宽度 >= 660px 且右侧有 >= 250px，否则保持上下
  if (aspectRatio >= 1.15) {
    return containerWidth >= 660 && remainingWidth >= 250
  }

  // 6. 普通方图/中等比例图：容器达到 600px 且剩余空间 >= 220px 时左右分栏
  return containerWidth >= 600 && remainingWidth >= 220
}

export interface TabbedTimelinesParams {
  hasTagTimeline: boolean
  hasAvTimeline: boolean
  isSideBySide: boolean | null
  containerWidth: number
  containerHeight: number
}

/**
 * 判断视频预览中的「标签时间轴」与「影音时间轴」在同时存在时，
 * 是否应根据可用容器空间收敛为 Tab 切换模式，避免双滚动区互相挤压。
 *
 * - 仅单个时间轴存在或容器尚未完成首次测量时：保持常规展示（false）
 * - 左右分栏（isSideBySide === true）：高度 < 480px 时切为 Tab
 * - 上下堆叠（isSideBySide === false / null）：高度 < 640px 或宽度 < 420px 时切为 Tab
 */
export function shouldUseTabbedVideoTimelines({
  hasTagTimeline,
  hasAvTimeline,
  isSideBySide,
  containerWidth,
  containerHeight
}: TabbedTimelinesParams): boolean {
  if (!hasTagTimeline || !hasAvTimeline) return false
  if (containerWidth <= 0 || containerHeight <= 0) return false
  if (isSideBySide === true) {
    return containerHeight < 480
  }
  return containerHeight < 640 || containerWidth < 420
}

export const MEDIA_LAYOUT_BY_MODE: Record<MediaFitMode, MediaLayoutClasses> = {
  contain: {
    outer:
      'h-full w-full overflow-hidden p-3 flex flex-col items-center justify-center gap-3 preview-scrollbar min-w-0 min-h-0 @container/preview',
    inner:
      'my-auto max-h-full min-h-0 min-w-0 w-full flex flex-col @[600px]/preview:flex-1 @[600px]/preview:flex-row items-center justify-center @[600px]/preview:items-stretch gap-3 @[600px]/preview:gap-4',
    body: 'min-h-0 max-h-full max-w-full flex flex-col items-center justify-center gap-2 shrink @[600px]/preview:flex-1 @[600px]/preview:h-full',
    streamWrapper:
      'min-h-0 max-h-full max-w-full flex flex-col items-center justify-center gap-2 shrink @[600px]/preview:flex-1 @[600px]/preview:h-full',
    decodeFailedWrapper:
      'min-h-0 max-h-full max-w-full flex flex-col items-center justify-center gap-3 shrink @[600px]/preview:flex-1 @[600px]/preview:h-full',
    mediaElement:
      'min-h-0 max-w-full max-h-full w-auto h-auto object-contain shadow-lg rounded transition-all duration-150',
    multimodalBox:
      'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 @[600px]/preview:max-h-full @[600px]/preview:w-80 @[600px]/preview:max-w-[40%] @[600px]/preview:h-full flex flex-col overflow-hidden'
  },
  original: {
    outer:
      'h-full w-full overflow-auto p-4 flex preview-scrollbar min-w-0 min-h-0 @container/preview',
    inner: 'm-auto flex flex-col items-center gap-4 shrink-0',
    body: 'flex flex-col items-center justify-center shrink-0 gap-2',
    streamWrapper: 'flex flex-col items-center gap-2 shrink-0',
    decodeFailedWrapper: 'flex flex-col items-center gap-3 shrink-0',
    mediaElement: 'max-w-none max-h-none w-auto h-auto shadow-lg rounded shrink-0',
    multimodalBox:
      'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 h-auto'
  },
  'fit-width': {
    outer:
      'h-full w-full overflow-y-auto overflow-x-hidden p-4 flex flex-col items-center preview-scrollbar min-w-0 min-h-0 @container/preview',
    inner:
      'my-auto flex flex-col @[720px]/preview:flex-row items-center @[720px]/preview:items-start gap-4 max-w-full w-full min-w-0',
    body: 'flex flex-col items-center justify-center max-w-full w-full @[720px]/preview:flex-1 gap-2 min-w-0',
    streamWrapper:
      'flex flex-col items-center gap-2 max-w-full w-full @[720px]/preview:flex-1 min-w-0',
    decodeFailedWrapper:
      'flex flex-col items-center gap-3 max-w-full w-full @[720px]/preview:flex-1 min-w-0',
    mediaElement:
      'w-full max-w-full h-auto object-contain shadow-lg rounded transition-all duration-150',
    multimodalBox:
      'w-full max-w-2xl @[720px]/preview:w-80 @[720px]/preview:max-w-[36%] px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 h-auto @[720px]/preview:sticky @[720px]/preview:top-0'
  }
}

export interface StreamPlaybackSession {
  streamId: string
  streamUrl: string
  durationSec: number | null
  actualStartSec: number
  mode: 'remux' | 'transcode'
}

export const STREAM_STALL_TIMEOUT_MS = 8_000
export const STREAM_STARTUP_PLAYABLE_TIMEOUT_MS = 12_000

export type WatchdogState =
  | 'BACKGROUND_HIDDEN'
  | 'PAUSED'
  | 'SEEKING'
  | 'BUFFERING_WAITING'
  | 'PLAYING_HEALTHY'

export interface FilePreviewProps {
  filePath: string
  fileName: string
  extension?: string
  multimodalContent?: string | null
  /** 视频播放跳转时间戳（秒） */
  currentTime?: number
  /** 视频切片高亮时间区间 [startSec, endSec] */
  highlightRange?: [number, number]
  /** 是否为私有工作目录（显式传入），未传入时通过所属工作区自动推断 */
  isPrivate?: boolean
  /** 工作目录类型（可选） */
  workspaceDirectoryType?: 'SPEEDY' | 'PRIVATE' | 'VDIR'
}

/** 格式化文件字节大小展示 */
export function formatPreviewFileSize(bytes: number): string {
  if (!bytes) return '0 Bytes'
  const k = 1024
  const sizes = ['Bytes', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}
