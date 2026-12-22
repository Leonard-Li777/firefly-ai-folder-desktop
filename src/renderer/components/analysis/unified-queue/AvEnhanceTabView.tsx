import React, { useEffect, useMemo, useRef, useState } from 'react'
import { t } from '@app/languages'
import { cn } from '../../../lib/utils'
import { Loader2, Pause, Play, RotateCcw, Settings2, Trash2 } from 'lucide-react'
import * as ReactWindowModule from 'react-window'
import { QueueUnifiedProgressBar, type UnifiedProgressTone } from './QueueUnifiedProgressBar'
import {
  GRID_AV,
  LOCATE_FLASH_DURATION_MS,
  ROW_HEIGHT_DOUBLE,
  formatElapsedMs,
  formatQueueErrorMessage,
  getAvClearLabel,
  getAvEnhanceClearedWatermarkKey,
  isSameQueueFilePath,
  readAvClearedWatermark,
  resolveDualDisplayName,
  scrollVirtualListToRow,
  useLiveElapsedTracker,
  writeAvClearedWatermark,
  type AvQueueFilter,
  type AvQueueStage,
  type LiveElapsedTrackerResult,
  type QueueRowSelectHandler
} from './queue-display-helpers'
import type { QueueLocateTarget } from '../../../stores/analysis-queue-store'

const ReactWindow: any = (ReactWindowModule as any).default || ReactWindowModule
const isReactWindowV2 = Boolean(ReactWindow.List || ReactWindowModule.List)
const ListComponent: any = isReactWindowV2
  ? ReactWindow.List || ReactWindowModule.List
  : ReactWindow.FixedSizeList || ReactWindowModule.FixedSizeList || ReactWindow

export interface AvEnhanceDisplayItem {
  fileFingerprint: string
  segIndex?: number
  version?: number
  fileName?: string | null
  smartName?: string | null
  filePath?: string | null
  stage2Status?: string
  stage3Status?: string
  stage2ChunkCount?: number
  stage2CommittedChunkCount?: number
  stage3CompletedWindows?: number
  stage3TotalWindows?: number
  stage2ErrorCode?: string
  stage3ErrorCode?: string
  pendingReason?: string
  completedChunks?: number
  totalChunks?: number
  progressPct?: number
  totalElapsedMs?: number | null
  updatedAt?: number
  error?: string
}

export interface AvEnhanceTabViewProps {
  items: AvEnhanceDisplayItem[]
  running: boolean
  runningStage?: AvQueueStage | null
  startingStage?: AvQueueStage | null
  workspaceId?: number
  swapFileNameDisplay: boolean
  locatedTarget: QueueLocateTarget | null
  onConsumeLocatedTarget: () => void
  onStart: (stage: AvQueueStage) => void
  onPause: () => void
  onRetryFailed: () => void
  onPrioritize?: (fileFingerprint: string, segIndex: number, version: number) => void
  onOpenUpgrade?: () => void
  onClearQueue: (stage: AvQueueStage) => void
  onOpenPluginSettings: () => void
  selectedFilePath?: string | null
  onSelectFile?: QueueRowSelectHandler
}

function getStageStatus(item: AvEnhanceDisplayItem, stage: AvQueueStage): string {
  const raw = stage === 'stage2' ? item.stage2Status : item.stage3Status
  if (raw === 'done' || raw === 'completed') return 'completed'
  if (raw === 'skipped') return 'skipped'
  if (raw === 'failed') return 'failed'
  if (raw === 'processing' || raw === 'running') return 'processing'
  return 'pending'
}

interface AvRowData {
  items: AvEnhanceDisplayItem[]
  stage: AvQueueStage
  swapFileNameDisplay: boolean
  highlightedFp: string | null
  selectedFilePath?: string | null
  elapsedTracker: LiveElapsedTrackerResult
  onSelectFile?: QueueRowSelectHandler
  onPrioritize?: (fileFingerprint: string, segIndex: number, version: number) => void
  onOpenUpgrade?: () => void
}

