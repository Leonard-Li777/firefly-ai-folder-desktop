import React, { useEffect, useRef, useState } from 'react'
import { AnalysisQueueItem } from '@firefly/types/types'
import { Button } from '../ui/button'
import { HintBanner, HintBannerLink } from '../ui/hint-banner'
import { SettingsCategory } from '@firefly/types'
import { cn } from '../../lib/utils'
import { formatDuration } from '@firefly/shared'
import { t } from '@app/languages'
import { getUnitTypeLabel } from '../file-explorer/FileList/utils'
import { useAnalysisQueueStore } from '../../stores/analysis-queue-store'
import { notifyEnqueueResult } from '../../utils/enqueue-notifier'
import { useSettingsStore, useConfigValue } from '../../stores/settings-store'
import { useVirtualDirectoryStore } from '../../stores/virtual-directory-store'
import {
  ExternalLink,
  PanelBottom,
  RotateCcw,
  Trash2,
  Pause,
  Play,
  X,
  Minus,
  Square,
  Cpu
} from 'lucide-react'
import * as ReactWindowModule from 'react-window'

const ReactWindow: any = (ReactWindowModule as any).default || ReactWindowModule
const isReactWindowV2 = Boolean(ReactWindow.List || ReactWindowModule.List)
const ListComponent: any = isReactWindowV2
  ? ReactWindow.List || ReactWindowModule.List
  : ReactWindow.FixedSizeList || ReactWindowModule.FixedSizeList || ReactWindow

// 行高：紧凑布局，避免整行过高浪费纵向空间
const ROW_HEIGHT = 40

interface ColumnWidths {
  index: number
  name: number
  status: number
  history: number
  reason: number
  stats: number
  unit: number
  actions: number
}

// 算力提示横幅文案：正文与 title（截断时的悬浮全量）共用同一中文文案，均内联 t('...') 以便构建期字符串提取

const DEFAULT_COL_WIDTHS: ColumnWidths = {
  index: 44,
  name: 240,
  status: 160,
  history: 80,
  reason: 200,
  stats: 90,
  unit: 80,
  actions: 90
}

function HistoryBadge({
  stage,
  status,
  analysisMode,
  taskType
}: {
  stage?: number
  status?: string
  analysisMode: string
  taskType?: AnalysisQueueItem['taskType']
}) {
  // 分析模式决定文件完成所需的 stage：simple->2（CPU 内容提取完成）、quick_name->3、full->4
  const completionStage = analysisMode === 'quick_name' ? 3 : analysisMode === 'full' ? 4 : 2
  const s = stage ?? 0

  // 失败：在状态列展示分析失败
  if (status === 'failed') {
    return (
      <span className="text-xs px-2 py-0.5 rounded bg-destructive/10 text-destructive font-medium">
        {t('分析失败')}
      </span>
    )
  }
  // 处理中：正在 CPU/GPU 线程分析中的文件，强制为处理中
  if (status === 'analyzing') {
    return (
      <span className="text-xs px-2 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 font-medium">
        {t('处理中')}
      </span>
    )
  }
  // 已完成：队列标记完成，或 stage 已达分析模式终态
  if (status === 'completed' || s >= completionStage) {
    return (
      <span className="text-xs px-2 py-0.5 rounded bg-green-500/10 text-green-600 dark:text-green-400 font-medium">
        {t('已完成')}
      </span>
    )
  }
  // 待处理：排队中 / 已暂停但未完成
  return (
    <span className="text-xs px-2 py-0.5 rounded bg-muted text-muted-foreground">
      {t('待处理')}
    </span>
  )
}

function ColumnResizeHandle({
  onResizeStart,
  onResize
}: {
  onResizeStart: () => void
  onResize: (deltaX: number) => void
}) {
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    onResizeStart()

    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX
      onResize(deltaX)
    }

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
  }

  return (
    <div
      className="absolute right-0 top-0 bottom-0 w-3 -mr-1.5 cursor-col-resize z-20 flex items-center justify-center group/handle"
      onMouseDown={handleMouseDown}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      title={t('拖动调整列宽')}
    >
      {/* 默认显眼的立柱分隔线 (亮色与暗色模式下均清晰可见) */}
      <div className="w-[1.5px] h-3.5 bg-border/80 dark:bg-border/60 group-hover/handle:bg-primary group-hover/handle:w-[2px] transition-all" />
    </div>
  )
}

export function getStageLabel(
  status: AnalysisQueueItem['status'],
  stage?: number,
  _taskType?: AnalysisQueueItem['taskType']
): string {
  if (status === 'analyzing') {
    const s = stage ?? 0
    switch (s) {
      case 1:
        return `Stage 1 ${t('特征识别中')}`
      case 2:
        return `Stage 2 ${t('内容提取中')}`
      case 3:
        return `Stage 3 ${t('质量评分中')}`
      case 4:
        return `Stage 4 ${t('维度分析中')}`
      default:
        return `Stage 1 ${t('特征识别中')}`
    }
  }

  // 非正在分析状态：载入队列/恢复时已确定当前 stage，stage 为空显示 '-'
  if (stage === undefined || stage === null) return '-'

  switch (stage) {
    case 1:
      return `Stage 1 ${t('特征识别')}`
    case 2:
      return `Stage 2 ${t('内容提取')}`
    case 3:
      return `Stage 3 ${t('质量评分')}`
    case 4:
      return `Stage 4 ${t('维度分析')}`
    default:
      return t('未分析')
  }
}

