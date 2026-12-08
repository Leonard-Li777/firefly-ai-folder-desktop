import React, { useEffect, useRef, useState } from 'react'
import { useVoerkaI18n } from '@voerkai18n/react'
import i18nScope from '@app/languages'
import { LogCategory, logger } from '@firefly/shared'
import { cn } from '../../lib/utils'

export interface AggregatedVideoChunkTag {
  tagCode: string
  tagName: string
  viaParentCode: string | null
  frequency: number
  maxConfidence: number
  firstStartSec: number
  timestamps: Array<{ chunkIndex: number; startSec: number; endSec: number; confidence: number }>
}

interface VideoChunkTagTimelineProps {
  filePath: string
  formatTimestamp: (sec: number) => string
  onJumpToTime: (sec: number) => void
  /** 是否处于私有目录：开启时施加 ph-mask 防止标签文本被埋点采集 */
  isPrivate?: boolean
  /** 自适应布局容器附加样式 */
  className?: string
  /** 自适应布局动态内联样式（如竖排 maxHeight） */
  style?: React.CSSProperties
  /** 标签有无状态变化回调，供父容器驱动左右/上下自适应分栏 */
  onTagsVisibilityChange?: (hasTags: boolean) => void
}

/**
 * 视频时间轴切片视觉标签跳轴胶囊栏 (#93)
 *
 * 读取 `file_chunk_tags` 频次阈值聚合结果，点击胶囊即跳轴至该画面标签对应时间戳；
 * 重复点击同一跨片高频标签可按时间顺序依次跳转各出现片段。
 */
export const VideoChunkTagTimeline: React.FC<VideoChunkTagTimelineProps> = ({
  filePath,
  formatTimestamp,
  onJumpToTime,
  isPrivate = false,
  className,
  style,
  onTagsVisibilityChange
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [tags, setTags] = useState<AggregatedVideoChunkTag[]>([])
  const cycleIndexByTagRef = useRef<Map<string, number>>(new Map())
  const onVisibilityChangeRef = useRef(onTagsVisibilityChange)
  onVisibilityChangeRef.current = onTagsVisibilityChange

  useEffect(() => {
    let cancelled = false
    cycleIndexByTagRef.current.clear()
    // 切换文件或语言前立即清空旧标签并同步父级隐藏态，防止跨视频切换串味
    setTags([])
    onVisibilityChangeRef.current?.(false)
    const fetcher = window.electronAPI?.getVideoChunkTagsByFilePath
    if (typeof fetcher !== 'function' || !filePath) {
      return
    }
    void Promise.resolve(fetcher(filePath, 10, activeLanguage))
      .then((res: AggregatedVideoChunkTag[] | undefined) => {
        if (!cancelled) {
          const nextTags = Array.isArray(res) ? res : []
          setTags(nextTags)
          // 在异步落定后直接同步父级可见性，彻底免疫 React 自动批处理与父子 effect 执行时序竞争
          onVisibilityChangeRef.current?.(nextTags.length > 0)
        }
      })
      .catch(err => {
        if (!cancelled) {
          setTags([])
          onVisibilityChangeRef.current?.(false)
        }
        logger.debug(LogCategory.RENDERER, '[VideoChunkTagTimeline] 获取视频切片标签跳过:', err)
      })
    return () => {
      cancelled = true
    }
  }, [filePath, activeLanguage])

  if (tags.length === 0) return null

  const handleTagClick = (tag: AggregatedVideoChunkTag) => {
    const list = tag.timestamps.length > 0 ? tag.timestamps : [{ startSec: tag.firstStartSec }]
    const prevIdx = cycleIndexByTagRef.current.get(tag.tagCode) ?? -1
    const nextIdx = (prevIdx + 1) % list.length
    cycleIndexByTagRef.current.set(tag.tagCode, nextIdx)
    onJumpToTime(list[nextIdx].startSec)
  }

  return (
    <div
      data-testid="video-chunk-tag-timeline"
      className={cn(
        'w-full max-w-2xl px-3 py-2 bg-muted/40 rounded-lg border border-border/50 flex flex-col gap-1.5 overflow-hidden',
        isPrivate && 'ph-mask',
        className
      )}
      style={style}
    >
      <div className="text-[11px] text-muted-foreground font-medium flex items-center gap-1 shrink-0">
        <span className="material-icons text-[13px]">local_offer</span>
        {t('画面时间轴')}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 min-h-0 overflow-y-auto preview-scrollbar">
        {tags.map(tag => (
          <button
            key={tag.tagCode}
            type="button"
            onClick={() => handleTagClick(tag)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-background/80 hover:bg-primary/10 hover:text-primary border border-border/60 transition-colors"
            title={t('点击跳转到该画面出现的时间点')}
          >
            <span className={cn(isPrivate && 'ph-mask')}>{tag.tagName}</span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {formatTimestamp(tag.firstStartSec)}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
