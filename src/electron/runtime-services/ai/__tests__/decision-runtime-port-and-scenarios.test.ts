import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
    isPackaged: false,
    getAppPath: () => '/tmp'
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf<T extends Record<string, unknown>> {
    private data: Record<string, unknown> = {}
    constructor(options?: { defaults?: Record<string, unknown> }) {
      this.data = options?.defaults ? structuredClone(options.defaults) : {}
    }
    get store(): T {
      return this.data as T
    }
    get(keyPath: string): unknown {
      return keyPath
        .split('.')
        .reduce<any>((acc, seg) => (acc == null ? undefined : acc[seg]), this.data)
    }
    set(keyPath: string, value: unknown): void {
      const segs = keyPath.split('.')
      let cur: any = this.data
      for (let i = 0; i < segs.length - 1; i++) {
        if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {}
        cur = cur[segs[i]]
      }
      cur[segs[segs.length - 1]] = value
    }
  }
}))

import { SENTINEL_NAMES, getMultiParentRule } from '@firefly/shared'
import {
  DECISION_ESCAPE_OPTION_KEY,
  DecisionTier3RatioTracker,
  HttpDecisionRuntimePort,
  assertPhase1RuntimeTierAllowed,
  canonicalJsonSerialize,
  sanitizeUntrustedText,
  validateDecisionBatchResponse,
  type DecisionBatchResult,
  type DecisionQuestion,
  type DecisionRuntimePort,
  type DecisionVersionSnapshot
} from '../decision-runtime-port'
import {
  CachingDecisionRuntimePort,
  DecisionLruCache,
  buildDecisionLruCacheKey,
  computeDecisionRequestFingerprint
} from '../decision-lru-cache'
import {
  DecisionRuntimeSingleton,
  getDecisionLifecycleHostHooks,
  requestDecisionUnload,
  resetDecisionRuntimeSingletonForTest
} from '../decision-runtime-singleton'
import {
  DECISION_COLD_START_BATCH_LIMIT,
  DECISION_IDLE_CANCEL_BUDGET_MS,
  DecisionIdleBackfillQueue,
  commitDecisionWritebackWithCas,
  type DecisionCasSqliteDb,
  type DecisionCurrentRecordState
} from '../decision-idle-backfill'
import {
  ALL_AGES_TAG_CODE,
  TEXT_SINGLE_SELECT_DIMENSION_CODES,
  applyNoulTagReviewDecision,
  assertAllAgesCompleteness,
  buildLowConfidenceTagReviewQuestions,
  filterEligibleTextSingleSelectDimensions,
  isEligibleTextSingleSelectDimension,
  mapDecisionChoiceForPersistence,
  resolveCanonicalDecisionOptionAlias,
  resolveMultiParentViaParentCode
} from '../../taxonomy/decision-taxonomy-service'
import {
  buildControlledOrganizeQuestion,
  evaluateControlledOrganize
} from '../../organize/decision-organize-service'
import {
  arbitrateEdgeClusterMerges,
  selectEdgeClusteringSamples
} from '../../clustering/decision-clustering-arbiter'

const BASE_SNAPSHOT: DecisionVersionSnapshot = {
  fileContentVersion: 'fc-v1',
  taxonomyVersion: 'tax-v1',
  templateVersion: 'tpl-v1',
  modelAssetHash: 'mod-v1',
  calibrationHash: 'cal-v1'
}

