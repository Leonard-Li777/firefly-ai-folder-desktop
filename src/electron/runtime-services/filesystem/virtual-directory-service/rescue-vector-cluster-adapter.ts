import { LogCategory, logger } from '@firefly/shared'
import type {
  ClusterUnclassifiedFilesFn,
  ConfigKey,
  RescueVectorClusterResult
} from '@firefly/types'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { omniService, type OmniClusterDocument } from '../../system/omni-service'
import { omniClient, ENCODER_FILTER_GEMMA } from '../../../services/omni-client'

const TOTAL_BUDGET_MS = 5000
const MIN_REMAINING_BUDGET_MS = 500
const GET_VECTORS_CHUNK_SIZE = 200
const GET_VECTORS_SINGLE_TIMEOUT_MS = 3000
const MAX_CONCURRENCY = 2
const FAILURE_THRESHOLD = 2
const COOLDOWN_MS = 60_000
const MAX_INPUT_DOCS = 1000
const GEMMA_MRL_DIMS = new Set([256, 512, 768])

export interface RescueVectorClusterAdapterDeps {
  isOmniReady?: () => boolean
  clusterDocuments?: typeof omniService.clusterDocuments
  getVectors?: typeof omniClient.getVectors
  getConfigValue?: <T>(key: string) => T | undefined
  now?: () => number
}

/**
 * 创建实例级向量微簇找补适配器（零模块级隐式全局状态，便于单测隔离）：
 * - 实时检查 omniService.isReady()（零冷启动阻塞）；
 * - 并发槽位 <= 2，满载 fail-fast 返回 null（不排队、不计入失败次数）；
 * - 单一 5,000ms 总预算贯穿 gemma_unified 分片 getVectors 与 clusterDocuments；
 * - 连续 2 次非取消失败/超时进入 60s 冷却；用户主动 AbortSignal 绝不污染熔断器。
 */
