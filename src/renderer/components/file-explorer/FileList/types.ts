import { FileItem as BaseFileType, DirectoryItem, AnalysisStatus } from '@firefly/types'
import { PageId } from '../../../constants/page-ids'
import type { OnboardingBadgeConfig } from '../../../constants/onboarding-badges'

/** FileList 支持的视图模式；search-list 为搜索临时态，清空关键词后恢复原模式 */
export type FileListViewMode = 'list' | 'grid' | 'waterfall' | 'search-list'

export type VirtualListAlign = 'auto' | 'start' | 'center' | 'end'

/** Phase 3 吸顶分组模式 */
export type StickyGroupMode =
  | 'none'
  | 'date'
  | 'analyzed-date'
  | 'file-type'
  | 'analysis-status'
  | 'ai-topic'
  | 'smart-cluster'

/**
 * FileList 统一命令式虚拟列表句柄契约（面向业务文件索引 itemIndex）
 */
export interface VirtualListHandle {
  scrollToItem: (
    itemIndex: number,
    options?: { align?: VirtualListAlign; behavior?: 'auto' | 'smooth' }
  ) => void
  scrollToOffset: (offset: number, options?: { behavior?: 'auto' | 'smooth' }) => void
  bumpScrollEpoch: () => void
  getScrollOffset: () => number
  getScrollElement: () => HTMLElement | null
  /** 动态行高模式下按滚动偏移 O(log N) 二分查询命中行索引（供框选命中复用） */
  getRowIndexAtOffset?: (offset: number) => number
  measure: () => void
}

export type SearchMatchedChunkSource =
  | 'gemma'
  | 'wemm_av'
  | 'stage3_summary'
  | 'stage3_speech'
  | 'chunk_tag'

export type WeMMDegradationReason =
  | 'wave_active'
  | 'not_warm_resident'
  | 'no_v5_vectors'
  | 'route5_error'

export interface SearchProvenance {
  gemmaScore?: number
  gemmaRank?: number
  wemmAvScore?: number
  wemmAvRank?: number
  wemmActiveRoutes?: Array<4 | 5>
  wemmDegradationReason?: WeMMDegradationReason
  stage3TextMatch?: {
    kind: 'summary' | 'speech' | 'both'
    startSec: number
    endSec: number
    snippet?: string
  }
}

export interface WeMMSearchStatus {
  activeRoutes: Array<4 | 5>
  degradationReason?: WeMMDegradationReason
  waveSlot?: 'av_embed' | 'av_video'
  waveWorkspaceId?: number
}

export interface FileType extends BaseFileType {
  relativePathPrefix?: string
  thumbnailPath?: string
  /** 分析完成时间（与 FILE_LIST_EXTRA_FIELDS 中 analyzedAt 字段对应） */
  analyzedAt?: string
  /** 搜索结果富正文摘要：带 <mark> 高亮的 HTML 片段或纯语义最契合段落文本 */
  snippet?: string
  /** 匹配类型：exact=字面匹配 / fuzzy=模糊匹配 / semantic=语义召回 / unanalyzed=未分析文件名命中 */
  matchType?: 'exact' | 'fuzzy' | 'semantic' | 'unanalyzed'
  /** 语义召回相似度（0~1），matchType 为 semantic 时展示百分比 */
  similarity?: number
  /** 是否为尚未 AI 分析的文件（命中文件名） */
  isUnanalyzed?: boolean
  /** 多模态融合标签 (tag_group === 'fused') */
  fusedTags?: string[]
  /** 检索分路来源可观测载荷 */
  searchProvenance?: SearchProvenance
  /** 视频切片命中信息（跳轴搜索） */
  matchedChunk?: {
    chunkIndex?: number
    startSec: number
    endSec: number
    repPtsSec?: number
    seekSec?: number
    score?: number
    similarity?: number
    source?: SearchMatchedChunkSource
    stage3Kind?: 'summary' | 'speech' | 'both'
    snippet?: string
  }
  /** 视频切片命中列表（同视频多片段命中，抽帧预览 Grid 模式） */
  matchedChunks?: Array<{
    chunkIndex?: number
    startSec: number
    endSec: number
    repPtsSec?: number
    seekSec?: number
    score?: number
    similarity?: number
    source?: SearchMatchedChunkSource
    stage3Kind?: 'summary' | 'speech' | 'both'
    snippet?: string
  }>
  /** 视频多切片多行平铺虚拟行 Key 与索引信息 (Spec §3.6.2) */
  virtualRowKey?: string
  chunkRowIndex?: number
  totalChunkRows?: number
}