describe('DecisionRuntimePort (§3.2)', () => {
  it('canonicalJsonSerialize sorts keys and enforces limits and JSON purity', () => {
    expect(canonicalJsonSerialize({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(
      '{"a":[2,{"c":3,"d":4}],"b":1}'
    )
    expect(canonicalJsonSerialize({ a: 1, b: 2 })).toBe(canonicalJsonSerialize({ b: 2, a: 1 }))

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => canonicalJsonSerialize(cyclic)).toThrow(/circular/)
    expect(() => canonicalJsonSerialize({ n: Number.NaN })).toThrow(/non-finite/)
    expect(() => canonicalJsonSerialize({ u: undefined })).toThrow(/undefined value/)
    expect(() => canonicalJsonSerialize([1, 2, 3], { maxArrayLength: 2 })).toThrow(/maxArrayLength/)
    expect(() => canonicalJsonSerialize({ a: { b: { c: 1 } } }, { maxDepth: 2 })).toThrow(
      /maxDepth/
    )
    expect(() => canonicalJsonSerialize({ s: 'x'.repeat(100) }, { maxBytes: 20 })).toThrow(
      /maxBytes/
    )
  })

  it('rejects tier0_gpu_high and tier1_gpu_6gb in Phase 1 constructor & deserialization', () => {
    expect(() => assertPhase1RuntimeTierAllowed('tier0_gpu_high')).toThrow(/Phase 1 fence/)
    expect(() => assertPhase1RuntimeTierAllowed('tier1_gpu_6gb')).toThrow(/Phase 1 fence/)
    expect(
      () =>
        new HttpDecisionRuntimePort({
          baseUrl: 'http://127.0.0.1:9999',
          initialTier: 'tier0_gpu_high'
        })
    ).toThrow(/Phase 1 fence/)
    expect(
      () =>
        new HttpDecisionRuntimePort({
          baseUrl: 'http://127.0.0.1:9999',
          initialTier: 'tier1_gpu_6gb'
        })
    ).toThrow(/Phase 1 fence/)

    const q: DecisionQuestion[] = [{ id: 'q1', type: 'noul', instructions: 'is valid?' }]
    const res = validateDecisionBatchResponse(q, {
      tier: 'tier1_gpu_6gb',
      degradeChain: [],
      answers: {}
    })
    expect(res.valid).toBe(false)
    expect(res.result.tier).toBe('tier3_deterministic_fallback')
    expect(res.result.degradeChain[0].subReason).toBe('schema_invalid')
  })

  it('forces review when Choice candidateTruncated is missing or true', () => {
    const qMissing: DecisionQuestion[] = [
      {
        id: 'c1',
        type: 'choice',
        instructions: 'pick one',
        options: [
          { key: 'cat_a', description: 'Category A' },
          { key: DECISION_ESCAPE_OPTION_KEY, description: 'None' }
        ]
      }
    ]
    const rawOk = {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        c1: {
          questionId: 'c1',
          type: 'choice',
          choiceKey: 'cat_a',
          probabilities: { cat_a: 0.98, [DECISION_ESCAPE_OPTION_KEY]: 0.02 },
          confidence: 0.98,
          route: 'auto'
        }
      }
    }

    const rMissing = validateDecisionBatchResponse(qMissing, rawOk)
    expect(rMissing.valid).toBe(true)
    expect(rMissing.result.answers.c1.route).toBe('review')
    expect(rMissing.result.answers.c1.candidateTruncated).toBe(true)

    const qTruncated: DecisionQuestion[] = [{ ...qMissing[0], candidateTruncated: true }]
    const rTruncated = validateDecisionBatchResponse(qTruncated, rawOk)
    expect(rTruncated.valid).toBe(true)
    expect(rTruncated.result.answers.c1.route).toBe('review')

    const qComplete: DecisionQuestion[] = [{ ...qMissing[0], candidateTruncated: false }]
    const rComplete = validateDecisionBatchResponse(qComplete, rawOk)
    expect(rComplete.valid).toBe(true)
    expect(rComplete.result.answers.c1.route).toBe('auto')
    expect(rComplete.result.answers.c1.candidateTruncated).toBe(false)
  })

  it('fails safe the entire batch to Tier 3 schema_invalid on bad probs or mutex violation', () => {
    const questions: DecisionQuestion[] = [
      { id: 'n1', type: 'noul', instructions: 'valid?' },
      {
        id: 'c1',
        type: 'choice',
        instructions: 'pick',
        candidateTruncated: false,
        options: [{ key: 'a', description: 'A' }]
      }
    ]

    // Sum != 1
    const badSum = validateDecisionBatchResponse(questions, {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        n1: {
          questionId: 'n1',
          type: 'noul',
          noulProbability: 0.6,
          probabilities: { true: 0.6, false: 0.9 },
          confidence: 0.6,
          route: 'review'
        },
        c1: {
          questionId: 'c1',
          type: 'choice',
          choiceKey: 'a',
          probabilities: { a: 1 },
          confidence: 1,
          route: 'auto'
        }
      }
    })
    expect(badSum.valid).toBe(false)
    // T3 逐题隔离：异常题 n1 降级为 review + schema_invalid，健康兄弟题 c1 保持有效
    expect(badSum.result.answers.n1.route).toBe('review')
    expect(badSum.result.answers.n1.degradedReason).toBe('schema_invalid')
    expect(badSum.result.answers.c1.route).toBe('auto')

    // Missing questionId
    const missingId = validateDecisionBatchResponse(questions, {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        n1: {
          questionId: 'n1',
          type: 'noul',
          noulProbability: 0.8,
          probabilities: { true: 0.8, false: 0.2 },
          confidence: 0.8,
          route: 'auto'
        }
      }
    })
    expect(missingId.valid).toBe(false)
    expect(missingId.result.answers.c1.route).toBe('review')
    expect(missingId.result.answers.c1.degradedReason).toBe('schema_invalid')

    // Field mutual exclusion violation
    const mutexErr = validateDecisionBatchResponse(questions, {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        n1: {
          questionId: 'n1',
          type: 'noul',
          choiceKey: 'a',
          noulProbability: 0.8,
          probabilities: { true: 0.8, false: 0.2 },
          confidence: 0.8,
          route: 'auto'
        },
        c1: {
          questionId: 'c1',
          type: 'choice',
          choiceKey: 'a',
          probabilities: { a: 1 },
          confidence: 1,
          route: 'auto'
        }
      }
    })
    expect(mutexErr.valid).toBe(false)
    expect(mutexErr.result.answers.n1.route).toBe('review')
    expect(mutexErr.result.answers.n1.degradedReason).toBe('schema_invalid')
  })

  it('tracks decision_tier3_ratio_1h and excludes active cancellations', async () => {
    const tracker = new DecisionTier3RatioTracker()
    const port = new HttpDecisionRuntimePort({
      baseUrl: 'http://127.0.0.1:9999',
      isModelInstalled: () => false,
      ratioTracker: tracker
    })
    const q: DecisionQuestion[] = [{ id: 'q1', type: 'noul', instructions: 'ok?' }]

    const r1 = await port.batchEvaluate('hello', q)
    expect(r1.tier).toBe('tier3_deterministic_fallback')
    expect(r1.degradeChain[0].reason).toBe('MODEL_NOT_INSTALLED')
    expect(tracker.getCounts()).toEqual({ total: 1, tier3: 1, ratio: 1 })

    const controller = new AbortController()
    controller.abort()
    const rAborted = await port.batchEvaluate('hello', q, { signal: controller.signal })
    expect(rAborted.degradeChain[0].subReason).toBe('aborted')
    // Active cancellation does not inflate the ratio
    expect(tracker.getCounts()).toEqual({ total: 1, tier3: 1, ratio: 1 })
  })

  it('sanitizes manifest reserved_tokens from untrusted state', () => {
    expect(sanitizeUntrustedText('doc <|endoftext|> name', ['<|endoftext|>'])).toBe('doc   name')
  })
})