export function createRescueVectorClusterAdapter(
  deps?: RescueVectorClusterAdapterDeps
): ClusterUnclassifiedFilesFn {
  let activeCount = 0
  let consecutiveFailures = 0
  let cooldownUntil = 0

  const isOmniReady = deps?.isOmniReady ?? (() => Boolean(omniService.isReady?.()))
  const callClusterDocuments =
    deps?.clusterDocuments ??
    ((opts, timeoutMs, skipEnsureRunning, signal) =>
      omniService.clusterDocuments(opts, timeoutMs, skipEnsureRunning, signal))
  const callGetVectors =
    deps?.getVectors ??
    ((fps, dim, timeoutMs, opts) => omniClient.getVectors(fps, dim, timeoutMs, opts))
  const getConfigValue =
    deps?.getConfigValue ??
    (<T,>(key: string) => ConfigOrchestrator.getInstance().getValue<T>(key as ConfigKey))
  const now = deps?.now ?? (() => Date.now())

  const recordFailure = (reason: string, err?: unknown) => {
    consecutiveFailures++
    if (consecutiveFailures >= FAILURE_THRESHOLD) {
      cooldownUntil = now() + COOLDOWN_MS
      consecutiveFailures = 0
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[rescue-vector-cluster] 连续失败达到阈值 (${reason})，进入 ${COOLDOWN_MS}ms 冷却期`,
        err
      )
    } else {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[rescue-vector-cluster] 向量微簇聚类降级 (${reason})`,
        err
      )
    }
  }

  return async ({ documents, maxClusterSize, minClusterSize, maxClusters, signal }) => {
    if (signal?.aborted) return null
    if (!documents || documents.length < minClusterSize) return null
    if (now() < cooldownUntil) {
      logger.info(LogCategory.FILE_ORGANIZATION, '[rescue-vector-cluster] 处于 60s 冷却期内，跳过向量微簇')
      return null
    }
    // 实时检查 Omni 就绪态（消除 TOCTOU；未就绪不计入失败熔断）
    if (!isOmniReady()) {
      logger.info(LogCategory.FILE_ORGANIZATION, '[rescue-vector-cluster] Omni 未就绪，降级规则微簇')
      return null
    }
    // 并发槽位 <= 2，满载 fail-fast 不排队且不污染熔断器
    if (activeCount >= MAX_CONCURRENCY) {
      logger.info(LogCategory.FILE_ORGANIZATION, '[rescue-vector-cluster] 并发槽位已满，降级规则微簇')
      return null
    }

    activeCount++
    const deadline = now() + TOTAL_BUDGET_MS

    try {
      const rawProfile = getConfigValue<unknown>('AI_EMBEDDING_PROFILE')
      const configuredProfile = String(rawProfile ?? 'classic_light').toLowerCase()
      const isGemma = configuredProfile.includes('gemma')
      const embeddingProfile = isGemma ? 'gemma_unified' : 'classic_light'
      const parsedDim = Number(getConfigValue<unknown>('EMBEDDING_MRL_DIMENSION'))
      const embeddingDim = isGemma ? (GEMMA_MRL_DIMS.has(parsedDim) ? parsedDim : 512) : 384

      let candidateDocs = documents.slice(0, MAX_INPUT_DOCS)

      // gemma_unified 档位下先按单一 5s 预算分片校验 encoderId（includeVectors: false 跳过大浮点传输），严禁跨编码器混算
      if (isGemma) {
        const allowedEncoders = new Set<number>(ENCODER_FILTER_GEMMA)
        const validFingerprints = new Set<string>()

        for (let i = 0; i < candidateDocs.length; i += GET_VECTORS_CHUNK_SIZE) {
          if (signal?.aborted) return null
          const remainingMs = deadline - now()
          if (remainingMs < MIN_REMAINING_BUDGET_MS) {
            recordFailure('gemma_getVectors_budget_exhausted')
            return null
          }

          const slice = candidateDocs.slice(i, i + GET_VECTORS_CHUNK_SIZE)
          const resp = await callGetVectors(
            slice.map(d => d.fingerprint),
            embeddingDim,
            Math.min(remainingMs, GET_VECTORS_SINGLE_TIMEOUT_MS),
            { includeVectors: false, signal }
          )
          if (signal?.aborted) return null
          if (!resp || !Array.isArray(resp.vectors)) {
            recordFailure('gemma_getVectors_empty_response')
            return null
          }
          for (const item of resp.vectors) {
            if (item?.fileFingerprint && allowedEncoders.has(item.encoderId)) {
              validFingerprints.add(item.fileFingerprint)
            }
          }
        }

        const totalBeforeFilter = candidateDocs.length
        candidateDocs = candidateDocs.filter(d => validFingerprints.has(d.fingerprint))
        // 过滤后不足最小成簇数，直接短路返回空簇并重置失败计数（避免误伤熔断器）
        if (candidateDocs.length < minClusterSize) {
          logger.info(
            LogCategory.FILE_ORGANIZATION,
            `[rescue-vector-cluster] gemma_unified:${embeddingDim} 同源向量不足，短路回退规则微簇 (input=${totalBeforeFilter}, valid=${candidateDocs.length})`
          )
          consecutiveFailures = 0
          return { clusters: [], unclassifiedFingerprints: [], durationMs: 0 }
        }
      }

      if (signal?.aborted) return null
      const remainingMs = deadline - now()
      if (remainingMs < MIN_REMAINING_BUDGET_MS) {
        recordFailure('cluster_budget_exhausted')
        return null
      }

      const omniDocs: OmniClusterDocument[] = candidateDocs.map(d => ({
        fingerprint: d.fingerprint,
        embedding: [],
        keywords: d.keywords
      }))

      const res = await callClusterDocuments(
        {
          documents: omniDocs,
          embeddingProfile,
          embeddingDim,
          maxDepth: 1,
          maxLeafSize: maxClusterSize,
          minClusterSize,
          maxRootDirectories: maxClusters,
          clusteringMode: 'balanced',
          namingStrategy: 'keyword_consensus',
          allowSingleFallbackCluster: false
        },
        remainingMs,
        true,
        signal
      )

      if (signal?.aborted) return null
      if (!res && !isOmniReady()) return null
      if (!res || !res.success || !res.result || !Array.isArray(res.result.clusters)) {
        recordFailure('clusterDocuments_unsuccessful', res?.error)
        return null
      }

      consecutiveFailures = 0
      const mapped: RescueVectorClusterResult = {
        clusters: res.result.clusters.map(c => ({
          fingerprints: c.fingerprints || [],
          topicHint: c.folderName
        })),
        unclassifiedFingerprints: res.result.unclassifiedFiles,
        durationMs: res.result.durationMs
      }
      return mapped
    } catch (err) {
      if (signal?.aborted) return null
      recordFailure('unexpected_exception', err)
      return null
    } finally {
      activeCount = Math.max(0, activeCount - 1)
    }
  }
}
