import { describe, it, expect, vi, beforeEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import type { DimensionTag } from '@firefly/types'
import { logger } from '@firefly/shared'

const mockIsReady = vi.fn<() => boolean>()
const mockBatchEvaluate = vi.fn()

vi.mock('../../../ai/decision-runtime-singleton', () => ({
  getDecisionRuntimeSingleton: () => ({
    isReady: mockIsReady,
    cachingPort: {
      batchEvaluate: mockBatchEvaluate
    }
  })
}))

import {
  COMPETITION_HIGH_CONF,
  COMPETITION_MARGIN,
  COMPETITION_MIN_SIM,
  MAX_CLUSTER_LEAF_CAPACITY,
  runPostClusterPrototypeCompetitionWithDecision,
  type ActiveLeafClusterTarget,
  type OntologyParentEntry
} from '../ontology-cluster-fusion'
import { DECISION_ESCAPE_OPTION_KEY } from '../../../ai/decision-runtime-port'

function makeTag(code: string, tagValue: string, domain = 'image'): DimensionTag {
  return {
    dimensionId: 'dim_theme',
    dimensionCode: 'theme',
    dimensionName: 'Theme',
    tagValue,
    fileCount: 2,
    level: 1,
    code,
    codePath: `theme/${code}`,
    namePath: `Theme/${tagValue}`,
    meta: { mediaDomain: domain }
  } as DimensionTag
}

function makeUnitVecWithCosine(cos: number): number[] {
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos))
  return [cos, sin]
}

