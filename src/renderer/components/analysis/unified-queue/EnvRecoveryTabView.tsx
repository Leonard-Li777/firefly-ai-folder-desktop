import React, { useEffect, useMemo, useRef, useState } from 'react'
import { t } from '@app/languages'
import { cn } from '../../../lib/utils'
import { Play, RotateCcw, Trash2 } from 'lucide-react'
import * as ReactWindowModule from 'react-window'
import {
  GRID_ENV,
  LOCATE_FLASH_DURATION_MS,
  ROW_HEIGHT_DOUBLE,
  formatElapsedMs,
  getEnvClearLabel,
  isSameQueueFilePath,
  resolveDualDisplayName,
  scrollVirtualListToRow,
  type EnvRecoveryFilter,
  type QueueRowSelectHandler
} from './queue-display-helpers'
import type { QueueLocateTarget } from '../../../stores/analysis-queue-store'

const ReactWindow: any = (ReactWindowModule as any).default || ReactWindowModule
const isReactWindowV2 = Boolean(ReactWindow.List || ReactWindowModule.List)
const ListComponent: any = isReactWindowV2
  ? ReactWindow.List || ReactWindowModule.List
  : ReactWindow.FixedSizeList || ReactWindowModule.FixedSizeList || ReactWindow

export interface EnvRecoveryItem {
  workspaceFileId: number
  fileFingerprint?: string | null
  fileName?: string
  name?: string
  smartName?: string | null
  path?: string
  filePath?: string
  reason?: string
  missingReasons?: string[]
  missingCapabilities?: string[]
  isPendingVideo?: boolean
  totalElapsedMs?: number | null
}

export interface EnvRecoveryTabViewProps {
  items: EnvRecoveryItem[]
  workspaceId?: number
  swapFileNameDisplay: boolean
  locatedTarget: QueueLocateTarget | null
  onConsumeLocatedTarget: () => void
  onStartRecovery: () => void
  onRetryFailed: () => void
  onEnqueueItem?: (workspaceFileId: number) => void
  onClearFilter: (filter: EnvRecoveryFilter) => void
  selectedFilePath?: string | null
  onSelectFile?: QueueRowSelectHandler
}

function classifyEnvItem(item: EnvRecoveryItem): Exclude<EnvRecoveryFilter, 'all'> {
  const reasons = item.missingReasons?.length ? item.missingReasons : item.missingCapabilities || []
  const caps = reasons.join(' ').toLowerCase()
  const reason = (item.reason || '').toLowerCase()
  if (caps.includes('ocr') || reason.includes('ocr') || reason.includes('文字')) return 'ocr'
  if (
    caps.includes('asr') ||
    caps.includes('audio') ||
    caps.includes('speech') ||
    reason.includes('asr') ||
    reason.includes('语音')
  )
    return 'asr'
  if (
    caps.includes('content') ||
    caps.includes('document') ||
    caps.includes('office') ||
    caps.includes('libreoffice') ||
    caps.includes('pdf') ||
    caps.includes('body') ||
    reason.includes('正文') ||
    reason.includes('文档')
  )
    return 'content'
  return 'other'
}

const RAW_ENUM_CODE_PATTERN = /^[a-z][a-z0-9_]*$/

/**
 * 静态字面量 switch 映射：将环境补齐原因枚举码转换为通俗易懂的本地化标签（严禁动态 t(var)）。
 */
