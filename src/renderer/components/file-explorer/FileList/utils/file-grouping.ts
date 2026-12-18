import { FileCategory, isCategory, SENTINEL_NAMES } from '@firefly/shared'
import type { DirectoryItem } from '@firefly/types'
import { t } from '@app/languages'
import type { FileType, StickyGroupMode } from '../types'

/** 吸顶分组头统一固定高度（px） */
export const STICKY_GROUP_HEADER_HEIGHT = 36

export interface GroupFileListOptions {
  /** 聚类分组结果映射：归一化路径（或 id:<fileId>）→ 一级聚类目录名 */
  smartClusterMap?: ReadonlyMap<string, string>
  /** 路径归一化函数（默认统一正斜杠并小写） */
  normalizePath?: (path: string) => string
  /** 聚类分组计算中标志 */
  smartClusterLoading?: boolean
}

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

function parseTimestampMs(raw: unknown): number | null {
  if (!raw) return null
  if (raw instanceof Date) {
    const ms = raw.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw))
  return Number.isFinite(ms) ? ms : null
}

function resolveModifiedMs(item: FileType | DirectoryItem): number | null {
  return parseTimestampMs((item as any).modifiedAt)
}

function resolveAnalyzedMs(item: FileType | DirectoryItem): number | null {
  const raw = (item as any).lastAnalyzedAt || (item as any).analyzedAt
  return parseTimestampMs(raw)
}

function defaultNormalizePath(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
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

function resolveAnalyzedDateBucket(
  item: FileType | DirectoryItem,
  startOfTodayMs: number,
  startOfWeekMs: number,
  startOfMonthMs: number
): { id: string; label: string; order: number } {
  if (isDirectoryEntry(item)) {
    return { id: 'analyzed-date:folder', label: t('文件夹'), order: 0 }
  }
  const ms = resolveAnalyzedMs(item)
  if (ms !== null) {
    if (ms >= startOfTodayMs) return { id: 'analyzed-date:today', label: t('今天'), order: 1 }
    if (ms >= startOfWeekMs) return { id: 'analyzed-date:week', label: t('本周'), order: 2 }
    if (ms >= startOfMonthMs) return { id: 'analyzed-date:month', label: t('本月'), order: 3 }
    return { id: 'analyzed-date:earlier', label: t('更早'), order: 4 }
  }
  return { id: 'analyzed-date:unanalyzed', label: t('未分析'), order: 5 }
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
 * 将系统智能聚类（HAC）返回的目录树展平为单层语义聚类映射（归一化路径 / id:<fileId> → 语义簇名）。
 * 优先取最细粒度的叶子语义目录名（避免顶层粗粒度目录退化为「纯文本 / 图片 / 快捷方式指向」等格式大类），
 * 仅在某中间节点自身直接挂载文件时使用该节点名。
 */
export function flattenSmartClusterDirectoriesToMap(
  directories: ReadonlyArray<any> | null | undefined,
  normalizePath: (path: string) => string = defaultNormalizePath
): Map<string, string> {
  const map = new Map<string, string>()
  if (!Array.isArray(directories) || directories.length === 0) {
    return map
  }

  const isUnclassifiedNode = (rawId: string, rawName: string): boolean =>
    !rawName ||
    rawId === '__unclassified__' ||
    rawName === '__UNCLASSIFIED__' ||
    rawName === SENTINEL_NAMES.UNCLASSIFIED

  const assignFiles = (node: any, label: string) => {
    const lists = [node.files, node.rootFiles]
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const file of list) {
        if (!file || typeof file !== 'object') continue
        const rawPath = file.path || file.originalPath
        if (typeof rawPath === 'string' && rawPath.trim()) {
          map.set(normalizePath(rawPath), label)
        }
        const fid = file.fileId ?? file.id ?? file.file_id
        if (fid !== undefined && fid !== null && String(fid).trim() !== '') {
          map.set(`id:${String(fid)}`, label)
        }
      }
    }
  }

  const walk = (node: any, inheritedLabel: string) => {
    if (!node || typeof node !== 'object') return
    const rawName = String(node.name || '').trim()
    const rawId = String(node.id || '').trim()
    const skipSelf = isUnclassifiedNode(rawId, rawName)
    const effectiveLabel = skipSelf ? inheritedLabel : rawName

    // 优先递归子目录，让叶子语义簇成为最终一级分组名
    if (Array.isArray(node.subdirectories) && node.subdirectories.length > 0) {
      for (const sub of node.subdirectories) {
        walk(sub, effectiveLabel)
      }
    }

    // 当前节点直接挂载的文件（叶子节点或中间节点直属文件）
    if (effectiveLabel) {
      assignFiles(node, effectiveLabel)
    }
  }

  for (const rootDir of directories) {
    walk(rootDir, '')
  }

  return map
}

function resolveSmartClusterBucket(
  item: FileType | DirectoryItem,
  options?: GroupFileListOptions
): { id: string; label: string; order: number } {
  if (isDirectoryEntry(item)) {
    return { id: 'cluster:folder', label: t('文件夹'), order: 0 }
  }
  const file = item as FileType
  const clusterMap = options?.smartClusterMap
  if (clusterMap && clusterMap.size > 0) {
    const norm = options?.normalizePath || defaultNormalizePath
    const byPath = file.path ? clusterMap.get(norm(file.path)) : undefined
    const byId =
      !byPath && file.id !== undefined && file.id !== null
        ? clusterMap.get(`id:${String(file.id)}`)
        : undefined
    const clusterName = (byPath || byId || '').trim()
    if (clusterName) {
      return { id: `cluster:${clusterName}`, label: clusterName, order: 1 }
    }
  }
  if (options?.smartClusterLoading) {
    return { id: 'cluster:loading', label: t('正在聚类分组…'), order: 2 }
  }
  if (resolveAnalysisStatusBucket(item).id === 'status:unanalyzed') {
    return { id: 'cluster:unanalyzed', label: t('未分析'), order: 3 }
  }
  return { id: 'cluster:unclassified', label: t('未归类'), order: 2 }
}

/**
 * 纯函数分组引擎：按指定 StickyGroupMode 将文件/目录切分为连续分组并保持组内原有顺序。
 * mode === 'none' 时零拷贝原样返回。
 */
export function groupFileListItems<T extends FileType | DirectoryItem>(
  items: T[],
  mode: StickyGroupMode,
  nowMs: number = Date.now(),
  options?: GroupFileListOptions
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
        : mode === 'analyzed-date'
          ? resolveAnalyzedDateBucket(item, startOfTodayMs, startOfWeekMs, startOfMonthMs)
          : mode === 'file-type'
            ? resolveFileTypeBucket(item)
            : mode === 'analysis-status'
              ? resolveAnalysisStatusBucket(item)
              : mode === 'smart-cluster'
                ? resolveSmartClusterBucket(item, options)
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
    // AI 主题与聚类分组按组内文件数降序排列，同数量按名称字典序
    if ((mode === 'ai-topic' || mode === 'smart-cluster') && b.items.length !== a.items.length) {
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
