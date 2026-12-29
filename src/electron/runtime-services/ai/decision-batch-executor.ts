/**
 * Universal Decision T4 — `DecisionBatchExecutor`
 *
 * 动态三约束护栏（maxBatchItems <= 16、UTF-8 Buffer.byteLength <= 48KB、结构化预裁剪）
 * + 二分拆批重试 + 单题超限 CONTEXT_LIMIT_EXCEEDED 占位 + Stage 2 原型广播。
 */
// @pitfall: Siamese 左右塔必须严守单锚点纯卡片与 ESCAPE_CANONICAL_TEXT/targetText 训推同构，同锚点多 Noul 走 [1+M] 单次前向

import { logger, LogCategory } from '@firefly/shared'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionAnswer,
  type DecisionBatchEvalItem,
  type DecisionBatchResult,
  type DecisionEvaluateOptions,
  type DecisionQuestion,
  type DecisionRuntimePort
} from './decision-runtime-port'

export const DECISION_BATCH_MAX_ITEMS = 16
export const DECISION_BATCH_MAX_SERIALIZED_BYTES = 48 * 1024

export interface DecisionBatchExecutorOptions {
  /** 单批最大 item 数（默认 16，建议 12-16） */
  maxBatchItems?: number
  /** 单批 UTF-8 序列化字节上限（默认 48 * 1024，严格按 Buffer.byteLength 校验） */
  maxSerializedBytes?: number
  signal?: AbortSignal
}

export interface StructuredTrimResult {
  item: DecisionBatchEvalItem
  stateTruncated: boolean
  utf8Bytes: number
}