function StatusBadge({ item }: { item: AnalysisQueueItem }) {
  const status = item.status
  const stage = item.analysisStage ?? (item.analysisStats as any)?.analysis_stage ?? item.stage
  const isAnalyzing = status === 'analyzing'

  // 切片级进度明细（长视频 stage2 以切片为单位计数，耗时是其它 stage 的数倍，需可见进度）
  const stats = (item.analysisStats as any) ?? undefined
  const progressPct = typeof item.progress === 'number' ? item.progress : 0
  const videoDone =
    typeof stats?.video_completed_slices === 'number' ? stats.video_completed_slices : undefined
  const videoTotal =
    typeof stats?.video_total_slices === 'number' ? stats.video_total_slices : undefined

  // Tooltip 明细：视频切片进度 > 通用阶段进度 > 不显示
  let tooltip = ''
  if (
    isAnalyzing &&
    stage === 2 &&
    typeof videoDone === 'number' &&
    typeof videoTotal === 'number' &&
    videoTotal > 0
  ) {
    tooltip = t('视频分析：已完成 {done}/{total} 个片段', { done: videoDone, total: videoTotal })
  } else if (isAnalyzing && progressPct > 0 && progressPct < 100) {
    tooltip = t('当前进度约 {pct}%', { pct: Math.round(progressPct) })
  }

  const label = getStageLabel(status, stage, item.taskType)

  let colorStyle = 'bg-muted text-muted-foreground'
  if (status === 'failed') {
    colorStyle = 'bg-destructive/10 text-destructive font-medium'
  } else if (isAnalyzing) {
    switch (stage) {
      case 2:
        // CPU 内容提取阶段：青/天蓝色
        colorStyle =
          'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border border-cyan-500/30 animate-pulse font-semibold'
        break
      case 3:
        // GPU AI 质量评分阶段：紫罗兰色
        colorStyle =
          'bg-purple-500/10 text-purple-600 dark:text-purple-400 border border-purple-500/30 animate-pulse font-semibold'
        break
      case 4:
        // GPU AI 维度分析阶段：主调靛蓝色
        colorStyle =
          'bg-primary/10 text-primary border border-primary/30 animate-pulse font-semibold'
        break
      case 1:
      default:
        colorStyle =
          'bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/30 animate-pulse font-semibold'
        break
    }
  } else if (status === 'completed') {
    // 完成态只用文字色、不加背景徽章：避免在「当前阶段」cell 左侧呈现绿色背景块/竖条
    colorStyle = 'text-green-600 dark:text-green-400 font-medium'
  } else if (status === 'pending' && stage > 0) {
    colorStyle = 'text-blue-600 dark:text-blue-400 font-medium'
  }

  return (
    <span
      className={cn(
        'text-xs rounded transition-colors',
        // analyzing 时进度条独占整个 cell：外层去掉 badge 的 px/py、底色与边框，仅保留文本色作为
        // 进度条填充色（bg-current），避免双层框挤压宽度
        isAnalyzing ? 'block w-full' : cn('px-2 py-0.5 font-medium', colorStyle)
      )}
      title={tooltip || undefined}
    >
      {/* analyzing 时整个 cell 宽都作为进度条：块级 w-full 撑满（cell 的 px-1 提供内边距），
          百分比在前 + 阶段名整体作为进度条内部叠加文案，不换行、超长省略。 */}
      {isAnalyzing ? (
        // 进度条容器复用 colorStyle：各 stage 阶段色（stage2 青/stage3 紫/stage4 靛）、边框与
        // pulse 动画自动对应；填充层 bg-current 继承阶段色，文字层 text-current 同步阶段色。
        <span
          className={cn(
            'relative block w-full h-[18px] rounded-full border bg-background/60 overflow-hidden box-border',
            colorStyle
          )}
        >
          {/* 进度填充层（底层） */}
          <span
            className="absolute inset-y-0 left-0 bg-current/25 rounded-full transition-all"
            style={{ width: `${Math.max(0, Math.min(100, progressPct))}%` }}
          />
          {/* 文案层（顶层，绝对铺满 + 不换行 + 超长省略） */}
          <span className="absolute inset-0 flex items-center px-1.5 text-[10px] leading-none font-mono font-semibold tabular-nums text-current truncate">
            <span className="truncate">
              {Math.round(progressPct)}% {label}
            </span>
          </span>
        </span>
      ) : (
        <span className="block truncate">{label}</span>
      )}
    </span>
  )
}

interface RowData {
  items: AnalysisQueueItem[]
  colTemplate: string
  analysisMode: string
  totalWidth: number
  onDeleteItem: (id: number) => void
  onRetryItem: (item: AnalysisQueueItem) => void
}

