import { FileCategory, isCategory } from '@firefly/shared'
import type { DirectoryItem } from '@firefly/types'
import { t } from '@app/languages'
import type { FileType, StickyGroupMode } from '../types'

/** 吸顶分组头统一固定高度（px） */
export const STICKY_GROUP_HEADER_HEIGHT = 36

export interface FileGroupDescriptor<T = FileType | DirectoryItem> {
  id: string
  label: string
  itemStartIndex: number
  itemCount: number
  items: T[]
}

export interface GroupedFileListResult<T = FileType | DirectoryItem> {
  groupedItems: T[]
  groups: FileGroupDescriptor<T>[]
}

function isDirectoryEntry(item: FileType | DirectoryItem): item is DirectoryItem {
  return 'isDirectory' in item && Boolean(item.isDirectory)
}

function resolveModifiedMs(item: FileType | DirectoryItem): number | null {
  const raw = (item as any).modifiedAt
  if (!raw) return null
  if (raw instanceof Date) {
    const ms = raw.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw))
  return Number.isFinite(ms) ? ms : null
}

function resolveDateBucket(
  item: FileType | DirectoryItem,
  startOfTodayMs: number,
  startOfWeekMs: number,
  startOfMonthMs: number
): { id: string; label: string; order: number } {
  const ms = resolveModifiedMs(item)
  if (ms !== null) {
    if (ms >= startOfTodayMs) return { id: 'date:today', label: t('今天'), order: 0 }
    if (ms >= startOfWeekMs) return { id: 'date:week', label: t('本周'), order: 1 }
    if (ms >= startOfMonthMs) return { id: 'date:month', label: t('本月'), order: 2 }
  }
  return { id: 'date:earlier', label: t('更早'), order: 3 }
}

function resolveFileTypeBucket(item: FileType | DirectoryItem): {
  id: string
  label: string
  order: number
} {
  if (isDirectoryEntry(item)) {
    return { id: 'type:folder', label: t('文件夹'), order: 0 }
  }
  const file = item as FileType
  const probe = file.extension || file.path || file.name || ''
  if (isCategory(probe, FileCategory.IMAGE)) {
    return { id: 'type:image', label: t('图片'), order: 1 }
  }
  if (isCategory(probe, FileCategory.VIDEO)) {
    return { id: 'type:video', label: t('视频'), order: 2 }
  }
  if (isCategory(probe, FileCategory.AUDIO)) {
    return { id: 'type:audio', label: t('音频'), order: 3 }
  }
  if (isCategory(probe, FileCategory.DOCUMENT)) {
    return { id: 'type:document', label: t('文档'), order: 4 }
  }
  return { id: 'type:other', label: t('其他文件'), order: 5 }
}

function resolveAnalysisStatusBucket(item: FileType | DirectoryItem): {
  id: string
  label: string
  order: number
} {
  if (isDirectoryEntry(item)) {
    return { id: 'status:folder', label: t('文件夹'), order: 0 }
  }
  const file = item as FileType
  const rawFile = file as any
  const status = String(rawFile.analysisStatus || rawFile.status || '').toLowerCase()
  if (file.isUnanalyzed || file.matchType === 'unanalyzed') {
    return { id: 'status:unanalyzed', label: t('未分析'), order: 3 }
  }
  if (status === 'analyzing' || status === 'processing' || status === 'pending') {
    return { id: 'status:analyzing', label: t('分析中'), order: 2 }
  }
  if (status === 'failed' || status === 'error') {
    return { id: 'status:failed', label: t('分析失败'), order: 4 }
  }
  const hasAiMetadata =
    Boolean(file.smartName) ||
    Boolean(file.description) ||
    (Array.isArray(file.tags) && file.tags.length > 0)
  if (
    status === 'analyzed' ||
    status === 'completed' ||
    file.isAnalyzed === true ||
    Boolean(file.analyzedAt || rawFile.lastAnalyzedAt) ||
    hasAiMetadata
  ) {
    return { id: 'status:analyzed', label: t('已分析'), order: 1 }
  }
  return { id: 'status:unanalyzed', label: t('未分析'), order: 3 }
}

