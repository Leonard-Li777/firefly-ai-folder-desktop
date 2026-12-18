import { AnalysisQueueItem, UserTier } from '@firefly/types'
import { LogCategory, logger, PerformanceTimer, safeTruncateUtf8Bytes } from '@firefly/shared'
import type { AnalysisMode } from '../../../config/analysis-mode'
import { FileProcessorService, DimensionAnalyzer } from '@firefly/core-engine'
import { loadIgnoreRules } from '../../analysis/analysis-ignore-service'
import { userTierService } from '../../user-tier/user-tier-service'
import type { IErrorRecoveryConfig } from '../types'
import { saveCloudResult } from './save-cloud-result'
import { handleEmptyFile } from './handle-empty-file'
import { resolveOmniMagikaCategory } from './omni-category'
import {
  getFileStageFromDB,
  getFileAnalysisStateFromDB,
  checkBasicDataCompleteness
} from './db-analysis-state'
import { persistOmniVectors, cleanupOrphanedVideoChunks } from './omni-vector-persistence'
import { getFallbackLyrics } from './fallback-lyrics'
import {
  type CpuPhaseOutcome,
  type FileProcessorHost,
  type Stage1Artifact,
  type Stage2Artifact
} from './stage-shared'
import { applyMockResultImpl } from './test-mode-interceptor'
import { runStage1IdentityAndCache } from './stage1-identity-and-cache'
import { runStage2Perception } from './stage2-perception-runner'
import { runStage2TagAndPersist, completeAsCpuOnlyImpl } from './stage2-tag-and-persist'
import { runStage3GpuPhase, runStage3SerialAiPhase } from './stage3-ai-runner'
import { handleProcessFileError } from './stage-error-handler'

export {
  resolveOmniMagikaCategory,
  getFileStageFromDB,
  getFileAnalysisStateFromDB,
  checkBasicDataCompleteness,
  persistOmniVectors,
  cleanupOrphanedVideoChunks,
  getFallbackLyrics,
  safeTruncateUtf8Bytes
}
export type { OmniVectorPersistenceParams } from './omni-vector-persistence'
export type { BasicDataCompletenessResult } from './db-analysis-state'
export type { CpuPhaseOutcome, Stage1Artifact, Stage2Artifact }

/**
 * 文件分析四阶段薄装配层（Wave 3a）：
 * - Stage 1（stage1-identity-and-cache.ts）：身份、stat、指纹、配额与缓存直出 → Stage1Artifact
 * - Stage 2 感知（stage2-perception-runner.ts + stage2-video-seg0-runner.ts）：Omni 感知、视频 seg_0 与向量持久化 → Stage2Artifact
 * - Stage 2 落库（stage2-tag-and-persist.ts）：受控词回源门禁、标签对账、阶段落库与 simple/cpu-only 收口
 * - Stage 3（stage3-ai-runner.ts + stage3-gpu-runner.ts）：目录上下文、AI 推理、命名仲裁与终态收口
 */
export class FileProcessor {
  private mockDataRef: { current: any } = { current: null }
  private selectWorkspaceFileStmt: any = null
  private currentDb: any = null
  /** Wave 2 批次级快照缓存（5s TTL），避免单文件循环重复拉取会员等级与解析忽略规则 */
  private cachedIsFreeUser: { value: boolean; at: number } | null = null
  private cachedIgnoreRules: { value: ReturnType<typeof loadIgnoreRules>; at: number } | null = null

  private async getCachedIsFreeUser(): Promise<boolean> {
    const now = Date.now()
    if (this.cachedIsFreeUser && now - this.cachedIsFreeUser.at < 5_000) {
      return this.cachedIsFreeUser.value
    }
    let isFree = false
    try {
      const tierProfile = await userTierService.getProfile()
      isFree = tierProfile.tier === UserTier.FREE
    } catch {
      isFree = true
    }
    this.cachedIsFreeUser = { value: isFree, at: now }
    return isFree
  }

