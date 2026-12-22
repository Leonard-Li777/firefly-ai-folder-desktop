import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspacePendingBackfillVideoItem } from '@firefly/types'
import { t } from '@app/languages'
import { cn } from '../../../lib/utils'
import { Pause, Play, RotateCcw, Trash2 } from 'lucide-react'
import * as ReactWindowModule from 'react-window'
import { QueueUnifiedProgressBar, type UnifiedProgressTone } from './QueueUnifiedProgressBar'
import {
  GRID_VIDEOS,
  LOCATE_FLASH_DURATION_MS,
  ROW_HEIGHT_DOUBLE,
  formatElapsedMs,
  getVideoClearLabel,
  isSameQueueFilePath,
  resolveDualDisplayName,
  scrollVirtualListToRow,
  useLiveElapsedTracker,
  type LiveElapsedTrackerResult,
  type QueueRowSelectHandler
} from './queue-display-helpers'
import type { QueueLocateTarget } from '../../../stores/analysis-queue-store'

const ReactWindow: any = (ReactWindowModule as any).default || ReactWindowModule
const isReactWindowV2 = Boolean(ReactWindow.List || ReactWindowModule.List)
const ListComponent: any = isReactWindowV2
  ? ReactWindow.List || ReactWindowModule.List
  : ReactWindow.FixedSizeList || ReactWindowModule.FixedSizeList || ReactWindow

export interface VideoBackfillTabViewProps {
  items: WorkspacePendingBackfillVideoItem[]
  running: boolean
  activeFileFingerprint?: string | null
  userPaused?: boolean
  pauseReason?: string
  workspaceId?: number
  swapFileNameDisplay: boolean
  locatedTarget: QueueLocateTarget | null
  onConsumeLocatedTarget: () => void
  onStart: () => void
  onPause: () => void
  onRetryFailed: () => void
  onClearAll: (scope?: 'all' | 'failed') => void
  onPrioritize: (fileFingerprint: string) => void
  selectedFilePath?: string | null
  onSelectFile?: QueueRowSelectHandler
}

type VideoBackfillFilter = 'all' | 'failed'

function isVideoItemFailed(item: WorkspacePendingBackfillVideoItem): boolean {
  const anyItem = item as any
  return (
    (typeof item.failedSlices === 'number' && item.failedSlices > 0) ||
    anyItem.status === 'failed' ||
    Boolean(anyItem.failed)
  )
}

function isVideoItemCompleted(item: WorkspacePendingBackfillVideoItem): boolean {
  if (isVideoItemFailed(item)) return false
  const anyItem = item as any
  const completedSlices = Number(item.completedSlices ?? anyItem.videoCompletedSlices ?? 0)
  const targetSlices = Number(item.targetSlices ?? anyItem.videoTargetSlices ?? 0)
  return (
    (targetSlices > 0 && completedSlices >= targetSlices) ||
    anyItem.status === 'completed' ||
    anyItem.progressPct >= 100
  )
}

interface VideoRowData {
  items: WorkspacePendingBackfillVideoItem[]
  swapFileNameDisplay: boolean
  running: boolean
  activeFileFingerprint?: string | null
  highlightedFp: string | null
  selectedFilePath?: string | null
  elapsedTracker: LiveElapsedTrackerResult
  onSelectFile?: QueueRowSelectHandler
  onPrioritize: (fp: string) => void
}

