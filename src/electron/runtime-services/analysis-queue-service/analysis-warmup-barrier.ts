import path from 'node:path'
import { FileCategory, LogCategory, getFileCategory, logger } from '@firefly/shared'
import type {
  AnalysisMode,
  AnalysisQueueItem,
  BatchWarmupPlan,
  QueueLifecyclePhase,
  ServerCapabilitySnapshot,
  StageReuseDecision,
  WarmupHintCode
} from '@firefly/types'
import { isAiStageEnabled } from '@app/electron/config/analysis-mode'
import type { EffectiveWorkspaceAIConfigResult } from '../system/workspace-analysis-context'
import { StageReusePlanner, resolveTargetProfileAndDim } from './file-processor/stage-reuse-planner'

export const PLAN_CHUNK_SIZE = 256
export const DISPATCH_WINDOW_SIZE = 64
/** Wave 2：热态全就绪快照短 TTL（30s），期间同能力同代际窗口跳过冗余 warmup HTTP 往返 */
export const WARMUP_HOT_TTL_MS = 30_000
/** Ticket 03 (AC-4)：低内存机型（<= 10 GiB）启用消费侧波次槽位驱逐阈值 */
export const LOW_RAM_CONSUMER_EVICT_THRESHOLD_MB = 10_240

/** 256 规划窗模型亲和 4 簇（稳定排序：文本/代码 -> 静态图片 -> 文档 OCR -> 音视频） */
export type MediaAffinityCluster = 'text' | 'image' | 'doc_ocr' | 'media'

const CLUSTER_ORDER: Readonly<Record<MediaAffinityCluster, number>> = {
  text: 0,
  image: 1,
  doc_ocr: 2,
  media: 3
}

/** 各波次独有的可驱逐 tier2/tier3 槽位（不含常驻免驱逐 vision_gemma_aux 与 decision_student_cpu） */
export const CLUSTER_EXCLUSIVE_EVICTABLE_SLOTS: Readonly<
  Record<MediaAffinityCluster, readonly string[]>
> = {
  text: ['text_nsfw_l3'],
  image: ['vision_nsfw', 'vision_magika', 'vision_clip_zh', 'vision_clip_en'],
  doc_ocr: ['ocr_det', 'ocr_rec'],
  media: ['audio_asr', 'audio_m5_tts', 'audio_moss_tts']
}

/** 将队列项稳定归入 4 大亲和簇之一 */
export function classifyMediaAffinityCluster(
  item: AnalysisQueueItem,
  effectiveConfig?: EffectiveWorkspaceAIConfigResult
): MediaAffinityCluster {
  if (item.itemType === 'directory') return 'text'
  const filePath = (item as any).file_path || item.path || item.name || ''
  const cat = getFileCategory(filePath)
  const ext = path.extname(filePath).toLowerCase()
  if (cat === FileCategory.IMAGE) return 'image'
  if (cat === FileCategory.VIDEO || cat === FileCategory.AUDIO) return 'media'
  if (
    (cat === FileCategory.DOCUMENT || OFFICE_EXTS.has(ext)) &&
    (effectiveConfig
      ? effectiveConfig.effectiveParams.enableImageOcr &&
        effectiveConfig.effectiveParams.maxDocumentOcrItems !== 0
      : true)
  ) {
    return 'doc_ocr'
  }
  return 'text'
}

/**
 * 在 256 规划窗内按「文本/代码 -> 静态图片 -> 文档 OCR -> 音视频」稳定划分为 4 个子波次，
 * 保持同簇内部原有相对顺序不变（目录项跟随 text 簇先行入库）。
 */
export function partitionWindowByAffinityClusters(
  items: ReadonlyArray<AnalysisQueueItem>,
  effectiveConfig?: EffectiveWorkspaceAIConfigResult
): AnalysisQueueItem[] {
  if (items.length <= 1) return [...items]
  const buckets: Record<MediaAffinityCluster, AnalysisQueueItem[]> = {
    text: [],
    image: [],
    doc_ocr: [],
    media: []
  }
  for (const item of items) {
    const cluster = classifyMediaAffinityCluster(item, effectiveConfig)
    buckets[cluster].push(item)
  }
  return [...buckets.text, ...buckets.image, ...buckets.doc_ocr, ...buckets.media]
}

export interface ConsumerWaveEvictOutcome {
  evicted: string[]
  skippedBusy: string[]
}