const QueueRowRenderer = React.memo(
  ({ index, style, data }: { index: number; style: React.CSSProperties; data: RowData }) => {
    const item = data.items[index]
    if (!item) return null

    const failedReason = item.isUnit
      ? t('已经有序，跳过分析，如需强制分析：请创建独立的工作目录')
      : item.status === 'failed'
        ? item.error || t('未知失败原因')
        : undefined

    return (
      // 行容器不再叠加横向 padding / minWidth：列宽总和已按容器宽度分配，
      // 额外 padding 会在 border-box 下挤占 grid 内容区，导致恒定横向溢出并出现滚动条
      <div
        className="w-full items-center border-b border-border/40 hover:bg-accent/40 transition-colors text-xs select-none"
        style={{
          ...style,
          display: 'grid',
          gridTemplateColumns: data.colTemplate,
          height: ROW_HEIGHT
        }}
      >
        <div className="text-center font-mono text-muted-foreground/70 px-2 truncate">
          {index + 1}
        </div>
        <div className="truncate text-foreground font-medium pr-2 select-text" title={item.path}>
          {item.name}
        </div>
        <div className="px-1 truncate">
          <StatusBadge item={item} />
        </div>
        <div className="px-1 truncate text-center">
          <HistoryBadge
            stage={item.analysisStage ?? (item.analysisStats as any)?.analysis_stage ?? item.stage}
            status={item.status}
            analysisMode={data.analysisMode}
            taskType={item.taskType}
          />
        </div>
        <div
          className={cn(
            'truncate font-medium px-1',
            item.isUnit ? 'text-amber-600 dark:text-amber-400' : 'text-destructive/80'
          )}
          title={failedReason || ''}
        >
          {failedReason || <span className="text-muted-foreground/30">—</span>}
        </div>
        <div className="flex justify-center text-xs px-1 truncate">
          {item.fromCache ? (
            <span className="text-green-500 font-bold text-sm" title={t('来自云端缓存')}>
              ✓
            </span>
          ) : item.status === 'completed' &&
            (Number.isFinite(item.analysisStats?.performance?.fresh?.durationMs) ||
              Number.isFinite(item.analysisStats?.durationMs)) ? (
            <span className="text-muted-foreground font-medium">
              {formatDuration(
                Number.isFinite(item.analysisStats?.performance?.fresh?.durationMs)
                  ? item.analysisStats!.performance!.fresh!.durationMs
                  : item.analysisStats?.durationMs
              )}
            </span>
          ) : (
            <span className="text-muted-foreground/20">—</span>
          )}
        </div>
        <div className="text-xs px-1 truncate">
          {item.isUnit ? (
            <span
              title={t(
                '该目录为最小不可分割单元概率为{confidence}%，不对其内容进行单个分析。你可以将它创建为工作目录，才可继续分析。',
                {
                  confidence: Math.round((item.unitConfidence || 0) * 100)
                }
              )}
              className="inline-flex items-center gap-1"
            >
              <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 font-medium">
                {getUnitTypeLabel(item.unitType)}
              </span>
            </span>
          ) : (
            <span className="text-muted-foreground/50">—</span>
          )}
        </div>
        <div className="flex gap-2 justify-end px-2 shrink-0">
          {item.status === 'failed' && (
            <button
              className="text-xs text-primary hover:underline font-medium cursor-pointer"
              onClick={() => data.onRetryItem(item)}
            >
              {t('重试')}
            </button>
          )}
          <button
            className="text-xs text-muted-foreground hover:text-destructive hover:underline transition-colors cursor-pointer"
            onClick={() => data.onDeleteItem(item.id)}
          >
            {t('删除')}
          </button>
        </div>
      </div>
    )
  },
  (prevProps, nextProps) => {
    if (prevProps.index !== nextProps.index) return false
    if (
      prevProps.style?.top !== nextProps.style?.top ||
      prevProps.style?.height !== nextProps.style?.height ||
      prevProps.style?.width !== nextProps.style?.width
    ) {
      return false
    }

    const prevData = prevProps.data
    const nextData = nextProps.data
    if (prevData === nextData) return true
    if (!prevData || !nextData) return false

    if (prevData.colTemplate !== nextData.colTemplate) return false
    if (prevData.analysisMode !== nextData.analysisMode) return false
    if (prevData.totalWidth !== nextData.totalWidth) return false

    const prevItem = prevData.items?.[prevProps.index]
    const nextItem = nextData.items?.[nextProps.index]
    if (prevItem === nextItem) return true
    if (!prevItem || !nextItem) return false

    return (
      prevItem.id === nextItem.id &&
      prevItem.status === nextItem.status &&
      prevItem.progress === nextItem.progress &&
      prevItem.error === nextItem.error &&
      prevItem.updatedAt === nextItem.updatedAt &&
      prevItem.isUnit === nextItem.isUnit &&
      prevItem.fromCache === nextItem.fromCache &&
      prevItem.stage === nextItem.stage &&
      prevItem.analysisStage === nextItem.analysisStage &&
      (prevItem.analysisStats as any)?.analysis_stage ===
        (nextItem.analysisStats as any)?.analysis_stage &&
      (prevItem.analysisStats as any)?.video_completed_slices ===
        (nextItem.analysisStats as any)?.video_completed_slices &&
      (prevItem.analysisStats as any)?.video_total_slices ===
        (nextItem.analysisStats as any)?.video_total_slices &&
      prevItem.analysisStats?.performance?.fresh?.durationMs ===
        nextItem.analysisStats?.performance?.fresh?.durationMs &&
      prevItem.analysisStats?.durationMs === nextItem.analysisStats?.durationMs &&
      prevItem.name === nextItem.name &&
      prevItem.path === nextItem.path
    )
  }
)