describe('DecisionLruCache & CachingDecisionRuntimePort (§2.5)', () => {
  it('computes sanitize-then-hash key, caches only auto/abstain non-truncated, and invalidates atomically on calibration swap', async () => {
    let calHash = 'cal-v1'
    let calls = 0
    const inner: DecisionRuntimePort = {
      async batchEvaluate(_state, questions): Promise<DecisionBatchResult> {
        calls++
        const q = questions[0]
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            [q.id]: {
              questionId: q.id,
              type: 'noul',
              noulProbability: q.id === 'review_q' ? 0.5 : 0.9,
              probabilities:
                q.id === 'review_q' ? { true: 0.5, false: 0.5 } : { true: 0.9, false: 0.1 },
              confidence: q.id === 'review_q' ? 0.5 : 0.9,
              route: q.id === 'review_q' ? 'review' : 'auto',
              source: 'model',
              stateTruncated: q.id === 'trunc_q'
            }
          }
        }
      }
    }

    const cache = new DecisionLruCache(16)
    const port = new CachingDecisionRuntimePort({
      inner,
      cache,
      getReservedTokens: () => ['<|fim_suffix|>'],
      getVersions: () => ({
        taxonomyVersion: 'tax-v1',
        templateVersion: 'tpl-v1',
        modelAssetHash: 'mod-v1',
        calibrationHash: calHash
      })
    })

    // Sanitized identical state produces identical fingerprint
    const fp1 = computeDecisionRequestFingerprint({
      sanitizedState: sanitizeUntrustedText('report <|fim_suffix|>', ['<|fim_suffix|>']),
      questions: [{ id: 'q1', type: 'noul', instructions: 'valid?' }],
      language: 'en'
    })
    const fp2 = computeDecisionRequestFingerprint({
      sanitizedState: 'report  ',
      questions: [{ id: 'q1', type: 'noul', instructions: 'valid?' }],
      language: 'en'
    })
    expect(fp1).toBe(fp2)

    // Hit cache for auto + stateTruncated=false
    await port.batchEvaluate('report <|fim_suffix|>', [
      { id: 'q1', type: 'noul', instructions: 'valid?' }
    ])
    await port.batchEvaluate('report  ', [{ id: 'q1', type: 'noul', instructions: 'valid?' }])
    expect(calls).toBe(1)

    // Never cache review or stateTruncated=true
    await port.batchEvaluate('x', [{ id: 'review_q', type: 'noul', instructions: 'valid?' }])
    await port.batchEvaluate('x', [{ id: 'review_q', type: 'noul', instructions: 'valid?' }])
    expect(calls).toBe(3)

    await port.batchEvaluate('x', [{ id: 'trunc_q', type: 'noul', instructions: 'valid?' }])
    await port.batchEvaluate('x', [{ id: 'trunc_q', type: 'noul', instructions: 'valid?' }])
    expect(calls).toBe(5)

    // Atomic calibration hot-swap invalidates cache
    calHash = 'cal-v2'
    cache.invalidateAndSwapCalibration(calHash)
    expect(cache.size).toBe(0)
    expect(cache.getActiveCalibrationHash()).toBe('cal-v2')

    await port.batchEvaluate('report  ', [{ id: 'q1', type: 'noul', instructions: 'valid?' }])
    expect(calls).toBe(6)
  })
})

