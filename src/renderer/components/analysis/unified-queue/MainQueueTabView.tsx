import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { AnalysisQueueItem } from '@firefly/types/types'
import type { QueueActionScope } from '@firefly/types'
import { extractAnalysisElapsedMs } from '@firefly/shared'
import { getEditionPolicy } from '@shared/edition/index'
import { t } from '@app/languages'
import { cn } from '../../../lib/utils'
import { getUnitTypeLabel } from '../../file-explorer/FileList/utils'
import { Pause, Play, RotateCcw, Trash2 } from 'lucide-react'
import * as ReactWindowModule from 'react-window'
import { QueueUnifiedProgressBar, type UnifiedProgressTone } from './QueueUnifiedProgressBar'
import {
  GRID_MAIN,
  LOCATE_FLASH_DURATION_MS,
  ROW_HEIGHT_MAIN,
  formatElapsedMs,
  formatQueueErrorMessage,
  getMainClearLabel,
  getMainStageLabel,
  isSameQueueFilePath,
  resolveDualDisplayName,
  scrollVirtualListToRow,
  useLiveElapsedTracker,
  type LiveElapsedTrackerResult,
  type MainQueueFilter,
  type QueueRowSelectHandler
} from './queue-display-helpers'
import type { QueueLocateTarget } from '../../../stores/analysis-queue-store'

const ReactWindow: any = (ReactWindowModule as any).default || ReactWindowModule
const isReactWindowV2 = Boolean(ReactWindow.List || ReactWindowModule.List)
const ListComponent: any = isReactWindowV2
  ? ReactWindow.List || ReactWindowModule.List
  : ReactWindow.FixedSizeList || ReactWindowModule.FixedSizeList || ReactWindow

export interface MainQueueTabViewProps {
  items: AnalysisQueueItem[]
  running: boolean
  isCurrentWsRunning: boolean
  analysisMode: string
  workspaceId?: number
  swapFileNameDisplay: boolean
  locatedTarget: QueueLocateTarget | null
  onConsumeLocatedTarget: () => void
  onStart: () => void
  onPause: () => void
  onRetryFailed: (scope?: QueueActionScope) => void
  onClearScoped: (scope: QueueActionScope) => void
  onRetryItem: (item: AnalysisQueueItem) => void
  onDeleteItem: (id: number) => void
  selectedFilePath?: string | null
  onSelectFile?: QueueRowSelectHandler
}

interface MainRowData {
  items: AnalysisQueueItem[]
  analysisMode: string
  swapFileNameDisplay: boolean
  highlightedId: number | null
  selectedFilePath?: string | null
  elapsedTracker: LiveElapsedTrackerResult
  onSelectFile?: QueueRowSelectHandler
  onDeleteItem: (id: number) => void
  onRetryItem: (item: AnalysisQueueItem) => void
}