function VirtualList({
  items,
  colTemplate,
  totalWidth,
  onScrollX,
  analysisMode,
  onDeleteItem,
  onRetryItem
}: {
  items: AnalysisQueueItem[]
  colTemplate: string
  totalWidth: number
  onScrollX?: (scrollLeft: number) => void
  analysisMode: string
  onDeleteItem: (id: number) => void
  onRetryItem: (item: AnalysisQueueItem) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })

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

    // 适配弹窗打开动画或布局重绘的尺寸延迟就绪
    const rafId = requestAnimationFrame(updateSize)
    const timerId = setTimeout(updateSize, 80)

    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      if (entry) {
        const w = Math.round(entry.contentRect.width) || el.clientWidth
        const h = Math.round(entry.contentRect.height) || el.clientHeight
        if (w > 0 && h > 0) {
          setContainerSize(prev =>
            prev.width === w && prev.height === h ? prev : { width: w, height: h }
          )
        }
      }
    })
    observer.observe(el)

    return () => {
      cancelAnimationFrame(rafId)
      clearTimeout(timerId)
      observer.disconnect()
    }
  }, [])

  const rowData = React.useMemo<RowData>(
    () => ({
      items,
      colTemplate,
      analysisMode,
      totalWidth,
      onDeleteItem,
      onRetryItem
    }),
    [items, colTemplate, analysisMode, totalWidth, onDeleteItem, onRetryItem]
  )

  const { width, height } = containerSize

  return (
    <div ref={containerRef} className="w-full h-full overflow-hidden relative">
      {items.length === 0 ? (
        <div className="w-full h-full flex flex-col items-center justify-center text-muted-foreground/60 select-none py-12">
          <span className="text-xs">{t('分析队列暂无文件')}</span>
        </div>
      ) : width > 0 && height > 0 ? (
        isReactWindowV2 ? (
          <ListComponent
            height={height}
            rowCount={items.length}
            rowHeight={ROW_HEIGHT}
            width={width}
            className="scrollbar-thin"
            style={{ overflowX: 'hidden', overflowY: 'auto' }}
            rowProps={{ data: rowData }}
            rowComponent={QueueRowRenderer}
            onScroll={({ scrollLeft }: { scrollLeft: number }) => onScrollX?.(scrollLeft)}
          />
        ) : (
          <ListComponent
            height={height}
            itemCount={items.length}
            itemSize={ROW_HEIGHT}
            width={width}
            className="scrollbar-thin"
            style={{ overflowX: 'hidden', overflowY: 'auto' }}
            itemData={rowData}
            onScroll={({ scrollLeft }: { scrollLeft: number }) => onScrollX?.(scrollLeft)}
          >
            {QueueRowRenderer}
          </ListComponent>
        )
      ) : null}
    </div>
  )
}

interface AnalysisQueueContentProps {
  mode?: 'split' | 'window' | 'modal'
  onClose?: () => void
  onHeaderMouseDown?: (e: React.MouseEvent) => void
}

const COL_KEYS: (keyof ColumnWidths)[] = [
  'index',
  'name',
  'status',
  'history',
  'reason',
  'stats',
  'unit',
  'actions'
]
const MIN_WIDTHS: Record<keyof ColumnWidths, number> = {
  index: 30,
  name: 80,
  status: 60,
  history: 50,
  reason: 80,
  stats: 60,
  unit: 60,
  actions: 60
}

