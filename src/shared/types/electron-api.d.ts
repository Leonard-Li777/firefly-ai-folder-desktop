export interface EnqueueResult {
  addedCount: number
  updatedCount: number
  blockedCount: number
  blockedWorkspaces: number[]
}
/**
 * Electron API 类型定义
 * 这个文件定义了渲染进程中可用的 electronAPI 接口
 *
 * 注意：这是一个完整的类型定义，用于解决 TypeScript 编译错误
 * 与 preload.ts 中的实际实现保持同步
 */

import { AppConfig, WorkspaceDirectory, WorkspaceConfigIntent, WorkspaceConfig } from '@yonuc/types'
// PRD-0044（S5）：IModelRecommendation / IModelSummary 导入随模型管理与推荐 IPC 清退删除
import type { ConfigKey } from '@yonuc/types/config-types'
import { FileInfo } from '@yonuc/core-engine'
import type { EmptyFolderNode } from '@firefly/core-engine'
import {
  DimensionGroup,
  SelectedTag,
  VirtualDirectoryFilter,
  SavedVirtualDirectory
} from '@yonuc/types/virtual-directory'
import { FileAnalysisResult, AnalysisQueueStatus } from '@yonuc/types/file-analysis-types'

// 导入统一的类型定义
import type { AIClassificationResult } from '@yonuc/types'

// 导入统一的文件和目录类型
import type { FileItem, DirectoryItem } from '@yonuc/types'
import type {
  DeepLinkTargetPayload,
  LaunchOutcome
} from '../../electron/runtime-services/system/external-app-launcher'

// 导入统一的硬件信息类型
import type { HardwareInfo } from '@yonuc/types'
import type { FsAccessDeniedPayload, UpdateStatePayload } from './update-state'

// 分析队列项接口
interface AnalysisQueueItem {
  id: string
  path: string
  name: string
  type: string
  status: 'pending' | 'analyzing' | 'completed' | 'failed'
  progress: number
  error?: string
  startTime?: string
  endTime?: string
  result?: string
  priority: number
  retryCount: number
  maxRetries: number
  createdAt: string
  updatedAt: string
  expand?: boolean
}

// 分析队列状态接口
interface AnalysisQueue {
  items: AnalysisQueueItem[]
  status: AnalysisQueueStatus
  running: boolean
  currentItem?: AnalysisQueueItem
}

// 对话框选项接口
interface DialogOptions {
  title?: string
  defaultPath?: string
  buttonLabel?: string
  filters?: Array<{
    name: string
    extensions: string[]
  }>
  properties?: string[]
}

// 消息框选项接口
interface MessageBoxOptions {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning'
  buttons?: string[]
  defaultId?: number
  title?: string
  message: string
  detail?: string
  checkboxLabel?: string
  checkboxChecked?: boolean
  icon?: string
  cancelId?: number
  noLink?: boolean
  normalizeAccessKeys?: boolean
}

// 消息框返回值接口
interface MessageBoxReturnValue {
  response: number
  checkboxChecked?: boolean
}

// LibreOffice 检测结果接口
interface LibreOfficeDetection {
  isInstalled: boolean
  version?: string
  path?: string
  executablePath?: string
}

// 文件单元接口
interface FileUnit {
  id: number
  name: string
  description?: string
  type: string
  path?: string
  groupingReason: string
  groupingConfidence: number
  author?: string
  title?: string
  tags?: string
  qualityScore?: number
  parentUnitId?: string
  isAnalyzed: boolean
  analyzedAt?: Date
  analysisError?: string
  workspaceId: number
  createdAt: Date
  updatedAt: Date
}

// 目录分析结果接口
interface DirectoryAnalysisResult {
  path: string
  fileCount: number
  totalSize: number
  analysisDate: Date
  summary?: string
  tags?: string[]
  quality?: number
}

// 虚拟目录批量保存参数接口
interface VirtualDirectoryBatchSaveParams {
  name: string
  filter: VirtualDirectoryFilter
  path: string[]
}

// 虚拟目录批量保存结果接口
interface VirtualDirectoryBatchSaveResult {
  name: string
  path: string
}

// 整理预览结果接口
interface OrganizePreviewResult {
  operations: OrganizeOperation[]
  summary: {
    totalFiles: number
    totalDirectories: number
    estimatedTime: number
  }
}

// 整理操作接口
interface OrganizeOperation {
  type: 'move' | 'copy' | 'create_directory'
  source?: string
  destination: string
  fileCount?: number
}

// 整理参数接口
interface OrganizeParams {
  workspaceDirectoryPath: string
  savedDirectories: SavedVirtualDirectory[]
}

// AI 生成结构接口
interface AIGeneratedStructure {
  directories: Array<{
    name: string
    path: string
    files: string[]
  }>
  reasoning?: string
}

// 快速整理参数接口
interface QuickOrganizeParams {
  workspaceDirectoryPath: string
  aiGeneratedStructure: AIGeneratedStructure
}

// 整理计划生成参数接口
interface OrganizePlanParams {
  workspaceDirectoryPath: string
  options?: {
    batchSize?: number
    temperature?: number
    maxTokens?: number
  }
  onProgress?: (progress: OrganizeProgress) => void
}

// 整理进度接口
interface OrganizeProgress {
  stage: string
  progress: number
  message: string
  currentFile?: string
  totalFiles?: number
  processedFiles?: number
}

// 整理会话接口
interface OrganizeSession {
  id: string
  workspaceDirectoryPath: string
  createdAt: Date
  operations: OrganizeOperation[]
  status: 'completed' | 'failed' | 'partial'
}

// 撤销会话参数接口
interface UndoSessionParams {
  workspaceDirectoryPath: string
  sessionId: string
}

// 删除会话参数接口
interface DeleteSessionParams {
  workspaceDirectoryPath: string
  sessionId: string
}