export interface FileListProps {
  files: FileType[]
  directories: DirectoryItem[]
  selectedFiles: FileType[]
  activeItem?: FileType | DirectoryItem | null
  onFileSelect: (files: (FileType | DirectoryItem | string)[], isFromCheckbox?: boolean) => void
  /** 获取最新的 selectedFiles，避免 React.memo 导致 ref 过时 */
  getSelectedFiles?: () => FileType[]
  onDirectoryChange: (path: string) => void
  onFileDoubleClick?: (file: FileType) => void
  loading?: boolean
  selectionEnabled?: boolean
  viewMode?: FileListViewMode
  currentPath: string
  showAnalysisStatus?: boolean
  showsmartName?: boolean
  swapFileNameDisplay?: boolean
  gridShowFullFileName?: boolean
  isRealDirectory?: boolean
  sortBy?:
    | 'name'
    | 'size'
    | 'modified'
    | 'type'
    | 'smartName'
    | 'analysisStatus'
    | 'analyzedAt'
    | 'author'
    | 'qualityScore'
    | 'language'
  sortOrder?: 'asc' | 'desc'
  disableClientSort?: boolean
  onSortChange?: (sortBy: any, sortOrder: 'asc' | 'desc') => void
  onLoadMore?: () => void
  hasMore?: boolean
  onUp?: () => void
  onBack?: () => void
  onForward?: () => void
  /** 导航触发语义：pop 恢复历史滚动位置，push 归零（缺省按 push） */
  navigationTrigger?: 'push' | 'pop'
  workspaceDirectoryPath?: string
  refreshKey?: number
  pageId?: PageId
  forceShowAllFields?: boolean
  gridCardWidth?: number
  /** 显式指定分组模式（缺省订阅 useFileExplorerStore.groupBy） */
  groupBy?: StickyGroupMode
  /** 首条文件项的新手引导序号配置（仅 index === 0 挂载） */
  firstItemGuideBadge?: OnboardingBadgeConfig
}

export interface ListItemData {
  items: (FileType | DirectoryItem)[]
  selectedFiles: FileType[]
  selectedPathsSet: Set<string>
  activeItem?: FileType | DirectoryItem | null
  onFileSelect: (files: (FileType | DirectoryItem | string)[], isFromCheckbox?: boolean) => void
  getItemDisplayName?: (item: FileType | DirectoryItem) => string
  /** 获取最新的 selectedFiles，避免 React.memo 导致 ref 过时 */
  getSelectedFiles?: () => FileType[]
  onDirectoryChange: (path: string) => void
  getFileIcon: (type: 'file' | 'directory', extension?: string) => React.ReactNode
  formatFileSize: (size?: number) => string
  formatDate: (date?: string | number | Date) => string
  isPathEqual: (p1?: string | null, p2?: string | null) => boolean
  workspaceDirectoryPath: string | null
  normalizeForCache: (path: string) => string
  refreshKey: number
  showAnalysisStatus: boolean
  showsmartName: boolean
  swapFileNameDisplay: boolean
  gridShowFullFileName: boolean
  isImageFile: (ext?: string) => boolean
  getAllFilesInDirectory: (dirPath: string) => (FileType | DirectoryItem)[]
  shouldShowField: (field: string) => boolean
  getFieldLabel: (field: string) => string
  onContextMenu: (e: React.MouseEvent, item: FileType | DirectoryItem) => void
  onItemClick: (index: number, e: React.MouseEvent) => void
  onFileDoubleClick?: (file: FileType) => void
  selectionEnabled?: boolean
  viewMode: string
  t: (key: string, params?: any) => string
  columnCount?: number // for GridCell
  columnWidths: Record<string, number>
  totalWidth: number
  pageId?: PageId
  containerWidth?: number
  listRowHeight?: number
  listFontSize?: number
  searchListRowHeight?: number
  searchKeyword?: string
  searchTokens?: string[]
  isFreeTier?: boolean
  firstItemGuideBadge?: OnboardingBadgeConfig
}