  private getCachedIgnoreRules(): ReturnType<typeof loadIgnoreRules> {
    const now = Date.now()
    if (this.cachedIgnoreRules && now - this.cachedIgnoreRules.at < 5_000) {
      return this.cachedIgnoreRules.value
    }
    const rules = loadIgnoreRules()
    this.cachedIgnoreRules = { value: rules, at: now }
    return rules
  }

  private initStatements(db: any) {
    if (this.currentDb === db) return
    this.currentDb = db
    this.selectWorkspaceFileStmt = db.prepare(`
      SELECT wf.id, wf.file_fingerprint, wf.is_analyzed, wf.modified_at, f.size
      FROM workspace_files wf
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      WHERE wf.workspace_id = ? AND wf.path = ?
    `)
  }

  constructor(
    private getDependencies: () => {
      fileProcessor: FileProcessorService | undefined
      dimensionAnalyzer: DimensionAnalyzer | undefined
      errorRecoveryConfig: IErrorRecoveryConfig
    },
    private updateItemStatus: (
      itemId: number,
      status: any,
      progress: number,
      error?: string,
      extra?: any
    ) => void,
    private pause: (options?: { byUser?: boolean; byQuota?: boolean }) => void,
    private collectAnalysisStats: (
      timer: PerformanceTimer,
      effectiveAnalysisMode?: AnalysisMode
    ) => Promise<any>,
    private getModelName: (modelId: string, mode: string) => string,
    private analyzeDirectoryContext: (
      directoryPath: string,
      force?: boolean,
      cacheOnly?: boolean
    ) => Promise<any>
  ) {}

  private buildHost(
    setFileAsrLease: (lease: { release(): void } | null) => void
  ): FileProcessorHost {
    return {
      getDependencies: () => this.getDependencies(),
      updateItemStatus: (itemId, status, progress, error, extra) =>
        this.updateItemStatus(itemId, status, progress, error, extra),
      pause: options => this.pause(options),
      collectAnalysisStats: (timer, effectiveAnalysisMode) =>
        this.collectAnalysisStats(timer, effectiveAnalysisMode),
      getModelName: (modelId, mode) => this.getModelName(modelId, mode),
      analyzeDirectoryContext: (directoryPath, force, cacheOnly) =>
        this.analyzeDirectoryContext(directoryPath, force, cacheOnly),
      getCachedIsFreeUser: () => this.getCachedIsFreeUser(),
      getCachedIgnoreRules: () => this.getCachedIgnoreRules(),
      selectWorkspaceFile: (workspaceId, filePath) =>
        this.selectWorkspaceFileStmt.get(workspaceId, filePath),
      saveCloudResultToDB: (item, fileFingerprint, data, isCloudCache, workspaceId) =>
        this.saveCloudResultToDB(item, fileFingerprint, data, isCloudCache, workspaceId),
      handleEmptyFile: (item, workspaceId) => this.handleEmptyFile(item, workspaceId),
      applyMockResult: (itemId, filePath, workspaceId) =>
        this.applyMockResult(itemId, filePath, workspaceId),
      processFileRecursive: (item, signal, phase, cpuSkipped) =>
        this.processFile(item, signal, phase as any, cpuSkipped),
      setFileAsrLease
    }
  }

