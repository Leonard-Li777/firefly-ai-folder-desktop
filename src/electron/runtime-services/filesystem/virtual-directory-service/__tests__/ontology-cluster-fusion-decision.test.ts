import { describe, it, expect, vi, beforeEach } from 'vitest'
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
})
