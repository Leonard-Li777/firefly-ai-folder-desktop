import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({ getValue: () => undefined })
  }
}))
import {
  PENDING_EMBEDDING_MODEL_FINGERPRINT,
  isPendingEmbeddingFingerprint,
  resolveEffectiveEmbeddingProfileAndDim
} from '../../../utils/embedding-dim'
import {
  UNEMBEDDABLE_DETERMINISTIC_THRESHOLD,
  buildPanClusterQuintupleKey,
  bumpPanClusterGeneration,
  clearSessionUnembeddableForFingerprint,
  dispatchFullDbTagBackfill,
  evaluatePanClusterCoverageTier,
  getPanClusterGeneration,
  getSessionUnembeddableTagIds,
  inFlightFullDbTagBackfillMap,
  isTagUnembeddableInSession,
  partitionHacItemsWithConservation,
  recordTagEmbedFailure,
  refreshActiveTextTowerFingerprint
} from '../virtual-directory-service/tag-tree-query-pan-helpers'
import {
  PAN_OPEN_TAG_FILTER_RULE_VERSION as STUB_FILTER_RULE_VERSION,
  isClusterMedoidNameBlocked as stubIsBlocked,
  isNegatedAcousticOrVisualNoise as stubIsNegated,
  isOpenTagNoiseForCluster as stubIsOpenNoise
} from '../../../../shared/pro-stub/clustering/dimension-tree-snapshot-helper'