const MainRowRenderer = React.memo(
  ({ index, style, data }: { index: number; style: React.CSSProperties; data: MainRowData }) => {
    const item = data.items[index]
    if (!item) return null

    const stage = item.analysisStage ?? (item.analysisStats as any)?.analysis_stage ?? item.stage
    const stageLabel = getMainStageLabel(item.status, stage)
    const rawPct =
      typeof item.progress === 'number' && Number.isFinite(item.progress) ? item.progress : 0
    const tone: UnifiedProgressTone =
      item.status === 'analyzing'
        ? 'active'
        : item.status === 'completed'
          ? 'done'
          : item.status === 'failed'
            ? 'failed'
            : 'idle'
    const pct = item.status === 'completed' ? 100 : rawPct

    const completionStage = !getEditionPolicy().hasCapability('generative_llm')
      ? 2
      : data.analysisMode === 'quick_name'
        ? 3
        : data.analysisMode === 'full'
          ? 4
          : 2
    const statusBadge =
      item.status === 'failed' ? (
        <span className="text-xs px-1.5 py-0.5 rounded bg-rose-500/12 text-rose-600 dark:text-rose-400 font-medium">
          {t('分析失败')}
        </span>
      ) : item.status === 'analyzing' ? (
        <span className="text-xs px-1.5 py-0.5 rounded bg-primary/12 text-primary font-medium">
          {t('处理中')}
        </span>
      ) : item.status === 'completed' || (stage ?? 0) >= completionStage ? (
        <span className="text-xs px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 font-medium">
          {t('已完成')}
        </span>
      ) : (
        <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
          {t('待处理')}
        </span>
      )

    const failedReason = item.isUnit
      ? t('已经有序，跳过分析，如需强制分析：请创建独立的工作目录')
      : item.status === 'failed'
        ? formatQueueErrorMessage(item.error) || t('未知失败原因')
        : ''

    const baseElapsedMs =
      extractAnalysisElapsedMs(item.analysisStats) ??
      (Number.isFinite(item.analysisStats?.performance?.fresh?.durationMs)
        ? item.analysisStats!.performance!.fresh!.durationMs
        : Number.isFinite(item.analysisStats?.durationMs)
          ? item.analysisStats?.durationMs
          : null)
    const elapsedMs = data.elapsedTracker.resolveElapsedMs(
      String(item.id),
      baseElapsedMs,
      item.status === 'analyzing'
    )

    const displayName = resolveDualDisplayName(item, data.swapFileNameDisplay)
    const isHighlighted = data.highlightedId === item.id
    const isSelected = isSameQueueFilePath(item.path, data.selectedFilePath)
    const canSelect = Boolean(item.path && data.onSelectFile)

    return (
      <div
        data-testid={`main-queue-row-${item.id}`}
        data-selected={isSelected ? 'true' : undefined}
        onClick={() => {
          if (canSelect) {
            data.onSelectFile?.({
              path: item.path,
              name: item.name,
              smartName: item.smartName,
              id: item.id
            })
          }
        }}
        onDoubleClick={() => {
          if (canSelect) {
            data.onSelectFile?.(
              {
                path: item.path,
                name: item.name,
                smartName: item.smartName,
                id: item.id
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
          gridTemplateColumns: GRID_MAIN,
          alignItems: 'center',
          height: ROW_HEIGHT_MAIN
        }}
      >
        <div className="text-center font-mono text-muted-foreground/70 px-2 truncate tabular-nums">
          {index + 1}
        </div>
        <div
          className="px-2.5 flex items-center min-w-0 overflow-hidden select-text"
          title={displayName.tooltip || item.path}
        >
          <span className="font-medium text-foreground truncate">{displayName.primary}</span>
        </div>
        <div className="px-2 min-w-0">
          <QueueUnifiedProgressBar pct={pct} label={stageLabel} tone={tone} />
        </div>
        <div className="px-1.5 text-center truncate">{statusBadge}</div>
        <div
          className={cn(
            'truncate font-medium px-2 select-text cursor-text',
            item.isUnit ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400'
          )}
          title={failedReason || undefined}
          onClick={e => {
            if (window.getSelection?.()?.toString()) e.stopPropagation()
          }}
          onDoubleClick={e => {
            if (failedReason) e.stopPropagation()
          }}
        >
          {failedReason || <span className="text-muted-foreground/35">—</span>}
        </div>
        <div className="text-center px-1.5 truncate font-mono tabular-nums">
          {item.fromCache ? (
            <span
              className="text-emerald-600 dark:text-emerald-400 font-semibold"
              title={t('来自云端缓存')}
            >
              {t('缓存')}
            </span>
          ) : (
            <span
              className={cn(
                item.status === 'analyzing'
                  ? 'text-foreground font-medium'
                  : 'text-muted-foreground'
              )}
            >
              {formatElapsedMs(elapsedMs)}
            </span>
          )}
        </div>
        <div className="px-1.5 truncate">
          {item.isUnit ? (
            <span className="px-1.5 py-0.5 rounded bg-amber-500/12 text-amber-700 dark:text-amber-400 font-medium">
              {getUnitTypeLabel(item.unitType)}
            </span>
          ) : (
            <span className="text-muted-foreground/40">—</span>
          )}
        </div>
        <div className="flex gap-2 justify-end px-2.5 shrink-0">
          {item.status === 'failed' && (
            <button
              type="button"
              className="text-xs text-primary hover:underline font-medium cursor-pointer"
              onClick={e => {
                e.stopPropagation()
                data.onRetryItem(item)
              }}
              onDoubleClick={e => e.stopPropagation()}
            >
              {t('重试')}
            </button>
          )}
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400 hover:underline transition-colors cursor-pointer"
            onClick={e => {
              e.stopPropagation()
              data.onDeleteItem(item.id)
            }}
            onDoubleClick={e => e.stopPropagation()}
          >
            {t('删除')}
          </button>
        </div>
      </div>
    )
  }
)

export const MainQueueTabView: React.FC<MainQueueTabViewProps> = ({
  items,
  isCurrentWsRunning,
  analysisMode,
  workspaceId,
  swapFileNameDisplay,
  locatedTarget,
  onConsumeLocatedTarget,
  onStart,
  onPause,
  onRetryFailed,
  onClearScoped,
  onRetryItem,
  onDeleteItem,
  selectedFilePath,
  onSelectFile
}) => {
  const [filter, setFilter] = useState<MainQueueFilter>('all')
  const [highlightedId, setHighlightedId] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<any>(null)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  const lastConsumedNonceRef = useRef<number>(0)

  const counts = useMemo(() => {
    let analyzing = 0
    let pending = 0
    let failed = 0
    let completed = 0
    for (const item of items) {
      if (item.status === 'analyzing') analyzing++
      else if (item.status === 'failed') failed++
      else if (item.status === 'completed') completed++
      else pending++
    }
    return { all: items.length, analyzing, pending, failed, completed }
  }, [items])

  const filteredItems = useMemo(() => {
    if (filter === 'all') return items
    return items.filter(item => item.status === filter)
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

  // 独立管理 2.2s 定位脉冲高亮定时器，防止消费游标触发重渲染时自取消
  useEffect(() => {
    if (highlightedId === null) return
    const timer = setTimeout(() => {
      setHighlightedId(prev => (prev === highlightedId ? null : prev))
    }, LOCATE_FLASH_DURATION_MS)
    return () => clearTimeout(timer)
  }, [highlightedId])

  // 消费 Footer 定位游标：切换筛选、滚动居中、2.2s 脉冲高亮
  useEffect(() => {
    if (!locatedTarget || locatedTarget.tab !== 'main') return
    if (locatedTarget.nonce === lastConsumedNonceRef.current) return
    if (
      locatedTarget.workspaceId !== undefined &&
      workspaceId !== undefined &&
      String(locatedTarget.workspaceId) !== String(workspaceId)
    ) {
      return
    }
    if (locatedTarget.statusFilter && filter !== locatedTarget.statusFilter) {
      setFilter(locatedTarget.statusFilter as MainQueueFilter)
      return
    }

    const matchItem = (item: AnalysisQueueItem) => {
      if (locatedTarget.itemId !== undefined && item.id === locatedTarget.itemId) return true
      if (locatedTarget.filePath && item.path === locatedTarget.filePath) return true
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

    const targetItem = filteredItems[idx]
    scrollVirtualListToRow(listRef.current, idx)
    if (locatedTarget.highlight !== false) {
      setHighlightedId(targetItem.id)
    }
  }, [locatedTarget, workspaceId, items, filteredItems, filter, onConsumeLocatedTarget])

  const clearLabel = getMainClearLabel(filter)
  const clearCount =
    filter === 'all'
      ? counts.all
      : filter === 'analyzing'
        ? counts.analyzing
        : filter === 'pending'
          ? counts.pending
          : filter === 'failed'
            ? counts.failed
            : counts.completed

  const scope: QueueActionScope = {
    workspaceId,
    statusScope: filter
  }

  const activeElapsedEntries = useMemo(
    () =>
      filteredItems
        .filter(item => item.status === 'analyzing')
        .map(item => {
          const base =
            extractAnalysisElapsedMs(item.analysisStats) ??
            (Number.isFinite(item.analysisStats?.performance?.fresh?.durationMs)
              ? item.analysisStats!.performance!.fresh!.durationMs
              : Number.isFinite(item.analysisStats?.durationMs)
                ? item.analysisStats?.durationMs
                : null)
          return {
            key: String(item.id),
            baseElapsedMs: base,
            seedStartedAt: (item as any).startedAt ?? (item as any).updatedAt ?? null
          }
        }),
    [filteredItems]
  )
  const elapsedTracker = useLiveElapsedTracker(activeElapsedEntries)

  const rowData = useMemo<MainRowData>(
    () => ({
      items: filteredItems,
      analysisMode,
      swapFileNameDisplay,
      highlightedId,
      selectedFilePath,
      elapsedTracker,
      onSelectFile,
      onDeleteItem,
      onRetryItem
    }),
    [
      filteredItems,
      analysisMode,
      swapFileNameDisplay,
      highlightedId,
      selectedFilePath,
      elapsedTracker,
      onSelectFile,
      onDeleteItem,
      onRetryItem
    ]
  )

  const filterBtn = (key: MainQueueFilter, label: string, count: number) => (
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
      <span>{label}</span>
      <span className="font-mono text-[11px] opacity-75 tabular-nums">{count}</span>
    </button>
  )

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-card panel-fade">
      {/* 内聚命令栏 */}
      <div className="px-3.5 py-2 border-b border-border flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={cn(
                'px-2 py-0.5 rounded-full text-xs font-semibold',
                isCurrentWsRunning ? 'bg-primary/12 text-primary' : 'bg-muted text-muted-foreground'
              )}
            >
              {isCurrentWsRunning ? t('分析中') : t('已暂停')}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {counts.completed} / {counts.all}
            </span>
          </div>
          <span className="w-px h-4 bg-border hidden sm:inline-block" />
          <div className="inline-flex flex-wrap items-center gap-0.5 p-0.5 rounded-lg bg-muted/60 border border-border/70">
            {filterBtn('all', t('全部'), counts.all)}
            {filterBtn('analyzing', t('进行中'), counts.analyzing)}
            {filterBtn('pending', t('待处理'), counts.pending)}
            {filterBtn('failed', t('失败'), counts.failed)}
            {filterBtn('completed', t('已完成'), counts.completed)}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {isCurrentWsRunning ? (
            <button
              type="button"
              onClick={onPause}
              className="h-7 px-2.5 rounded-md bg-rose-500/12 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Pause className="w-3.5 h-3.5" />
              <span>{t('暂停分析')}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onStart}
              className="h-7 px-2.5 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{t('开始分析')}</span>
            </button>
          )}

          <div className="inline-flex items-center rounded-md border border-border overflow-hidden divide-x divide-border">
            <button
              type="button"
              onClick={() => onRetryFailed({ workspaceId, statusScope: 'failed' })}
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
              data-testid="main-queue-clear-btn"
              disabled={clearCount <= 0}
              onClick={() => onClearScoped(scope)}
              className={cn(
                'h-7 px-2.5 text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap',
                clearCount <= 0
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

      {/* 表头 */}
      <div className="overflow-x-auto flex-1 min-h-0 flex flex-col">
        <div
          className="h-8 text-xs font-semibold text-muted-foreground bg-muted/40 border-b border-border select-none shrink-0 min-w-[780px]"
          style={{ display: 'grid', gridTemplateColumns: GRID_MAIN, alignItems: 'center' }}
        >
          <div className="th-cell justify-center">#</div>
          <div className="th-cell" title={t('文件名')}>
            <span>{t('文件名')}</span>
          </div>
          <div className="th-cell" title={t('当前阶段')}>
            <span>{t('当前阶段')}</span>
          </div>
          <div className="th-cell justify-center" title={t('状态')}>
            <span>{t('状态')}</span>
          </div>
          <div className="th-cell" title={t('失败/跳过原因')}>
            <span>{t('失败/跳过原因')}</span>
          </div>
          <div className="th-cell justify-center" title={t('缓存/耗时')}>
            <span>{t('缓存/耗时')}</span>
          </div>
          <div className="th-cell" title={t('最小单元')}>
            <span>{t('最小单元')}</span>
          </div>
          <div className="th-cell justify-end" title={t('操作')}>
            <span>{t('操作')}</span>
          </div>
        </div>

        {/* 虚拟列表 */}
        <div ref={containerRef} className="flex-1 min-h-0 min-w-[780px] overflow-hidden relative">
          {filteredItems.length === 0 ? (
            <div className="w-full h-full flex items-center justify-center text-xs text-muted-foreground/60 py-10">
              {t('分析队列暂无文件')}
            </div>
          ) : containerSize.width > 0 && containerSize.height > 0 ? (
            isReactWindowV2 ? (
              <ListComponent
                listRef={listRef}
                height={containerSize.height}
                rowCount={filteredItems.length}
                rowHeight={ROW_HEIGHT_MAIN}
                width={containerSize.width}
                className="scrollbar-thin"
                style={{ overflowX: 'hidden', overflowY: 'auto' }}
                rowProps={{ data: rowData }}
                rowComponent={MainRowRenderer}
              />
            ) : (
              <ListComponent
                ref={listRef}
                height={containerSize.height}
                itemCount={filteredItems.length}
                itemSize={ROW_HEIGHT_MAIN}
                width={containerSize.width}
                className="scrollbar-thin"
                style={{ overflowX: 'hidden', overflowY: 'auto' }}
                itemData={rowData}
              >
                {MainRowRenderer}
              </ListComponent>
            )
          ) : null}
        </div>
      </div>
    </div>
  )
}