const VideoRowRenderer = React.memo(
  ({ index, style, data }: { index: number; style: React.CSSProperties; data: VideoRowData }) => {
    const item = data.items[index]
    if (!item) return null

    const anyItem = item as any
    const status: string = isVideoItemFailed(item)
      ? 'failed'
      : isVideoItemCompleted(item)
        ? 'completed'
        : anyItem.status || 'pending'
    const completedSlices = Number(item.completedSlices ?? anyItem.videoCompletedSlices ?? 0)
    const targetSlices = Number(item.targetSlices ?? anyItem.videoTargetSlices ?? 0)
    const pct =
      typeof anyItem.progressPct === 'number'
        ? anyItem.progressPct
        : targetSlices > 0
          ? Math.round((completedSlices / targetSlices) * 100)
          : status === 'completed'
            ? 100
            : 0

    const isActiveRow = data.activeFileFingerprint
      ? item.fileFingerprint === data.activeFileFingerprint
      : data.running && index === 0

    const tone: UnifiedProgressTone =
      status === 'failed'
        ? 'failed'
        : status === 'completed'
          ? 'done'
          : isActiveRow
            ? 'active'
            : status === 'paused'
              ? 'paused'
              : 'idle'

    const label =
      targetSlices > 0
        ? t('{done}/{total} 段', { done: completedSlices, total: targetSlices })
        : status === 'completed'
          ? t('已完成')
          : status === 'failed'
            ? t('补全失败')
            : t('等待中')

    const displayName = resolveDualDisplayName(
      {
        name: anyItem.fileName || anyItem.name,
        smartName: anyItem.smartName
      },
      data.swapFileNameDisplay
    )
    const rowPath = item.path || anyItem.filePath || ''
    const isHighlighted = data.highlightedFp === item.fileFingerprint
    const isSelected = isSameQueueFilePath(rowPath, data.selectedFilePath)
    const canSelect = Boolean(rowPath && data.onSelectFile)

    return (
      <div
        data-testid={`video-backfill-row-${item.fileFingerprint}`}
        data-selected={isSelected ? 'true' : undefined}
        onClick={() => {
          if (canSelect) {
            data.onSelectFile?.({
              path: rowPath,
              name: anyItem.fileName || anyItem.name,
              smartName: anyItem.smartName,
              id: item.fileFingerprint
            })
          }
        }}
        onDoubleClick={() => {
          if (canSelect) {
            data.onSelectFile?.(
              {
                path: rowPath,
                name: anyItem.fileName || anyItem.name,
                smartName: anyItem.smartName,
                id: item.fileFingerprint
              },
              { openPreviewPanel: true }
            )
          }
        }}
        className={cn(
          'w-full border-b border-border/50 hover:bg-accent/40 transition-colors text-xs select-none',
          canSelect && 'cursor-pointer',
          isSelected && 'bg-primary/10 hover:bg-primary/15',
          isHighlighted && 'row-located'
        )}
        style={{
          ...style,
          display: 'grid',
          gridTemplateColumns: GRID_VIDEOS,
          alignItems: 'center',
          height: ROW_HEIGHT_DOUBLE
        }}
      >
        <div className="text-center font-mono text-muted-foreground/70 px-2 tabular-nums">
          {index + 1}
        </div>
        <div
          className="px-2.5 flex flex-col justify-center gap-0.5 min-w-0 overflow-hidden select-text"
          title={displayName.tooltip || item.path || anyItem.filePath}
        >
          <div className="font-semibold text-foreground truncate leading-tight">
            {displayName.primary}
          </div>
          {displayName.secondary ? (
            <div className="text-xs text-muted-foreground truncate leading-tight">
              {displayName.secondary}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground/50 truncate leading-tight">
              {t('暂无智能文件名')}
            </div>
          )}
        </div>
        <div className="px-2 min-w-0">
          <QueueUnifiedProgressBar pct={pct} label={label} tone={tone} />
        </div>
        <div className="px-1.5 text-center">
          <span
            className={cn(
              'text-xs px-1.5 py-0.5 rounded font-medium',
              status === 'failed'
                ? 'bg-rose-500/12 text-rose-600 dark:text-rose-400'
                : status === 'completed'
                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                  : 'bg-muted text-muted-foreground'
            )}
          >
            {status === 'failed'
              ? t('补全失败')
              : status === 'completed'
                ? t('已完成')
                : t('待补全')}
          </span>
        </div>
        <div className="px-2 text-muted-foreground truncate tabular-nums">
          {targetSlices > 0
            ? t('剩余 {count} 段', { count: Math.max(0, targetSlices - completedSlices) })
            : '—'}
        </div>
        <div className="px-1.5 text-center font-mono text-muted-foreground tabular-nums">
          {(item.totalDurationSec ?? anyItem.durationSec)
            ? `${Math.round(item.totalDurationSec ?? anyItem.durationSec)}s`
            : '—'}
        </div>
        <div
          className={cn(
            'px-1.5 text-center font-mono tabular-nums',
            isActiveRow && status !== 'completed' && status !== 'failed'
              ? 'text-foreground font-medium'
              : 'text-muted-foreground'
          )}
        >
          {formatElapsedMs(
            data.elapsedTracker.resolveElapsedMs(
              item.fileFingerprint,
              anyItem.totalElapsedMs,
              isActiveRow && status !== 'completed' && status !== 'failed'
            )
          )}
        </div>
        <div className="px-2.5 flex justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={e => {
              e.stopPropagation()
              data.onPrioritize(item.fileFingerprint)
            }}
            onDoubleClick={e => e.stopPropagation()}
            className="text-xs text-primary hover:underline font-medium cursor-pointer"
          >
            {t('优先补全')}
          </button>
        </div>
      </div>
    )
  }
)

