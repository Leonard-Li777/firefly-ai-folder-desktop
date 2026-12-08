import React, { useEffect, useRef, useState } from 'react'
import { useVoerkaI18n } from '@voerkai18n/react'
import i18nScope from '@app/languages'
import { LogCategory, logger } from '@firefly/shared'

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
  onJumpToTime
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [tags, setTags] = useState<AggregatedVideoChunkTag[]>([])
  const cycleIndexByTagRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    let cancelled = false
    cycleIndexByTagRef.current.clear()
    const fetcher = window.electronAPI?.getVideoChunkTagsByFilePath
    if (typeof fetcher !== 'function' || !filePath) {
      setTags([])
      return
    }
    void Promise.resolve(fetcher(filePath, 10, activeLanguage))
      .then((res: AggregatedVideoChunkTag[] | undefined) => {
        if (!cancelled) {
          setTags(Array.isArray(res) ? res : [])
        }
      })
      .catch(err => {
        if (!cancelled) {
          setTags([])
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
    <div className="w-full max-w-2xl shrink-0 px-3 py-1.5 bg-muted/40 rounded-lg border border-border/50 flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] text-muted-foreground flex items-center gap-1 mr-1">
        <span className="material-icons text-[13px]">local_offer</span>
        {t('画面时间轴')}
      </span>
      {tags.map(tag => (
        <button
          key={tag.tagCode}
          type="button"
          onClick={() => handleTagClick(tag)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-background/80 hover:bg-primary/10 hover:text-primary border border-border/60 transition-colors"
          title={t('点击跳转到该画面出现的时间点')}
        >
          <span>{tag.tagName}</span>
          <span className="font-mono text-[10px] text-muted-foreground">
            {formatTimestamp(tag.firstStartSec)}
          </span>
        </button>
      ))}
    </div>
  )
}