/**
 * 消费侧波次模型驱逐器（Spec §2.4.1 / AC-4）：
 * 在 `totalRamMb <= 10240` 机型上追踪 256 规划窗内各亲和簇的剩余引用计数；
 * 当某一波次最后一个文件在消费侧落盘后（剩余引用归零），best-effort 驱逐该波独有的 tier2/tier3 槽位，
 * 遇 `SkippedBusy` 立即跳过不阻塞下一波。
 */
export class ConsumerSideWaveEvictor {
  private readonly remainingByCluster = new Map<MediaAffinityCluster, number>()
  private readonly evictedClusters = new Set<MediaAffinityCluster>()

  constructor(
    windowItems: ReadonlyArray<AnalysisQueueItem>,
    private readonly totalRamMb: number,
    private readonly effectiveConfig?: EffectiveWorkspaceAIConfigResult,
    private readonly evictSlotsFn?: (slotIds: string[]) => Promise<{
      evicted?: string[]
      skippedBusy?: string[]
    }>
  ) {
    for (const item of windowItems) {
      if (item.itemType === 'directory') continue
      const cluster = classifyMediaAffinityCluster(item, effectiveConfig)
      this.remainingByCluster.set(cluster, (this.remainingByCluster.get(cluster) ?? 0) + 1)
    }
  }

  isEnabled(): boolean {
    return this.totalRamMb > 0 && this.totalRamMb <= LOW_RAM_CONSUMER_EVICT_THRESHOLD_MB
  }

  getRemainingCount(cluster: MediaAffinityCluster): number {
    return this.remainingByCluster.get(cluster) ?? 0
  }