export function getEnvReasonLabel(rawCode: string): string {
  const code = rawCode.trim()
  if (!code) return ''
  const lower = code.toLowerCase()

  if (lower.startsWith('video_chunk_span_outdated')) {
    return t('视频切片规则已更新')
  }

  switch (lower) {
    case 'missing_image_ocr':
    case 'missing_ocr':
    case 'ocr_missing':
      return t('缺少图片文字识别')
    case 'ocr_model_upgraded':
      return t('文字识别模型已升级')
    case 'missing_document_content':
      return t('缺少文档正文')
    case 'missing_office_cover':
      return t('缺少文档封面预览')
    case 'missing_thumbnail':
      return t('缺少缩略图')
    case 'missing_audio_transcript':
    case 'audio_asr_missing':
      return t('缺少语音转写')
    case 'missing_file_vector':
      return t('缺少语义检索索引')
    case 'file_vector_probe_error':
      return t('语义检索索引校验失败')
    case 'missing_video_chunks':
      return t('缺少视频切片')
    case 'missing_video_chunk_vectors':
      return t('缺少视频片段检索索引')
    case 'video_vector_probe_error':
      return t('视频片段检索索引校验失败')
    case 'incomplete_video_segments':
      return t('视频分段分析未完成')
    case 'pending_video':
      return t('长视频待继续分析')
    case 'missing_visual_analysis':
      return t('缺少画面分析')
    case 'missing_visual_tags':
      return t('缺少画面标签')
    case 'missing_nsfw_perception':
      return t('缺少内容安全识别')
    case 'embedding_profile_changed':
      return t('检索模型档位已变更')
    case 'missing_path':
      return t('文件路径缺失')
    case 'no_fingerprint':
      return t('文件信息待初始化')
    case 'stage_below_2':
      return t('基础分析未完成')
    case 'force_reanalyze':
    case 'already_analyzed_requeue':
      return t('待重新分析')
    default:
      // 未知内部英文枚举码安全降级为通用文案，避免直接裸露工程标识符
      if (RAW_ENUM_CODE_PATTERN.test(lower)) {
        return t('等待环境能力就绪后补全')
      }
      return code
  }
}

export function formatEnvReasonText(item: EnvRecoveryItem): string {
  const customReason = item.reason?.trim()
  if (customReason) {
    return getEnvReasonLabel(customReason)
  }
  const reasons = item.missingReasons?.length ? item.missingReasons : item.missingCapabilities
  if (reasons && reasons.length > 0) {
    const labels: string[] = []
    for (const r of reasons) {
      const label = getEnvReasonLabel(r)
      if (label && !labels.includes(label)) {
        labels.push(label)
      }
    }
    if (labels.length > 0) {
      return labels.join('、')
    }
  }
  return t('等待环境能力就绪后补全')
}

function getEnvCategoryLabel(cat: Exclude<EnvRecoveryFilter, 'all'>): string {
  switch (cat) {
    case 'ocr':
      return t('文字识别')
    case 'content':
      return t('正文提取')
    case 'asr':
      return t('语音转写')
    case 'other':
    default:
      return t('其它待补')
  }
}

interface EnvRowData {
  items: EnvRecoveryItem[]
  swapFileNameDisplay: boolean
  highlightedId: number | null
  selectedFilePath?: string | null
  onSelectFile?: QueueRowSelectHandler
  onEnqueueItem?: (workspaceFileId: number) => void
}