/** 按 UTF-8 真实字节长度安全截断字符串，绝不破坏多字节 UTF-8 / UTF-16 代理对码点完整性 */
export function truncateStringByUtf8Bytes(input: string, maxUtf8Bytes: number): string {
  if (maxUtf8Bytes <= 0) return ''
  if (Buffer.byteLength(input, 'utf8') <= maxUtf8Bytes) return input
  const chars = Array.from(input)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const slice = chars.slice(0, mid).join('')
    if (Buffer.byteLength(slice, 'utf8') <= maxUtf8Bytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return chars.slice(0, lo).join('')
}

function measureBatchUtf8Bytes(items: readonly DecisionBatchEvalItem[]): number {
  return Buffer.byteLength(JSON.stringify({ batchItems: items }), 'utf8')
}

/**
 * 拆批算指纹前的结构化预裁剪：
 * - 永不裁剪 `carrierHeader` / `fileId` / `unitId` / 选项 `key` / `DECISION_ESCAPE_OPTION_KEY`；
 * - 按序裁剪：`summary`/`summarySnippet` → 尾部低权 `tags` → 非关键 `exemplars` → 长描述；
 * - 全程按码点边界裁剪，绝不产生半截 UTF-8/emoji 代理对。
 */
export function trimDecisionItemStructured(
  rawItem: DecisionBatchEvalItem,
  maxItemBytes: number = DECISION_BATCH_MAX_SERIALIZED_BYTES
): StructuredTrimResult {
  let item: DecisionBatchEvalItem = structuredClone(rawItem)
  let stateTruncated = false

  const measure = () => measureBatchUtf8Bytes([item])
  if (measure() <= maxItemBytes) {
    return { item, stateTruncated: false, utf8Bytes: measure() }
  }

  // 1) 若 state 为结构化对象：按序裁 summary -> 尾部低权 tags -> exemplars
  if (item.state && typeof item.state === 'object' && !Array.isArray(item.state)) {
    const stateObj = { ...(item.state as Record<string, unknown>) }

    // 1a. 裁剪 summary / summarySnippet
    for (const key of ['summary', 'summarySnippet', 'contentSnippet']) {
      if (typeof stateObj[key] === 'string' && stateObj[key]) {
        const cur = stateObj[key] as string
        const trimmed = truncateStringByUtf8Bytes(cur, 120)
        if (trimmed !== cur) {
          stateObj[key] = trimmed
          stateTruncated = true
        }
        item = { ...item, state: stateObj }
        if (measure() <= maxItemBytes) {
          return { item, stateTruncated, utf8Bytes: measure() }
        }
        delete stateObj[key]
        stateTruncated = true
        item = { ...item, state: stateObj }
        if (measure() <= maxItemBytes) {
          return { item, stateTruncated, utf8Bytes: measure() }
        }
      }
    }

    // 1b. 裁剪尾部低权 tags
    if (Array.isArray(stateObj.tags) && stateObj.tags.length > 2) {
      const tags = [...stateObj.tags]
      while (tags.length > 2 && measure() > maxItemBytes) {
        tags.pop()
        stateObj.tags = tags
        stateTruncated = true
        item = { ...item, state: stateObj }
      }
      if (measure() <= maxItemBytes) {
        return { item, stateTruncated, utf8Bytes: measure() }
      }
    }

    // 1c. 裁剪非关键 exemplars
    if (Array.isArray(stateObj.exemplars) && stateObj.exemplars.length > 0) {
      stateObj.exemplars = []
      stateTruncated = true
      item = { ...item, state: stateObj }
      if (measure() <= maxItemBytes) {
        return { item, stateTruncated, utf8Bytes: measure() }
      }
    }
  } else if (typeof item.state === 'string') {
    // 字符串卡片：保留前段 carrierHeader，按 UTF-8 字节上限安全裁剪尾部
    const overhead = measure() - Buffer.byteLength(item.state, 'utf8')
    const budget = Math.max(256, maxItemBytes - overhead - 256)
    const trimmed = truncateStringByUtf8Bytes(item.state, budget)
    if (trimmed !== item.state) {
      item = { ...item, state: trimmed }
      stateTruncated = true
      if (measure() <= maxItemBytes) {
        return { item, stateTruncated, utf8Bytes: measure() }
      }
    }
  }

  // 2) 若仍超限，裁剪非逃生选项的过长 description（绝不裁剪 key 与逃生项）
  const trimmedQuestions: DecisionQuestion[] = item.questions.map(q => {
    if (!q.options || q.options.length === 0) return q
    return {
      ...q,
      options: q.options.map(opt => {
        if (opt.key === DECISION_ESCAPE_OPTION_KEY) return opt
        const nextDesc = truncateStringByUtf8Bytes(opt.description, 160)
        if (nextDesc !== opt.description) stateTruncated = true
        return { key: opt.key, description: nextDesc }
      })
    }
  })
  item = { ...item, questions: trimmedQuestions }
  return { item, stateTruncated, utf8Bytes: measure() }
}

function createSingleItemContextLimitResult(item: DecisionBatchEvalItem): DecisionBatchResult {
  const answers: Record<string, DecisionAnswer> = {}
  for (const q of item.questions) {
    answers[q.id] = {
      questionId: q.id,
      type: q.type,
      probabilities: {},
      confidence: 0,
      route: 'review',
      source: 'fallback',
      degradedReason: 'CONTEXT_LIMIT_EXCEEDED',
      stateTruncated: true,
      ...(q.type === 'choice' ? { candidateTruncated: q.candidateTruncated !== false } : {})
    }
  }
  return {
    tier: 'tier3_deterministic_fallback',
    degradeChain: [
      {
        from: 'tier2_cpu_onnx',
        to: 'tier3_deterministic_fallback',
        reason: 'CONTEXT_LIMIT_EXCEEDED',
        subReason: 'single_item_exceeds_48kb'
      }
    ],
    answers
  }
}

/** 单调传播 stateTruncated 与 candidateTruncated（仅允许 false -> true） */
function applyMonotonicTruncationFlags(
  item: DecisionBatchEvalItem,
  result: DecisionBatchResult,
  preTrimmed: boolean
): DecisionBatchResult {
  const qById = new Map(item.questions.map(q => [q.id, q]))
  const answers: Record<string, DecisionAnswer> = {}
  for (const [qid, ans] of Object.entries(result.answers)) {
    const q = qById.get(qid)
    const stateTruncated = preTrimmed || ans.stateTruncated === true
    const candidateTruncated =
      q?.type === 'choice'
        ? q.candidateTruncated !== false || ans.candidateTruncated === true
        : ans.candidateTruncated
    let route = ans.route
    if ((stateTruncated || candidateTruncated === true) && route === 'auto') {
      route = 'review'
    }
    answers[qid] = {
      ...ans,
      route,
      ...(stateTruncated ? { stateTruncated: true } : {}),
      ...(candidateTruncated !== undefined ? { candidateTruncated } : {})
    }
  }
  return { ...result, answers }
}

/**
 * 动态三约束批量执行器（T4）：
 * - 结构化预裁剪 -> 48KB UTF-8 动态装箱 -> 二分拆批 -> 单题超限直接返回 CONTEXT_LIMIT_EXCEEDED 占位（零死循环）。
 */
export class DecisionBatchExecutor {
  private readonly port: DecisionRuntimePort
  private readonly maxBatchItems: number
  private readonly maxSerializedBytes: number

  constructor(port: DecisionRuntimePort, options?: Omit<DecisionBatchExecutorOptions, 'signal'>) {
    this.port = port
    this.maxBatchItems = Math.max(
      1,
      Math.min(options?.maxBatchItems ?? DECISION_BATCH_MAX_ITEMS, 16)
    )
    this.maxSerializedBytes = Math.max(
      1024,
      options?.maxSerializedBytes ?? DECISION_BATCH_MAX_SERIALIZED_BYTES
    )
  }

  public async execute(
    rawItems: readonly DecisionBatchEvalItem[],
    options?: DecisionEvaluateOptions
  ): Promise<Record<string, DecisionBatchResult>> {
    const out: Record<string, DecisionBatchResult> = {}
    if (rawItems.length === 0) return out

    const prepared: Array<{ item: DecisionBatchEvalItem; preTrimmed: boolean }> = []
    for (const raw of rawItems) {
      const trimmed = trimDecisionItemStructured(raw, this.maxSerializedBytes)
      if (trimmed.utf8Bytes > this.maxSerializedBytes) {
        logger.warn(
          LogCategory.SYSTEM,
          `[DecisionBatchExecutor] 单题预裁剪后仍超 UTF-8 ${this.maxSerializedBytes}B 上限 (${trimmed.utf8Bytes}B)，直接返回 CONTEXT_LIMIT_EXCEEDED 占位: itemId=${raw.itemId}`
        )
        out[raw.itemId] = createSingleItemContextLimitResult(raw)
        continue
      }
      prepared.push({ item: trimmed.item, preTrimmed: trimmed.stateTruncated })
    }

    // 动态装箱（严守 maxBatchItems 与 UTF-8 maxSerializedBytes）
    const chunks: Array<Array<{ item: DecisionBatchEvalItem; preTrimmed: boolean }>> = []
    let current: Array<{ item: DecisionBatchEvalItem; preTrimmed: boolean }> = []
    for (const entry of prepared) {
      const candidate = [...current, entry]
      if (
        current.length > 0 &&
        (candidate.length > this.maxBatchItems ||
          measureBatchUtf8Bytes(candidate.map(c => c.item)) > this.maxSerializedBytes)
      ) {
        chunks.push(current)
        current = [entry]
      } else {
        current = candidate
      }
    }
    if (current.length > 0) chunks.push(current)

    for (const chunk of chunks) {
      await this.dispatchChunkWithBinarySplit(chunk, out, options)
    }

    return out
  }

  private async dispatchChunkWithBinarySplit(
    chunk: Array<{ item: DecisionBatchEvalItem; preTrimmed: boolean }>,
    out: Record<string, DecisionBatchResult>,
    options?: DecisionEvaluateOptions
  ): Promise<void> {
    if (chunk.length === 0) return
    const items = chunk.map(c => c.item)
    const bytes = measureBatchUtf8Bytes(items)

    if (bytes > this.maxSerializedBytes) {
      if (chunk.length === 1) {
        logger.warn(
          LogCategory.SYSTEM,
          `[DecisionBatchExecutor] 二分拆批至单题仍超 ${this.maxSerializedBytes}B (${bytes}B)，返回 CONTEXT_LIMIT_EXCEEDED 占位: itemId=${chunk[0].item.itemId}`
        )
        out[chunk[0].item.itemId] = createSingleItemContextLimitResult(chunk[0].item)
        return
      }
      const mid = Math.floor(chunk.length / 2)
      await this.dispatchChunkWithBinarySplit(chunk.slice(0, mid), out, options)
      await this.dispatchChunkWithBinarySplit(chunk.slice(mid), out, options)
      return
    }

    let rawResults: Record<string, DecisionBatchResult>
    if (this.port.batchEvaluateItems) {
      rawResults = await this.port.batchEvaluateItems(items, options)
    } else {
      rawResults = {}
      for (const entry of chunk) {
        rawResults[entry.item.itemId] = await this.port.batchEvaluate(
          entry.item.state,
          entry.item.questions,
          options
        )
      }
    }

    for (const entry of chunk) {
      const res = rawResults[entry.item.itemId]
      if (!res) continue
      out[entry.item.itemId] = applyMonotonicTruncationFlags(entry.item, res, entry.preTrimmed)
    }
  }
}

export interface PrototypeBroadcastPeer {
  itemId: string
  candidateKeys: readonly string[]
  /** 净化余弦相似度（与代表样本对比） */
  purifiedCosineSimilarity: number
  /** 是否存在独立正文差异 */
  hasIndependentBody: boolean
  /** 是否有正文或标签（无正文且无标签严禁广播） */
  hasBodyOrTags: boolean
}

/**
 * Stage 2 后算签名原型广播（T4）：
 * 仅在代表样本校准路由严格为 `'auto'` 且 `source === 'model'`、无截断/无降级，
 * 且同簇对等样本满足：无独立正文差异、非（无正文且无标签）、候选集全等、净化余弦差 `< epsilon` 时广播；
 * 广播结果打标 `source: 'prototype_broadcast'`（严禁写入 LRU 缓存）。
 */
export function applyPrototypeBroadcast(params: {
  representativeResult: DecisionBatchResult
  representativeCandidateKeys: readonly string[]
  peers: readonly PrototypeBroadcastPeer[]
  epsilon?: number
}): {
  broadcasted: Record<string, DecisionBatchResult>
  skippedPeerIds: string[]
} {
  const epsilon = params.epsilon ?? 0.04
  const broadcasted: Record<string, DecisionBatchResult> = {}
  const skippedPeerIds: string[] = []

  const repAnswers = Object.values(params.representativeResult.answers)
  const repValid =
    params.representativeResult.tier === 'tier2_cpu_onnx' &&
    repAnswers.length > 0 &&
    repAnswers.every(
      a =>
        a.route === 'auto' &&
        a.source === 'model' &&
        a.stateTruncated !== true &&
        a.candidateTruncated !== true &&
        a.degradedReason === undefined
    )

  if (!repValid) {
    logger.warn(
      LogCategory.SYSTEM,
      `[DecisionBatchExecutor] 原型广播代表样本失效（非 auto/model 或存在截断/降级），级联取消 ${params.peers.length} 个对等样本广播`
    )
    return { broadcasted, skippedPeerIds: params.peers.map(p => p.itemId) }
  }

  const repKeySig = [...params.representativeCandidateKeys].sort().join('\u0000')

  for (const peer of params.peers) {
    const peerKeySig = [...peer.candidateKeys].sort().join('\u0000')
    const cosineDiff = 1 - peer.purifiedCosineSimilarity
    if (
      peer.hasIndependentBody ||
      !peer.hasBodyOrTags ||
      peerKeySig !== repKeySig ||
      !Number.isFinite(cosineDiff) ||
      cosineDiff >= epsilon
    ) {
      skippedPeerIds.push(peer.itemId)
      continue
    }

    const clonedAnswers: Record<string, DecisionAnswer> = {}
    for (const [qid, ans] of Object.entries(params.representativeResult.answers)) {
      clonedAnswers[qid] = {
        ...ans,
        probabilities: { ...ans.probabilities },
        source: 'prototype_broadcast'
      }
    }
    broadcasted[peer.itemId] = {
      tier: params.representativeResult.tier,
      degradeChain: [...params.representativeResult.degradeChain],
      answers: clonedAnswers
    }
  }

  return { broadcasted, skippedPeerIds }
}