describe('5-Tuple Atomic CAS & Cold-Start Throttled Backfill (§2.2 / §3.3)', () => {
  function createMockTxDb(): DecisionCasSqliteDb {
    return {
      transaction<T>(fn: () => T): () => T {
        return () => fn()
      }
    }
  }

  it('discards stale 5-tuple snapshots and protects user manual edits inside the same transaction', () => {
    const db = createMockTxDb()
    let written = false
    const record: DecisionCurrentRecordState = {
      version: { ...BASE_SNAPSHOT },
      source: 'tier3_deterministic_fallback',
      decisionVersion: 0
    }

    // 1. Happy path commit
    const ok = commitDecisionWritebackWithCas({
      db,
      expectedSnapshot: BASE_SNAPSHOT,
      incomingDecisionVersion: 1,
      readCurrentInTx: () => record,
      writeInTx: () => {
        written = true
        record.source = 'tier2_cpu_onnx'
        record.decisionVersion = 1
      }
    })
    expect(ok.status).toBe('committed')
    expect(written).toBe(true)

    // 2. File content version drift -> STALE_VERSION_DISCARDED
    written = false
    record.version = { ...BASE_SNAPSHOT, fileContentVersion: 'fc-v2' }
    const staleFile = commitDecisionWritebackWithCas({
      db,
      expectedSnapshot: BASE_SNAPSHOT,
      incomingDecisionVersion: 2,
      readCurrentInTx: () => record,
      writeInTx: () => {
        written = true
      }
    })
    expect(staleFile.status).toBe('discarded')
    if (staleFile.status === 'discarded') {
      expect(staleFile.reason).toBe('STALE_VERSION_DISCARDED')
      expect(staleFile.mismatchedFields).toContain('fileContentVersion')
    }
    expect(written).toBe(false)

    // 3. Taxonomy drift -> STALE_VERSION_DISCARDED
    record.version = { ...BASE_SNAPSHOT, taxonomyVersion: 'tax-v2' }
    const staleTax = commitDecisionWritebackWithCas({
      db,
      expectedSnapshot: BASE_SNAPSHOT,
      incomingDecisionVersion: 2,
      readCurrentInTx: () => record,
      writeInTx: () => {
        written = true
      }
    })
    expect(staleTax.status).toBe('discarded')
    if (staleTax.status === 'discarded') {
      expect(staleTax.reason).toBe('STALE_VERSION_DISCARDED')
      expect(staleTax.mismatchedFields).toContain('taxonomyVersion')
    }
    expect(written).toBe(false)

    // 4. User manual edit -> USER_EDIT_PROTECTED
    record.version = { ...BASE_SNAPSHOT }
    record.source = 'user'
    const userProtected = commitDecisionWritebackWithCas({
      db,
      expectedSnapshot: BASE_SNAPSHOT,
      incomingDecisionVersion: 99,
      readCurrentInTx: () => record,
      writeInTx: () => {
        written = true
      }
    })
    expect(userProtected).toEqual({ status: 'discarded', reason: 'USER_EDIT_PROTECTED' })
    expect(written).toBe(false)
  })

  it('enforces cold-start batch cap, restart watermark dedup, and cancels within < 300ms', async () => {
    const queue = new DecisionIdleBackfillQueue({
      initialWatermarks: ['wm-0']
    })

    const tasks = Array.from({ length: DECISION_COLD_START_BATCH_LIMIT + 10 }, (_, i) => ({
      id: `t-${i}`,
      watermarkKey: `wm-${i}`,
      snapshot: BASE_SNAPSHOT,
      run: async () => {}
    }))

    const report = await queue.runBatch(tasks)
    expect(report.skippedByWatermark).toBe(1)
    expect(report.executed).toBe(DECISION_COLD_START_BATCH_LIMIT)
    expect(report.deferredByBatchCap).toBe(9)

    // Cancellation < 300ms
    const cancelQueue = new DecisionIdleBackfillQueue({ batchLimit: 20, maxConcurrency: 1 })
    const longTasks = Array.from({ length: 10 }, (_, i) => ({
      id: `long-${i}`,
      watermarkKey: `long-wm-${i}`,
      snapshot: BASE_SNAPSHOT,
      run: (signal: AbortSignal) =>
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 250)
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true }
          )
        })
    }))

    const running = cancelQueue.runBatch(longTasks)
    const start = Date.now()
    await new Promise(r => setTimeout(r, 15))
    await cancelQueue.cancelAll()
    const elapsed = Date.now() - start
    const cancelReport = await running

    expect(elapsed).toBeLessThan(DECISION_IDLE_CANCEL_BUDGET_MS)
    expect(cancelReport.cancelled).toBeGreaterThan(0)
  })
})

