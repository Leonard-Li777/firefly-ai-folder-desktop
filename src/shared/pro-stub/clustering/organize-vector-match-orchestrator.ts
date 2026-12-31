import type Database from 'better-sqlite3'
import type {
  PathCosineService,
  CalculateFilePathsCosineRequest,
  CalculateFilePathsCosineResponse,
  FileMetaItem,
  FilePathScoreResult,
  MediaDomainKey,
  PathCandidateHit
} from '@firefly/core-engine'
import type { ConfigOrchestrator } from '@/electron/config/config-orchestrator'
import type { OmniService } from '@runtime/system/omni-service'
import type { omniClient } from '@/electron/services/omni-client'
import type { FileSemanticRepresentationService } from '@runtime/filesystem/file-semantic-representation-service'
import type { UniversalDecisionRouter } from '@runtime/ai/universal-decision-router'
import type { TipAdapterSidecar, TipAdapterSidecarStore } from '@pro/decision/decision-tip-adapter'
import type { DecisionTrace, UserFeedbackStore } from '@runtime/ai/decision-trace-and-feedback'
import type { SuperNodeAndGraphSmoothingOptions } from '@pro/decision/decision-super-node-and-graph-smoothing'

/**
 * 开源构建最小降级存根（`@pro/clustering/organize-vector-match-orchestrator`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export const DECISION_ORGANIZE_GRAY_TOP1_THRESHOLD = 0.6
export const DECISION_ORGANIZE_LISTWISE_GRAY_TOP1_THRESHOLD = 0.85
export const DECISION_ORGANIZE_GRAY_MARGIN_THRESHOLD = 0.06
export const DECISION_ORGANIZE_MIN_CONFIDENCE = 0.6
export const DECISION_ORGANIZE_VETO_VECTOR_THRESHOLD = 0.6
export const DECISION_ORGANIZE_VETO_ESCAPE_PROB_MIN = 0.55
export const DECISION_ORGANIZE_HIGH_CONF_VETO_ESCAPE_PROB_MIN = 0.85
export const DECISION_ORGANIZE_LISTWISE_VETO_ESCAPE_PROB_MIN = 0.4
export const DECISION_ORGANIZE_LISTWISE_VETO_MARGIN_MIN = 0.1
export const DECISION_ORGANIZE_REVIEW_TOP1_MIN = 0.35
export const DECISION_ORGANIZE_REVIEW_MARGIN_MIN = 0.12
export const DECISION_ORGANIZE_BATCH_SIZE = 12
export const DECISION_ORGANIZE_BATCH_TIMEOUT_MS = 1500
export const DECISION_ORGANIZE_GLOBAL_BUDGET_MS = 6000
export const DECISION_ORGANIZE_TOTAL_BUDGET_MS = 6000
export const DECISION_ORGANIZE_GLOBAL_MAX_GRAY_ITEMS = 120
export const DECISION_ORGANIZE_LISTWISE_MAX_GRAY_ITEMS = 500
export const DECISION_ORGANIZE_MAX_ITEMS_PER_CHUNK = 60
export const DECISION_ORGANIZE_DEGRADED_MAX_GRAY_ITEMS = 24
export const DECISION_ORGANIZE_MAX_CANDIDATES = 11

export interface DecisionTaskFrozenSnapshot {
  reviewAdoptionGatePassed: boolean
  calibrationsSha256: string
  effectiveSupportsSharedOptionEmbs: boolean
  effectiveMaxSeqLen: number
  manifestTemplateVersion: string
  actualTemplateVersion: string
  templateVersion: string
  degraded: boolean
  maxGrayItems: number
}

export function resolveDecisionTaskFrozenSnapshot(
  input: Partial<DecisionTaskFrozenSnapshot> = {},
  requestedMaxItems?: number
): DecisionTaskFrozenSnapshot {
  const manifestTemplateVersion = input.manifestTemplateVersion ?? 'v1.5'
  const actualTemplateVersion = input.actualTemplateVersion ?? manifestTemplateVersion
  const maxGrayItems =
    typeof requestedMaxItems === 'number' &&
    Number.isFinite(requestedMaxItems) &&
    requestedMaxItems > 0
      ? Math.min(Math.floor(requestedMaxItems), DECISION_ORGANIZE_DEGRADED_MAX_GRAY_ITEMS)
      : DECISION_ORGANIZE_DEGRADED_MAX_GRAY_ITEMS
  return Object.freeze({
    reviewAdoptionGatePassed: false,
    calibrationsSha256: input.calibrationsSha256 ?? 'uncalibrated',
    effectiveSupportsSharedOptionEmbs: false,
    effectiveMaxSeqLen:
      typeof input.effectiveMaxSeqLen === 'number' && Number.isFinite(input.effectiveMaxSeqLen)
        ? input.effectiveMaxSeqLen
        : 0,
    manifestTemplateVersion,
    actualTemplateVersion,
    templateVersion: 'v1.0',
    degraded: true,
    maxGrayItems
  })
}

export interface NormalizedFullCandidateProbs {
  top1Key: string
  top1Prob: number
  top2Prob: number
  escapeProb: number
}

export function extractNormalizedFullCandidateProbs(
  _dist: Record<string, number> | undefined,
  _nonEscapeKeys: readonly string[],
  _escapeKey?: string
): NormalizedFullCandidateProbs | null {
  return null
}

export interface DecisionOrganizeArbitrationOptions {
  grayTop1Threshold?: number
  grayMarginThreshold?: number
  minConfidence?: number
  vetoVectorThreshold?: number
  batchSize?: number
  batchTimeoutMs?: number
  totalBudgetMs?: number
  globalDecisionBudgetMs?: number
  dispatchDeadlineMs?: number
  maxItems?: number
  maxItemsPerChunk?: number
  maxCandidates?: number
  frozenSnapshot?: Partial<DecisionTaskFrozenSnapshot>
  reviewAdoptionGatePassed?: boolean
  templateKeywordsMap?: Record<string, readonly string[] | string[]>
  router?: UniversalDecisionRouter
  workspaceId?: number | string
  tipAdapterSidecar?: TipAdapterSidecar | null
  tipAdapterStore?: TipAdapterSidecarStore
  userFeedbackStore?: UserFeedbackStore
  fileVectorsByFileId?: ReadonlyMap<number, readonly number[]>
  embeddingModelId?: string
  embeddingEpoch?: string
  superNodeAndSmoothing?: SuperNodeAndGraphSmoothingOptions
  decisionTraceOut?: Map<number, DecisionTrace>
  onProgress?: (completedGrayItems: number, totalGrayItems: number) => void
}

export interface DecisionOrganizeArbitrationStats {
  grayItems: number
  arbitrated: number
  flipped: number
  vetoed: number
  elapsedMs: number
}

export async function arbitrateOrganizeGrayZoneWithDecision(
  _fileIds: number[],
  _results: Record<number, FilePathScoreResult>,
  _matches: Record<number, PathCandidateHit[]>,
  _fileMetaMap: Record<number, FileMetaItem>,
  _options: DecisionOrganizeArbitrationOptions = {}
): Promise<DecisionOrganizeArbitrationStats> {
  return {
    grayItems: 0,
    arbitrated: 0,
    flipped: 0,
    vetoed: 0,
    elapsedMs: 0
  }
}

export class BoundedLruCache<K, V> {
  private readonly store = new Map<K, V>()

  constructor(private readonly maxSize: number) {}

  get size(): number {
    return this.store.size
  }

  get(key: K): V | undefined {
    return this.store.get(key)
  }

  set(key: K, value: V): void {
    if (this.store.size >= this.maxSize && !this.store.has(key)) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey !== undefined) this.store.delete(oldestKey)
    }
    this.store.set(key, value)
  }

  clear(): void {
    this.store.clear()
  }
}

export interface OrganizeVectorMatchDeps {
  getDb?: () => Database.Database | null | undefined
  getOmniService?: () => typeof OmniService.prototype
  getOmniClient?: () => typeof omniClient
  getConfig?: () => ConfigOrchestrator
  getCosineService?: () => PathCosineService
  createSemanticService?: (db: Database.Database) => FileSemanticRepresentationService
}

export interface CosineStreamProgressEvent {
  taskId: string
  batchSeq: number
  phase: 'prepare' | 'matching'
  processedFiles: number
  totalFiles: number
}

export interface OrganizeVectorMatchExecuteOptions {
  taskId?: string
  signal?: AbortSignal
  waitIfPaused?: () => Promise<void>
  onStreamProgress?: (progress: CosineStreamProgressEvent) => void
  onChunkResult?: (chunk: {
    batchSeq: number
    fileIds: number[]
    matches: Record<number, PathCandidateHit[]>
    results: Record<number, FilePathScoreResult>
  }) => void
  chunkSize?: number
  yieldIntervalFiles?: number
  yieldIntervalMs?: number
  tipAdapterStore?: TipAdapterSidecarStore
  userFeedbackStore?: UserFeedbackStore
  decisionTraceOut?: Map<number, DecisionTrace>
  onDecisionTraces?: (
    entries: Array<{ fileId: number; recommendedFolder: string; serializedTrace: string }>
  ) => void
}

export const FILE_VECTOR_CACHE_VERSION = 2

export function buildFileVectorCacheKey(
  fingerprint: string,
  profile: string,
  dim: number,
  version: number = FILE_VECTOR_CACHE_VERSION
): string {
  return `v${version}:${fingerprint}:${profile}:${dim}`
}

export class OrganizeVectorMatchOrchestrator {
  public readonly fileVectorCacheVersion = FILE_VECTOR_CACHE_VERSION
  public readonly fileVectorCache = new BoundedLruCache<string, number[]>(0)
  public readonly pathVectorCache = new BoundedLruCache<string, number[]>(0)

  constructor(_deps: OrganizeVectorMatchDeps = {}) {}

  public buildBilingualMediaDomainKeywords(
    _db: Database.Database | null | undefined,
    _locale: string
  ): Partial<Record<MediaDomainKey, string[]>> {
    return {}
  }

  public materializePresetTemplateKeywords(
    _db: Database.Database | null | undefined,
    _locale: string,
    _candidatePaths: string[],
    callerTemplateKeywordsMap?: Record<string, string[]>
  ): Record<string, string[]> {
    return callerTemplateKeywordsMap ? { ...callerTemplateKeywordsMap } : {}
  }

  public async execute(
    request: CalculateFilePathsCosineRequest & { force?: boolean },
    _onProgress?: (currentStep: number, totalSteps: number, message: string) => void,
    _options?: OrganizeVectorMatchExecuteOptions
  ): Promise<CalculateFilePathsCosineResponse> {
    return {
      success: false,
      results: {},
      matches: {},
      totalFiles: Array.isArray(request.fileIds) ? request.fileIds.length : 0,
      processedFiles: 0,
      durationMs: 0,
      error: 'PRO_FEATURE_UNAVAILABLE'
    } as unknown as CalculateFilePathsCosineResponse
  }
}

export const organizeVectorMatchOrchestrator = new OrganizeVectorMatchOrchestrator()