const AvRowRenderer = React.memo(
  ({ index, style, data }: { index: number; style: React.CSSProperties; data: AvRowData }) => {
    const item = data.items[index]
    if (!item) return null

    const status = getStageStatus(item, data.stage)
    const isStage1Row = data.stage === 'stage2'
    const rawDoneChunks = isStage1Row
      ? Number(item.completedChunks ?? item.stage2CommittedChunkCount ?? 0)
      : Number(item.stage3CompletedWindows ?? item.completedChunks ?? 0)
    const totalChunks = isStage1Row
      ? Number(item.totalChunks ?? item.stage2ChunkCount ?? 0)
      : Number(item.stage3TotalWindows ?? item.totalChunks ?? 0)
    const doneChunks = status === 'completed' && totalChunks > 0 ? totalChunks : rawDoneChunks
    const stageErrorCode = isStage1Row ? item.stage2ErrorCode : item.stage3ErrorCode
    const rawErrorText =
      item.error || (stageErrorCode && stageErrorCode !== 'none' ? stageErrorCode : '')
    const errorText = formatQueueErrorMessage(rawErrorText)
    const isLockedPro = item.pendingReason === 'locked_pro'
    const pct =
      status === 'completed'
        ? 100
        : typeof item.progressPct === 'number'
          ? item.progressPct
          : totalChunks > 0
            ? Math.round((doneChunks / totalChunks) * 100)
            : 0

    const tone: UnifiedProgressTone =
      status === 'processing'
        ? isStage1Row
          ? 'stage1-active'
          : 'stage2-active'
        : status === 'completed'
          ? 'done'
          : status === 'failed'
            ? 'failed'
            : isStage1Row
              ? 'stage1-idle'
              : 'stage2-idle'

    const label =
      totalChunks > 0
        ? t('{done}/{total} 段', { done: doneChunks, total: totalChunks })
        : status === 'completed'
          ? t('已完成')
          : status === 'failed'
            ? t('增强失败')
            : t('等待中')

    const displayName = resolveDualDisplayName(
      { name: item.fileName, smartName: item.smartName },
      data.swapFileNameDisplay
    )
    const rowPath = item.filePath || ''
    const isHighlighted = data.highlightedFp === item.fileFingerprint
    const isSelected = isSameQueueFilePath(rowPath, data.selectedFilePath)
    const canSelect = Boolean(rowPath && data.onSelectFile)

    return (
      <div
        data-testid={`av-enhance-row-${item.fileFingerprint}`}
        data-selected={isSelected ? 'true' : undefined}
        onClick={() => {
          if (canSelect) {
            data.onSelectFile?.({
              path: rowPath,
              name: item.fileName,
              smartName: item.smartName,
              id: item.fileFingerprint
            })
          }
        }}
        onDoubleClick={() => {
          if (canSelect) {
            data.onSelectFile?.(
              {
                path: rowPath,
                name: item.fileName,
                smartName: item.smartName,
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
          gridTemplateColumns: GRID_AV,
          alignItems: 'center',
          height: ROW_HEIGHT_DOUBLE
        }}
      >
        <div className="text-center font-mono text-muted-foreground/70 px-2 tabular-nums">
          {index + 1}
        </div>
        <div
          className="px-2.5 flex flex-col justify-center gap-0.5 min-w-0 overflow-hidden select-text"
          title={displayName.tooltip || item.filePath || undefined}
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
        <div className="px-2 truncate">
          <span
            className={cn(
              'px-1.5 py-0.5 rounded font-medium',
              isStage1Row
                ? 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300'
                : 'bg-violet-500/12 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300'
            )}
          >
            {isStage1Row ? t('阶段 1') : t('阶段 2')}
          </span>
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
                  : status === 'processing'
                    ? isStage1Row
                      ? 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300'
                      : 'bg-violet-500/12 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300'
                    : 'bg-muted text-muted-foreground'
            )}
          >
            {status === 'failed'
              ? t('失败')
              : status === 'completed'
                ? t('已完成')
                : status === 'processing'
                  ? t('处理中')
                  : t('待处理')}
          </span>
        </div>
        <div
          className="px-2 text-muted-foreground truncate select-text cursor-text"
          title={errorText || undefined}
          onClick={e => {
            if (window.getSelection?.()?.toString()) e.stopPropagation()
          }}
          onDoubleClick={e => {
            if (errorText) e.stopPropagation()
          }}
        >
          {errorText || '—'}
        </div>
        <div
          className={cn(
            'px-1.5 text-center font-mono tabular-nums',
            status === 'processing' ? 'text-foreground font-medium' : 'text-muted-foreground'
          )}
        >
          {formatElapsedMs(
            data.elapsedTracker.resolveElapsedMs(
              `${data.stage}:${item.fileFingerprint}`,
              item.totalElapsedMs,
              status === 'processing'
            )
          )}
        </div>
        <div className="px-2.5 flex justify-end shrink-0">
          {isLockedPro && data.onOpenUpgrade ? (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                data.onOpenUpgrade?.()
              }}
              onDoubleClick={e => e.stopPropagation()}
              className="text-xs text-amber-700 dark:text-amber-400 hover:underline font-semibold cursor-pointer"
            >
              {t('解锁整片')}
            </button>
          ) : (status === 'pending' || status === 'failed') && data.onPrioritize ? (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                data.onPrioritize?.(item.fileFingerprint, item.segIndex ?? 0, item.version ?? 0)
              }}
              onDoubleClick={e => e.stopPropagation()}
              className="text-xs text-primary hover:underline font-medium cursor-pointer"
            >
              {t('优先增强')}
            </button>
          ) : (
            <span className="text-muted-foreground">
              {status === 'completed' ? t('可检索') : t('排队中')}
            </span>
          )}
        </div>
      </div>
    )
  }
)