const EnvRowRenderer = React.memo(
  ({ index, style, data }: { index: number; style: React.CSSProperties; data: EnvRowData }) => {
    const item = data.items[index]
    if (!item) return null
    const cat = classifyEnvItem(item)
    const displayName = resolveDualDisplayName(
      { name: item.fileName || item.name, smartName: item.smartName },
      data.swapFileNameDisplay
    )
    const rowPath = item.path || item.filePath || ''
    const isHighlighted = data.highlightedId === item.workspaceFileId
    const isSelected = isSameQueueFilePath(rowPath, data.selectedFilePath)
    const canSelect = Boolean(rowPath && data.onSelectFile)

    return (
      <div
        data-testid={`env-recovery-row-${item.workspaceFileId}`}
        data-selected={isSelected ? 'true' : undefined}
        onClick={() => {
          if (canSelect) {
            data.onSelectFile?.({
              path: rowPath,
              name: item.fileName || item.name,
              smartName: item.smartName,
              id: item.workspaceFileId
            })
          }
        }}
        onDoubleClick={() => {
          if (canSelect) {
            data.onSelectFile?.(
              {
                path: rowPath,
                name: item.fileName || item.name,
                smartName: item.smartName,
                id: item.workspaceFileId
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
          gridTemplateColumns: GRID_ENV,
          alignItems: 'center',
          height: ROW_HEIGHT_DOUBLE
        }}
      >
        <div className="text-center font-mono text-muted-foreground/70 px-2 tabular-nums">
          {index + 1}
        </div>
        <div
          className="px-2.5 flex flex-col justify-center gap-0.5 min-w-0 overflow-hidden select-text"
          title={displayName.tooltip || item.path || item.filePath}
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
          <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-700 dark:text-blue-400 font-medium">
            {getEnvCategoryLabel(cat)}
          </span>
        </div>
        <div
          className="px-2 text-muted-foreground truncate select-text cursor-text"
          title={formatEnvReasonText(item)}
          onClick={e => {
            if (window.getSelection?.()?.toString()) e.stopPropagation()
          }}
          onDoubleClick={e => {
            e.stopPropagation()
          }}
        >
          {formatEnvReasonText(item)}
        </div>
        <div className="px-1.5 text-center font-mono text-muted-foreground tabular-nums">
          {formatElapsedMs(item.totalElapsedMs)}
        </div>
        <div className="px-2.5 flex justify-end shrink-0">
          {data.onEnqueueItem ? (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                data.onEnqueueItem?.(item.workspaceFileId)
              }}
              onDoubleClick={e => e.stopPropagation()}
              className="text-xs text-primary hover:underline font-medium cursor-pointer"
            >
              {t('立即补全')}
            </button>
          ) : (
            <span className="text-muted-foreground">{t('待补全')}</span>
          )}
        </div>
      </div>
    )
  }
)

export const EnvRecoveryTabView: React.FC<EnvRecoveryTabViewProps> = ({
  items,
  workspaceId,
  swapFileNameDisplay,
  locatedTarget,
  onConsumeLocatedTarget,
  onStartRecovery,
  onRetryFailed,
  onEnqueueItem,
  onClearFilter,
  selectedFilePath,
  onSelectFile
}) => {
  const [filter, setFilter] = useState<EnvRecoveryFilter>('all')
  const [highlightedId, setHighlightedId] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<any>(null)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  const lastConsumedNonceRef = useRef<number>(0)

  const counts = useMemo(() => {
    const res = { all: items.length, ocr: 0, content: 0, asr: 0, other: 0 }
    for (const item of items) {
      res[classifyEnvItem(item)]++
    }
    return res
  }, [items])

  const filteredItems = useMemo(() => {
    if (filter === 'all') return items
    return items.filter(item => classifyEnvItem(item) === filter)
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
    if (highlightedId === null) return
    const timer = setTimeout(() => {
      setHighlightedId(prev => (prev === highlightedId ? null : prev))
    }, LOCATE_FLASH_DURATION_MS)
    return () => clearTimeout(timer)
  }, [highlightedId])

  useEffect(() => {
    if (!locatedTarget || locatedTarget.tab !== 'env') return
    if (locatedTarget.nonce === lastConsumedNonceRef.current) return
    if (
      locatedTarget.workspaceId !== undefined &&
      workspaceId !== undefined &&
      String(locatedTarget.workspaceId) !== String(workspaceId)
    ) {
      return
    }
    if (items.length === 0) return

    const matchesTarget = (item: EnvRecoveryItem) => {
      if (locatedTarget.itemId !== undefined && item.workspaceFileId === locatedTarget.itemId)
        return true
      if (locatedTarget.fileFingerprint && item.fileFingerprint === locatedTarget.fileFingerprint)
        return true
      if (locatedTarget.filePath && item.path === locatedTarget.filePath) return true
      return false
    }

    const idx = filteredItems.findIndex(matchesTarget)
    if (idx < 0) {
      if (filter !== 'all' && items.some(matchesTarget)) {
        setFilter('all')
        return
      }
      lastConsumedNonceRef.current = locatedTarget.nonce
      onConsumeLocatedTarget()
      return
    }

    lastConsumedNonceRef.current = locatedTarget.nonce
    onConsumeLocatedTarget()

    const target = filteredItems[idx]
    scrollVirtualListToRow(listRef.current, idx)
    if (locatedTarget.highlight !== false) {
      setHighlightedId(target.workspaceFileId)
    }
  }, [locatedTarget, workspaceId, items, filteredItems, filter, onConsumeLocatedTarget])

  const clearLabel = getEnvClearLabel(filter)
  const rowData = useMemo<EnvRowData>(
    () => ({
      items: filteredItems,
      swapFileNameDisplay,
      highlightedId,
      selectedFilePath,
      onSelectFile,
      onEnqueueItem
    }),
    [
      filteredItems,
      swapFileNameDisplay,
      highlightedId,
      selectedFilePath,
      onSelectFile,
      onEnqueueItem
    ]
  )

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-card panel-fade">
      <div className="px-3.5 py-2 border-b border-border flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-muted text-muted-foreground">
            {items.length > 0 ? t('待补 {count} 项', { count: items.length }) : t('已全部就绪')}
          </span>
          <span className="w-px h-4 bg-border hidden sm:inline-block" />
          <div className="inline-flex flex-wrap items-center gap-0.5 p-0.5 rounded-lg bg-muted/60 border border-border/70">
            {(['all', 'ocr', 'content', 'asr', 'other'] as EnvRecoveryFilter[]).map(key => (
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
                  {key === 'all'
                    ? t('全部')
                    : key === 'ocr'
                      ? t('文字识别')
                      : key === 'content'
                        ? t('正文提取')
                        : key === 'asr'
                          ? t('语音转写')
                          : t('其它')}
                </span>
                <span className="font-mono text-[11px] opacity-75 tabular-nums">{counts[key]}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={items.length <= 0}
            onClick={onStartRecovery}
            className={cn(
              'h-7 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap',
              items.length <= 0
                ? 'bg-muted text-muted-foreground/50 cursor-not-allowed'
                : 'bg-primary text-primary-foreground hover:opacity-90 cursor-pointer'
            )}
          >
            <Play className="w-3.5 h-3.5" />
            <span>{t('开始补全')}</span>
          </button>
          <div className="inline-flex items-center rounded-md border border-border overflow-hidden divide-x divide-border">
            <button
              type="button"
              onClick={onRetryFailed}
              className="h-7 px-2.5 text-xs font-medium inline-flex items-center gap-1.5 text-foreground hover:bg-accent transition-colors cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
              <span>{t('重试失败')}</span>
            </button>
            <button
              type="button"
              disabled={counts[filter] <= 0}
              onClick={() => onClearFilter(filter)}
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
          </div>
        </div>
      </div>

      <div className="overflow-x-auto flex-1 min-h-0 flex flex-col">
        <div
          className="h-8 text-xs font-semibold text-muted-foreground bg-muted/40 border-b border-border select-none shrink-0 min-w-[740px]"
          style={{ display: 'grid', gridTemplateColumns: GRID_ENV, alignItems: 'center' }}
        >
          <div className="th-cell justify-center">#</div>
          <div className="th-cell" title={t('文件名')}>
            <span>{t('文件名')}</span>
          </div>
          <div className="th-cell" title={t('缺失能力')}>
            <span>{t('缺失能力')}</span>
          </div>
          <div className="th-cell" title={t('原因说明')}>
            <span>{t('原因说明')}</span>
          </div>
          <div className="th-cell justify-center" title={t('总耗时')}>
            <span>{t('总耗时')}</span>
          </div>
          <div className="th-cell justify-end" title={t('状态')}>
            <span>{t('状态')}</span>
          </div>
        </div>
        <div ref={containerRef} className="flex-1 min-h-0 min-w-[740px] overflow-hidden relative">
          {filteredItems.length === 0 ? (
            <div className="w-full h-full flex items-center justify-center text-xs text-muted-foreground/60 py-10">
              {t('暂无其它待补文件')}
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
                rowComponent={EnvRowRenderer}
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
                {EnvRowRenderer}
              </ListComponent>
            )
          ) : null}
        </div>
      </div>
    </div>
  )
}