export function AnalysisQueueContent({
  mode = 'split',
  onClose,
  onHeaderMouseDown
}: AnalysisQueueContentProps) {
  // R-20：整店订阅改稳定细粒度 selector（snapshot 为本组件必需数据源，
  // 但无关字段如对账/确认弹窗状态更新不再触发队列内容重渲染）
  const snapshot = useAnalysisQueueStore(s => s.snapshot)
  const start = useAnalysisQueueStore(s => s.start)
  const pause = useAnalysisQueueStore(s => s.pause)
  const retryFailed = useAnalysisQueueStore(s => s.retryFailed)
  const clearPending = useAnalysisQueueStore(s => s.clearPending)
  const clearAll = useAnalysisQueueStore(s => s.clearAll)
  const viewMode = useAnalysisQueueStore(s => s.viewMode)
  const setViewMode = useAnalysisQueueStore(s => s.setViewMode)
  const setIsSplitOpen = useAnalysisQueueStore(s => s.setIsSplitOpen)
  const setShowModal = useAnalysisQueueStore(s => s.setShowModal)
  const isSplitMinimized = useAnalysisQueueStore(s => s.isSplitMinimized)
  const setIsSplitMinimized = useAnalysisQueueStore(s => s.setIsSplitMinimized)

  const { items, running } = snapshot
  const currentWs = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const isCurrentWsRunning =
    running &&
    currentWs?.id !== undefined &&
    snapshot.activeRunningWorkspaceId !== undefined &&
    String(snapshot.activeRunningWorkspaceId) === String(currentWs.id)

  const unitCount = React.useMemo(() => items.filter(i => i.isUnit).length, [items])

  const processedCount = React.useMemo(
    () => items.filter(i => i.status === 'completed').length,
    [items]
  )

  // 响应式读取分析模式：用于按分析模式判断文件完成 stage
  const analysisMode = useSettingsStore(s => {
    const isAdvancedAi = (s.config?.aiServiceMode ?? 'local') !== 'disabled'
    if (!isAdvancedAi) return 'simple'
    return (s.getConfigValue<string>('ANALYSIS_MODE') as string) ?? 'full'
  })
  const configuredAnalysisMode = useConfigValue<string>('ANALYSIS_MODE') ?? 'quick_name'

  // 算力提示横幅的「知道了」记忆：关闭后不再打扰（存量数据清空后才会重新出现）
  const [isCpuHintDismissed, setIsCpuHintDismissed] = useState(() => {
    try {
      return localStorage.getItem('analysis_queue_cpu_hint_dismissed') === '1'
    } catch {
      return false
    }
  })

  const handleDismissCpuHint = () => {
    setIsCpuHintDismissed(true)
    try {
      localStorage.setItem('analysis_queue_cpu_hint_dismissed', '1')
    } catch {}
  }

  // 右上角 X 只是「本次先收起来」，不写 localStorage：
  // 与「知道了」形成区分——前者是暂时闭眼，后者才是以后都别再提示。
  const [isCpuHintHidden, setIsCpuHintHidden] = useState(false)

  const [colWidths, setColWidths] = useState<ColumnWidths>(() => {
    const saved = localStorage.getItem('queue_col_widths')
    if (saved) {
      try {
        const merged = { ...DEFAULT_COL_WIDTHS, ...JSON.parse(saved) }
        // 一次性迁移：本版本把百分比并入进度条内部文案，status 列不再需要为「百分比+条」
        // 并排预留宽度，故回退到内嵌布局下的默认值 160（覆盖上一版 v2 抬升到 200 的旧存档）；
        // 用户之后手动拖拽仍会写回并生效。版本标记防每次启动都强制覆盖。
        const COL_WIDTHS_MIGRATION = 'queue_col_widths_v3'
        if (!localStorage.getItem(COL_WIDTHS_MIGRATION)) {
          merged.status = DEFAULT_COL_WIDTHS.status
          localStorage.setItem(COL_WIDTHS_MIGRATION, '1')
        }
        return merged
      } catch (e) {}
    }
    return DEFAULT_COL_WIDTHS
  })

  const totalColWidth = React.useMemo(() => {
    return (Object.values(colWidths) as number[]).reduce((a, b) => a + b, 0)
  }, [colWidths])

  const handleDeleteItem = React.useCallback((id: number) => {
    useAnalysisQueueStore.getState().deleteItem(id)
  }, [])

  const handleRetryItem = React.useCallback(async (item: AnalysisQueueItem) => {
    const res = await useAnalysisQueueStore
      .getState()
      .addItems([{ path: item.path, name: item.name, size: item.size, type: item.type }], true)
    if (res?.blockedCount > 0 && res?.addedCount === 0 && res?.updatedCount === 0) {
      notifyEnqueueResult(res)
    }
  }, [])

  const dragStartWidthsRef = useRef<{
    keyA: keyof ColumnWidths
    keyB: keyof ColumnWidths
    startA: number
    startB: number
  } | null>(null)

  const headerScrollRef = useRef<HTMLDivElement>(null)
  const tableContainerRef = useRef<HTMLDivElement>(null)

  // 容器大小改变时保持列宽和为 100% 容器宽度
  useEffect(() => {
    const el = tableContainerRef.current
    if (!el) return

    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      if (!entry) return
      const containerWidth = entry.contentRect.width
      if (containerWidth <= 0) return

      setColWidths(prev => {
        const currentSum = Object.values(prev).reduce((a, b) => a + b, 0)
        if (Math.abs(currentSum - containerWidth) < 2) return prev

        const ratio = containerWidth / currentSum
        const updated: ColumnWidths = {
          index: Math.max(MIN_WIDTHS.index, Math.round(prev.index * ratio)),
          name: Math.max(MIN_WIDTHS.name, Math.round(prev.name * ratio)),
          status: Math.max(MIN_WIDTHS.status, Math.round(prev.status * ratio)),
          history: Math.max(MIN_WIDTHS.history, Math.round(prev.history * ratio)),
          reason: Math.max(MIN_WIDTHS.reason, Math.round(prev.reason * ratio)),
          stats: Math.max(MIN_WIDTHS.stats, Math.round(prev.stats * ratio)),
          unit: Math.max(MIN_WIDTHS.unit, Math.round(prev.unit * ratio)),
          actions: Math.max(MIN_WIDTHS.actions, Math.round(prev.actions * ratio))
        }
        // 取整残差并入较宽的一列，避免 1~2px 溢出触发横向滚动条
        const residual = containerWidth - Object.values(updated).reduce((a, b) => a + b, 0)
        if (residual !== 0) {
          const target = updated.name >= updated.reason ? 'name' : 'reason'
          updated[target] = Math.max(MIN_WIDTHS[target], updated[target] + residual)
        }
        return updated
      })
    })

    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const handleResizeStart = (keyA: keyof ColumnWidths) => {
    const idxA = COL_KEYS.indexOf(keyA)
    const keyB = COL_KEYS[idxA + 1]
    if (keyB) {
      dragStartWidthsRef.current = {
        keyA,
        keyB,
        startA: colWidths[keyA],
        startB: colWidths[keyB]
      }
    }
  }

  const handleResize = (keyA: keyof ColumnWidths, deltaX: number) => {
    if (!dragStartWidthsRef.current || dragStartWidthsRef.current.keyA !== keyA) return
    const { keyB, startA, startB } = dragStartWidthsRef.current
    const minA = MIN_WIDTHS[keyA]
    const minB = MIN_WIDTHS[keyB]
    const combined = startA + startB

    let newA = startA + deltaX
    newA = Math.max(minA, Math.min(combined - minB, newA))
    const newB = combined - newA

    setColWidths(prev => {
      const updated = {
        ...prev,
        [keyA]: newA,
        [keyB]: newB
      }
      localStorage.setItem('queue_col_widths', JSON.stringify(updated))
      return updated
    })
  }

  // 末列使用 minmax(0, 1fr)：允许在垂直滚动条占宽或列宽取整残差时收缩，
  // 避免 1fr 默认的 min-content 下限把行撑出容器，产生恒定横向滚动条
  const colTemplate = `${colWidths.index}px ${colWidths.name}px ${colWidths.status}px ${colWidths.history}px ${colWidths.reason}px ${colWidths.stats}px ${colWidths.unit}px minmax(0, 1fr)`

  const handleModeSwitch = () => {
    const nextMode = viewMode === 'split' ? 'window' : 'split'
    setViewMode(nextMode)
  }

  const handleClose = () => {
    if (onClose) {
      onClose()
      return
    }
    if (mode === 'window') {
      window.electronAPI?.queueWindowControl?.('close')
    } else if (mode === 'split') {
      setIsSplitOpen(false)
    } else {
      setShowModal(false)
    }
  }

  const analysisModeHint =
    configuredAnalysisMode === 'simple' || configuredAnalysisMode === 'document'
      ? t('结果简陋？切为【增强分析】或【全面分析】')
      : configuredAnalysisMode === 'quick_name'
        ? t('需要评分描述？切为【全面分析】')
        : t('分析太慢？切换引擎设置')

  const itemsSummaryText = t('{count1} 项 · {count2} 单元', {
    count1: items.length,
    count2: unitCount
  })

  return (
    <div className="flex flex-col h-full w-full bg-background text-foreground overflow-hidden">
      {/* 顶部控制头：严格单行不换行，窄宽下文案省略号截断 */}
      <div
        className="flex flex-nowrap items-center justify-between gap-2 px-4 py-2 border-b border-border select-none shrink-0 bg-card/60 cursor-default min-w-0 overflow-hidden"
        style={mode === 'window' ? ({ WebkitAppRegion: 'drag' } as React.CSSProperties) : undefined}
        onMouseDown={onHeaderMouseDown}
      >
        {/* 左侧标题与统计信息 (允许拖拽)，min-w-0 允许在空间不足时单行省略号收缩 */}
        <div className="flex flex-nowrap items-center gap-2 min-w-0 shrink overflow-hidden">
          <h2 className="text-sm font-semibold flex flex-nowrap items-center gap-2 min-w-0 overflow-hidden">
            <span className="i18n-truncate" title={t('文件分析队列')}>
              {t('文件分析队列')}
            </span>
            {!isCurrentWsRunning && (
              <span className="text-xs font-normal text-muted-foreground bg-muted px-2 py-0.5 rounded-full i18n-expand-fit">
                {snapshot.activeRunningWorkspaceId ? t('【排队中】') : t('【已暂停】')}
              </span>
            )}
            {/* 统一进度上下文：蓝色=普通文件分析 */}
            {isCurrentWsRunning && (
              <span className="text-xs font-normal px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 i18n-expand-fit">
                {t('【正在文件分析】')} {processedCount} / {items.length}
              </span>
            )}
          </h2>
          <span
            className="text-xs text-muted-foreground i18n-truncate shrink hidden sm:block"
            title={itemsSummaryText}
          >
            {itemsSummaryText}
          </span>
        </div>

        {/* 右侧操作栏：严格单行不换行，长提示文案优先省略号收缩 */}
        <div
          className="flex flex-nowrap items-center gap-1.5 min-w-0 shrink justify-end overflow-hidden"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {/* 操作按钮反向顺序 */}
          {isCurrentWsRunning ? (
            <Button
              variant="destructive"
              size="sm"
              className="h-7 text-xs px-2 font-semibold shrink-0 whitespace-nowrap"
              onClick={() => pause()}
            >
              <Pause className="w-3.5 h-3.5 mr-1 shrink-0" />
              {t('暂停文件分析')}
            </Button>
          ) : (
            <Button
              variant="default"
              size="sm"
              className="h-7 text-xs px-2 font-semibold shrink-0 whitespace-nowrap"
              onClick={() => start()}
            >
              <Play className="w-3.5 h-3.5 mr-1 shrink-0" />
              {t('开始')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs px-2 shrink-0 whitespace-nowrap"
            onClick={retryFailed}
          >
            <RotateCcw className="w-3 h-3 mr-1 shrink-0" />
            {t('重试失败')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs px-2 shrink-0 whitespace-nowrap"
            onClick={clearAll}
          >
            {t('清空队列')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs px-2 shrink-0 whitespace-nowrap"
            onClick={clearPending}
          >
            <Trash2 className="w-3 h-3 mr-1 shrink-0" />
            {t('清空待处理')}
          </Button>

          {/* 分析模式切换提示：窄宽下省略号截断不换行 */}
          <span
            className="text-xs text-primary/80 hover:text-primary cursor-pointer transition-colors hidden md:block ml-1 i18n-truncate"
            title={analysisModeHint}
            onClick={() =>
              useSettingsStore.getState().openSettings(SettingsCategory.WORKSPACE_CONFIG, {
                workspaceId: currentWs?.id,
                targetTab: 'basic_ai_engine'
              })
            }
          >
            {analysisModeHint}
          </span>

          {/* 模式切换按钮 (窗口模式 <-> 分栏模式) */}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs gap-1.5 px-2 text-muted-foreground hover:text-foreground shrink-0 whitespace-nowrap"
            onClick={handleModeSwitch}
            title={viewMode === 'split' ? t('切为独立窗口') : t('切为底部分栏')}
          >
            {viewMode === 'split' ? (
              <>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">{t('独立窗口')}</span>
              </>
            ) : (
              <>
                <PanelBottom className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">{t('底部分栏')}</span>
              </>
            )}
          </Button>

          {/* 窗口独立模式控制按钮 */}
          {mode === 'window' && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                className="p-1 hover:bg-muted rounded text-muted-foreground hover:text-foreground"
                onClick={() => window.electronAPI?.queueWindowControl?.('minimize')}
                title={t('最小化')}
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                className="p-1 hover:bg-muted rounded text-muted-foreground hover:text-foreground"
                onClick={() => window.electronAPI?.queueWindowControl?.('maximize')}
                title={t('最大化')}
              >
                <Square className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* 底部分栏模式的最小化/正常状态切换按钮 */}
          {mode === 'split' && (
            <button
              className="p-1 hover:bg-muted rounded text-muted-foreground hover:text-foreground shrink-0"
              onClick={() => setIsSplitMinimized(!isSplitMinimized)}
              title={isSplitMinimized ? t('展开') : t('最小化')}
            >
              {isSplitMinimized ? (
                <Square className="w-3.5 h-3.5" />
              ) : (
                <Minus className="w-3.5 h-3.5" />
              )}
            </button>
          )}

          {/* 关闭/收起按钮 */}
          <button
            className="p-1 hover:bg-destructive/10 hover:text-destructive rounded text-muted-foreground transition-colors shrink-0"
            onClick={handleClose}
            title={t('关闭')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* 动态列宽表头与虚拟文件列表区 - 最小化状态下隐藏 */}
      {!isSplitMinimized && (
        <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
          {/* 算力冲突提示：队列运行期间持续占用 CPU，其它操作会明显变慢，
              这条提示只做解释与指路（暂停按钮就在上方），不拦截任何操作 */}
          {running && !isCpuHintDismissed && !isCpuHintHidden && (
            <HintBanner
              icon={<Cpu className="w-3.5 h-3.5" />}
              title={t(
                '文件分析运行期间会持续占用 CPU，若搜索、语音合成、文件整理、文件清理出现卡顿，可暂停分析队列把算力让给当前操作'
              )}
              className="shrink-0 border-b border-amber-500/20"
              actions={
                <HintBannerLink onClick={handleDismissCpuHint}>{t('知道了')}</HintBannerLink>
              }
              onClose={() => setIsCpuHintHidden(true)}
            >
              {t(
                '文件分析运行期间会持续占用 CPU，若搜索、语音合成、文件整理、文件清理出现卡顿，可暂停分析队列把算力让给当前操作'
              )}
            </HintBanner>
          )}
          {/* 批前预热准备状态条（Spec §2.1 / §3.1：静默超时 >300ms 时切入，零工程术语） */}
          {snapshot?.lifecyclePhase === 'warming_up' && (
            <div
              data-testid="queue-warmup-banner"
              className="shrink-0 px-3 py-1.5 border-b border-blue-500/20 bg-blue-500/5 flex items-center gap-2 text-xs text-blue-600 dark:text-sky-400 font-medium"
            >
              <span className="inline-block w-2 h-2 rounded-full bg-current animate-pulse shrink-0" />
              <span>
                {snapshot.warmupHintCode === 'loading_models'
                  ? t('正在加载识别模型，首次准备稍慢…')
                  : t('正在准备分析引擎，完成后自动开始')}
              </span>
            </div>
          )}
          {/* 后台视频补全顶部固定状态条（Spec §3.2：不写 analysis_queue 伪行，复刻 StatusBadge 青色胶囊进度条） */}
          {snapshot?.videoBackfill &&
            (snapshot.videoBackfill.running || snapshot.videoBackfill.pendingVideoCount > 0) && (
              <div
                data-testid="queue-video-backfill-bar"
                className="shrink-0 px-3 py-1.5 border-b border-cyan-500/20 bg-cyan-500/5 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-foreground truncate">
                    {snapshot.videoBackfill.running && snapshot.videoBackfill.current
                      ? `${snapshot.videoBackfill.current.workspaceName ? `【${snapshot.videoBackfill.current.workspaceName}】` : ''}${snapshot.videoBackfill.current.fileName}`
                      : snapshot.videoBackfill.pauseReason === 'main_queue' || snapshot.running
                        ? t('正在分析新文件，后台补全自动让路中')
                        : snapshot.videoBackfill.pauseReason === 'visual_breaker'
                          ? t('画面识别组件暂未就绪，后台补全已暂停')
                          : snapshot.videoBackfill.userPaused
                            ? t('已手动暂停后台补全')
                            : t('后台视频补全等待中')}
                  </div>
                  <div className="text-[11px] text-muted-foreground truncate">
                    {t('待补 {videos} 个长视频（剩余 {slices} 段）', {
                      videos: snapshot.videoBackfill.pendingVideoCount,
                      slices: snapshot.videoBackfill.pendingSliceCount
                    })}
                  </div>
                </div>
                {snapshot.videoBackfill.running && snapshot.videoBackfill.current && (
                  <span
                    className="relative block w-44 h-[18px] rounded-full border bg-background/60 overflow-hidden box-border bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/30 animate-pulse font-semibold shrink-0"
                    title={t('视频分析：已完成 {done}/{total} 个片段', {
                      done: snapshot.videoBackfill.current.completedSlices,
                      total: snapshot.videoBackfill.current.targetSlices
                    })}
                  >
                    <span
                      className="absolute inset-y-0 left-0 bg-current/25 rounded-full transition-all"
                      style={{
                        width: `${Math.max(0, Math.min(100, snapshot.videoBackfill.current.progressPct))}%`
                      }}
                    />
                    <span className="absolute inset-0 flex items-center px-1.5 text-[10px] leading-none font-mono font-semibold tabular-nums text-current truncate">
                      <span className="truncate">
                        {Math.round(snapshot.videoBackfill.current.progressPct)}% {t('视频补全')} (
                        {snapshot.videoBackfill.current.completedSlices}/
                        {snapshot.videoBackfill.current.targetSlices})
                      </span>
                    </span>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() =>
                    void useSettingsStore.getState().openWorkspaceSettings({
                      workspaceId: snapshot.videoBackfill?.current?.workspaceId,
                      targetTab: 'pending_backfill'
                    })
                  }
                  className="shrink-0 text-xs font-semibold text-cyan-600 dark:text-cyan-400 hover:underline cursor-pointer"
                >
                  {t('管理待补文件')} →
                </button>
              </div>
            )}
          <div
            ref={tableContainerRef}
            className="w-full h-full bg-card/40 flex flex-col overflow-hidden"
          >
            {/* 列头表头 (支持相邻列宽度拖拽) */}
            <div
              ref={headerScrollRef}
              className="w-full text-xs font-semibold text-muted-foreground border-b border-border/40 shrink-0 bg-muted/20 select-none overflow-hidden"
            >
              <div
                className="w-full"
                style={{
                  display: 'grid',
                  gridTemplateColumns: colTemplate
                }}
              >
                <div className="relative px-2 py-2 text-center group flex items-center justify-center min-w-0">
                  <span className="i18n-truncate">#</span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('index')}
                    onResize={delta => handleResize('index', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 group flex items-center min-w-0">
                  <span className="i18n-truncate" title={t('文件名')}>
                    {t('文件名')}
                  </span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('name')}
                    onResize={delta => handleResize('name', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 group flex items-center min-w-0">
                  <span className="i18n-truncate" title={t('当前阶段')}>
                    {t('当前阶段')}
                  </span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('status')}
                    onResize={delta => handleResize('status', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 group flex items-center justify-center min-w-0">
                  <span className="i18n-truncate" title={t('状态')}>
                    {t('状态')}
                  </span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('history')}
                    onResize={delta => handleResize('history', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 group flex items-center min-w-0">
                  <span className="i18n-truncate" title={t('失败/跳过原因')}>
                    {t('失败/跳过原因')}
                  </span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('reason')}
                    onResize={delta => handleResize('reason', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 text-center group flex items-center justify-center min-w-0">
                  <span className="i18n-truncate" title={t('缓存/耗时')}>
                    {t('缓存/耗时')}
                  </span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('stats')}
                    onResize={delta => handleResize('stats', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 group flex items-center min-w-0">
                  <span className="i18n-truncate" title={t('最小单元')}>
                    {t('最小单元')}
                  </span>
                  <ColumnResizeHandle
                    onResizeStart={() => handleResizeStart('unit')}
                    onResize={delta => handleResize('unit', delta)}
                  />
                </div>
                <div className="relative px-2 py-2 text-right group flex items-center justify-end pr-3 min-w-0">
                  <span className="i18n-truncate" title={t('操作')}>
                    {t('操作')}
                  </span>
                </div>
              </div>
            </div>

            {/* 虚拟文件列表区 */}
            <div className="flex-1 min-h-0 overflow-hidden">
              <VirtualList
                items={items}
                colTemplate={colTemplate}
                totalWidth={totalColWidth}
                analysisMode={analysisMode}
                onDeleteItem={handleDeleteItem}
                onRetryItem={handleRetryItem}
                onScrollX={scrollLeft => {
                  if (headerScrollRef.current) {
                    headerScrollRef.current.scrollLeft = scrollLeft
                  }
                }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