describe('runPostClusterPrototypeCompetitionWithDecision', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function buildBaseHarness(params: { tagVec: number[]; ontoVec: number[]; clusterVec: number[] }) {
    const tag = makeTag('_ext.sunset_beach', 'Sunset Beach', 'image')
    const ontoParentTag = makeTag('omw.nature', 'Nature', 'image')
    const ontoEntry: OntologyParentEntry = {
      tag: ontoParentTag,
      domain: 'image',
      children: [],
      prototypeEmbedding: params.ontoVec
    }

    const clusterNode = makeTag('theme.cluster_travel', 'Travel', 'image')
    const clusterTarget: ActiveLeafClusterTarget = {
      domain: 'image',
      clusterNode,
      clusterCode: 'theme.cluster_travel',
      clusterCodePath: 'theme/theme.cluster_travel',
      clusterNamePath: 'Theme/Travel',
      memberLevel: 2,
      memberTags: [],
      centroidEmbedding: params.clusterVec
    }

    const assignedMemberTags = new Set<DimensionTag>()
    const absorbedIntoOntologyMap = new Map<DimensionTag, DimensionTag[]>()
    const recordAbsorbedUnderOntology = vi.fn()
    const attachMemberUnderCluster = vi.fn()
    const resolveMemberFileSetAndCount = vi.fn((members: DimensionTag[]) => ({
      fileSet: new Set(members.map((_, i) => `fp_${i}`)),
      fileCount: members.length
    }))
    const embMap = new Map<string, number[]>([[tag.code!, params.tagVec]])

    return {
      tag,
      ontoParentTag,
      clusterTarget,
      recordAbsorbedUnderOntology,
      attachMemberUnderCluster,
      assignedMemberTags,
      params: {
        db: {},
        wsKey: undefined,
        rootGroupCode: 'theme',
        embeddingProfile: 'test-profile',
        embeddingDim: 2,
        remainingForCompetition: [tag],
        tagDomainMap: new Map([[tag.code!, 'image' as const]]),
        ontologyParentsByDomain: new Map([['image' as const, [ontoEntry]]]),
        activeLeafClustersByDomain: new Map([['image' as const, [clusterTarget]]]),
        assignedMemberTags,
        absorbedIntoOntologyMap,
        recordAbsorbedUnderOntology,
        attachMemberUnderCluster,
        resolveMemberFileSetAndCount,
        loadCachedTagEmbeddings: () => embMap
      }
    }
  }

  it('flips gray-zone assignment when top-1/top-2 margin < COMPETITION_MARGIN and decision model chooses runner-up', async () => {
    // tagVec = [1, 0]
    // ontology rawSim = 0.67 => score = 0.70 (with +0.03 bias)
    // cluster  rawSim = 0.69 => score = 0.69 (margin = 0.01 < 0.03)
    expect(0.7 - 0.69).toBeLessThan(COMPETITION_MARGIN)
    const { params, tag, clusterTarget, recordAbsorbedUnderOntology, attachMemberUnderCluster } =
      buildBaseHarness({
        tagVec: [1, 0],
        ontoVec: makeUnitVecWithCosine(0.67),
        clusterVec: makeUnitVecWithCosine(0.69)
      })

    mockIsReady.mockReturnValue(true)
    mockBatchEvaluate.mockResolvedValue({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        q_0: {
          questionId: 'q_0',
          type: 'choice',
          choiceKey: 'opt_1',
          probabilities: { opt_0: 0.25, opt_1: 0.72, [DECISION_ESCAPE_OPTION_KEY]: 0.03 },
          confidence: 0.72,
          route: 'auto'
        }
      }
    })
    const infoSpy = vi.spyOn(logger, 'info')

    await runPostClusterPrototypeCompetitionWithDecision(params)

    expect(mockBatchEvaluate).toHaveBeenCalledTimes(1)
    expect(recordAbsorbedUnderOntology).not.toHaveBeenCalled()
    expect(attachMemberUnderCluster).toHaveBeenCalledWith(
      tag,
      clusterTarget.clusterCode,
      clusterTarget.clusterCodePath,
      clusterTarget.clusterNamePath,
      clusterTarget.memberLevel,
      'image'
    )
    expect(
      infoSpy.mock.calls.some(call =>
        String(call[1] ?? '').includes(
          '[DecisionOntologyFusion] grayItems=1 arbitrated=1 flipped=1 vetoed=0'
        )
      )
    ).toBe(true)
    infoSpy.mockRestore()
  })

  it('vetoes low-confidence match when decision model returns none_of_the_above below COMPETITION_HIGH_CONF', async () => {
    const rawSim = 0.68
    expect(rawSim).toBeGreaterThanOrEqual(COMPETITION_MIN_SIM)
    expect(rawSim).toBeLessThan(COMPETITION_HIGH_CONF)

    const { params, recordAbsorbedUnderOntology, attachMemberUnderCluster, assignedMemberTags } =
      buildBaseHarness({
        tagVec: [1, 0],
        ontoVec: makeUnitVecWithCosine(rawSim),
        clusterVec: makeUnitVecWithCosine(0.4)
      })

    mockIsReady.mockReturnValue(true)
    mockBatchEvaluate.mockResolvedValue({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        q_0: {
          questionId: 'q_0',
          type: 'choice',
          choiceKey: DECISION_ESCAPE_OPTION_KEY,
          probabilities: { opt_0: 0.2, [DECISION_ESCAPE_OPTION_KEY]: 0.8 },
          confidence: 0.8,
          route: 'abstain'
        }
      }
    })

    await runPostClusterPrototypeCompetitionWithDecision(params)

    expect(mockBatchEvaluate).toHaveBeenCalledTimes(1)
    expect(recordAbsorbedUnderOntology).not.toHaveBeenCalled()
    expect(attachMemberUnderCluster).not.toHaveBeenCalled()
    expect(assignedMemberTags.size).toBe(0)
  })

  it('falls back transparently to pure-vector winner when decision runtime is not ready', async () => {
    const { params, ontoParentTag, tag, recordAbsorbedUnderOntology, attachMemberUnderCluster } =
      buildBaseHarness({
        tagVec: [1, 0],
        ontoVec: makeUnitVecWithCosine(0.68),
        clusterVec: makeUnitVecWithCosine(0.4)
      })

    mockIsReady.mockReturnValue(false)

    await runPostClusterPrototypeCompetitionWithDecision(params)

    expect(mockBatchEvaluate).not.toHaveBeenCalled()
    expect(recordAbsorbedUnderOntology).toHaveBeenCalledWith(ontoParentTag, tag, 'image')
    expect(attachMemberUnderCluster).not.toHaveBeenCalled()
  })

  it('falls back transparently to pure-vector winner on timeout or tier3 degradation', async () => {
    const warnSpy = vi.spyOn(logger, 'warn')
    mockIsReady.mockReturnValue(true)

    // Case A: timeout
    const timeoutHarness = buildBaseHarness({
      tagVec: [1, 0],
      ontoVec: makeUnitVecWithCosine(0.68),
      clusterVec: makeUnitVecWithCosine(0.4)
    })
    mockBatchEvaluate.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(undefined), 200))
    )

    await runPostClusterPrototypeCompetitionWithDecision(timeoutHarness.params, { timeoutMs: 25 })

    expect(timeoutHarness.recordAbsorbedUnderOntology).toHaveBeenCalledWith(
      timeoutHarness.ontoParentTag,
      timeoutHarness.tag,
      'image'
    )
    expect(timeoutHarness.attachMemberUnderCluster).not.toHaveBeenCalled()

    // Case B: tier3_deterministic_fallback
    const fallbackHarness = buildBaseHarness({
      tagVec: [1, 0],
      ontoVec: makeUnitVecWithCosine(0.68),
      clusterVec: makeUnitVecWithCosine(0.4)
    })
    mockBatchEvaluate.mockResolvedValue({
      tier: 'tier3_deterministic_fallback',
      degradeChain: [
        {
          from: 'tier2_cpu_onnx',
          to: 'tier3_deterministic_fallback',
          reason: 'RUNTIME_INFERENCE_ERROR'
        }
      ],
      answers: {}
    })

    await runPostClusterPrototypeCompetitionWithDecision(fallbackHarness.params)

    expect(fallbackHarness.recordAbsorbedUnderOntology).toHaveBeenCalledWith(
      fallbackHarness.ontoParentTag,
      fallbackHarness.tag,
      'image'
    )
    expect(
      warnSpy.mock.calls.some(c => String(c[1] ?? '').includes('[DecisionOntologyFusion]'))
    ).toBe(true)
    warnSpy.mockRestore()
  })

  it('caps cluster member count at MAX_CLUSTER_LEAF_CAPACITY when multiple orphans win simultaneously', async () => {
    const tagA = makeTag('_ext.orphan_a', 'Orphan A', 'image')
    const tagB = makeTag('_ext.orphan_b', 'Orphan B', 'image')
    const existingMembers = Array.from({ length: MAX_CLUSTER_LEAF_CAPACITY - 1 }, (_, i) =>
      makeTag(`_ext.member_${i}`, `Member ${i}`, 'image')
    )
    const clusterNode = makeTag('theme.cluster_full', 'Almost Full', 'image')
    const clusterTarget: ActiveLeafClusterTarget = {
      domain: 'image',
      clusterNode,
      clusterCode: 'theme.cluster_full',
      clusterCodePath: 'theme/theme.cluster_full',
      clusterNamePath: 'Theme/Almost Full',
      memberLevel: 2,
      memberTags: [...existingMembers],
      centroidEmbedding: [1, 0]
    }
    const assignedMemberTags = new Set<DimensionTag>()
    const attachMemberUnderCluster = vi.fn()
    const resolveMemberFileSetAndCount = vi.fn((members: DimensionTag[]) => ({
      fileSet: new Set(members.map((_, i) => `fp_${i}`)),
      fileCount: members.length
    }))
    const embMap = new Map<string, number[]>([
      [tagA.code!, [1, 0]],
      [tagB.code!, [1, 0]]
    ])
    mockIsReady.mockReturnValue(false)

    await runPostClusterPrototypeCompetitionWithDecision({
      db: {},
      wsKey: undefined,
      rootGroupCode: 'theme',
      embeddingProfile: 'test-profile',
      embeddingDim: 2,
      remainingForCompetition: [tagA, tagB],
      tagDomainMap: new Map([
        [tagA.code!, 'image' as const],
        [tagB.code!, 'image' as const]
      ]),
      ontologyParentsByDomain: new Map(),
      activeLeafClustersByDomain: new Map([['image' as const, [clusterTarget]]]),
      assignedMemberTags,
      absorbedIntoOntologyMap: new Map(),
      recordAbsorbedUnderOntology: vi.fn(),
      attachMemberUnderCluster,
      resolveMemberFileSetAndCount,
      loadCachedTagEmbeddings: () => embMap
    })

    expect(clusterTarget.memberTags.length).toBe(MAX_CLUSTER_LEAF_CAPACITY)
    expect(attachMemberUnderCluster).toHaveBeenCalledTimes(1)
    expect(assignedMemberTags.size).toBe(1)
  })

  it('does not auto-flip gray-zone assignment when decision answer route is review', async () => {
    const { params, tag, ontoParentTag, recordAbsorbedUnderOntology, attachMemberUnderCluster } =
      buildBaseHarness({
        tagVec: [1, 0],
        ontoVec: makeUnitVecWithCosine(0.68),
        clusterVec: makeUnitVecWithCosine(0.4)
      })

    mockIsReady.mockReturnValue(true)
    mockBatchEvaluate.mockResolvedValue({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        q_0: {
          questionId: 'q_0',
          type: 'choice',
          choiceKey: 'opt_1',
          probabilities: { opt_0: 0.15, opt_1: 0.82, [DECISION_ESCAPE_OPTION_KEY]: 0.03 },
          confidence: 0.82,
          route: 'review'
        }
      }
    })

    await runPostClusterPrototypeCompetitionWithDecision(params)

    expect(mockBatchEvaluate).toHaveBeenCalledTimes(1)
    expect(recordAbsorbedUnderOntology).toHaveBeenCalledWith(ontoParentTag, tag, 'image')
    expect(attachMemberUnderCluster).not.toHaveBeenCalled()
  })

  it('preserves completed micro-batch decisions when a subsequent micro-batch times out', async () => {
    const warnSpy = vi.spyOn(logger, 'warn')
    const infoSpy = vi.spyOn(logger, 'info')
    const tags = Array.from({ length: 6 }, (_, i) =>
      makeTag(`_ext.batch_tag_${i}`, `Batch Tag ${i}`, 'image')
    )
    const ontoParentTag = makeTag('omw.nature', 'Nature', 'image')
    const ontoEntry: OntologyParentEntry = {
      tag: ontoParentTag,
      domain: 'image',
      children: [],
      prototypeEmbedding: makeUnitVecWithCosine(0.68)
    }
    const clusterNode = makeTag('theme.cluster_travel', 'Travel', 'image')
    const clusterTarget: ActiveLeafClusterTarget = {
      domain: 'image',
      clusterNode,
      clusterCode: 'theme.cluster_travel',
      clusterCodePath: 'theme/theme.cluster_travel',
      clusterNamePath: 'Theme/Travel',
      memberLevel: 2,
      memberTags: [],
      centroidEmbedding: makeUnitVecWithCosine(0.4)
    }
    const assignedMemberTags = new Set<DimensionTag>()
    const recordAbsorbedUnderOntology = vi.fn()
    const attachMemberUnderCluster = vi.fn()
    const resolveMemberFileSetAndCount = vi.fn((members: DimensionTag[]) => ({
      fileSet: new Set(members.map((_, i) => `fp_${i}`)),
      fileCount: members.length
    }))
    const embMap = new Map<string, number[]>(tags.map(t => [t.code!, [1, 0]]))

    mockIsReady.mockReturnValue(true)
    let callCount = 0
    mockBatchEvaluate.mockImplementation(
      async (_state: unknown, questions: Array<{ id: string }>) => {
        callCount += 1
        // With batchSize=4 and UniversalDecisionRouter per-item dispatch when batchEvaluateItems is absent,
        // the first 4 calls belong to micro-batch 1 and the 5th call begins micro-batch 2 (which times out).
        if (callCount <= 4) {
          return {
            tier: 'tier2_cpu_onnx',
            degradeChain: [],
            answers: Object.fromEntries(
              questions.map(q => [
                q.id,
                {
                  questionId: q.id,
                  type: 'choice',
                  choiceKey: 'opt_1',
                  probabilities: { opt_0: 0.2, opt_1: 0.78, [DECISION_ESCAPE_OPTION_KEY]: 0.02 },
                  confidence: 0.78,
                  route: 'auto'
                }
              ])
            )
          }
        }
        return new Promise(resolve => setTimeout(() => resolve(undefined), 200))
      }
    )

    await runPostClusterPrototypeCompetitionWithDecision(
      {
        db: {},
        wsKey: undefined,
        rootGroupCode: 'theme',
        embeddingProfile: 'test-profile',
        embeddingDim: 2,
        remainingForCompetition: tags,
        tagDomainMap: new Map(tags.map(t => [t.code!, 'image' as const])),
        ontologyParentsByDomain: new Map([['image' as const, [ontoEntry]]]),
        activeLeafClustersByDomain: new Map([['image' as const, [clusterTarget]]]),
        assignedMemberTags,
        absorbedIntoOntologyMap: new Map(),
        recordAbsorbedUnderOntology,
        attachMemberUnderCluster,
        resolveMemberFileSetAndCount,
        loadCachedTagEmbeddings: () => embMap
      },
      { batchSize: 4, batchTimeoutMs: 40, totalBudgetMs: 500 }
    )

    expect(mockBatchEvaluate).toHaveBeenCalledTimes(5)
    expect(attachMemberUnderCluster).toHaveBeenCalledTimes(4)
    for (let i = 0; i < 4; i += 1) {
      expect(attachMemberUnderCluster).toHaveBeenCalledWith(
        tags[i],
        clusterTarget.clusterCode,
        clusterTarget.clusterCodePath,
        clusterTarget.clusterNamePath,
        clusterTarget.memberLevel,
        'image'
      )
    }
    expect(recordAbsorbedUnderOntology).toHaveBeenCalledTimes(2)
    for (let i = 4; i < 6; i += 1) {
      expect(recordAbsorbedUnderOntology).toHaveBeenCalledWith(ontoParentTag, tags[i], 'image')
    }
    expect(
      infoSpy.mock.calls.some(call =>
        String(call[1] ?? '').includes(
          '[DecisionOntologyFusion] grayItems=6 arbitrated=4 flipped=4 vetoed=0'
        )
      )
    ).toBe(true)
    expect(warnSpy.mock.calls.some(call => String(call[1] ?? '').includes('timed out'))).toBe(true)
    warnSpy.mockRestore()
    infoSpy.mockRestore()
  })

  it('灰区排序与默认截断：按 margin 升序 + fileCount 降序优先裁决最模糊且覆盖文件最多的标签，并受 maxItems 保护', async () => {
    const ontoParentTag = makeTag('onto-parent', '旅行')
    const ontoEntry = {
      tag: ontoParentTag,
      code: 'onto-parent',
      prototypeEmbedding: [1, 0]
    }
    const clusterTarget = {
      clusterCode: 'theme::cluster_1',
      clusterCodePath: '/theme/theme::cluster_1',
      clusterNamePath: '/主题/摄影作品',
      clusterNode: makeTag('theme::cluster_1', '摄影作品'),
      memberLevel: 2,
      centroidEmbedding: [0, 1],
      memberTags: [] as DimensionTag[]
    }

    // tagLowFileWideMargin: margin 较大且 fileCount=1
    // tagHighFileTieMargin: margin 较小且 fileCount=20（应排最前）
    // tagLowFileTieMargin: margin 相同但 fileCount=2（应排第二）
    const tagLowFileWideMargin = { ...makeTag('t_wide', '宽间隔低频'), fileCount: 1 }
    const tagLowFileTieMargin = { ...makeTag('t_tight_low', '窄间隔低频'), fileCount: 2 }
    const tagHighFileTieMargin = { ...makeTag('t_tight_high', '窄间隔高频'), fileCount: 20 }
    const tags = [tagLowFileWideMargin, tagLowFileTieMargin, tagHighFileTieMargin]

    // onto 有 +0.03 权威偏置：
    // [0.76, 0.65] -> onto=0.79, cluster=0.65 -> margin=0.14 (较宽)
    // [0.70, 0.714] -> onto=0.73, cluster=0.714 -> margin=0.016 (极窄)
    const embMap = new Map<string, number[]>([
      ['t_wide', [0.76, 0.65]],
      ['t_tight_low', [0.7, 0.714]],
      ['t_tight_high', [0.7, 0.714]]
    ])

    const assignedMemberTags = new Set<DimensionTag>()
    const recordAbsorbedUnderOntology = vi.fn()
    const attachMemberUnderCluster = vi.fn()
    const resolveMemberFileSetAndCount = vi.fn(() => ({ fileSet: new Set(['f1']), fileCount: 1 }))

    mockIsReady.mockReturnValue(true)
    const arbitratedTagNames: string[] = []
    mockBatchEvaluate.mockImplementation(
      async (_state: unknown, questions: Array<{ id: string; instructions?: string }>) => {
        for (const q of questions) {
          arbitratedTagNames.push(q.instructions || q.id)
        }
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: Object.fromEntries(
            questions.map(q => [
              q.id,
              {
                questionId: q.id,
                type: 'choice',
                choiceKey: 'opt_1',
                probabilities: { opt_0: 0.2, opt_1: 0.78, [DECISION_ESCAPE_OPTION_KEY]: 0.02 },
                confidence: 0.78,
                route: 'auto'
              }
            ])
          )
        }
      }
    )

    await runPostClusterPrototypeCompetitionWithDecision(
      {
        db: {},
        wsKey: undefined,
        rootGroupCode: 'theme',
        embeddingProfile: 'test-profile',
        embeddingDim: 2,
        remainingForCompetition: tags,
        tagDomainMap: new Map(tags.map(t => [t.code!, 'image' as const])),
        ontologyParentsByDomain: new Map([['image' as const, [ontoEntry]]]),
        activeLeafClustersByDomain: new Map([['image' as const, [clusterTarget]]]),
        assignedMemberTags,
        absorbedIntoOntologyMap: new Map(),
        recordAbsorbedUnderOntology,
        attachMemberUnderCluster,
        resolveMemberFileSetAndCount,
        loadCachedTagEmbeddings: () => embMap
      },
      { maxItems: 2, batchSize: 1, totalBudgetMs: 1000 }
    )

    // maxItems=2 仅裁决前 2 项，且裁决队列按 margin 升序 + fileCount 降序排列：
    // 先裁决 窄间隔高频(fileCount=20)，再裁决 窄间隔低频(fileCount=2)，宽间隔项被截断走向量结果
    expect(arbitratedTagNames).toHaveLength(2)
    expect(arbitratedTagNames[0]).toContain('窄间隔高频')
    expect(arbitratedTagNames[1]).toContain('窄间隔低频')
    expect(attachMemberUnderCluster).toHaveBeenCalledTimes(2)
    const attachedTags = attachMemberUnderCluster.mock.calls.map(call => call[0])
    expect(attachedTags).toContain(tagHighFileTieMargin)
    expect(attachedTags).toContain(tagLowFileTieMargin)
    expect(attachedTags).not.toContain(tagLowFileWideMargin)
  })
})