// 空文件夹删除结果接口
interface EmptyFolderDeleteResult {
  deletedFolders: string[]
  failedFolders: Array<{
    path: string
    error: string
  }>
  totalDeleted: number
}

// AI 分类请求接口
interface AIClassificationRequest {
  fileId: string
  filePath: string
  fileName: string
  fileType: string
  content?: string
  metadata?: Record<string, unknown>
}

// PRD-0044（S5）：ModelDownloadProgress / Complete / Error 接口随模型下载 IPC 清退删除
// （桌面端下载链归萤核AI引擎独占）

// 模型状态变化接口
interface ModelStatusChange {
  modelName: string | null
  status: string
  loading?: boolean
  modelMode?: 'local' | 'cloud' | 'cpu' | null
  provider?: string | null
  backend?: string
  error?: any
}

// AI 服务初始化结果接口
interface AIServiceInitResult {
  success: boolean
  message: string
  initInfo?: {
    modelId?: string
    modelPath?: string
    initTime?: number
  }
}

// AI 服务初始化信息接口
interface AIServiceInitInfo {
  isInitialized: boolean
  isInitializing: boolean
  attempts: number
  lastError?: string
  initTime?: number
}

// AI 服务模型变更结果接口
interface AIServiceModelChangeResult {
  success: boolean
  message: string
}

// 启动标志接口
interface StartupFlags {
  forceConfigStage: boolean
  skipPluginGate?: boolean
}

// 文件系统读取结果接口
interface ReadDirectoryResult {
  files: FileItem[]
  directories: DirectoryItem[]
}

// 虚拟目录过滤参数接口
interface VirtualDirectoryFilterParams {
  selectedTags?: SelectedTag[]
  sortBy?: string
  sortOrder?: string
  workspaceId?: number | string
  workspaceDirectoryPath?: string
  searchKeyword?: string
  virtualDirectoryId?: number
  unionMode?: 'union' | 'intersection'
  includeUnanalyzed?: boolean
  includeMultimodalContent?: boolean
}

interface VirtualDirectoryFilterPagedParams extends VirtualDirectoryFilterParams {
  page?: number
  pageSize?: number
  limit?: number
  offset?: number
}

interface VirtualDirectoryPagedResult {
  items: FileInfo[]
  total: number
}

// 忽略规则接口
interface AnalysisIgnoreRule {
  id: string
  pattern: string
  type: 'glob' | 'regex' | 'extension'
  description?: string
  enabled: boolean
}

// ElectronAI 创建选项接口
interface ElectronAICreateOptions {
  modelAlias: string
  systemPrompt?: string
  initialPrompts?: Array<{ role: string; content: string }>
  topK?: number
  temperature?: number
  requestUUID?: string
}

// ElectronAI 提示选项接口
interface ElectronAIPromptOptions {
  responseJSONSchema?: Record<string, unknown>
  signal?: AbortSignal
  timeout?: number
  requestUUID?: string
}

// ElectronLLM 聊天选项接口
interface ElectronLLMChatOptions {
  model: string
  messages: Array<{ role: string; content: string }>
  temperature?: number
  max_tokens?: number
}

// ElectronLLM 聊天结果接口
interface ElectronLLMChatResult {
  response: string
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
}

// ElectronLLM 状态接口
interface ElectronLLMStatus {
  initialized: boolean
  modelLoaded?: boolean
  modelId?: string
  error?: string
}