export const VideoBackfillTabView: React.FC<VideoBackfillTabViewProps> = ({
  items,
  running,
  activeFileFingerprint,
  userPaused,
  pauseReason,
  workspaceId,
  swapFileNameDisplay,
  locatedTarget,
  onConsumeLocatedTarget,
  onStart,
  onPause,
  onRetryFailed,
  onClearAll,
  onPrioritize,
  selectedFilePath,
  onSelectFile
}) => {
  const [filter, setFilter] = useState<VideoBackfillFilter>('all')
  const [highlightedFp, setHighlightedFp] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<any>(null)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  const lastConsumedNonceRef = useRef<number>(0)

  const counts = useMemo(() => {
    let failed = 0
    for (const item of items) {
      if (isVideoItemFailed(item)) failed++
    }
    return { all: items.length, failed }
  }, [items])

  const filteredItems = useMemo(() => {
    if (filter === 'all') return items
    return items.filter(isVideoItemFailed)
  }, [items, filter])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const updateSize = () => {
      const w = el.clientWidth || Math.round(el.getBoundingClientRect().width)
      const h = el.clientHeight || Math.round(el.getBoundingClientRect().height)
      if (w > 0 && h > 0) {
        setContainerSize(prev =>
          prev.width === w && prev.height === h ? prev : { width: w, height: h }
        )
      }
    }
    updateSize()
    const observer = new ResizeObserver(updateSize)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!highlightedFp) return
    const timer = setTimeout(() => {
      setHighlightedFp(prev => (prev === highlightedFp ? null : prev))
    }, LOCATE_FLASH_DURATION_MS)
    return () => clearTimeout(timer)
  }, [highlightedFp])

  useEffect(() => {
    if (!locatedTarget || locatedTarget.tab !== 'videos') return
    if (locatedTarget.nonce === lastConsumedNonceRef.current) return
    if (
      locatedTarget.workspaceId !== undefined &&
      workspaceId !== undefined &&
      String(locatedTarget.workspaceId) !== String(workspaceId)
    ) {
      return
    }
    const matchItem = (item: WorkspacePendingBackfillVideoItem) => {
      if (locatedTarget.fileFingerprint && item.fileFingerprint === locatedTarget.fileFingerprint)
        return true
      const p = item.path || (item as any).filePath
      if (locatedTarget.filePath && p === locatedTarget.filePath) return true
      return false
    }
    const idx = filteredItems.findIndex(matchItem)
    if (idx < 0) {
      if (filter !== 'all' && items.some(matchItem)) {
        setFilter('all')
        return
      }
      if (items.length === 0) return
      lastConsumedNonceRef.current = locatedTarget.nonce
      onConsumeLocatedTarget()
      return
    }
    lastConsumedNonceRef.current = locatedTarget.nonce
    onConsumeLocatedTarget()

    const target = filteredItems[idx]
    scrollVirtualListToRow(listRef.current, idx)
    if (locatedTarget.highlight !== false) {
      setHighlightedFp(target.fileFingerprint)
    }
  }, [locatedTarget, workspaceId, items, filteredItems, filter, onConsumeLocatedTarget])

  const activeElapsedEntries = useMemo(
    () =>
      filteredItems
        .map((item, idx) => ({ item, idx }))
        .filter(({ item, idx }) => {
          if (isVideoItemFailed(item) || isVideoItemCompleted(item)) return false
          return activeFileFingerprint
            ? item.fileFingerprint === activeFileFingerprint
            : running && idx === 0
        })
        .map(({ item }) => ({
          key: item.fileFingerprint,
          baseElapsedMs: (item as any).totalElapsedMs ?? null,
          seedStartedAt: (item as any).updatedAt ?? null
        })),
    [filteredItems, activeFileFingerprint, running]
  )
  const elapsedTracker = useLiveElapsedTracker(activeElapsedEntries)

  const clearLabel = getVideoClearLabel(filter)
  const rowData = useMemo<VideoRowData>(
    () => ({
      items: filteredItems,
      swapFileNameDisplay,
      running,
      activeFileFingerprint,
      highlightedFp,
      selectedFilePath,
      elapsedTracker,
      onSelectFile,
      onPrioritize
    }),
    [
      filteredItems,
      swapFileNameDisplay,
      running,
      activeFileFingerprint,
      highlightedFp,
      selectedFilePath,
      elapsedTracker,
      onSelectFile,
      onPrioritize
    ]
  )

  const statusText = running
    ? t('补全中')
    : pauseReason === 'main_queue'
      ? t('自动让路中')
      : pauseReason === 'visual_breaker'
        ? t('识别组件未就绪')
        : userPaused
          ? t('已暂停')
          : t('空闲')

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-card panel-fade">
      <div className="px-3.5 py-2 border-b border-border flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <span
            className={cn(
              'px-2 py-0.5 rounded-full text-xs font-semibold',
              running
                ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-400'
                : 'bg-muted text-muted-foreground'
            )}
          >
            {statusText}
          </span>
          <span className="w-px h-4 bg-border hidden sm:inline-block" />
          <div className="inline-flex flex-wrap items-center gap-0.5 p-0.5 rounded-lg bg-muted/60 border border-border/70">
            {(['all', 'failed'] as VideoBackfillFilter[]).map(key => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={cn(
                  'h-6 px-2 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1',
                  filter === key
                    ? 'bg-card text-foreground shadow-2xs font-semibold'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{key === 'all' ? t('全部视频') : t('含失败段')}</span>
                <span className="font-mono text-[11px] opacity-75 tabular-nums">{counts[key]}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {running ? (
            <button
              type="button"
              onClick={onPause}
              className="h-7 px-2.5 rounded-md bg-rose-500/12 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Pause className="w-3.5 h-3.5" />
              <span>{t('暂停补全')}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onStart}
              className="h-7 px-2.5 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{t('开始补全')}</span>
            </button>
          )}
          <div className="inline-flex items-center rounded-md border border-border overflow-hidden divide-x divide-border">
            <button
              type="button"
              onClick={onRetryFailed}
              className={cn(
                'h-7 px-2.5 text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap',
                counts.failed > 0
                  ? 'text-amber-700 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20 font-semibold'
                  : 'text-foreground hover:bg-accent'
              )}
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
              <span>
                {counts.failed > 0
                  ? t('重试失败 ({count})', { count: counts.failed })
                  : t('重试失败')}
              </span>
            </button>
            <button
              type="button"
              disabled={(filter === 'failed' ? counts.failed : counts.all) <= 0}
              onClick={() => onClearAll(filter === 'failed' ? 'failed' : 'all')}
              className={cn(
                'h-7 px-2.5 text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap',
                (filter === 'failed' ? counts.failed : counts.all) <= 0
                  ? 'text-muted-foreground/45 cursor-not-allowed'
                  : 'text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer'
              )}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>{clearLabel}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="overflow-x-auto flex-1 min-h-0 flex flex-col">
        <div
          className="h-8 text-xs font-semibold text-muted-foreground bg-muted/40 border-b border-border select-none shrink-0 min-w-[820px]"
          style={{ display: 'grid', gridTemplateColumns: GRID_VIDEOS, alignItems: 'center' }}
        >
          <div className="th-cell justify-center">#</div>
          <div className="th-cell" title={t('视频文件')}>
            <span>{t('视频文件')}</span>
          </div>
          <div className="th-cell" title={t('补全进度')}>
            <span>{t('补全进度')}</span>
          </div>
          <div className="th-cell justify-center" title={t('状态')}>
            <span>{t('状态')}</span>
          </div>
          <div className="th-cell" title={t('剩余切片')}>
            <span>{t('剩余切片')}</span>
          </div>
          <div className="th-cell justify-center" title={t('时长')}>
            <span>{t('时长')}</span>
          </div>
          <div className="th-cell justify-center" title={t('总耗时')}>
            <span>{t('总耗时')}</span>
          </div>
          <div className="th-cell justify-end" title={t('操作')}>
            <span>{t('操作')}</span>
          </div>
        </div>
        <div ref={containerRef} className="flex-1 min-h-0 min-w-[820px] overflow-hidden relative">
          {filteredItems.length === 0 ? (
            <div className="w-full h-full flex items-center justify-center text-xs text-muted-foreground/60 py-10">
              {t('暂无待补全的长视频')}
            </div>
          ) : containerSize.width > 0 && containerSize.height > 0 ? (
            isReactWindowV2 ? (
              <ListComponent
                listRef={listRef}
                height={containerSize.height}
                rowCount={filteredItems.length}
                rowHeight={ROW_HEIGHT_DOUBLE}
                width={containerSize.width}
                className="scrollbar-thin"
                style={{ overflowX: 'hidden', overflowY: 'auto' }}
                rowProps={{ data: rowData }}
                rowComponent={VideoRowRenderer}
              />
            ) : (
              <ListComponent
                ref={listRef}
                height={containerSize.height}
                itemCount={filteredItems.length}
                itemSize={ROW_HEIGHT_DOUBLE}
                width={containerSize.width}
                className="scrollbar-thin"
                style={{ overflowX: 'hidden', overflowY: 'auto' }}
                itemData={rowData}
              >
                {VideoRowRenderer}
              </ListComponent>
            )
          ) : null}
        </div>
      </div>
    </div>
  )
}