export const AvEnhanceTabView: React.FC<AvEnhanceTabViewProps> = ({
  items,
  running,
  runningStage = null,
  startingStage = null,
  workspaceId,
  swapFileNameDisplay,
  locatedTarget,
  onConsumeLocatedTarget,
  onStart,
  onPause,
  onRetryFailed,
  onPrioritize,
  onOpenUpgrade,
  onClearQueue,
  onOpenPluginSettings,
  selectedFilePath,
  onSelectFile
}) => {
  const [stage, setStage] = useState<AvQueueStage>('stage2')
  const [filter, setFilter] = useState<AvQueueFilter>('incomplete')
  const [watermarkVersion, setWatermarkVersion] = useState(0)
  const [highlightedFp, setHighlightedFp] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<any>(null)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  const lastConsumedNonceRef = useRef<number>(0)
  // 首次挂载时虚拟列表尚未拿到容器尺寸（listRef.current === null），暂存待滚动目标，待容器就绪后补滚
  const pendingScrollTargetRef = useRef<{ stage: AvQueueStage; fileFingerprint: string } | null>(
    null
  )

  // 跨窗口同步已完成隐藏水位线
  useEffect(() => {
    if (workspaceId == null) return
    const watchKey = getAvEnhanceClearedWatermarkKey(workspaceId, stage)
    const onStorage = (e: StorageEvent) => {
      if (e.key === watchKey) {
        setWatermarkVersion(v => v + 1)
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [workspaceId, stage])

  const watermark = useMemo(() => {
    void watermarkVersion
    return readAvClearedWatermark(workspaceId, stage)
  }, [workspaceId, stage, watermarkVersion])

  // 按文件指纹去重并应用已完成隐藏水位线
  const stageItems = useMemo(() => {
    const byFp = new Map<string, AvEnhanceDisplayItem>()
    for (const item of items) {
      if (!byFp.has(item.fileFingerprint)) {
        byFp.set(item.fileFingerprint, item)
      }
    }
    return Array.from(byFp.values()).filter(item => {
      const status = getStageStatus(item, stage)
      if (status === 'skipped') return false
      if (status === 'completed' && watermark > 0 && (item.updatedAt ?? 0) <= watermark) {
        return false
      }
      return true
    })
  }, [items, stage, watermark])

  const counts = useMemo(() => {
    let pending = 0
    let failed = 0
    let completed = 0
    for (const item of stageItems) {
      const st = getStageStatus(item, stage)
      if (st === 'failed') failed++
      else if (st === 'completed') completed++
      else pending++
    }
    return { all: stageItems.length, incomplete: pending + failed, pending, failed, completed }
  }, [stageItems, stage])

  const filteredItems = useMemo(() => {
    if (filter === 'all') return stageItems
    return stageItems.filter(item => {
      const st = getStageStatus(item, stage)
      if (filter === 'incomplete') return st !== 'completed'
      if (filter === 'failed') return st === 'failed'
      if (filter === 'completed') return st === 'completed'
      return st !== 'failed' && st !== 'completed'
    })
  }, [stageItems, stage, filter])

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
    if (!locatedTarget || locatedTarget.tab !== 'av') return
    if (locatedTarget.nonce === lastConsumedNonceRef.current) return
    if (
      locatedTarget.workspaceId !== undefined &&
      workspaceId !== undefined &&
      String(locatedTarget.workspaceId) !== String(workspaceId)
    ) {
      return
    }
    // 先切换到目标子阶段（阶段 1 = stage2 / 阶段 2 = stage3），防止同一文件在另一阶段被误命中
    if (locatedTarget.avStage && stage !== locatedTarget.avStage) {
      setStage(locatedTarget.avStage)
      return
    }
    if (!locatedTarget.fileFingerprint && !locatedTarget.filePath) {
      lastConsumedNonceRef.current = locatedTarget.nonce
      onConsumeLocatedTarget()
      return
    }
    const matchItem = (item: AvEnhanceDisplayItem) => {
      if (locatedTarget.fileFingerprint && item.fileFingerprint === locatedTarget.fileFingerprint)
        return true
      if (locatedTarget.filePath && item.filePath === locatedTarget.filePath) return true
      return false
    }
    const idx = filteredItems.findIndex(matchItem)
    if (idx < 0) {
      if (filter !== 'all' && stageItems.some(matchItem)) {
        setFilter('all')
        return
      }
      if (stageItems.length === 0) return
      lastConsumedNonceRef.current = locatedTarget.nonce
      onConsumeLocatedTarget()
      return
    }
    lastConsumedNonceRef.current = locatedTarget.nonce
    onConsumeLocatedTarget()

    const target = filteredItems[idx]
    if (listRef.current) {
      pendingScrollTargetRef.current = null
      scrollVirtualListToRow(listRef.current, idx)
    } else {
      pendingScrollTargetRef.current = { stage, fileFingerprint: target.fileFingerprint }
    }
    if (locatedTarget.highlight !== false) {
      setHighlightedFp(target.fileFingerprint)
    }
  }, [locatedTarget, workspaceId, stage, stageItems, filteredItems, filter, onConsumeLocatedTarget])

  // 容器尺寸就绪且虚拟列表挂载后，补执行首次定位滚动
  useEffect(() => {
    const pending = pendingScrollTargetRef.current
    if (!pending || pending.stage !== stage) return
    if (containerSize.width <= 0 || containerSize.height <= 0 || !listRef.current) return
    const idx = filteredItems.findIndex(item => item.fileFingerprint === pending.fileFingerprint)
    pendingScrollTargetRef.current = null
    if (idx >= 0) {
      scrollVirtualListToRow(listRef.current, idx)
    }
  }, [containerSize.width, containerSize.height, stage, filteredItems])

  const handleClear = () => {
    if (filter === 'completed') {
      writeAvClearedWatermark(workspaceId, stage, Date.now())
      setWatermarkVersion(v => v + 1)
      return
    }
    if (filter === 'all') {
      writeAvClearedWatermark(workspaceId, stage, Date.now())
      setWatermarkVersion(v => v + 1)
    }
    onClearQueue(stage)
  }

  const isStage1 = stage === 'stage2'
  const startLabel = isStage1 ? t('开始阶段1') : t('开始阶段2')
  const startingLabel = isStage1 ? t('正在启动阶段1...') : t('正在启动阶段2...')
  const pauseLabel = isStage1 ? t('暂停阶段1') : t('暂停阶段2')
  const isCurrentStageStarting = startingStage === stage
  const isOtherStageStarting = startingStage != null && startingStage !== stage
  const isCurrentStageRunning = running && (runningStage === stage || runningStage == null)
  const isOtherStageRunning = running && runningStage != null && runningStage !== stage
  const isStartBlockedByOther = isOtherStageRunning || isOtherStageStarting
  const otherStageHint = isStage1
    ? t('阶段 2 正在运行，请先暂停后再启动阶段 1')
    : t('阶段 1 正在运行，请先暂停后再启动阶段 2')

  const activeElapsedEntries = useMemo(
    () =>
      filteredItems
        .filter(item => getStageStatus(item, stage) === 'processing')
        .map(item => ({
          key: `${stage}:${item.fileFingerprint}`,
          baseElapsedMs: item.totalElapsedMs,
          seedStartedAt: item.updatedAt
        })),
    [filteredItems, stage]
  )
  const elapsedTracker = useLiveElapsedTracker(activeElapsedEntries)

  const clearLabel = getAvClearLabel(filter)
  const rowData = useMemo<AvRowData>(
    () => ({
      items: filteredItems,
      stage,
      swapFileNameDisplay,
      highlightedFp,
      selectedFilePath,
      elapsedTracker,
      onSelectFile,
      onPrioritize,
      onOpenUpgrade
    }),
    [
      filteredItems,
      stage,
      swapFileNameDisplay,
      highlightedFp,
      selectedFilePath,
      elapsedTracker,
      onSelectFile,
      onPrioritize,
      onOpenUpgrade
    ]
  )

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-card panel-fade">
      <div className="px-3.5 py-2 border-b border-border flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <span
            className={cn(
              'px-2 py-0.5 rounded-full text-xs font-semibold',
              running
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                : 'bg-muted text-muted-foreground'
            )}
          >
            {running ? t('增强中') : t('空闲')}
          </span>
          <span className="w-px h-4 bg-border hidden sm:inline-block" />

          {/* 二级分段器（严禁暴露 WeMM / Stage 2 / Stage 3 工程黑话） */}
          <div className="inline-flex items-center p-0.5 rounded-lg bg-muted/70 border border-border/80">
            <button
              type="button"
              data-testid="av-stage-tab-1"
              onClick={() => setStage('stage2')}
              className={cn(
                'h-6 px-2.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap transition-colors inline-flex items-center gap-1.5',
                stage === 'stage2'
                  ? 'bg-card text-foreground shadow-2xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 dark:bg-sky-400 shrink-0" />
              {t('阶段 1 音画联合检索')}
            </button>
            <button
              type="button"
              data-testid="av-stage-tab-2"
              onClick={() => setStage('stage3')}
              className={cn(
                'h-6 px-2.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap transition-colors inline-flex items-center gap-1.5',
                stage === 'stage3'
                  ? 'bg-card text-foreground shadow-2xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-violet-500 dark:bg-violet-400 shrink-0" />
              {t('阶段 2 长视频深度理解与分段摘要')}
            </button>
          </div>

          <div className="inline-flex flex-wrap items-center gap-0.5 p-0.5 rounded-lg bg-muted/60 border border-border/70">
            {(['incomplete', 'all', 'pending', 'failed', 'completed'] as AvQueueFilter[]).map(
              key => (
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
                  <span>
                    {key === 'incomplete'
                      ? t('未完成')
                      : key === 'all'
                        ? t('全部')
                        : key === 'pending'
                          ? t('待处理')
                          : key === 'failed'
                            ? t('失败')
                            : t('已完成')}
                  </span>
                  <span className="font-mono text-[11px] opacity-75 tabular-nums">
                    {counts[key]}
                  </span>
                </button>
              )
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {isCurrentStageRunning ? (
            <button
              type="button"
              data-testid="av-stage-pause-btn"
              onClick={onPause}
              className="h-7 px-2.5 rounded-md bg-rose-500/12 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Pause className="w-3.5 h-3.5" />
              <span>{pauseLabel}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="av-stage-start-btn"
              disabled={isCurrentStageStarting || isStartBlockedByOther}
              aria-busy={isCurrentStageStarting ? 'true' : undefined}
              title={isStartBlockedByOther ? otherStageHint : undefined}
              onClick={() => onStart(stage)}
              className={cn(
                'h-7 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap',
                isCurrentStageStarting
                  ? 'bg-primary/80 text-primary-foreground cursor-wait'
                  : isStartBlockedByOther
                    ? 'bg-muted text-muted-foreground/50 cursor-not-allowed'
                    : 'bg-primary text-primary-foreground hover:opacity-90 cursor-pointer'
              )}
            >
              {isCurrentStageStarting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
              <span>{isCurrentStageStarting ? startingLabel : startLabel}</span>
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
              disabled={counts[filter] <= 0}
              onClick={handleClear}
              className={cn(
                'h-7 px-2.5 text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap',
                counts[filter] <= 0
                  ? 'text-muted-foreground/45 cursor-not-allowed'
                  : 'text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer'
              )}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>{clearLabel}</span>
            </button>
            <button
              type="button"
              onClick={onOpenPluginSettings}
              className="h-7 px-2.5 text-xs font-medium inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer whitespace-nowrap"
            >
              <Settings2 className="w-3.5 h-3.5 shrink-0" />
              <span>{t('插件设置')}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="overflow-x-auto flex-1 min-h-0 flex flex-col">
        <div
          className="h-8 text-xs font-semibold text-muted-foreground bg-muted/40 border-b border-border select-none shrink-0 min-w-[820px]"
          style={{ display: 'grid', gridTemplateColumns: GRID_AV, alignItems: 'center' }}
        >
          <div className="th-cell justify-center">#</div>
          <div className="th-cell" title={t('视频文件')}>
            <span>{t('视频文件')}</span>
          </div>
          <div className="th-cell" title={t('增强阶段')}>
            <span>{t('增强阶段')}</span>
          </div>
          <div className="th-cell" title={t('处理进度')}>
            <span>{t('处理进度')}</span>
          </div>
          <div className="th-cell justify-center" title={t('状态')}>
            <span>{t('状态')}</span>
          </div>
          <div className="th-cell" title={t('备注/错误')}>
            <span>{t('备注/错误')}</span>
          </div>
          <div className="th-cell justify-center" title={t('总耗时')}>
            <span>{t('总耗时')}</span>
          </div>
          <div className="th-cell justify-end" title={t('结果')}>
            <span>{t('结果')}</span>
          </div>
        </div>
        <div ref={containerRef} className="flex-1 min-h-0 min-w-[820px] overflow-hidden relative">
          {filteredItems.length === 0 ? (
            <div className="w-full h-full flex items-center justify-center text-xs text-muted-foreground/60 py-10">
              {t('暂无待增强的影音文件')}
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
                rowComponent={AvRowRenderer}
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
                {AvRowRenderer}
              </ListComponent>
            )
          ) : null}
        </div>
      </div>
    </div>
  )
}