declare global {
  interface Window {
    electronAPI: {
      [x: string]: any

      // 应用是否已打包（用于 PostHog 等服务的放行判断）
      isPackaged: boolean

      // 启动时间线采集开关（与主进程 perf-flags / 环境变量对齐，关闭时渲染端零上报）
      isStartupTimelineEnabled?: boolean

      // 系统诊断日志（支持复用上报启动时间线）
      writeDiagnosticLog?: (
        filename: string,
        content: string
      ) => Promise<{ success: boolean; path?: string; error?: string }>

      // 系统日志
      onLogForwarded: (
        callback: (payload: {
          category: LogCategory
          level: string
          message: string
          data?: any
          origin: 'backend' | 'frontend'
          origin_ts?: number
          trace_id?: string
        }) => void
      ) => () => void
      onLogBatchForwarded?: (
        callback: (
          payloads: Array<{
            category: LogCategory
            level: string
            message: string
            data?: any
            origin: 'backend' | 'frontend'
            origin_ts?: number
            trace_id?: string
          }>
        ) => void
      ) => () => void

      // PostHog 诊断与会话绑定
      getRunId?: () => Promise<string>
      bindPostHogSession?: (sessionId: string) => Promise<void>

      // 深度链接（URL Scheme）
      onDeepLink?: (
        callback: (payload: {
          url: string
          action: string
          tab?: string
          params?: Record<string, string>
        }) => void
      ) => () => void
      getPendingDeepLink?: () => Promise<{
        url: string
        action: string
        tab?: string
        params?: Record<string, string>
      } | null>

      // 文件系统访问被拒结构化通知（Windows 受控文件夹 / Flatpak 沙箱权限提示）
      onFsAccessDenied?: (callback: (payload: FsAccessDeniedPayload) => void) => () => void

      // 文件操作
      /** @deprecated 请改用分页文件查询管线；保持 Promise<FileInfo[]> 返回签名向后兼容 */
      getAllFiles: (options?: { limit?: number; offset?: number }) => Promise<FileInfo[]>
      addFile: (file: FileInfo) => Promise<void>
      searchWorkspaceFiles: (
        keyword: string,
        workspacePath: string,
        options?: {
          stream?: boolean
          seq?: number
          channel?: string
          epoch?: number
          similarityThreshold?: number
        }
      ) => Promise<FileItem[]>
      onSearchProgress: (
        callback: (payload: {
          phase: 'phase1' | 'phase2' | 'phase3'
          seq: number
          items: FileItem[]
          total: number
          tokens?: string[]
          /** 工单 13：冷态视觉模型首次加载中（仅 phase2 携带） */
          clipPending?: boolean
        }) => void
      ) => () => void
      tokenizeText: (text: string) => Promise<string[]>

      // AI分类
      classifyFile: (
        filename: string,
        contentPreview?: string,
        metadata?: Record<string, unknown>
      ) => Promise<AIClassificationResult>
      classifyFileWithLLM: (
        modelId: string,
        prompt: string,
        filename: string
      ) => Promise<AIClassificationResult>

      // 配置管理
      getConfig: () => Promise<AppConfig>
      updateConfig: (updates: Partial<AppConfig>) => Promise<void>
      updateConfigValue: (
        key: ConfigKey,
        value: unknown,
        options?: { preventAutoReload?: boolean }
      ) => Promise<void>
      onConfigChange: (callback: (config: AppConfig) => void) => () => void
      getStartupFlags: () => Promise<StartupFlags>
      initializeAppPhase: () => Promise<void>

      // AI状态
      getAIStatus: () => Promise<string>

      // AI服务管理
      aiService: {
        initialize: (options?: { onlyDeploy?: boolean }) => Promise<AIServiceInitResult>
        isInitialized: () => Promise<boolean>
        getInitializationInfo: () => Promise<AIServiceInitInfo>
        onModelChanged: (modelId: string) => Promise<AIServiceModelChangeResult>
        getServerLogs: (limit?: number) => Promise<any[]>
        clearServerLogs: () => Promise<any>
        setConfigReloadSuspended: (suspended: boolean) => Promise<void>
      }

      // 分析队列
      getAnalysisQueue: (workspaceId?: number) => Promise<AnalysisQueue>
      addToAnalysisQueue: (
        items: { path: string; name: string; size: number; type: string; expand?: boolean }[],
        forceReanalyze?: boolean
      ) => Promise<void>
      addToAnalysisQueueResolved: (
        items: { path: string; name: string; size: number; type: string; expand?: boolean }[],
        forceReanalyze?: boolean
      ) => Promise<void>
      retryFailedAnalysis: (scope?: {
        workspaceId?: number
        statusScope?: 'all' | 'analyzing' | 'pending' | 'failed'
      }) => Promise<void>
      clearPendingAnalysis: (scope?: {
        workspaceId?: number
        statusScope?: 'all' | 'analyzing' | 'pending' | 'failed' | 'completed'
      }) => Promise<void>
      clearAllAnalysis?: (scope?: {
        workspaceId?: number
        statusScope?: 'all' | 'analyzing' | 'pending' | 'failed' | 'completed'
      }) => Promise<void>
      skipWorkspaceVideoBackfill?: (
        workspaceId: number,
        scope?: 'all' | 'failed'
      ) => Promise<{ skipped: number }>
      skipWorkspaceRecoveryFiles?: (
        workspaceId: number,
        filter?: 'all' | 'ocr' | 'content' | 'asr' | 'other'
      ) => Promise<{ success: boolean; cleared?: number; error?: string }>
      closeQueueWindow?: () => Promise<void>
      locateQueueWindow?: (payload: {
        tab: 'main' | 'videos' | 'env' | 'av'
        avStage?: 'stage2' | 'stage3'
        workspaceId?: number
        statusFilter?: string
        filePath?: string
        fileFingerprint?: string
        itemId?: number
        highlight?: boolean
      }) => Promise<{
        tab: 'main' | 'videos' | 'env' | 'av'
        avStage?: 'stage2' | 'stage3'
        workspaceId?: number
        statusFilter?: string
        filePath?: string
        fileFingerprint?: string
        itemId?: number
        highlight?: boolean
        nonce: number
      }>
      consumePendingQueueLocate?: () => Promise<{
        tab: 'main' | 'videos' | 'env' | 'av'
        avStage?: 'stage2' | 'stage3'
        workspaceId?: number
        statusFilter?: string
        filePath?: string
        fileFingerprint?: string
        itemId?: number
        highlight?: boolean
        nonce: number
      } | null>
      onQueueWindowLocated?: (
        callback: (payload: {
          tab: 'main' | 'videos' | 'env' | 'av'
          avStage?: 'stage2' | 'stage3'
          workspaceId?: number
          statusFilter?: string
          filePath?: string
          fileFingerprint?: string
          itemId?: number
          highlight?: boolean
          nonce: number
        }) => void
      ) => () => void
      deleteAnalysisItem: (id: string) => Promise<void>
      startAnalysis: () => Promise<void>
      pauseAnalysis: () => Promise<void>
      checkExtensionMismatch: (workspaceId: number) => Promise<
        Array<{
          fileFingerprint: string
          path: string
          name: string
          extension: string
          extensions: string[]
        }>
      >
      batchFixExtensions: (
        fixes: Array<{ fileFingerprint: string; chosenExtension: string | null }>
      ) => Promise<{ success: boolean; count: number }>
      /** 工单 13：canonical 语义索引重建计数（设置页展示「重建中 / 待重建」） */
      getCanonicalRebuildCounts: () => Promise<{
        pending: number
        ready: number
        visualOnly: number
        skipped: number
        failed: number
        uncomputed: number
        lastMaintenance: {
          reason: string
          at: number
          invalidated: number
          requeued: number
        } | null
      }>
      /** 工单 13：手动触发一次 canonical 语义索引重建 */
      runCanonicalMaintenance: (reason?: string) => Promise<{ success: boolean }>
      onAnalysisQueueUpdated: (callback: (payload: AnalysisQueue) => void) => () => void
      onFileAnalysisUpdated: (
        callback: (payload: {
          filePath?: string
          fileFingerprint?: string
          status?: string
          source?: string
        }) => void
      ) => () => void
      onDirectoryContextUpdated: (
        callback: (payload: { directoryPath: string; contextAnalysis: any }) => void
      ) => () => void
      onDirectoryProfileUpdated: (
        callback: (payload: { directoryPath: string }) => void
      ) => () => void
      onModelStatusChanged: (callback: (payload: ModelStatusChange) => void) => () => void
      // PRD-0044（S5）：onModelNotDownloaded 声明随「内置模型下载链」清退删除

      // PRD-0044（S5）：模型管理 IPC 声明（listModels / listModelsFast /
      // recommendModelsByHardware / isModelDownloaded / getModelPath / startModelDownload /
      // cancelModelDownload / deleteModel / migrateBuiltinModels / migrateFromOldPath）
      // 与模型下载事件声明随模型管理与本地下载链清退删除，模型身份归萤核AI引擎独占
      getHardwareInfo: () => Promise<HardwareInfo>
      getRecommendedEmbeddingSettings: () => Promise<{
        profile: 'classic_light' | 'gemma_unified'
        mrlDimension: 256 | 512 | 768
        videoFrameIntervalSeconds: number
        videoSoftTokenBudget: number
      }>
      // PRD-0044（S5）：onModelMigrationProgress 声明随「内置模型迁移链」清退删除

      // 模型下载事件（PRD-0044 S5：onModelDownloadProgress/Complete/Error 已清退）
      onSSLCertificateError: (callback: (event: Event) => void) => () => void

      // 工作目录更新事件
      onWorkspaceDirectoriesUpdated: (callback: () => void) => () => void

      utils: {
        getPathForFile: (file: File) => string
        getPlatform: () => string
        normalizeForCache: (p: string) => string
        isPathEqual: (p1?: string | null, p2?: string | null) => boolean
        stripTrailingSlash: (p: string) => string
        pathSeparator: string
        normalizePath: (p: string) => string
        isSubPath: (parent: string, child: string) => boolean
        showOpenDialog: (
          options: DialogOptions
        ) => Promise<{ canceled: boolean; filePaths: string[] }>
        showSaveDialog: (
          options: DialogOptions
        ) => Promise<{ canceled: boolean; filePath?: string }>
        showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
        // 校验目录是否可写（通过实际创建临时文件检测）
        checkDirectoryWritable: (dirPath: string) => Promise<{ writable: boolean; error?: string }>
        // 探测工作目录画像（扩展名分布与推荐意图）
        probeDirectoryProfile: (dirPath: string) => Promise<{
          detectedIntent: WorkspaceConfigIntent
          confidence: number
          stats: import('@firefly/types').DirectoryProbeStats
        }>
        scoreWorkflowSemantics?: (
          request: import('@firefly/types').WorkflowSemanticsScoreRequest
        ) => Promise<import('@firefly/types').WorkflowSemanticsScoreResult>
        getUserHomePath: () => Promise<string>
        joinPath: (basePath: string, relativePath: string) => Promise<string>
        openFileWithDefaultApp: (filePath: string) => Promise<void>
        launchExternalDeepLink: (payload: DeepLinkTargetPayload) => Promise<LaunchOutcome>
        openPathInExplorer: (dirPath: string) => Promise<void>
        copyFileToClipboard: (filePath: string) => Promise<{ success: boolean }>
        copyFilesToClipboard: (filePaths: string[]) => Promise<{ success: boolean }>
        startNativeDrag?: (filePaths: string[], iconDataUrl?: string) => void
        copyTextToClipboard: (text: string) => Promise<{ success: boolean }>
        readTextFromClipboard: () => Promise<string>
        writeFile: (filePath: string, content: string) => Promise<void>
        detectLibreOffice: () => Promise<LibreOfficeDetection>
        detectFfmpeg: () => Promise<any>
        extractVideoFrame: (
          filePath: string,
          timestampSec: number
        ) => Promise<{ success: boolean; dataUrl?: string; aborted?: boolean; error?: string }>
        abortVideoFrame?: (filePath: string, timestampSec: number) => void
        prepareVideoStream: (
          filePath: string,
          startSec?: number
        ) => Promise<{
          success: boolean
          streamId?: string
          streamUrl?: string
          durationSec?: number | null
          actualStartSec?: number
          mode?: 'remux' | 'transcode'
          error?: string
        }>
        seekVideoStream: (
          streamId: string,
          targetSec: number
        ) => Promise<{
          success: boolean
          streamUrl?: string
          actualStartSec?: number
          mode?: 'remux' | 'transcode'
          error?: string
        }>
        releaseVideoStream: (streamId: string) => Promise<{ success: boolean }>
        detectFfprobe: () => Promise<{ available: boolean; path: string | null }>
        openExternal: (url: string) => Promise<{ success: boolean; error?: string }>
        readFileBase64: (filePath: string) => Promise<string>
        readFileBuffer: (filePath: string) => Promise<Uint8Array>
      }

      // Window controls
      window: {
        minimize: () => Promise<void>
        maximize: () => Promise<void>
        isMaximized: () => Promise<boolean>
        close: () => Promise<void>
      }

      // 工作目录管理
      addWorkspaceDirectory: (directory: WorkspaceDirectory) => Promise<void>
      getAllWorkspaceDirectories: () => Promise<WorkspaceDirectory[]>
      getCurrentWorkspaceDirectory: () => Promise<WorkspaceDirectory | null>
      setCurrentWorkspaceDirectory: (path: string | null) => Promise<void>
      deleteWorkspaceDirectory: (
        path: string
      ) => Promise<{ success: boolean; error?: string; warning?: string }>
      resetWorkspaceDirectory: (directoryPath: string) => Promise<void>
      getWorkspaceConfig: (workspaceId: number) => Promise<WorkspaceConfig>
      updateWorkspaceConfig: (
        workspaceId: number,
        config: WorkspaceConfig
      ) => Promise<{ success: boolean; error?: string }>
      commitWorkspacePolicy?: (params: {
        workspaceId: number
        templateConfig: Partial<WorkspaceConfig>
        boundWorkflowId?: string | null
        expectedPolicyVersion?: number
      }) => Promise<{
        success: boolean
        policyVersion: number
        appliedConfig?: WorkspaceConfig
        error?: {
          code: 'STORAGE' | 'PERMISSION' | 'CONFLICT' | 'UNKNOWN'
          message: string
          stack?: string
          details?: unknown
        }
      }>
      updateWorkspaceInclusion: (
        workspaceId: number,
        patterns: string[]
      ) => Promise<{ success: boolean; error?: string }>
      previewWorkspaceInclusionImpact: (
        workspaceId: number,
        patterns: string[]
      ) => Promise<{
        success: boolean
        totalFiles: number
        includedFiles: number
        excludedFiles: number
        isSampled?: boolean
        error?: string
      }>
      updateWorkspaceWhitelist: (
        workspaceId: number,
        patterns: string[]
      ) => Promise<{ success: boolean; error?: string }>
      previewWorkspaceWhitelistImpact: (
        workspaceId: number,
        patterns: string[]
      ) => Promise<{
        success: boolean
        totalFiles: number
        includedFiles: number
        excludedFiles: number
        isSampled?: boolean
        error?: string
      }>
      rescanWorkspaceDirectory: (
        workspaceId: number
      ) => Promise<{ success: boolean; message: string }>
      resetAnalysisDatabase: () => Promise<void>
      getAnalysisIgnoreRules: () => Promise<AnalysisIgnoreRule[]>
      saveAnalysisIgnoreRules: (rules: AnalysisIgnoreRule[]) => Promise<void>

      // 集成测试专用：直接执行数据库查询
      getDatabase: () => {
        prepare: (sql: string) => {
          get: (...params: any[]) => Promise<any>
          all: (...params: any[]) => Promise<any[]>
          run: (...params: any[]) => Promise<{ changes: number; lastInsertRowid: number | bigint }>
        }
      }

      updateWorkspaceDirectoryAutoWatch: (workspaceId: number, autoWatch: boolean) => Promise<void>

      // 单元查询
      getUnitsForFile: (fileId: string) => Promise<FileUnit[]>
      getUnitsForPath: (filePath: string) => Promise<FileUnit[]>

      // AI分析结果查询
      getFileAnalysisResult: (filePath: string) => Promise<FileAnalysisResult | null>
      getDirectoryAnalysisResult: (dirPath: string) => Promise<DirectoryAnalysisResult | null>
      getDirectoryProfileView: (
        dirPath: string,
        requestId: string
      ) => Promise<import('@firefly/types').DirectoryProfileResponse>
      filterDirectoryFilesByTag: (
        query: import('@firefly/types').DirectoryTagFilterQuery
      ) => Promise<import('@firefly/types').DirectoryTagFilterResponse>

      // 目录上下文分析
      analyzeDirectoryContext: (dirPath: string) => Promise<DirectoryAnalysisResult>
      clearDirectoryContext: (dirPath: string) => Promise<{ success: boolean }>
      updateDirectoryContextAnalysis: (
        dirPath: string,
        updates: {
          namingPattern?: string
          analysisStrategy?: string
          namingTemplate?: string
          analysisStrategy_suggestion?: string
          namingPattern_suggestion?: string
          inheritMode?: {
            analysisStrategy?: 'inherit' | 'current_only' | 'broadcast'
            namingPattern?: 'inherit' | 'current_only' | 'broadcast'
            namingTemplate?: 'inherit' | 'current_only' | 'broadcast'
          }
        }
      ) => Promise<any>
      applyDirectoryNamingTemplateToFiles: (
        dirPath: string
      ) => Promise<{ updatedCount: number; totalCount: number; success: boolean }>
      countDirectoryNamingTemplateTargets: (dirPath: string) => Promise<number>
      generateDirectoryPolicyPack: (
        dirPath: string,
        signalId: string
      ) => Promise<import('@firefly/types').DirectoryPolicyGenerateResponse>
      cancelDirectoryPolicyGeneration: (
        signalId: string
      ) => Promise<{ cancelled: boolean; deferred?: boolean }>

      // 文件系统操作
      readDirectory: (path: string) => Promise<ReadDirectoryResult>

      // 虚拟目录相关
      virtualDirectory: {
        getDimensionGroups: (
          options?: import('@firefly/types').GetDimensionGroupsOptions | string,
          language?: string
        ) => Promise<import('@firefly/types').DimensionGroupsResponse>
        getFilteredFiles: (params: VirtualDirectoryFilterParams) => Promise<FileInfo[]>
        getFilteredFilesPaged: (
          params: VirtualDirectoryFilterPagedParams
        ) => Promise<VirtualDirectoryPagedResult>
        saveDirectory: (
          directory: SavedVirtualDirectory,
          workspaceDirectoryPath?: string
        ) => Promise<string | undefined>
        batchSaveDirectories: (
          directories: VirtualDirectoryBatchSaveParams[],
          workspaceDirectoryPath: string
        ) => Promise<VirtualDirectoryBatchSaveResult[]>
        getSavedDirectories: (workspaceDirectoryPath?: string) => Promise<SavedVirtualDirectory[]>
        deleteDirectory: (id: string, workspaceDirectoryPath?: string) => Promise<void>
        renameDirectory: (id: string, newName: string) => Promise<void>
        commitVirtualDirectoryDelta?: (payload: {
          virtualDirectoryId: number
          files: Array<{
            fileId: number
            relativePath: string
            meta?: string | null
            hasExplicitMeta?: boolean
          }>
          replaceFileIds?: number[]
        }) => Promise<{ success: boolean }>
        flushVirtualDirectory?: (virtualDirectoryId?: number) => Promise<{ success: boolean }>
        isFirst: (workspaceDirectoryPath?: string) => Promise<boolean>
        cleanup: (workspaceDirectoryPath: string) => Promise<void>
        getAnalyzedFilesCount: (workspaceDirectoryPath?: string) => Promise<number>
        generateHACClusterScheme: (
          workspaceId: number,
          selectedFileIds?: number[],
          userPrompt?: string
        ) => Promise<any>
        saveFromPlan: (
          workspaceId: number,
          name: string,
          structure: { summary: string; directories: any[] }
        ) => Promise<any>
      }

      // 文件清理相关
      fileCleanup: {
        deleteFile: (fileId: number) => Promise<void>
        batchDeleteFiles: (fileIds: number[]) => Promise<void>
      }

      // 批量预处理工作台 (重命名、打标、查重、有效画像配置)
      organizeBatch: {
        previewRename: (template: string, files: any[]) => Promise<any[]>
        executeRename: (template: string, files: any[]) => Promise<any>
        getRandomTemplate: () => Promise<string>
        applyTags: (operation: any) => Promise<any>
        inspectControlledTags: (
          items: Array<{ tagName: string; targetParentCode: string }>,
          language?: string
        ) => Promise<{
          success: boolean
          results: Array<{
            tagName: string
            isControlled: boolean
            matchedParent: boolean
            code: string | null
            canonicalName: string | null
            parentCodes: string[]
            ancestryMatchedCode: string | null
          }>
        }>
        deleteTagGlobally: (
          dimensionId: number | string,
          tagName: string,
          options?: {
            code?: string
            codePath?: string
            codePaths?: string[]
            viaParentCode?: string
          }
        ) => Promise<boolean>
        scanDuplicates: (options: any) => Promise<any[]>
        onScanProgress?: (callback: (data: any) => void) => () => void
        trashDuplicates: (filePaths: string[]) => Promise<any>
        applyKeepRule: (groups: any[], rule: string) => Promise<any[]>
        getEffectiveDirectoryConfig: (dirPath: string) => Promise<any>
      }

      deleteTagGlobally: (
        dimensionId: number | string,
        tagName: string,
        options?: {
          code?: string
          codePath?: string
          codePaths?: string[]
          viaParentCode?: string
        }
      ) => Promise<boolean>
      getEffectiveDirectoryConfig: (dirPath: string) => Promise<any>

      // 整理真实目录相关
      organizeRealDirectory: {
        exportByVirtualDirectoryId: (params: {
          virtualDirectoryId: number
          workspaceDirectoryPath: string
        }) => Promise<OrganizePreviewResult>
        byVirtualDirectory: (params: OrganizeParams) => Promise<OrganizePreviewResult>
        getPreview: (params: OrganizeParams) => Promise<OrganizePreviewResult>
        openDirectory: (directoryPath: string) => Promise<void>
        deleteAllVirtualDirectories: (workspaceDirectoryPath: string) => Promise<void>
        getSavedVirtualDirectories: (
          workspaceDirectoryPath: string
        ) => Promise<SavedVirtualDirectory[]>
        getSavedVirtualDirectoriesByPath: (
          workspaceDirectoryPath: string
        ) => Promise<SavedVirtualDirectory[]>
        getAnalyzedFiles: (
          workspaceDirectoryPath: string,
          selectedFileIds?: number[]
        ) => Promise<
          Array<{
            id: number
            path: string
            name: string
            smartName: string | null
            extension: string | null
          }>
        >
        getLightweightFiles: (
          workspaceDirectoryPath: string,
          selectedFileIds?: number[],
          limit?: number
        ) => Promise<
          Array<{
            id: number
            path: string
            name: string
            smartName: string | null
            extension: string | null
          }>
        >
        getAnalyzedCount: (workspaceDirectoryPath: string) => Promise<number>
        matchPerspectivesAndStructures: (request: any) => Promise<any>
        calculateFilePathsCosine: (request: any) => Promise<any>
        pauseCosine?: (taskId: string) => Promise<{ success: boolean }>
        resumeCosine?: (taskId: string) => Promise<{ success: boolean }>
        cancelCosine?: (taskId: string) => Promise<{ success: boolean }>
        cancelSmartCluster?: (taskId: string) => Promise<{ success: boolean }>
        onCosineProgress?: (
          callback: (progress: {
            taskId: string
            batchSeq: number
            phase: 'prepare' | 'matching'
            processedFiles: number
            totalFiles: number
          }) => void
        ) => () => void
        onSmartClusterProgress?: (
          callback: (progress: {
            taskId: string
            batchSeq: number
            phase: 'prepare' | 'prewarm' | 'clustering' | 'refining'
            completed: number
            total: number
          }) => void
        ) => () => void
        smartClusterHac: (params: {
          taskId?: string
          workspaceId?: number
          workspaceDirectoryPath?: string
          fileIds?: number[]
          prompt?: string
          distanceThreshold?: number
          maxLeafSize?: number
          maxDepth?: number
          maxRootDirectories?: number
          maxSubdirectories?: number
          similarityThreshold?: number
          clusteringMode?: 'precise' | 'balanced' | 'complete'
          constraints?: {
            mustLink: Array<[string, string]>
            cannotLink: Array<[string, string]>
          }
          force?: boolean
        }) => Promise<{
          success: boolean
          summary: string
          directories: any[]
          intentConfig?: Record<string, unknown> | null
          durationMs: number
          failureReason?:
            | 'jit_partial_timeout'
            | 'client_timeout'
            | 'insufficient_files'
            | 'cancelled'
            | 'engine_error'
          resumable?: boolean
          jitProgress?: { completed: number; total: number; remaining: number }
        }>
        listSessions: (workspaceDirectoryPath: string) => Promise<OrganizeSession[]>
        undoSession: (params: UndoSessionParams) => Promise<{ success: boolean; message: string }>
        deleteSession: (
          params: DeleteSessionParams
        ) => Promise<{ success: boolean; message: string }>
        onProgressUpdate: (callback: (progress: OrganizeProgress) => void) => () => void
        onPlanProgress: (callback: (progress: OrganizeProgress) => void) => void
        removePlanProgressListener: () => void
        pauseCosine?: (taskId: string) => Promise<{ success: boolean }>
        resumeCosine?: (taskId: string) => Promise<{ success: boolean }>
        cancelCosine?: (taskId: string) => Promise<{ success: boolean }>
        cancelSmartCluster?: (taskId: string) => Promise<{ success: boolean }>
        onCosineProgress?: (
          callback: (progress: {
            taskId: string
            batchSeq: number
            phase: 'prepare' | 'matching'
            processedFiles: number
            totalFiles: number
          }) => void
        ) => () => void
        onSmartClusterProgress?: (
          callback: (progress: {
            taskId: string
            batchSeq: number
            phase: 'prepare' | 'prewarm' | 'clustering' | 'refining'
            completed: number
            total: number
          }) => void
        ) => () => void
      }

      // 空文件夹清理
      emptyFolder: {
        scan: (workspaceDirectoryPath: string) => Promise<EmptyFolderNode[]>
        delete: (folderPaths: string[]) => Promise<EmptyFolderDeleteResult>
      }

      // AI分类通信
      onAIClassificationRequest: (
        callback: (event: Event, request: AIClassificationRequest) => void
      ) => () => void
      sendAIClassificationResult: (channel: string, result: AIClassificationResult) => void

      // AI Skill API — 整理方案应用
      onApplyOrganizePlan: (
        callback: (payload: { name: string; strategy: string; perspective?: string }) => void
      ) => () => void

      // 获取 Omni 引擎版本号
      getOmniVersion: () => Promise<string>

      // 深链接与实例路由
      onDeepLink?: (callback: (payload: any) => void) => () => void
      getPendingDeepLink?: () => Promise<any>

      // 获取当前 Worktree 环境信息
      getWorktreeInfo?: () => Promise<{
        worktreeName: string
        region: string
        isProd: boolean
        appName: string
        userDataDir: string
      }>

      // 客户端自动更新
      update: {
        check: (manual?: boolean) => Promise<UpdateStatePayload>
        getState: () => Promise<UpdateStatePayload>
        /** @deprecated 旧下载入口，已收敛到 download（工单 09 · P1-1/A9） */
        startDownload?: () => Promise<boolean>
        download: () => Promise<boolean>
        quitAndInstall: () => Promise<boolean>
        exitApp: () => Promise<boolean>
        setAutoUpdateEnabled: (
          enabled: boolean,
          options?: { triggerCheck?: boolean }
        ) => Promise<UpdateStatePayload>
        onStatusChanged: (callback: (state: UpdateStatePayload) => void) => () => void
      }

      // 离线语音合成 (TTS)
      tts: {
        synthesizeChunk: (
          text: string,
          voiceId: string | number,
          speed: number,
          sessionId?: number,
          sid?: number
        ) => Promise<{ buffer: ArrayBuffer; hitCap: boolean; steps: number } | null>
        abortSession: (sessionId: number) => Promise<void>
        listVoices: () => Promise<any[]>
        analyzeVoiceFile: (filePath: string) => Promise<{
          tempVoiceId: string
          lang: string
          emotion: string
          suggestedName: string
          durationSec: number
        }>
        saveCustomVoice: (params: {
          tempVoiceId: string
          displayName: string
          gender: 'male' | 'female' | 'child'
          lang: string
          desc?: string
        }) => Promise<{ success: boolean; voice?: any; error?: string }>
        removeCustomVoice: (voiceId: string) => Promise<boolean>
        saveWavFile: (defaultName: string, chunks: Uint8Array[]) => Promise<string | null>
        getCachePath: (params: {
          filePath?: string
          fieldName?: string
          fileFingerprint?: string
          displayName?: string
          text?: string
          sid?: number
          voiceId?: string | number
          speed?: number
        }) => Promise<string | null>
        readWavMetadata: (wavPath: string) => Promise<{
          completed: boolean
          total: number
          done: number
          sid?: number
          voiceId?: string | number
          displayName?: string
          speed: number
          fingerprint?: string
          fieldName?: string
        } | null>
        readWavFile: (wavPath: string) => Promise<ArrayBuffer | null>
        appendWavChunk: (params: {
          wavPath: string
          chunkData: Uint8Array
          chunkIndex: number
          totalChunks: number
          sid?: number
          voiceId?: string | number
          displayName?: string
          speed: number
          fileFingerprint?: string
          fieldName?: string
        }) => Promise<boolean>
        locateWavFile: (wavPath: string) => Promise<boolean>
        scaleWav: (wavBuffer: ArrayBuffer, speed: number) => Promise<ArrayBuffer | null>
        deriveScaledWav: (
          baseWavPath: string,
          targetWavPath: string,
          targetSpeed: number
        ) => Promise<boolean>
        splitTextChunks: (
          text: string,
          options?: {
            targetChunkChars?: number
            minChunkChars?: number
            maxChunkChars?: number
            language?: string
          }
        ) => Promise<string[]>
        saveChunk: (params: {
          filePath?: string
          fileFingerprint?: string
          fieldName?: string
          displayName?: string
          voiceId: string | number
          sid?: number
          speed?: number
          chunkIndex: number
          totalChunks: number
          chunkData: Uint8Array | Buffer
          duration?: number
          chunkText?: string
        }) => Promise<boolean>
        readChunk: (params: {
          filePath?: string
          fileFingerprint?: string
          fieldName?: string
          displayName?: string
          voiceId: string | number
          chunkIndex: number
          chunkText?: string
        }) => Promise<ArrayBuffer | null>
        startStream: (req: {
          text: string
          voiceId: string
          speed: number
          resumeCharStart?: number
        }) => Promise<{
          ok: boolean
          sessionId?: string
          sampleRate?: number
          errorCode?: string
        }>
        sendFlow: (cmd: { sessionId: string; command: 'pause' | 'resume' }) => void
        sendHeartbeat: (hb: { sessionId: string; bufferedSeconds: number }) => void
        abortStream: (req: { sessionId: string }) => void
        onStreamChunkData: (callback: (payload: any) => void) => () => void
        onStreamEnded: (callback: (payload: any) => void) => () => void
        onBusyRejected: (callback: (payload: any) => void) => () => void
      }
      // 通用离线文本翻译（HY-MT3-1.8B）
      translation?: {
        translateText: (req: { text: string; targetLang?: string; locale?: string }) => Promise<{
          success: boolean
          translatedText?: string
          targetLang: string
          truncated: boolean
          originalChars: number
          inputChars: number
          maxChars: number
          errorCode?: string
          error?: string
        }>
      }
      modularResource?: import('../../renderer/stores/plugin-center-store').IModularResourceBridge
      database?: {
        resetAnalysisDatabase?: () => Promise<void>
        getAnalysisIgnoreRules?: () => Promise<AnalysisIgnoreRule[]>
        saveAnalysisIgnoreRules?: (rules: AnalysisIgnoreRule[]) => Promise<void>
        getBodyIndexReady: () => Promise<
          | { bodyIndexReady: boolean }
          | { ok: false; code: string; message?: string; repairHint?: string }
        >
        runStorageOptimization: () => Promise<
          | { executed: boolean; skippedReason?: string }
          | { ok: false; code: string; message?: string; repairHint?: string }
        >
        runDeepIntegrityCheck: () => Promise<
          | {
              status:
                | 'ok'
                | 'fts_index_corrupt'
                | 'corrupt'
                | 'busy_or_unavailable'
                | 'skipped_genesis_incomplete'
                | 'stale_path_ignored'
              action?: string
              errorDetail?: string
            }
          | { ok: false; code: string; message?: string; repairHint?: string }
          | null
        >
        confirmQuarantineRelaunch: () => Promise<
          | {
              quarantinedPaths: string[]
              stoppedOmniFallback: boolean
              relaunched: boolean
              relaunchCapped: boolean
            }
          | { ok: false; code: string; message?: string; repairHint?: string }
          | null
        >
        onDatabaseQuarantined: (
          listener: (payload: {
            code: 'DB_QUARANTINED'
            repairHint: 'restart_or_restore'
            detail?: string
          }) => void
        ) => () => void
      }
      deviceBind: {
        getStatus: () => Promise<any>
        createCode: (payload?: { forceRefresh?: boolean }) => Promise<any>
        pollResult: (payload: { code: string; pollSecret: string }) => Promise<any>
        sendEmailOtp: (payload: { email: string }) => Promise<any>
        completeEmailBinding: (payload: {
          email: string
          code: string
          invitationCode?: string
        }) => Promise<any>
        completeOaContactBinding: (payload?: { invitationCode?: string }) => Promise<any>
        hasActiveBindSession: () => Promise<boolean>
        getUnseatedSession: () => Promise<any>
        seatDevice: (payload: {
          sessionToken?: string
          evictDeviceId?: string | null
          idempotencyKey?: string | null
        }) => Promise<any>
        buySlotAddon: (payload: {
          sessionToken?: string
          clientOpId?: string
          mode: 'buy_only' | 'buy_and_seat'
        }) => Promise<any>
        listSeatedDevices: (payload?: { sessionToken?: string }) => Promise<any>
        unbindDevice: (payload?: {
          deviceId?: string
          machineId?: string
          idempotencyKey?: string
        }) => Promise<any>
        logout: () => Promise<{ success: boolean; message?: string; error?: string }>
        startIntlOAuth: (payload: {
          provider: 'google' | 'azure' | 'github'
          forceAccountPicker?: boolean
        }) => Promise<{
          success: boolean
          requestId?: string
          status?:
            | 'bound'
            | 'need_evict'
            | 'cancelled'
            | 'superseded'
            | 'timeout'
            | 'unknown'
            | 'error'
          user?: {
            id: string
            ref_code?: string
            display_name?: string
            email_canonical?: string
          }
          error?: string
          message?: string
        }>
        reopenIntlOAuthBrowser: () => Promise<{
          success: boolean
          error?: 'LOGIN_SESSION_EXPIRED'
        }>
        cancelIntlOAuth: () => Promise<{ success: boolean }>
        sendIntlEmailOtp: (payload: { email: string }) => Promise<{
          success: boolean
          cooldown_seconds?: number
          error?: string
          message?: string
        }>
        verifyIntlEmailOtp: (payload: { email: string; code: string }) => Promise<{
          success: boolean
          requestId?: string
          status?:
            | 'bound'
            | 'need_evict'
            | 'cancelled'
            | 'superseded'
            | 'timeout'
            | 'unknown'
            | 'error'
          user?: {
            id: string
            ref_code?: string
            display_name?: string
            email_canonical?: string
          }
          error?: string
          message?: string
        }>
        clearDeviceToken: () => Promise<{ success: boolean }>
        onIntlAuthEvent: (
          callback: (payload: {
            requestId?: string
            phase?: 'waiting' | 'committing' | 'unknown'
            status?: 'error'
            error?: string
            message?: string
          }) => void
        ) => () => void
      }
    }

    // 其他全局对象
    electronLLM?: {
      initialized: boolean
      initialize: () => Promise<AIServiceInitResult>
      chat: (options: ElectronLLMChatOptions) => Promise<ElectronLLMChatResult>
      // PRD-0044（S5）：getModelPath 随 'get-model-path' IPC 清退删除
      checkStatus: () => Promise<ElectronLLMStatus>
    }

    electronAi?: {
      create: (
        options: ElectronAICreateOptions
      ) => Promise<{ success: boolean; sessionId?: string }>
      destroy: () => Promise<{ success: boolean }>
      prompt: (input: string, options?: ElectronAIPromptOptions) => Promise<string>
      promptStreaming: (
        input: string,
        options?: ElectronAIPromptOptions
      ) => Promise<ReadableStream<string>>
      abortRequest: (requestUUID: string) => Promise<{ success: boolean }>
    }
  }
}

export {}
