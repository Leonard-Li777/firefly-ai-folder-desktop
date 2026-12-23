import React from 'react'
import { FileItem, DirectoryItem } from '@firefly/types'
import { PageId } from '../../../constants/page-ids'
import type { OnboardingBadgeConfig } from '../../../constants/onboarding-badges'
import type { FileListViewMode } from '../FileList/types'

export type ViewMode = FileListViewMode

export interface FileExplorerLayoutContext {
  viewMode: ViewMode
  setViewMode: (mode: ViewMode) => void
  gridCardWidth: number
  setGridCardWidth: (width: number) => void
  selectedFiles: FileItem[]
  activeItem: FileItem | DirectoryItem | null
  totalCount: number
  /** 当前展示的文件列表（已按搜索/忽略规则过滤），供底部状态栏统计使用 */
  files: FileItem[]
  /** 当前展示的目录列表，供底部状态栏统计使用 */
  directories: DirectoryItem[]
}

export interface FileExplorerLayoutProps {
  /** 标准数据源：文件列表 */
  files: FileItem[]
  /** 标准数据源：目录列表（可选） */
  directories?: DirectoryItem[]
  /** 是否允许选择文件与多选框 (默认 true) */
  selectionEnabled?: boolean
  /** 外部控制的受控视图模式 (可选) */
  viewMode?: ViewMode
  /** 视图模式变更回调 (可选) */
  onViewModeChange?: (mode: ViewMode) => void
  /** 外部选中的文件列表 ID 集合 */
  selectedFileIds?: string[]
  /** 外部选中的完整文件对象列表 (优先使用以避免重复过滤与映射) */
  selectedFiles?: (FileItem | DirectoryItem)[]
  /** 外部指定的当前激活/高亮项目 */
  activeItem?: FileItem | DirectoryItem | null
  /** 关联页面标识 (用于 SplitPreviewPanel 状态隔离与布局切换) */
  pageId?: PageId
  /** 首条文件项的新手引导序号配置（仅 index === 0 挂载） */
  firstItemGuideBadge?: OnboardingBadgeConfig
  /** 属性面板在业务上不可用（如 VirtualDirectory 未选中目录时） */
  isDetailsUnavailable?: boolean
  /** 文件选中回调 */
  onFileSelect?: (filesOrItem: any, isFromCheckbox?: boolean) => void
  /** 文件双击回调 */
  onFileDoubleClick?: (file: FileItem) => void
  /** 选区或勾选变更回调 */
  onSelectionChange?: (selectedFiles: FileItem[]) => void
  /** 目录变更回调 */
  onDirectoryChange?: (path: string) => void
  /** 路径后退 */
  onBack?: () => void
  /** 路径前进 */
  onForward?: () => void
  /** 路径向上 */
  onUp?: () => void
  /** 导航触发语义：pop 恢复历史滚动位置，push 归零（缺省按 push） */
  navigationTrigger?: 'push' | 'pop'
  /** 当前工作区路径 */
  workspaceDirectoryPath?: string
  /** 工作区类型 */
  workspaceDirectoryType?: 'SPEEDY' | 'PRIVATE' | 'VDIR'
  /** 当前浏览物理路径 */
  currentPath?: string
  /** 是否为物理真实目录 */
  isRealDirectory?: boolean
  /** 刷新标识 */
  refreshKey?: number
  /** 文件删除回调 */
  onFileDeleted?: () => void
  /** 文件更新回调 */
  onFileUpdated?: () => void
  /** 关闭属性面板回调 */
  onCloseDetailsPanel?: () => void
  /** 点击目录画像受控标签胶囊回调（ADR-0086 双视图筛选闭环） */
  onSelectTag?: (tag: import('@firefly/types').DirectoryProfileTopTag) => void
  /** 是否显示文件属性/元数据面板 FileDetailsPanel (默认 true) */
  showDetailsPanel?: boolean
  /** 是否显示独立文件预览区块 FilePreviewPanel / SplitPreviewPanel (默认 false) */
  showPreviewPanel?: boolean
  /** 初始视图模式 (默认 'grid') */
  defaultViewMode?: ViewMode
  /** 自定义顶栏工具栏渲染函数插槽 */
  renderToolbar?: (context: FileExplorerLayoutContext) => React.ReactNode
  /** 自定义底部状态栏插槽 */
  renderFooter?: (context: FileExplorerLayoutContext) => React.ReactNode
  /**
   * 自定义空态插槽：当列表为空且非加载态时渲染。
   * 传入后将优先于各页面的默认空态（含 SEARCH_OVERLAY 默认渲染的空 FileList），
   * 供调用方（如全域搜索浮层）输出带引导动作的友好提示。
   */
  renderEmptyState?: (context: FileExplorerLayoutContext) => React.ReactNode
  /** 是否正在加载 */
  isLoading?: boolean
  /**
   * 列表非空时的加载态交互模式：
   * - 'blocking'（默认）：保留半透明轻遮罩拦截误点（适用于标签/目录切换刷新旧列表）
   * - 'non-blocking'：非空列表不渲染遮罩，允许用户立即点击/预览/拖拽（适用于多阶段流式搜索 Phase 1 上屏后）
   */
  loadingMode?: 'blocking' | 'non-blocking'
  /** 是否有更多数据 (无限滚动) */
  hasMore?: boolean
  /** 加载更多数据回调 */
  onLoadMore?: () => void
  /** 排序字段 */
  sortBy?: string
  /** 排序顺序 */
  sortOrder?: 'asc' | 'desc'
  /** 是否禁用客户端排序 */
  disableClientSort?: boolean
  /** 排序变更回调 */
  onSortChange?: (sortBy: string, sortOrder: 'asc' | 'desc') => void
  /** 是否显示智能名称 */
  showsmartName?: boolean
  /** 是否互换智能文件名和真实文件名的显示位置 */
  swapFileNameDisplay?: boolean
  /** 是否显示 AI 分析状态标号 */
  showAnalysisStatus?: boolean
  /** 自定义获取已选择文件回调 */
  getSelectedFiles?: () => FileItem[]
  /** 容器 ID 或标识 */
  id?: string
  /** 自定义 class 样式名 */
  className?: string
}
