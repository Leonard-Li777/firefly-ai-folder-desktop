import { describe, it, expect, vi, beforeEach } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'
import type { DimensionTag } from '@firefly/types'

const mockOntologyIsReady = vi.fn<() => boolean>()
const mockOntologyBatchEvaluate = vi.fn()

vi.mock('../decision-runtime-singleton', () => ({
  getDecisionRuntimeSingleton: () => ({
    isReady: mockOntologyIsReady,
    cachingPort: {
      batchEvaluate: mockOntologyBatchEvaluate
    }
  })
}))

import {
  selectHighEntropyCutPairs,
  resolveGreedyConflictFreeCliqueMerges,
  arbitrateEdgeClusterMerges,
  type EdgeMergeArbitrationResult
} from '../../clustering/decision-clustering-arbiter'
import {
  computeMeanVector,
  computeMeanCenteredCosine,
  deBiasVectorsWithBackgroundPool,
  DECISION_ONTOLOGY_BATCH_SIZE,
  DEBIASED_COMPETITION_MIN_SIM,
  DEBIASED_COMPETITION_HIGH_CONF,
  DEBIASED_COMPETITION_MARGIN,
  runPostClusterPrototypeCompetitionWithDecision,
  type ActiveLeafClusterTarget,
  type OntologyParentEntry
} from '../../filesystem/virtual-directory-service/ontology-cluster-fusion'
import {
  TEXT_SINGLE_SELECT_DIMENSION_CODES,
  getRealChildTagCodesForDimension,
  preRecallTopKOptionsForDimension,
  LEGACY_FAKE_BUILTIN_TAG_ALIASES,
  expandTagCodesForQuery,
  normalizeReadTagCode,
  dedupAliasAwareWriteInTx
} from '../../taxonomy/decision-taxonomy-service'
import {
  buildFileContentVersion,
  CANONICAL_TEXT_NULL_SENTINEL,
  commitDecisionWritebackWithCas,
  DecisionIdleBackfillQueue,
  type DecisionSixTupleVersionSnapshot
} from '../decision-idle-backfill'
import {
  AV_PRE_GATE_TIMEOUT_MS,
  evaluateAvPreGateWithDecision
} from '../av-enhance-runtime-bootstrap'
import { VideoAvEnhancementDao } from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import {
  VIDEO_DECISION_TEXT_TAG_BATCH_SIZE,
  tagVideoTextSegmentsWithDecision
} from '../../video/video-decision-text-tagger'
import {
  VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET,
  VIDEO_DECISION_TEXT_SOURCE
} from '../../video/video-chunk-tag-coalescing'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchResult,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../decision-runtime-port'

function createMockPort(
  handler: (
    state: string | Record<string, unknown>,
    questions: DecisionQuestion[]
  ) => Promise<DecisionBatchResult>
): DecisionRuntimePort {
  return {
    batchEvaluate: vi.fn(handler)
  }
}