describe('Wave 4 / T11: Embedding triple, quintuple key, singleflight, unembeddable & HAC conservation', () => {
  afterEach(() => {
    clearSessionUnembeddableForFingerprint()
    inFlightFullDbTagBackfillMap.clear()
    refreshActiveTextTowerFingerprint(null)
  })

  it('returns pending sentinel when text tower is cold and falls back to app_config for profile/dim', () => {
    const config = {
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified'
        if (key === 'EMBEDDING_MRL_DIMENSION') return 1024 // illegal slot -> normalized to 512
        return undefined
      }
    }
    const tripleCold = resolveEffectiveEmbeddingProfileAndDim({
      config,
      activeTextTowerFingerprint: 'sha256:abc',
      isTextTowerReady: false
    })
    expect(tripleCold.embeddingProfile).toBe('gemma_unified')
    expect(tripleCold.embeddingDim).toBe(512)
    expect(tripleCold.embeddingModelFingerprint).toBe(PENDING_EMBEDDING_MODEL_FINGERPRINT)
    expect(isPendingEmbeddingFingerprint(tripleCold.embeddingModelFingerprint)).toBe(true)

    const tripleReady = resolveEffectiveEmbeddingProfileAndDim({
      config,
      activeTextTowerFingerprint: 'sha256:abc',
      isTextTowerReady: true
    })
    expect(tripleReady.embeddingModelFingerprint).toBe('sha256:abc')
    expect(isPendingEmbeddingFingerprint(tripleReady.embeddingModelFingerprint)).toBe(false)
  })

  it('builds quintuple cache key and defaults missing filterRuleVersion to 0', () => {
    const legacy = buildPanClusterQuintupleKey({
      embeddingProfile: 'gemma_unified::raw_v2',
      embeddingDim: 512,
      embeddingModelFingerprint: 'sha256:abc',
      tagSetHash: 'hash1'
    })
    const current = buildPanClusterQuintupleKey({
      embeddingProfile: 'gemma_unified::raw_v2',
      embeddingDim: 512,
      embeddingModelFingerprint: 'sha256:abc',
      tagSetHash: 'hash1',
      filterRuleVersion: 2
    })
    expect(legacy).toContain('|frv0')
    expect(current).toContain('|frv2')
    expect(legacy).not.toBe(current)
  })

  it('classifies coverage tiers accurately (100%, 80%-99%, <80%)', () => {
    expect(evaluatePanClusterCoverageTier(10, 10)).toBe('complete')
    expect(evaluatePanClusterCoverageTier(10, 8)).toBe('partial_high')
    expect(evaluatePanClusterCoverageTier(10, 9)).toBe('partial_high')
    expect(evaluatePanClusterCoverageTier(10, 7)).toBe('low')
  })

  it('deduplicates concurrent full-DB diff backfill across different tagSetHash callers', async () => {
    const loadAllMissing = vi.fn(async () => [
      { tagKey: 't1', text: 'tag 1' },
      { tagKey: 't2', text: 'tag 2' }
    ])
    const runBackfill = vi.fn(async (candidates: Array<{ tagKey: string; text: string }>) => ({
      saved: candidates.length
    }))

    const first = dispatchFullDbTagBackfill({
      workspaceId: 'ws1',
      embeddingProfile: 'gemma_unified',
      embeddingDim: 512,
      embeddingModelFingerprint: 'sha256:v1',
      loadAllMissingTagCandidates: loadAllMissing,
      runBackfill
    })
    const second = dispatchFullDbTagBackfill({
      workspaceId: 'ws1',
      embeddingProfile: 'gemma_unified',
      embeddingDim: 512,
      embeddingModelFingerprint: 'sha256:v1',
      loadAllMissingTagCandidates: loadAllMissing,
      runBackfill
    })

    expect(first.dispatched).toBe(true)
    expect(second.dispatched).toBe(false)
    expect(first.key).toBe(second.key)

    const [r1, r2] = await Promise.all([first.promise, second.promise])
    expect(r1).toEqual({ attempted: 2, saved: 2 })
    expect(r2).toEqual({ attempted: 2, saved: 2 })
    expect(loadAllMissing).toHaveBeenCalledTimes(1)
    expect(runBackfill).toHaveBeenCalledTimes(1)
  })

  it('counts only deterministic errors toward N=3 session unembeddable and clears on fingerprint change', () => {
    const fp = 'sha256:model-a'
    expect(recordTagEmbedFailure(fp, 'bad_tag', 'transient')).toEqual({
      count: 0,
      markedUnembeddable: false
    })
    expect(recordTagEmbedFailure(fp, 'bad_tag', 'deterministic')).toEqual({
      count: 1,
      markedUnembeddable: false
    })
    expect(recordTagEmbedFailure(fp, 'bad_tag', 'deterministic')).toEqual({
      count: 2,
      markedUnembeddable: false
    })
    expect(UNEMBEDDABLE_DETERMINISTIC_THRESHOLD).toBe(3)
    expect(recordTagEmbedFailure(fp, 'bad_tag', 'deterministic')).toEqual({
      count: 3,
      markedUnembeddable: true
    })
    expect(isTagUnembeddableInSession(fp, 'bad_tag')).toBe(true)
    expect(getSessionUnembeddableTagIds(fp)).toEqual(['bad_tag'])

    // Switching fingerprint resets old session unembeddable state and bumps generation
    const genBefore = getPanClusterGeneration()
    refreshActiveTextTowerFingerprint('sha256:model-b')
    expect(getPanClusterGeneration()).toBeGreaterThan(genBefore)
    expect(isTagUnembeddableInSession(fp, 'bad_tag')).toBe(false)
    expect(bumpPanClusterGeneration()).toBeGreaterThan(genBefore + 1)
  })

  it('conserves all items in HAC partitioning (input === ready + pending) with no empty embedding', () => {
    const items = [
      { fingerprint: 'a', label: 'A' },
      { fingerprint: 'b', label: 'B' },
      { fingerprint: 'c', label: 'C' }
    ]
    const cache = new Map<string, number[]>([
      ['a', [0.1, 0.2]],
      ['b', []] // empty must go to pending, never passed to HAC
    ])
    const { ready, pending } = partitionHacItemsWithConservation(items, cache)
    expect(ready.length + pending.length).toBe(items.length)
    expect(ready.map(x => x.fingerprint)).toEqual(['a'])
    expect(pending.map(x => x.fingerprint)).toEqual(['b', 'c'])
    expect(ready[0].embedding.length).toBeGreaterThan(0)
  })
})

describe('Wave 4 / T12: OSS pro-stub identity contract', () => {
  it('returns fixed filterRuleVersion = 1 (never 0) and identity false noise checks', () => {
    expect(STUB_FILTER_RULE_VERSION).toBe(1)
    expect(STUB_FILTER_RULE_VERSION).not.toBe(0)
    expect(stubIsNegated('无明显环境噪音')).toBe(false)
    expect(stubIsOpenNoise('无明显环境噪音', '_ext.x')).toBe(false)
    expect(stubIsBlocked('PDHM00', 'medoid', '_ext.pdhm00')).toBe(false)
  })
})