  async processFile(
    item: AnalysisQueueItem,
    signal: AbortSignal | undefined,
    phase: 'cpu',
    cpuSkipped?: boolean
  ): Promise<CpuPhaseOutcome>
  async processFile(
    item: AnalysisQueueItem,
    signal?: AbortSignal,
    phase?: 'gpu' | 'all',
    cpuSkipped?: boolean
  ): Promise<void>
  async processFile(
    item: AnalysisQueueItem,
    signal?: AbortSignal,
    phase: 'cpu' | 'gpu' | 'all' = 'all',
    cpuSkipped = false
  ): Promise<CpuPhaseOutcome | void> {
    let tier1FallbackName: string | null = null
    let filePath: string | null = null
    let currentWorkspaceId: number | null | undefined = null
    const asrLeaseBox: { current: { release(): void } | null } = { current: null }
    const host = this.buildHost(lease => {
      asrLeaseBox.current = lease
    })

    try {
      const stage1Outcome = await runStage1IdentityAndCache({
        item,
        signal,
        phase,
        cpuSkipped,
        host,
        initStatements: db => this.initStatements(db),
        onResolvedTarget: info => {
          filePath = info.filePath
          currentWorkspaceId = info.currentWorkspaceId
        }
      })

      if (stage1Outcome.kind === 'terminal') {
        return stage1Outcome.cpuOutcome
      }

      if (stage1Outcome.kind === 'gpu_phase') {
        await runStage3GpuPhase(stage1Outcome.ctx, host, name => {
          tier1FallbackName = name
        })
        return
      }

      const stage1 = stage1Outcome.artifact
      filePath = stage1.filePath
      currentWorkspaceId = stage1.currentWorkspaceId

      const stage2Outcome = await runStage2Perception(stage1, host)
      if (stage2Outcome.kind === 'terminal') {
        return stage2Outcome.cpuOutcome
      }
      const stage2 = stage2Outcome.artifact

      const persistOutcome = await runStage2TagAndPersist(stage1, stage2, host)
      if (persistOutcome.kind === 'terminal') {
        return persistOutcome.cpuOutcome
      }

      await runStage3SerialAiPhase({
        stage1,
        stage2,
        activeLrc: persistOutcome.activeLrc,
        host
      })
    } catch (error: any) {
      return handleProcessFileError({
        error,
        item,
        phase,
        filePath,
        currentWorkspaceId,
        tier1FallbackName,
        host
      })
    } finally {
      asrLeaseBox.current?.release()
      asrLeaseBox.current = null
    }
  }

  async completeAsCpuOnly(
    item: AnalysisQueueItem,
    reason: string,
    terminalKind: 'simple' | 'tier1_fallback',
    signal?: AbortSignal,
    knownFingerprint?: string
  ): Promise<'completed' | 'aborted' | 'already_terminal'> {
    return completeAsCpuOnlyImpl({
      item,
      reason,
      terminalKind,
      signal,
      knownFingerprint,
      updateItemStatus: (itemId, status, progress, error, extra) =>
        this.updateItemStatus(itemId, status, progress, error, extra)
    })
  }

  async saveCloudResultToDB(
    item: AnalysisQueueItem,
    fileFingerprint: string,
    data: any,
    isCloudCache: boolean,
    workspaceId: number
  ): Promise<void> {
    return saveCloudResult(
      item,
      fileFingerprint,
      data,
      isCloudCache,
      workspaceId,
      this.getModelName.bind(this)
    )
  }

  async handleEmptyFile(item: AnalysisQueueItem, workspaceId: number): Promise<void> {
    return handleEmptyFile(item, workspaceId, (id, status, progress, err) =>
      this.updateItemStatus(id, status, progress, err)
    )
  }

  async applyMockResult(itemId: number, filePath: string, workspaceId: number): Promise<boolean> {
    if (
      !(
        (!(typeof __IS_PROD__ !== 'undefined' && __IS_PROD__) && process.env.NODE_ENV === 'test') ||
        (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__)
      )
    ) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[file-processor] 生产环境禁止调用 applyMockResult: ${filePath}`
      )
      return false
    }
    return applyMockResultImpl(this.mockDataRef, itemId, filePath, workspaceId, {
      getCachedIgnoreRules: () => this.getCachedIgnoreRules(),
      updateItemStatus: (id, status, progress, error, extra) =>
        this.updateItemStatus(id, status, progress, error, extra)
    })
  }
}