describe('Stage 2 (T6–T9) Unit & Regression Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // =========================================================================
  // T6: Smart Clustering Omni Wiring, Active Sampling & Clique Merge
  // =========================================================================
  describe('T6: Clustering High-Entropy Active Sampling & Conflict-Free Clique Merge', () => {
    it('selectHighEntropyCutPairs caps sampling at <= 5% and prioritizes highest-entropy cut pairs', () => {
      const candidates = Array.from({ length: 100 }, (_, i) => ({
        pairId: `p_${i}`,
        clusterAId: `c_${i}`,
        clusterBId: `c_${i + 100}`,
        similarity: i === 50 ? 0.5 : i === 51 ? 0.52 : 0.84 - (i % 10) * 0.01
      }))
      const selected = selectHighEntropyCutPairs(candidates, {
        maxFraction: 0.05
      })
      expect(selected.length).toBeLessThanOrEqual(5)
      expect(selected[0]?.pairId).toBe('p_50')
      expect(selected[1]?.pairId).toBe('p_51')
    })

    it('resolveGreedyConflictFreeCliqueMerges blocks negative-edge triangles and enforces maxLeafSize', () => {
      const results: EdgeMergeArbitrationResult[] = [
        {
          pairId: 'ab',
          clusterAId: 'A',
          clusterBId: 'B',
          mergeApproved: true,
          route: 'auto',
          rankScore: 3.2,
          rankScoreKind: 'noul_logit_margin'
        },
        {
          pairId: 'bc',
          clusterAId: 'B',
          clusterBId: 'C',
          mergeApproved: true,
          route: 'auto',
          rankScore: 2.5,
          rankScoreKind: 'noul_logit_margin'
        },
        {
          // Explicit negative edge between A and C must block {A,B} + {C} triangle!
          pairId: 'ac',
          clusterAId: 'A',
          clusterBId: 'C',
          mergeApproved: false,
          route: 'auto',
          rankScore: -2.0,
          rankScoreKind: 'noul_logit_margin'
        },
        {
          pairId: 'de',
          clusterAId: 'D',
          clusterBId: 'E',
          mergeApproved: true,
          route: 'auto',
          rankScore: 2.8,
          rankScoreKind: 'noul_logit_margin'
        },
        {
          pairId: 'fg',
          clusterAId: 'F',
          clusterBId: 'G',
          mergeApproved: true,
          route: 'auto',
          rankScore: 2.9,
          rankScoreKind: 'noul_logit_margin'
        },
        {
          pairId: 'gh',
          clusterAId: 'G',
          clusterBId: 'H',
          mergeApproved: true,
          route: 'auto',
          rankScore: 2.4,
          rankScoreKind: 'noul_logit_margin'
        },
        {
          // Uncertain review edge must NOT be treated as an explicit negative conflict edge
          pairId: 'fh_review',
          clusterAId: 'F',
          clusterBId: 'H',
          mergeApproved: false,
          route: 'review',
          rankScore: 0.1,
          rankScoreKind: 'noul_logit_margin'
        }
      ]
      const sizes = new Map<string, number>([
        ['A', 10],
        ['B', 10],
        ['C', 10],
        ['D', 30],
        ['E', 25],
        ['F', 5],
        ['G', 5],
        ['H', 5]
      ])
      const outcome = resolveGreedyConflictFreeCliqueMerges(results, sizes, { maxLeafSize: 50 })

      expect(outcome.acceptedMerges.map(m => m.pairId)).toEqual(['ab', 'fg', 'gh'])
      expect(outcome.rejectedByConflict).toContain('bc')
      expect(outcome.rejectedByConflict).not.toContain('gh')
      expect(outcome.rejectedByMaxLeafSize).toContain('de')
    })

    it('arbitrateEdgeClusterMerges routes through UniversalDecisionRouter with targetText Siamese right tower', async () => {
      const capturedQuestions: DecisionQuestion[] = []
      const port = createMockPort(async (_state, questions) => {
        capturedQuestions.push(...questions)
        const answers: DecisionBatchResult['answers'] = {}
        for (const q of questions) {
          answers[q.id] = {
            questionId: q.id,
            type: 'noul',
            noulProbability: 0.91,
            noulLogitMargin: 2.4,
            probabilities: { yes: 0.91, no: 0.09 },
            confidence: 0.91,
            route: 'auto'
          }
        }
        return { tier: 'tier2_cpu_onnx', degradeChain: [], answers }
      })

      const res = await arbitrateEdgeClusterMerges(
        port,
        [
          {
            pairId: 'pair_1',
            clusterAId: 'c1',
            clusterBId: 'c2',
            clusterAName: 'Invoices 2025',
            clusterBName: 'Receipts 2025',
            clusterACard: '[Cluster] Invoices 2025 | samples: inv1.pdf, inv2.pdf',
            clusterBCard: '[Cluster] Receipts 2025 | samples: rcpt1.pdf, rcpt2.pdf'
          }
        ],
        { noulLogitMarginAvailable: true }
      )

      expect(res.forbidTransitiveCascade).toBe(true)
      expect(res.results).toHaveLength(1)
      expect(res.results[0].mergeApproved).toBe(true)
      expect(res.results[0].rankScoreKind).toBe('noul_logit_margin')
      expect(res.results[0].rankScore).toBeCloseTo(2.4, 3)
      expect(capturedQuestions[0]?.targetText).toContain('Receipts 2025')
    })
  })

  // =========================================================================
  // T7: Ontology-Cluster Fusion Debiasing, Batch Size 12 & High-Sim Veto
  // =========================================================================
  describe('T7: Ontology-Cluster Fusion Debiased Cosine & High-Sim Veto', () => {
    it('deBiasVectorsWithBackgroundPool counters anisotropy hubness and exports debiased thresholds', () => {
      expect(DECISION_ONTOLOGY_BATCH_SIZE).toBe(12)
      expect(DEBIASED_COMPETITION_MIN_SIM).toBeCloseTo(0.28, 3)
      expect(DEBIASED_COMPETITION_HIGH_CONF).toBeCloseTo(0.52, 3)
      expect(DEBIASED_COMPETITION_MARGIN).toBeCloseTo(0.06, 3)

      // Two anisotropic vectors pointing mostly along [1, 0, 0] with opposite minor components
      const a = [0.98, 0.2, 0]
      const b = [0.98, -0.2, 0]
      const c = [0.98, 0, 0.2]
      const mean = computeMeanVector([a, b, c])!
      expect(mean).not.toBeNull()

      const debiasedCos = computeMeanCenteredCosine(a, b, mean)
      // Raw cosine is ~0.92, while mean-centered cosine separates opposite minor directions (< 0)
      expect(debiasedCos).toBeLessThan(0)

      const pool = deBiasVectorsWithBackgroundPool(
        new Map([
          ['a', a],
          ['b', b],
          ['c', c]
        ])
      )
      expect(pool.mean).not.toBeNull()
      expect(pool.debiasedMap.size).toBe(3)
    })

    it('processes >24 gray-zone items without 24-item cap and allows high-sim (>= 0.74) veto when includeHighSimForVeto=true', async () => {
      const makeTag = (code: string, tagValue: string): DimensionTag =>
        ({
          dimensionId: 'dim_theme',
          dimensionCode: 'theme',
          dimensionName: 'Theme',
          tagValue,
          fileCount: 2,
          level: 1,
          code,
          codePath: `theme/${code}`,
          namePath: `Theme/${tagValue}`,
          meta: { mediaDomain: 'image' }
        }) as DimensionTag

      const ontoParentTag = makeTag('omw.nature', 'Nature')
      const ontoEntry: OntologyParentEntry = {
        tag: ontoParentTag,
        domain: 'image',
        children: [],
        prototypeEmbedding: [1, 0]
      }
      const clusterTarget: ActiveLeafClusterTarget = {
        domain: 'image',
        clusterNode: makeTag('theme.cluster_travel', 'Travel'),
        clusterCode: 'theme.cluster_travel',
        clusterCodePath: 'theme/theme.cluster_travel',
        clusterNamePath: 'Theme/Travel',
        memberLevel: 2,
        memberTags: [],
        centroidEmbedding: [0.95, 0.312]
      }

      // Create 26 tags with high similarity (0.99) to ontoParentTag to test >24 cap removal + high-sim veto
      const tags = Array.from({ length: 26 }, (_, i) => makeTag(`_ext.tag_${i}`, `Tag ${i}`))
      const embMap = new Map<string, number[]>(tags.map(t => [t.code!, [0.99, 0.141]]))
      const tagDomainMap = new Map<string, 'image'>(tags.map(t => [t.code!, 'image']))
      const assignedMemberTags = new Set<DimensionTag>()
      const recordAbsorbedUnderOntology = vi.fn()
      const attachMemberUnderCluster = vi.fn()

      mockOntologyIsReady.mockReturnValue(true)
      mockOntologyBatchEvaluate.mockImplementation(
        async (_state, questions: DecisionQuestion[]) => {
          const answers: DecisionBatchResult['answers'] = {}
          for (const q of questions) {
            answers[q.id] = {
              questionId: q.id,
              type: 'choice',
              choiceKey: DECISION_ESCAPE_OPTION_KEY,
              probabilities: { opt_0: 0.1, [DECISION_ESCAPE_OPTION_KEY]: 0.9 },
              confidence: 0.9,
              route: 'abstain'
            }
          }
          return { tier: 'tier2_cpu_onnx', degradeChain: [], answers }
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
          tagDomainMap,
          ontologyParentsByDomain: new Map([['image', [ontoEntry]]]),
          activeLeafClustersByDomain: new Map([['image', [clusterTarget]]]),
          assignedMemberTags,
          absorbedIntoOntologyMap: new Map(),
          recordAbsorbedUnderOntology,
          attachMemberUnderCluster,
          resolveMemberFileSetAndCount: members => ({
            fileSet: new Set(members.map((_, idx) => `fp_${idx}`)),
            fileCount: members.length
          }),
          loadCachedTagEmbeddings: () => embMap
        },
        { includeHighSimForVeto: true }
      )

      // All 26 items should be vetoed (no 24-item cap, no high-sim veto deadlock)
      expect(recordAbsorbedUnderOntology).not.toHaveBeenCalled()
      expect(attachMemberUnderCluster).not.toHaveBeenCalled()
      expect(assignedMemberTags.size).toBe(0)
      expect(mockOntologyBatchEvaluate.mock.calls.length).toBeGreaterThanOrEqual(3)
    })
  })

  // =========================================================================
  // T8: Real Controlled Codes, Regression Case 5, Permanent Aliases & Case 14 CAS
  // =========================================================================
  describe('T8: Real Controlled Codes, Regression Case 5 & Case 14 (6-Tuple CAS)', () => {
    it('extracts real child codes for all 11 text single-select dimensions and excludes rule-owned dimensions', () => {
      expect(TEXT_SINGLE_SELECT_DIMENSION_CODES).toHaveLength(11)
      for (const dim of TEXT_SINGLE_SELECT_DIMENSION_CODES) {
        const children = getRealChildTagCodesForDimension(dim)
        expect(children.length).toBeGreaterThan(0)
      }
      expect(getRealChildTagCodesForDimension('builtin.content_rating')).toContain(
        'builtin.all_ages'
      )
      // Rule-owned dimension must be excluded
      expect(getRealChildTagCodesForDimension('builtin.file_type')).toEqual([])
      expect(getRealChildTagCodesForDimension('builtin.file_size')).toEqual([])
    })

    it('Regression Case 5: >11 options pre-recall sets candidatePoolPruned=true, candidateTruncated=false when #11/#12 margin >= 0.05, else true', () => {
      const options = Array.from({ length: 15 }, (_, i) => ({
        key: `builtin.opt_${i}`,
        label: `Option ${i}`
      }))

      // Non-tied margin: #11 score = 0.50, #12 score = 0.40 => margin = 0.10 >= 0.05
      const clearScores = new Map<string, number>()
      options.forEach((o, i) =>
        clearScores.set(o.key, i < 11 ? 0.9 - i * 0.04 : 0.4 - (i - 11) * 0.05)
      )
      const clearRes = preRecallTopKOptionsForDimension(options, clearScores)
      expect(clearRes.options).toHaveLength(11)
      expect(clearRes.candidatePoolPruned).toBe(true)
      expect(clearRes.candidateTruncated).toBe(false)
      expect(clearRes.boundaryMargin).toBeGreaterThanOrEqual(0.05)

      // Tied margin: #11 score = 0.50, #12 score = 0.48 => margin = 0.02 < 0.05
      const tiedScores = new Map<string, number>()
      options.forEach((o, i) => tiedScores.set(o.key, i < 11 ? 0.6 - i * 0.01 : 0.48))
      const tiedRes = preRecallTopKOptionsForDimension(options, tiedScores)
      expect(tiedRes.options).toHaveLength(11)
      expect(tiedRes.candidatePoolPruned).toBe(true)
      expect(tiedRes.candidateTruncated).toBe(true)
    })

    it('permanent read-time alias 3-point DAO contract expands queries, normalizes reads, and deduplicates writes without touching authoritative codes', () => {
      // Authoritative real code must never be overwritten by alias table
      const realCode = getRealChildTagCodesForDimension('builtin.security_level')[0]
      expect(normalizeReadTagCode(realCode)).toBe(realCode)

      const firstLegacyEntry = Object.entries(LEGACY_FAKE_BUILTIN_TAG_ALIASES)[0]
      expect(firstLegacyEntry).toBeDefined()
      const [legacyCode, canonicalCode] = firstLegacyEntry!

      expect(normalizeReadTagCode(legacyCode)).toBe(canonicalCode)
      expect(expandTagCodesForQuery(canonicalCode)).toEqual(
        expect.arrayContaining([canonicalCode, legacyCode])
      )

      const stored = new Set<string>([legacyCode, 'other.tag'])
      const mockDb = {
        transaction: <T>(fn: () => T) => fn
      }
      const dedup = dedupAliasAwareWriteInTx({
        db: mockDb,
        canonicalCode,
        readExistingCodesInTx: () => Array.from(stored),
        deleteCodeInTx: c => stored.delete(c),
        insertCodeInTx: c => stored.add(c)
      })
      expect(dedup.inserted).toBe(true)
      expect(dedup.replacedLegacyAliases).toEqual([legacyCode])
      expect(stored.has(canonicalCode)).toBe(true)
      expect(stored.has(legacyCode)).toBe(false)
    })

    it('Regression Case 14 (CAS): 6-tuple CAS with workspaceId ignores sidecarSeq, protects user edits, and blocks NULL canonical_text_hash', () => {
      const mockDb = {
        transaction: <T>(fn: () => T) => fn
      }
      const baseSnap: DecisionSixTupleVersionSnapshot = {
        fileContentVersion: buildFileContentVersion('fp_1', 1000, 'canon_hash_abc'),
        taxonomyVersion: 'tax_v1',
        templateVersion: 'tpl_v1',
        modelAssetHash: 'model_v1',
        calibrationHash: 'cal_v1',
        effectiveCalibrationHash: 'eff_cal_v1',
        effectivePriorHash: 'eff_prior_v1'
      }

      // 1. Exact 6-tuple match succeeds (even if unrelated global sidecarSeq changed)
      const okRes = commitDecisionWritebackWithCas({
        db: mockDb,
        expectedSnapshot: baseSnap,
        workspaceId: 7,
        requiresCanonicalText: true,
        incomingDecisionVersion: 2,
        readCurrentInTx: () => ({
          version: { ...baseSnap },
          source: 'rule_preflight',
          tagGroup: 'ai',
          workspaceId: 7,
          decisionVersion: 1
        }),
        writeInTx: () => 'written'
      })
      expect(okRes).toEqual({ status: 'committed', value: 'written' })

      // 2. Effective prior hash drift triggers STALE_VERSION_DISCARDED
      const stalePrior = commitDecisionWritebackWithCas({
        db: mockDb,
        expectedSnapshot: baseSnap,
        workspaceId: 7,
        incomingDecisionVersion: 2,
        readCurrentInTx: () => ({
          version: { ...baseSnap, effectivePriorHash: 'eff_prior_v2' },
          source: 'rule_preflight',
          workspaceId: 7,
          decisionVersion: 1
        }),
        writeInTx: () => 'should_not_run'
      })
      expect(stalePrior.status).toBe('discarded')
      if (stalePrior.status === 'discarded') {
        expect(stalePrior.reason).toBe('STALE_VERSION_DISCARDED')
        expect(stalePrior.mismatchedFields).toContain('effectivePriorHash')
      }

      // 3. tag_group === 'user' is strictly protected
      const userProtected = commitDecisionWritebackWithCas({
        db: mockDb,
        expectedSnapshot: baseSnap,
        workspaceId: 7,
        incomingDecisionVersion: 2,
        readCurrentInTx: () => ({
          version: { ...baseSnap },
          source: 'rule_preflight',
          tagGroup: 'user',
          workspaceId: 7,
          decisionVersion: 1
        }),
        writeInTx: () => 'should_not_run'
      })
      expect(userProtected).toEqual({ status: 'discarded', reason: 'USER_EDIT_PROTECTED' })

      // 4. Missing current.workspaceId when req.workspaceId is provided triggers STALE_VERSION_DISCARDED
      const missingWsRes = commitDecisionWritebackWithCas({
        db: mockDb,
        expectedSnapshot: baseSnap,
        workspaceId: 7,
        incomingDecisionVersion: 2,
        readCurrentInTx: () => ({
          version: { ...baseSnap },
          source: 'rule_preflight',
          workspaceId: undefined,
          decisionVersion: 1
        }),
        writeInTx: () => 'should_not_run'
      })
      expect(missingWsRes.status).toBe('discarded')
      if (missingWsRes.status === 'discarded') {
        expect(missingWsRes.reason).toBe('STALE_VERSION_DISCARDED')
        expect(missingWsRes.mismatchedFields).toContain('workspaceId')
      }

      // 5. canonical_text_hash === NULL degrades body-dependent writeback to review-only
      const nullCanonSnap: DecisionSixTupleVersionSnapshot = {
        ...baseSnap,
        fileContentVersion: buildFileContentVersion('fp_1', 1000, null)
      }
      expect(nullCanonSnap.fileContentVersion).toContain(CANONICAL_TEXT_NULL_SENTINEL)
      const nullCanonRes = commitDecisionWritebackWithCas({
        db: mockDb,
        expectedSnapshot: nullCanonSnap,
        requiresCanonicalText: true,
        incomingDecisionVersion: 2,
        readCurrentInTx: () => {
          throw new Error('should short-circuit before tx')
        },
        writeInTx: () => 'should_not_run'
      })
      expect(nullCanonRes.status).toBe('discarded')
      if (nullCanonRes.status === 'discarded') {
        expect(nullCanonRes.reason).toBe('CANONICAL_TEXT_MISSING_REVIEW_ONLY')
      }
    })

    it('DecisionIdleBackfillQueue coalesces by (workspaceId, fileId), caps CAS retries at 1, and supports non-blocking shutdown', async () => {
      let attempts = 0
      const queue = new DecisionIdleBackfillQueue({ maxCasRetries: 3, debounceMs: 25 })
      const report = await queue.runBatch([
        {
          id: 't1',
          workspaceId: 1,
          fileId: 100,
          watermarkKey: 'wm_1',
          run: async () => {
            attempts += 1
            return { casStale: true }
          }
        }
      ])
      // Initial run + max 1 retry = 2 total attempts (capped at 1 even when configured 3)
      expect(attempts).toBe(2)
      expect(report.failed).toBe(1)
      expect(report.executed).toBe(0)

      // Persistent CAS stale must NOT poison processedWatermarks; next batch can retry and succeed
      const retryReport = await queue.runBatch([
        {
          id: 't1_retry',
          workspaceId: 1,
          fileId: 100,
          watermarkKey: 'wm_1',
          run: async () => {
            attempts += 1
            return { casStale: false }
          }
        }
      ])
      expect(attempts).toBe(3)
      expect(retryReport.executed).toBe(1)
      expect(retryReport.skippedByWatermark).toBe(0)

      // Coalescing + non-blocking shutdown discards pending debounced tasks
      let coalescedRuns = 0
      queue.enqueueCoalesced({
        id: 'c1',
        workspaceId: 1,
        fileId: 200,
        watermarkKey: 'wm_c1',
        run: async () => {
          coalescedRuns += 1
        }
      })
      queue.enqueueCoalesced({
        id: 'c2',
        workspaceId: 1,
        fileId: 200,
        watermarkKey: 'wm_c2',
        run: async () => {
          coalescedRuns += 1
        }
      })
      queue.shutdown()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(coalescedRuns).toBe(0)
    })
  })

  // =========================================================================
  // T9: Regression Case 9 (AV Pre-Gate Optimistic Lock) & Video Text Batching
  // =========================================================================
  describe('T9: AV Pre-Gate Optimistic Lock (Regression Case 9) & Video Text Batching', () => {
    function createAvDb(): Database.Database {
      const db = new Database(':memory:')
      db.exec(`
        CREATE TABLE video_av_enhancements (
          workspace_id TEXT NOT NULL,
          file_fingerprint TEXT NOT NULL,
          seg_index INTEGER NOT NULL,
          video_duration_sec REAL NOT NULL,
          start_sec REAL NOT NULL,
          end_sec REAL NOT NULL,
          has_audio_stream INTEGER NOT NULL DEFAULT 1,
          has_effective_audio INTEGER NOT NULL DEFAULT 1,
          priority INTEGER NOT NULL DEFAULT 0,
          stage2_status TEXT NOT NULL DEFAULT 'pending',
          stage2_chunk_count INTEGER NOT NULL DEFAULT 0,
          stage2_committed_chunk_count INTEGER NOT NULL DEFAULT 0,
          stage2_model_ver TEXT,
          stage2_error_code TEXT,
          stage2_retry_count INTEGER NOT NULL DEFAULT 0,
          stage3_status TEXT NOT NULL DEFAULT 'pending',
          stage3_summary_schema_ver INTEGER NOT NULL DEFAULT 1,
          stage3_summary_json TEXT,
          stage3_model_ver TEXT,
          stage3_error_code TEXT,
          stage3_retry_count INTEGER NOT NULL DEFAULT 0,
          pending_reason TEXT,
          active_job_id TEXT,
          version INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, file_fingerprint, seg_index)
        );
      `)
      return db
    }

    it('Regression Case 9: skipSegmentZeroWithOptimisticLock binds SQL null for active_job_id IS ?, never touches seg_index=1 locked_pro, and aborts on stale version', () => {
      const db = createAvDb()
      const dao = new VideoAvEnhancementDao(db)
      const now = Date.now()
      db.prepare(
        `INSERT INTO video_av_enhancements
          (workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec, priority, stage2_status, stage3_status, active_job_id, version, created_at, updated_at)
         VALUES
          ('ws1', 'fp_v1', 0, 120, 0, 60, 0, 'pending', 'pending', NULL, 1, ?, ?),
          ('ws1', 'fp_v1', 1, 120, 60, 120, 0, 'locked_pro', 'locked_pro', NULL, 1, ?, ?)`
      ).run(now, now, now, now)

      // Passing undefined must coerce to SQL null (never JS undefined) and succeed on seg_index=0
      const ok = dao.skipSegmentZeroWithOptimisticLock('ws1', 'fp_v1', 1, undefined)
      expect(ok).toEqual({ ok: true, version: 2 })

      const rows = db
        .prepare(
          `SELECT seg_index, stage2_status, stage3_status, version FROM video_av_enhancements WHERE workspace_id = 'ws1' AND file_fingerprint = 'fp_v1' ORDER BY seg_index`
        )
        .all() as Array<{
        seg_index: number
        stage2_status: string
        stage3_status: string
        version: number
      }>
      expect(rows[0]).toEqual({
        seg_index: 0,
        stage2_status: 'skipped',
        stage3_status: 'skipped',
        version: 2
      })
      // seg_index = 1 MUST remain locked_pro untouched
      expect(rows[1]).toEqual({
        seg_index: 1,
        stage2_status: 'locked_pro',
        stage3_status: 'locked_pro',
        version: 1
      })

      // Concurrent stale version must return ERR_STALE_VERSION
      const stale = dao.skipSegmentZeroWithOptimisticLock('ws1', 'fp_v1', 1, null)
      expect(stale).toEqual({ ok: false, stale: true, code: 'ERR_STALE_VERSION' })
      db.close()
    })

    it('evaluateAvPreGateWithDecision bypasses priority > 0, skips seg_index=0 on high-conf auto, and conservatively passes on timeout/review', async () => {
      expect(AV_PRE_GATE_TIMEOUT_MS).toBe(500)
      const db = createAvDb()
      const dao = new VideoAvEnhancementDao(db)
      const now = Date.now()
      db.prepare(
        `INSERT INTO video_av_enhancements
          (workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec, priority, stage2_status, stage3_status, active_job_id, version, created_at, updated_at)
         VALUES ('ws1', 'fp_v2', 0, 90, 0, 90, 0, 'pending', 'pending', NULL, 3, ?, ?)`
      ).run(now, now)

      const highConfPort = createMockPort(async (_state, questions) => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: Object.fromEntries(
          questions.map(q => [
            q.id,
            {
              questionId: q.id,
              type: 'noul',
              noulProbability: 0.94,
              probabilities: { yes: 0.94, no: 0.06 },
              confidence: 0.94,
              route: 'auto'
            }
          ])
        )
      }))

      // priority > 0 bypasses pre-gate completely
      const bypass = await evaluateAvPreGateWithDecision({
        dao,
        workspaceId: 'ws1',
        fileFingerprint: 'fp_v2',
        fileName: 'clip.mp4',
        priority: 1,
        mode: 'asr',
        expectedVersion: 3,
        port: highConfPort
      })
      expect(bypass).toEqual({ action: 'conservative_pass', reason: 'user_priority_bypass' })
      expect(highConfPort.batchEvaluate).not.toHaveBeenCalled()

      // priority === 0 with high-conf auto skips seg_index=0
      const skipped = await evaluateAvPreGateWithDecision({
        dao,
        workspaceId: 'ws1',
        fileFingerprint: 'fp_v2',
        fileName: 'clip.mp4',
        priority: 0,
        mode: 'asr',
        expectedVersion: 3,
        port: highConfPort
      })
      expect(skipped.action).toBe('skipped')

      // Slow port exceeds timeout -> conservative_pass
      const slowPort = createMockPort(
        () =>
          new Promise(resolve =>
            setTimeout(
              () => resolve({ tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }),
              200
            )
          )
      )
      const timedOut = await evaluateAvPreGateWithDecision({
        dao,
        workspaceId: 'ws1',
        fileFingerprint: 'fp_v2',
        fileName: 'clip.mp4',
        priority: 0,
        mode: 'vlm',
        expectedVersion: 4,
        timeoutMs: 25,
        port: slowPort
      })
      expect(timedOut).toEqual({ action: 'conservative_pass', reason: 'timeout_or_error' })
      db.close()
    })

    it('tagVideoTextSegmentsWithDecision routes [1+T] targetText micro-batches via UniversalDecisionRouter and preserves visual isolation', async () => {
      expect(VIDEO_DECISION_TEXT_TAG_BATCH_SIZE).toBe(12)
      const db = new Database(':memory:')
      db.exec(`
        CREATE TABLE file_chunk_tags (
          file_fingerprint TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          tag_code TEXT NOT NULL,
          via_parent_code TEXT NOT NULL DEFAULT '',
          confidence REAL NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'visual',
          start_sec REAL NOT NULL DEFAULT 0,
          end_sec REAL NOT NULL DEFAULT 0,
          PRIMARY KEY (file_fingerprint, chunk_index, tag_code, via_parent_code, source)
        );
      `)
      // Seed an existing visual tag that MUST remain untouched
      db.prepare(
        `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
         VALUES ('fp_vid_batch', 0, 'visual_cat', '', 0.95, 'visual', 0, 10)`
      ).run()

      const capturedTargetTexts: string[] = []
      const port = createMockPort(async (_state, questions) => {
        for (const q of questions) {
          if (q.targetText) capturedTargetTexts.push(q.targetText)
        }
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: Object.fromEntries(
            questions.map(q => [
              q.id,
              {
                questionId: q.id,
                type: 'noul',
                noulProbability: 0.9,
                probabilities: { yes: 0.9, no: 0.1 },
                confidence: 0.9,
                route: 'auto'
              }
            ])
          )
        }
      })

      const candidates = Array.from({ length: 14 }, (_, i) => ({
        tagCode: `topic_${i}`,
        description: `Topic ${i}`
      }))

      const res = await tagVideoTextSegmentsWithDecision({
        db,
        fileFingerprint: 'fp_vid_batch',
        fallbackAsrSegments: [
          {
            segIndex: 2,
            startSec: 120,
            endSec: 180,
            summary: 'Team budget discussion',
            speechText: 'Quarterly budget review'
          }
        ],
        candidateTags: candidates,
        port
      })

      expect(res.tagsWritten).toBe(14)
      expect(capturedTargetTexts).toHaveLength(14)
      // 14 candidates with batchSize 12 => 2 micro-batch calls
      expect(
        (port.batchEvaluate as ReturnType<typeof vi.fn>).mock.calls.length
      ).toBeGreaterThanOrEqual(2)

      const rows = db
        .prepare(
          `SELECT source, chunk_index, tag_code FROM file_chunk_tags WHERE file_fingerprint = 'fp_vid_batch'`
        )
        .all() as Array<{ source: string; chunk_index: number; tag_code: string }>
      expect(rows.filter(r => r.source === 'visual')).toEqual([
        { source: 'visual', chunk_index: 0, tag_code: 'visual_cat' }
      ])
      expect(rows.filter(r => r.source === VIDEO_DECISION_TEXT_SOURCE)).toHaveLength(14)
      expect(
        rows
          .filter(r => r.source === VIDEO_DECISION_TEXT_SOURCE)
          .every(r => r.chunk_index === VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + 2)
      ).toBe(true)
      db.close()
    })
  })
})