describe('Core Scenario Services (§2.5)', () => {
  it('allows only text single-select dimensions with scope=single and excludes rule-owned & display mutex dimensions', () => {
    expect(TEXT_SINGLE_SELECT_DIMENSION_CODES).toHaveLength(11)
    // Every code in TEXT_SINGLE_SELECT_DIMENSION_CODES must pass the runtime eligibility guard.
    // id=101 (builtin.document_subdivision) belongs to RULE_SUBDIVISION_DIMENSION_IDS and is excluded.
    for (const code of TEXT_SINGLE_SELECT_DIMENSION_CODES) {
      expect(isEligibleTextSingleSelectDimension(code)).toBe(true)
    }
    expect(isEligibleTextSingleSelectDimension('builtin.document_subdivision')).toBe(false)

    // Display-layer mutex & rule-owned dimensions must never enter model
    expect(isEligibleTextSingleSelectDimension('builtin.file_type')).toBe(false)
    expect(isEligibleTextSingleSelectDimension('builtin.document_extensions')).toBe(false)
    expect(isEligibleTextSingleSelectDimension('builtin.image_extensions')).toBe(false)
    expect(isEligibleTextSingleSelectDimension('builtin.text_subdivision')).toBe(false)
    expect(isEligibleTextSingleSelectDimension('builtin.content_tags')).toBe(false)

    const filtered = filterEligibleTextSingleSelectDimensions([
      'builtin.file_type',
      'builtin.document_extensions',
      'builtin.language_segmentation',
      'builtin.content_rating'
    ])
    expect(filtered).toEqual(['builtin.language_segmentation', 'builtin.content_rating'])
  })

  it('dynamically resolves via_parent_code for builtin.language_segmentation using controlled-topology getMultiParentRule', () => {
    const rule = getMultiParentRule('builtin.language_segmentation')
    expect(rule).toBeDefined()

    const docRes = resolveMultiParentViaParentCode('builtin.language_segmentation', {
      mediaDomain: 'document'
    })
    const audioRes = resolveMultiParentViaParentCode('builtin.language_segmentation', {
      mediaDomain: 'audio'
    })
    const videoRes = resolveMultiParentViaParentCode('builtin.language_segmentation', {
      mediaDomain: 'video'
    })

    expect(docRes.hasMultiParentRule).toBe(true)
    expect(docRes.viaParentCode).toBe(rule?.byDomain.document)
    expect(audioRes.viaParentCode).toBe(rule?.byDomain.audio)
    expect(videoRes.viaParentCode).toBe(rule?.byDomain.video)
    expect(docRes.viaParentCode).not.toBe(audioRes.viaParentCode)
    expect(audioRes.viaParentCode).not.toBe(videoRes.viaParentCode)
  })

  it('guards builtin.all_ages completeness and maps escape key to SENTINEL_NAMES.UNCLASSIFIED', () => {
    expect(() =>
      assertAllAgesCompleteness('builtin.content_rating', [
        { key: 'builtin.r18', description: 'Adult' }
      ])
    ).toThrow(/builtin.all_ages/)

    expect(() =>
      assertAllAgesCompleteness('builtin.content_rating', [
        { key: ALL_AGES_TAG_CODE, description: 'All ages' },
        { key: 'builtin.r18', description: 'Adult' }
      ])
    ).not.toThrow()

    const escapeMapped = mapDecisionChoiceForPersistence({
      questionId: 'q1',
      type: 'choice',
      choiceKey: DECISION_ESCAPE_OPTION_KEY,
      probabilities: { [DECISION_ESCAPE_OPTION_KEY]: 1 },
      confidence: 1,
      route: 'abstain'
    })
    expect(escapeMapped.persistedTag).toBe(SENTINEL_NAMES.UNCLASSIFIED)
    expect(escapeMapped.isUnclassified).toBe(true)
    expect(escapeMapped.persistedTag).not.toBe(DECISION_ESCAPE_OPTION_KEY)

    const normalizeHook = vi.fn((t: string) => t)
    const normalMapped = mapDecisionChoiceForPersistence(
      {
        questionId: 'q2',
        type: 'choice',
        choiceKey: 'builtin.all_ages',
        probabilities: { 'builtin.all_ages': 0.9, [DECISION_ESCAPE_OPTION_KEY]: 0.1 },
        confidence: 0.9,
        route: 'auto',
        candidateTruncated: false
      },
      { normalizeAndAssertPipelineTagInput: normalizeHook }
    )
    expect(normalizeHook).toHaveBeenCalledWith('builtin.all_ages')
    expect(normalMapped.persistedTag).toBe('builtin.all_ages')
  })

  it('filters low-confidence Noul review strictly to non-visual gray-zone [0.35, 0.70] + multi-select', () => {
    const qs = buildLowConfidenceTagReviewQuestions([
      { id: 'visual', tagCode: 't.v', description: 'v', confidence: 0.5, isVisual: true },
      { id: 'low', tagCode: 't.l', description: 'l', confidence: 0.2, isVisual: false },
      { id: 'high', tagCode: 't.h', description: 'h', confidence: 0.9, isVisual: false },
      { id: 'gray', tagCode: 't.g', description: 'g', confidence: 0.55, isVisual: false },
      {
        id: 'multi',
        tagCode: 't.m',
        description: 'm',
        confidence: 0.85,
        isVisual: false,
        isMultiSelect: true
      }
    ])
    expect(qs.map(q => q.id)).toEqual(['gray', 'multi'])

    expect(
      applyNoulTagReviewDecision({
        questionId: 'g',
        type: 'noul',
        noulProbability: 0.1,
        probabilities: { true: 0.1, false: 0.9 },
        confidence: 0.9,
        route: 'abstain'
      })
    ).toBe('reject')
    expect(
      applyNoulTagReviewDecision({
        questionId: 'g',
        type: 'noul',
        noulProbability: 0.9,
        probabilities: { true: 0.9, false: 0.1 },
        confidence: 0.9,
        route: 'auto'
      })
    ).toBe('promote')
    expect(
      applyNoulTagReviewDecision({
        questionId: 'g',
        type: 'noul',
        noulProbability: 0.5,
        probabilities: { true: 0.5, false: 0.5 },
        confidence: 0.5,
        route: 'review'
      })
    ).toBe('review')
  })

  it('controlled organize enforces candidateTruncated and maps escape key to UNCLASSIFIED', async () => {
    const manyCandidates = Array.from({ length: 15 }, (_, i) => ({
      key: `dir_${i}`,
      description: `Dir ${i}`
    }))
    const built = buildControlledOrganizeQuestion({
      questionId: 'org1',
      state: 'invoice 2026',
      instructions: 'pick dir',
      candidates: manyCandidates,
      kCap: 12
    })
    expect(built.candidateTruncated).toBe(true)
    expect(built.question.candidateTruncated).toBe(true)
    expect(built.question.options).toHaveLength(12)

    const mockPort: DecisionRuntimePort = {
      async batchEvaluate() {
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            org1: {
              questionId: 'org1',
              type: 'choice',
              choiceKey: 'dir_0',
              probabilities: { dir_0: 0.99, [DECISION_ESCAPE_OPTION_KEY]: 0.01 },
              confidence: 0.99,
              route: 'auto',
              candidateTruncated: true
            }
          }
        }
      }
    }
    const decision = await evaluateControlledOrganize(mockPort, {
      questionId: 'org1',
      state: 'invoice 2026',
      instructions: 'pick dir',
      candidates: manyCandidates,
      kCap: 12
    })
    expect(decision.route).toBe('review')
    expect(decision.candidateTruncated).toBe(true)
  })

  it('smart clustering selects only 10-20% border samples, forbids transitive cascade, and prefers noulLogitMargin', async () => {
    const samples = Array.from({ length: 20 }, (_, i) => ({
      sampleId: `s-${i}`,
      top1Distance: 0.1,
      top2Distance: 0.1 + i * 0.05,
      top1ClusterId: 'c1',
      top2ClusterId: 'c2',
      state: `file ${i}`
    }))
    const border = selectEdgeClusteringSamples(samples, { fraction: 0.15 })
    expect(border).toHaveLength(3)
    expect(border.map(s => s.sampleId)).toEqual(['s-0', 's-1', 's-2'])

    const mockPort: DecisionRuntimePort = {
      async batchEvaluate() {
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            p1: {
              questionId: 'p1',
              type: 'noul',
              noulProbability: 0.85,
              noulLogitMargin: 1.2,
              probabilities: { true: 0.85, false: 0.15 },
              confidence: 0.85,
              route: 'auto'
            },
            p2: {
              questionId: 'p2',
              type: 'noul',
              noulProbability: 0.82,
              noulLogitMargin: 3.1,
              probabilities: { true: 0.82, false: 0.18 },
              confidence: 0.82,
              route: 'auto'
            }
          }
        }
      }
    }

    const arb = await arbitrateEdgeClusterMerges(
      mockPort,
      [
        { pairId: 'p1', clusterAId: 'a', clusterBId: 'b', state: 'x', instructions: 'merge?' },
        { pairId: 'p2', clusterAId: 'b', clusterBId: 'c', state: 'y', instructions: 'merge?' }
      ],
      { noulLogitMarginAvailable: true }
    )
    expect(arb.forbidTransitiveCascade).toBe(true)
    expect(arb.results[0].pairId).toBe('p2')
    expect(arb.results[0].rankScoreKind).toBe('noul_logit_margin')
    expect(arb.results[0].forbidTransitiveCascade).toBe(true)
  })
})