function extractFirstTag(raw: unknown): string {
  if (!raw) return ''
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string' && entry.trim()) return entry.trim()
      if (entry && typeof entry === 'object' && typeof (entry as any).name === 'string') {
        const name = (entry as any).name.trim()
        if (name) return name
      }
    }
    return ''
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        return extractFirstTag(parsed)
      } catch {
        // 忽略非法 JSON，回退逗号切分
      }
    }
    const first = trimmed.split(/[,，;；]/).find(part => Boolean(part.trim()))
    return first ? first.trim() : ''
  }
  return ''
}

function extractSmartNameCategory(smartName?: string): string {
  if (!smartName || typeof smartName !== 'string') return ''
  const match = smartName.trim().match(/^\[([^\[\]]{1,24})\]/)
  return match?.[1]?.trim() || ''
}

function resolveAiTopicBucket(item: FileType | DirectoryItem): {
  id: string
  label: string
  order: number
} {
  if (isDirectoryEntry(item)) {
    return { id: 'topic:folder', label: t('文件夹'), order: 0 }
  }
  const file = item as FileType
  const rawFile = file as any
  const rawTopic =
    extractFirstTag(file.fusedTags) ||
    extractFirstTag(file.tags) ||
    (typeof rawFile.category === 'string' ? rawFile.category.trim() : '') ||
    extractSmartNameCategory(file.smartName)
  const topic = rawTopic.trim()
  if (!topic) {
    return { id: 'topic:uncategorized', label: t('未分类'), order: 2 }
  }
  return { id: `topic:${topic}`, label: `#${topic}`, order: 1 }
}

/**
 * 纯函数分组引擎：按指定 StickyGroupMode 将文件/目录切分为连续分组并保持组内原有顺序。
 * mode === 'none' 时零拷贝原样返回。
 */
export function groupFileListItems<T extends FileType | DirectoryItem>(
  items: T[],
  mode: StickyGroupMode,
  nowMs: number = Date.now()
): GroupedFileListResult<T> {
  if (mode === 'none' || items.length === 0) {
    return { groupedItems: items, groups: [] }
  }

  const now = new Date(nowMs)
  const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfWeekMs = startOfTodayMs - 6 * 24 * 60 * 60 * 1000
  const startOfMonthMs = new Date(now.getFullYear(), now.getMonth(), 1).getTime()

  const buckets = new Map<string, { id: string; label: string; order: number; items: T[] }>()

  for (const item of items) {
    const meta =
      mode === 'date'
        ? resolveDateBucket(item, startOfTodayMs, startOfWeekMs, startOfMonthMs)
        : mode === 'file-type'
          ? resolveFileTypeBucket(item)
          : mode === 'analysis-status'
            ? resolveAnalysisStatusBucket(item)
            : resolveAiTopicBucket(item)

    let bucket = buckets.get(meta.id)
    if (!bucket) {
      bucket = { id: meta.id, label: meta.label, order: meta.order, items: [] }
      buckets.set(meta.id, bucket)
    }
    bucket.items.push(item)
  }

  const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order
    // AI 主题按组内文件数降序排列，同数量按名称字典序
    if (mode === 'ai-topic' && b.items.length !== a.items.length) {
      return b.items.length - a.items.length
    }
    return a.label.localeCompare(b.label)
  })

  const groupedItems: T[] = []
  const groups: FileGroupDescriptor<T>[] = []

  for (const bucket of sortedBuckets) {
    const startIdx = groupedItems.length
    for (const entry of bucket.items) {
      groupedItems.push(entry)
    }
    groups.push({
      id: bucket.id,
      label: bucket.label,
      itemStartIndex: startIdx,
      itemCount: bucket.items.length,
      items: bucket.items
    })
  }

  return { groupedItems, groups }
}

/** 计算稳定的分组版本指纹（驱动 RowLayout.layoutVersion 与 TanStackVirtualScrollShell measureKey） */
export function computeGroupVersion(
  mode: StickyGroupMode,
  groups: ReadonlyArray<{ id: string; itemCount: number }>,
  collapsedGroupIds: ReadonlySet<string>
): string {
  if (mode === 'none') return 'none'
  const collapsedSig = Array.from(collapsedGroupIds).sort().join(',')
  const groupSig = groups.map(g => `${g.id}:${g.itemCount}`).join('|')
  return `${mode}#${groupSig}#${collapsedSig}`
}