  /**
   * 消费侧完成单文件后调用；若该文件所属波次剩余引用归零且属于低内存机型，
   * 触发该波独有 tier2/tier3 槽位的 best-effort 驱逐。
   */
  async onItemConsumed(item: AnalysisQueueItem): Promise<ConsumerWaveEvictOutcome> {
    if (item.itemType === 'directory') {
      return { evicted: [], skippedBusy: [] }
    }
    const cluster = classifyMediaAffinityCluster(item, this.effectiveConfig)
    const prev = this.remainingByCluster.get(cluster) ?? 0
    const next = Math.max(0, prev - 1)
    this.remainingByCluster.set(cluster, next)

    if (next > 0 || this.evictedClusters.has(cluster) || !this.isEnabled()) {
      return { evicted: [], skippedBusy: [] }
    }
    this.evictedClusters.add(cluster)

    // 计算仍在后续未完成波次中仍需使用的槽位，避免误驱逐共享槽位
    const stillNeededSlots = new Set<string>()
    for (const [otherCluster, count] of this.remainingByCluster.entries()) {
      if (count > 0 && otherCluster !== cluster) {
        for (const s of CLUSTER_EXCLUSIVE_EVICTABLE_SLOTS[otherCluster]) {
          stillNeededSlots.add(s)
        }
      }
    }
    const candidateSlots = CLUSTER_EXCLUSIVE_EVICTABLE_SLOTS[cluster].filter(
      s => !stillNeededSlots.has(s)
    )
    if (candidateSlots.length === 0 || !this.evictSlotsFn) {
      return { evicted: [], skippedBusy: [] }
    }

    try {
      const res = await this.evictSlotsFn(candidateSlots)
      return {
        evicted: res?.evicted ?? [],
        skippedBusy: res?.skippedBusy ?? []
      }
    } catch (err) {
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[ConsumerSideWaveEvictor] 波次 ${cluster} 槽位 best-effort 驱逐异常（已跳过）:`,
        err
      )
      return { evicted: [], skippedBusy: candidateSlots }
    }
  }
}

export { CLUSTER_ORDER }

const OFFICE_EXTS = new Set([
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.wps',
  '.et',
  '.dps',
  '.pdf'
])

function createAbortError(): Error {
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

export function isWarmupAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: string; code?: string; message?: string }
  return e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.message === 'Aborted'
}

/**
 * 批次规划会话状态（Spec §2.1 / §3.1）
 * - 维护单一权威复用规划映射 `decisions`（按 256 项增量 SQL+向量批量探活填充）
 * - 保证派发给 `deriveWindowWarmupPlan` 与 `runParallel` 的 `windowItems` (K<=64) 100% 同源
 */
export function buildWarmupConfigSignature(
  effectiveConfig: EffectiveWorkspaceAIConfigResult,
  profileInfo = resolveTargetProfileAndDim()
): string {
  const p = effectiveConfig.effectiveParams
  const c = effectiveConfig.capabilities
  return [
    profileInfo.profile,
    profileInfo.targetDim,
    p.analysisMode,
    p.reuseBasicAnalysisData ? '1' : '0',
    p.enableImageOcr ? '1' : '0',
    p.ocrModelSize,
    p.maxDocumentOcrItems,
    p.enableOfficeCover ? '1' : '0',
    c.videoVisualAnalysisEnabled ? '1' : '0',
    p.videoFrameQuotaMax,
    p.videoSoftTokenBudget ?? 140,
    p.videoCutSensitivity ?? 'medium',
    p.videoAnalyzeDurationSec ?? 0,
    c.nsfwEffectivelyEnabled ? '1' : '0',
    c.asrEffectivelyEnabled ? '1' : '0',
    p.videoAsrDurationSec,
    p.audioAnalysisDurationSec
  ].join('|')
}

export class BatchPlanSession {
  readonly decisions = new Map<number, StageReuseDecision>()
  private plannedWorkspaceId: number | null = null
  private plannedConfigSignature: string | null = null
  private plannedRevision = 0

  invalidateItem(itemId: number): void {
    this.decisions.delete(itemId)
  }

  invalidateItems(itemIds: ReadonlyArray<number>): void {
    for (const id of itemIds) {
      this.decisions.delete(id)
    }
  }

  clear(): void {
    this.decisions.clear()
    this.plannedWorkspaceId = null
    this.plannedConfigSignature = null
    this.plannedRevision += 1
  }

  getDecision(itemId: number): StageReuseDecision | undefined {
    return this.decisions.get(itemId)
  }

  /**
   * 为窗口前端切片 (`<= 256` 项) 补齐规划决策；若工作区或配置签名变化则先清空旧决策。
   */
  async planChunkForWindow(
    db: any,
    workspaceId: number,
    pendingItems: ReadonlyArray<AnalysisQueueItem>,
    effectiveConfig: EffectiveWorkspaceAIConfigResult,
    plannerFn: typeof StageReusePlanner.planBatch = StageReusePlanner.planBatch,
    configSignature: string = buildWarmupConfigSignature(effectiveConfig)
  ): Promise<void> {
    if (
      (this.plannedWorkspaceId !== null && this.plannedWorkspaceId !== workspaceId) ||
      (this.plannedConfigSignature !== null && this.plannedConfigSignature !== configSignature)
    ) {
      this.decisions.clear()
    }
    this.plannedWorkspaceId = workspaceId
    this.plannedConfigSignature = configSignature

    const unplanned = pendingItems
      .filter(item => item.itemType !== 'directory' && !this.decisions.has(item.id))
      .slice(0, PLAN_CHUNK_SIZE)

    if (unplanned.length === 0 || !db) return

    try {
      const planned = await plannerFn(db, workspaceId, unplanned, effectiveConfig)
      for (const [id, decision] of planned.entries()) {
        this.decisions.set(id, decision)
      }
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        '[BatchPlanSession] 批量复用规划异常，回退逐项未规划路径:',
        err
      )
    }
  }

  /**
   * 抽取下一个同源执行窗口（K <= 64）：严格保持排队顺序，共享给 `deriveWindowWarmupPlan` 与 `runParallel`。
   */
  takeWindow(
    pendingItems: ReadonlyArray<AnalysisQueueItem>,
    limit = DISPATCH_WINDOW_SIZE
  ): AnalysisQueueItem[] {
    if (pendingItems.length === 0) return []
    return pendingItems.slice(0, Math.max(1, limit))
  }

  /**
   * 256 规划窗模型亲和子波次切分（Spec §2.4.1 / AC-4）：
   * 先取前 256 项规划窗按 4 大亲和簇稳定重排，再截取前 `limit`（默认 64）项派发。
   */
  takeAffinityWindow(
    pendingItems: ReadonlyArray<AnalysisQueueItem>,
    effectiveConfig?: EffectiveWorkspaceAIConfigResult,
    limit = DISPATCH_WINDOW_SIZE
  ): AnalysisQueueItem[] {
    if (pendingItems.length === 0) return []
    const planSlice = pendingItems.slice(0, PLAN_CHUNK_SIZE)
    const clustered = partitionWindowByAffinityClusters(planSlice, effectiveConfig)
    return clustered.slice(0, Math.max(1, limit))
  }
}

/**
 * 基于当前 K<=64 执行窗口内「实际需要进入 CPU/AI 的文件」推导精确预热能力向量（Spec §2.1 / §3.1）。
 * 跳过项（`skipCpu === true`）绝不拉起多余 OCR/视觉/ASR 塔。
 */
export function deriveWindowWarmupPlan(
  windowItems: ReadonlyArray<AnalysisQueueItem>,
  decisions: ReadonlyMap<number, StageReuseDecision>,
  effectiveConfig: EffectiveWorkspaceAIConfigResult,
  options: {
    aiServiceMode: string
    isCpuEngine: boolean
    isParallelDispatch: boolean
  }
): BatchWarmupPlan {
  let needsVisionTower = false
  let needsNsfw = false
  let needsImageOcr = false
  let needsAsr = false
  let needsStage3Ai = false

  const analysisMode = effectiveConfig.effectiveParams.analysisMode
  const aiStageEnabled = isAiStageEnabled(analysisMode)

  for (const item of windowItems) {
    if (item.itemType === 'directory') continue
    if (aiStageEnabled) {
      needsStage3Ai = true
    }

    const decision = decisions.get(item.id)
    if (decision?.skipCpu) continue

    const filePath = (item as any).file_path || item.path || item.name || ''
    const cat = getFileCategory(filePath)
    const ext = path.extname(filePath).toLowerCase()

    if (cat === FileCategory.IMAGE) {
      needsVisionTower = true
      if (effectiveConfig.capabilities.nsfwEffectivelyEnabled) {
        needsNsfw = true
      }
      if (effectiveConfig.effectiveParams.enableImageOcr) {
        needsImageOcr = true
      }
    } else if (cat === FileCategory.VIDEO) {
      if (effectiveConfig.capabilities.videoVisualAnalysisEnabled) {
        needsVisionTower = true
        if (effectiveConfig.capabilities.nsfwEffectivelyEnabled) {
          needsNsfw = true
        }
        if (effectiveConfig.effectiveParams.enableImageOcr) {
          needsImageOcr = true
        }
      }
      if (
        effectiveConfig.capabilities.asrEffectivelyEnabled &&
        effectiveConfig.effectiveParams.videoAsrDurationSec > 0
      ) {
        needsAsr = true
      }
    } else if (cat === FileCategory.AUDIO) {
      if (
        effectiveConfig.capabilities.asrEffectivelyEnabled &&
        effectiveConfig.effectiveParams.audioAnalysisDurationSec > 0
      ) {
        needsAsr = true
      }
    } else if (
      (cat === FileCategory.DOCUMENT || OFFICE_EXTS.has(ext)) &&
      effectiveConfig.effectiveParams.enableImageOcr &&
      effectiveConfig.effectiveParams.maxDocumentOcrItems !== 0
    ) {
      needsImageOcr = true
    }
  }

  const ocrSizeRaw = effectiveConfig.effectiveParams.ocrModelSize
  const ocrModelSize: 'tiny' | 'small' | undefined = needsImageOcr
    ? ocrSizeRaw === 'small'
      ? 'small'
      : 'tiny'
    : undefined

  // OD-2 正交兼容：`local` 并行模式下 stage3AiMode 为 null（保持非阻塞与 Stage 1/2 并发预热），
  // 仅 cpu / 串行单轨非 simple 模式下同步预热 Stage 3
  const stage3AiMode: AnalysisMode | null =
    needsStage3Ai &&
    (!options.isParallelDispatch || options.isCpuEngine || options.aiServiceMode === 'cpu')
      ? analysisMode
      : null

  return {
    textAndLexicon: true,
    visionTower: needsVisionTower,
    nsfwDetector: needsNsfw,
    imageOcr: needsImageOcr,
    ...(ocrModelSize ? { ocrModelSize } : {}),
    asrModule: needsAsr,
    stage3AiMode
  }
}

/**
 * Spec §2.1 #1：`hintCode` 完全由本次 `BatchWarmupPlan` 决定，不随缓存快照摆动。
 */
export function resolveWarmupHintCode(plan: BatchWarmupPlan): WarmupHintCode {
  const requestsHeavyModel =
    plan.visionTower ||
    plan.nsfwDetector ||
    plan.imageOcr ||
    plan.asrModule ||
    plan.stage3AiMode !== null

  return requestsHeavyModel ? 'loading_models' : 'preparing'
}

export function hasUnreadyRequestedCapability(
  plan: BatchWarmupPlan,
  snapshot: ServerCapabilitySnapshot | null,
  embeddingProfile: string
): boolean {
  return (
    !snapshot ||
    snapshot.embeddingProfile !== embeddingProfile ||
    (plan.visionTower && !snapshot.visionReady) ||
    (plan.nsfwDetector && !snapshot.nsfwReady) ||
    (plan.imageOcr && plan.ocrModelSize !== snapshot.lastOcrSize) ||
    (plan.asrModule && !snapshot.asrReady) ||
    (plan.stage3AiMode !== null && !snapshot.cpuStage3Ready)
  )
}

export interface WarmupBarrierDeps {
  warmupOmniEngine: (
    plan: BatchWarmupPlan,
    signal: AbortSignal
  ) => Promise<{
    ready: boolean
    visionReady: boolean
    nsfwReady: boolean
    ocrReady: boolean
  } | null>
  warmupAsrModule: (signal: AbortSignal) => Promise<boolean>
  acquireAsrLease: () => { release: () => void }
  acquireStage3Capability: (mode: AnalysisMode, signal: AbortSignal) => Promise<boolean>
  getCurrentEmbeddingProfile: () => string
  /** 可选 Omni 进程代际（重启后递增），变更时立即失效热态 TTL 缓存 */
  getOmniGeneration?: () => number
  /** 热态全就绪快照 TTL（默认 30_000ms，设为 0 可禁用节流） */
  hotTtlMs?: number
  delayedUiThresholdMs?: number
}

export interface WarmupBarrierResult {
  asrLease: { release: () => void } | null
  phaseEnteredWarmingUp: boolean
  hintCode: WarmupHintCode
}

/**
 * 批量分析预热栅栏（Spec §2.1 / §3.1）：
 * - 300ms 延迟触发 `warming_up` UI 相位（热驻留零闪烁直通 `'analyzing'`）
 * - Omni / ASR / Stage 3 Fail-Open 放行，绝不因模型缺失卡死队列；Abort 立即上抛抢占
 * - 含 ASR 窗口在全窗口期持有 `asrLease`，窗口结束后由调用方释放并进入 coordinator 5s 宽限期
 */
export class AnalysisWarmupBarrier {
  private lastSnapshot: ServerCapabilitySnapshot | null = null
  private lastWarmupAt = 0
  private lastOmniGeneration: number | undefined = undefined

  getSnapshot(): ServerCapabilitySnapshot | null {
    return this.lastSnapshot
  }

  resetSnapshot(): void {
    this.lastSnapshot = null
    this.lastWarmupAt = 0
    this.lastOmniGeneration = undefined
  }

  async run(
    plan: BatchWarmupPlan,
    signal: AbortSignal,
    deps: WarmupBarrierDeps,
    onPhaseChange: (phase: QueueLifecyclePhase, hintCode?: WarmupHintCode) => void
  ): Promise<WarmupBarrierResult> {
    if (signal.aborted) {
      throw createAbortError()
    }

    const embeddingProfile = deps.getCurrentEmbeddingProfile()
    const omniGen = deps.getOmniGeneration?.()
    const omniGenChanged =
      omniGen !== undefined &&
      this.lastOmniGeneration !== undefined &&
      omniGen !== this.lastOmniGeneration
    if (omniGenChanged) {
      this.lastSnapshot = null
      this.lastWarmupAt = 0
    }

    const hintCode = resolveWarmupHintCode(plan)
    const needsImmediateWarmupUi = hasUnreadyRequestedCapability(
      plan,
      this.lastSnapshot,
      embeddingProfile
    )

    // Wave 2：热态全就绪 30s 短 TTL 节流——能力全部就绪且 Omni 代际未变时跳过冗余 /api/v1/engine/warmup 往返
    const hotTtlMs = deps.hotTtlMs ?? WARMUP_HOT_TTL_MS
    if (
      !needsImmediateWarmupUi &&
      hotTtlMs > 0 &&
      this.lastWarmupAt > 0 &&
      Date.now() - this.lastWarmupAt < hotTtlMs
    ) {
      const asrLease = plan.asrModule ? deps.acquireAsrLease() : null
      return {
        asrLease,
        phaseEnteredWarmingUp: false,
        hintCode
      }
    }

    const delayMs = deps.delayedUiThresholdMs ?? 300

    let phaseEnteredWarmingUp = false
    let settled = false
    let asrLease: { release: () => void } | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    if (needsImmediateWarmupUi) {
      phaseEnteredWarmingUp = true
      onPhaseChange('warming_up', hintCode)
    } else {
      timer = setTimeout(() => {
        if (!settled && !signal.aborted) {
          phaseEnteredWarmingUp = true
          onPhaseChange('warming_up', hintCode)
        }
      }, delayMs)
      timer.unref?.()
    }

    try {
      let nextVisionReady = this.lastSnapshot?.visionReady ?? false
      let nextNsfwReady = this.lastSnapshot?.nsfwReady ?? false
      let nextLastOcrSize = this.lastSnapshot?.lastOcrSize
      let nextAsrReady = this.lastSnapshot?.asrReady ?? false
      let nextCpuStage3Ready = this.lastSnapshot?.cpuStage3Ready ?? false

      const tasks: Promise<void>[] = []

      // 1. Omni /api/v1/engine/warmup（Fail-Open；失败或非 2xx 时将所请求能力复位为未就绪）
      const resetRequestedOmniCaps = () => {
        if (plan.visionTower) nextVisionReady = false
        if (plan.nsfwDetector) nextNsfwReady = false
        if (plan.imageOcr) nextLastOcrSize = undefined
      }
      tasks.push(
        (async () => {
          try {
            const res = await deps.warmupOmniEngine(plan, signal)
            if (res) {
              if (plan.visionTower) nextVisionReady = res.visionReady
              if (plan.nsfwDetector) nextNsfwReady = res.nsfwReady
              if (plan.imageOcr) {
                nextLastOcrSize = res.ocrReady ? plan.ocrModelSize : undefined
              }
            } else {
              resetRequestedOmniCaps()
            }
          } catch (err) {
            if (isWarmupAbortError(err, signal)) throw err
            resetRequestedOmniCaps()
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              '[WarmupBarrier] Omni 预热失败，Fail-Open 放行:',
              err
            )
          }
        })()
      )

      // 2. 跨窗口 ASR 租约与模块预拉起（Fail-Open）
      if (plan.asrModule) {
        asrLease = deps.acquireAsrLease()
        tasks.push(
          (async () => {
            try {
              const ok = await deps.warmupAsrModule(signal)
              nextAsrReady = ok
            } catch (err) {
              if (isWarmupAbortError(err, signal)) throw err
              nextAsrReady = false
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                '[WarmupBarrier] ASR 模块预热失败，Fail-Open 放行:',
                err
              )
            }
          })()
        )
      }

      // 3. 仅 cpu / 串行非 simple 模式同步预热 Stage 3（local 并行下 stage3AiMode === null）
      if (plan.stage3AiMode !== null) {
        const mode = plan.stage3AiMode
        tasks.push(
          (async () => {
            try {
              nextCpuStage3Ready = await deps.acquireStage3Capability(mode, signal)
            } catch (err) {
              if (isWarmupAbortError(err, signal)) throw err
              nextCpuStage3Ready = false
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                '[WarmupBarrier] Stage 3 预热失败，Fail-Open 放行:',
                err
              )
            }
          })()
        )
      }

      await Promise.all(tasks)

      if (signal.aborted) {
        throw createAbortError()
      }

      this.lastSnapshot = {
        embeddingProfile,
        ...(nextLastOcrSize ? { lastOcrSize: nextLastOcrSize } : {}),
        visionReady: nextVisionReady,
        nsfwReady: nextNsfwReady,
        asrReady: nextAsrReady,
        cpuStage3Ready: nextCpuStage3Ready
      }
      this.lastWarmupAt = Date.now()
      this.lastOmniGeneration = omniGen

      return {
        asrLease,
        phaseEnteredWarmingUp,
        hintCode
      }
    } catch (err) {
      asrLease?.release()
      asrLease = null
      throw err
    } finally {
      settled = true
      if (timer) clearTimeout(timer)
    }
  }
}