describe('DecisionRuntimeSingleton & Lifecycle Host Hooks', () => {
  it('provides 4 lifecycle hooks, aborts in-flight tasks, clears LRU cache, and safely handles requestDecisionUnload', async () => {
    const unloadFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ unloaded: true })
    }))

    const singleton = new DecisionRuntimeSingleton({
      baseUrl: 'http://127.0.0.1:38200',
      unloadFetchFn: unloadFetch
    })
    resetDecisionRuntimeSingletonForTest(singleton)
    try {
      singleton.setReady(true)
      const controller = new AbortController()
      singleton.registerInFlightController(controller)

      const hooks = getDecisionLifecycleHostHooks()
      expect(hooks.cancelDecisionInFlightTasks()).toBe(1)
      expect(controller.signal.aborted).toBe(true)

      const unloaded = await requestDecisionUnload()
      expect(unloaded).toBe(true)
      expect(singleton.isReady()).toBe(false)
      expect(unloadFetch).toHaveBeenCalledWith(
        'http://127.0.0.1:38200/api/v1/decision/unload',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ drainTimeoutMs: 5000 })
        })
      )

      hooks.clearDecisionLruCache()
      expect(singleton.lruCache.size).toBe(0)

      await hooks.revalidateDecisionCalibration('decision-model-cpu-onnx-vnni')
      expect(singleton.getVersions().modelAssetHash).toBe('decision-model-cpu-onnx-vnni')

      // Network failure safely returns false
      const failingSingleton = new DecisionRuntimeSingleton({
        baseUrl: 'http://127.0.0.1:38200',
        unloadFetchFn: vi.fn(async () => {
          throw new Error('ECONNREFUSED')
        })
      })
      expect(await failingSingleton.requestDecisionUnload()).toBe(false)
    } finally {
      resetDecisionRuntimeSingletonForTest(null)
    }
  })

  it('Ticket 07: supports 3-tuple LRU/singleton integrity key with calibrationsSha256 and canonical Option aliases', () => {
    // 1. 3 元键 (modelAssetHash, calibrationHash, calibrationsSha256) 在 calibrationsSha256 变更时失效
    const baseKey = buildDecisionLruCacheKey('fp-1', {
      taxonomyVersion: 'tax-v1',
      templateVersion: 'decision-tpl-v1',
      modelAssetHash: 'model-h1',
      calibrationHash: 'cal-h1'
    })
    const sameLegacyKey = buildDecisionLruCacheKey('fp-1', {
      taxonomyVersion: 'tax-v1',
      templateVersion: 'decision-tpl-v1',
      modelAssetHash: 'model-h1',
      calibrationHash: 'cal-h1',
      calibrationsSha256: ''
    })
    const multiBucketKeyV1 = buildDecisionLruCacheKey('fp-1', {
      taxonomyVersion: 'tax-v1',
      templateVersion: 'decision-tpl-v1',
      modelAssetHash: 'model-h1',
      calibrationHash: 'cal-h1',
      calibrationsSha256: 'cals-sha-v1'
    })
    const multiBucketKeyV2 = buildDecisionLruCacheKey('fp-1', {
      taxonomyVersion: 'tax-v1',
      templateVersion: 'decision-tpl-v1',
      modelAssetHash: 'model-h1',
      calibrationHash: 'cal-h1',
      calibrationsSha256: 'cals-sha-v2'
    })
    expect(baseKey).toBe(sameLegacyKey)
    expect(multiBucketKeyV1).not.toBe(baseKey)
    expect(multiBucketKeyV1).not.toBe(multiBucketKeyV2)

    // 2. Singleton bindCalibrationAtomicActivate 同步原子清空 LRU 并更新 3 元键
    const singleton = new DecisionRuntimeSingleton({ baseUrl: 'http://127.0.0.1:38200' })
    singleton.lruCache.set(
      multiBucketKeyV1,
      'fp-1',
      {
        fileContentVersion: 'f-1',
        taxonomyVersion: 'tax-v1',
        templateVersion: 'decision-tpl-v1',
        modelAssetHash: 'model-h1',
        calibrationHash: 'cal-h1'
      },
      {
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          q1: {
            questionId: 'q1',
            type: 'choice',
            choiceKey: 'a',
            probabilities: { a: 0.95 },
            confidence: 0.95,
            route: 'auto',
            source: 'model',
            stateTruncated: false
          }
        }
      }
    )
    expect(singleton.lruCache.size).toBe(1)

    singleton.bindCalibrationAtomicActivate('cal-h2', 'cals-sha-v2')
    expect(singleton.lruCache.size).toBe(0)
    expect(singleton.lruCache.getActiveCalibrationHash()).toBe('cal-h2')
    expect(singleton.lruCache.getActiveCalibrationsSha256()).toBe('cals-sha-v2')
    expect(singleton.getVersions().calibrationHash).toBe('cal-h2')
    expect(singleton.getVersions().calibrationsSha256).toBe('cals-sha-v2')

    // 3. Option 侧规范别名稳定（11 维全覆盖，不随 UI 语言漂移，支持 escape 键与自定义 fallback）
    expect(TEXT_SINGLE_SELECT_DIMENSION_CODES).toHaveLength(11)
    for (const dimCode of TEXT_SINGLE_SELECT_DIMENSION_CODES) {
      const alias = resolveCanonicalDecisionOptionAlias(dimCode)
      expect(alias).toContain('/')
      expect(alias).not.toBe(dimCode)
    }
    expect(resolveCanonicalDecisionOptionAlias(DECISION_ESCAPE_OPTION_KEY)).toBe(
      'None of the above / 以上均不符合'
    )
    expect(resolveCanonicalDecisionOptionAlias(ALL_AGES_TAG_CODE)).toBe('All Ages / 全年龄')
    expect(resolveCanonicalDecisionOptionAlias('builtin.custom_invoice_type', '发票类型')).toBe(
      'Custom Invoice Type / 发票类型'
    )
  })

  it('Ticket 16 (T0b): decouples ENGINE_SLOT_BUSY_OR_TIMEOUT from decision_tier3_ratio_1h and tracks fast_lane_busy_skip / busy_skip_ratio alert', async () => {
    const tracker = new DecisionTier3RatioTracker()
    const capturedBodies: Array<Record<string, unknown>> = []

    const port = new HttpDecisionRuntimePort({
      baseUrl: 'http://127.0.0.1:38200',
      ratioTracker: tracker,
      fetchFn: async (_url, init) => {
        const parsed = JSON.parse(init.body) as Record<string, unknown>
        capturedBodies.push(parsed)
        if (parsed.priority === 'interactive') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              tier: 'tier3_deterministic_fallback',
              degradeChain: [
                {
                  from: 'tier2_cpu_onnx',
                  to: 'tier3_deterministic_fallback',
                  reason: 'ENGINE_SLOT_BUSY_OR_TIMEOUT',
                  subReason: 'ENGINE_SLOT_BUSY_OR_TIMEOUT'
                }
              ],
              answers: {}
            })
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tier: 'tier2_cpu_onnx',
            degradeChain: [],
            answers: {
              q1: {
                questionId: 'q1',
                type: 'noul',
                noulProbability: 0.9,
                probabilities: { true: 0.9, false: 0.1 },
                confidence: 0.9,
                route: 'auto',
                source: 'model'
              }
            }
          })
        }
      }
    })

    const q: DecisionQuestion[] = [{ id: 'q1', type: 'noul', instructions: 'rel?' }]
    // 4 次后台正常 tier2
    for (let i = 0; i < 4; i += 1) {
      const okRes = await port.batchEvaluate('doc', q, { priority: 'background' })
      expect(okRes.tier).toBe('tier2_cpu_onnx')
    }
    // 2 次交互快车道忙瞬退（2 / 6 = 33.3% > 20% 触发告警，但异常故障率仍为 0）
    for (let i = 0; i < 2; i += 1) {
      const busyRes = await port.batchEvaluate('query', q, {
        priority: 'interactive',
        timeoutMs: 250
      })
      expect(busyRes.tier).toBe('tier3_deterministic_fallback')
      expect(busyRes.degradeChain[0].reason).toBe('ENGINE_SLOT_BUSY_OR_TIMEOUT')
    }

    expect(capturedBodies[0].priority).toBe('background')
    expect(capturedBodies[4].priority).toBe('interactive')
    expect(tracker.getCounts()).toEqual({ total: 4, tier3: 0, ratio: 0 })
    expect(tracker.getFastLaneBusySkipCount()).toBe(2)
    expect(tracker.getBusySkipRatio()).toBeCloseTo(2 / 6, 6)
    expect(tracker.getBusySkipMetrics()).toEqual({
      fastLaneBusySkip: 2,
      busySkipRatio: 2 / 6,
      alert: true
    })

    // batchEvaluateItems 透传 stateText 与 priority，并兼容 Omni Rust 扁平响应
    const batchOut = await port.batchEvaluateItems(
      [{ itemId: 'item-1', state: 'search anchor', questions: q }],
      { priority: 'background' }
    )
    const lastBody = capturedBodies[capturedBodies.length - 1]
    expect(lastBody.priority).toBe('background')
    expect((lastBody.batchItems as Array<Record<string, unknown>>)[0].stateText).toBe(
      'search anchor'
    )
    expect(batchOut['item-1'].tier).toBe('tier2_cpu_onnx')
    expect(batchOut['item-1'].answers.q1.noulProbability).toBe(0.9)
  })
})
