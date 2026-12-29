import '../../../../../../pro/tests/mocks/electron-mock'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { SENTINEL_NAMES } from '@firefly/shared'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchResult,
  type DecisionRuntimePort
} from '../../../ai/decision-runtime-port'
import {
  fuseVectorMatchWithDecision,
  type VectorDirectoryCandidate
} from '@pro/smart-clustering/decision-vector-fusion'
import {
  saveCentroidsForVirtualDirectory,
  routeFileToAutoVirtualDirectoriesWithFusion
} from '@pro/smart-clustering/virtual-directory-centroid-service'

function createCentroidTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE virtual_directories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE virtual_directory_files (
      virtual_directory_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (virtual_directory_id, file_id, relative_path)
    ) WITHOUT ROWID;
    CREATE TABLE virtual_directory_centroids (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      virtual_directory_id INTEGER NOT NULL,
      relative_path TEXT NOT NULL,
      embedding_profile TEXT NOT NULL,
      embedding_dim INTEGER NOT NULL,
      centroid_blob BLOB NOT NULL,
      intent_config_json TEXT,
      similarity_threshold REAL NOT NULL DEFAULT 0.68,
      auto_route_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(virtual_directory_id, relative_path),
      FOREIGN KEY (virtual_directory_id) REFERENCES virtual_directories(id) ON DELETE CASCADE
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      modified_at TEXT
    );
  `)
  db.prepare('INSERT INTO virtual_directories (id, workspace_id, name) VALUES (10, 1, ?)').run(
    '智能聚类方案'
  )
  return db
}

function makeMockPort(
  impl: (
    state: string | Record<string, unknown>,
    questions: any[],
    options?: { signal?: AbortSignal }
  ) => Promise<DecisionBatchResult>
): DecisionRuntimePort {
  return { batchEvaluate: impl }
}

describe('Decision + Vector Complementary Fusion (decision-vector-fusion)', () => {
  it('(a) Top-2 互补增强纠偏：决策模型将语义更匹配的候选 #2 提升为 #1', async () => {
    const logs: string[] = []
    const candidates: VectorDirectoryCandidate[] = [
      {
        relativePath: '项目/会议纪要',
        directoryName: '会议纪要',
        vectorSim: 0.72,
        description: '项目周会与讨论记录',
        topTags: ['会议', '周报']
      },
      {
        relativePath: '财务/发票',
        directoryName: '发票',
        vectorSim: 0.66,
        description: '报销发票与付款凭证',
        topTags: ['发票', '报销', '税务']
      }
    ]

    const port = makeMockPort(async () => ({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        vdir_auto_route_choice: {
          questionId: 'vdir_auto_route_choice',
          type: 'choice',
          choiceKey: 'dir_1',
          probabilities: {
            dir_0: 0.08,
            dir_1: 0.87,
            [DECISION_ESCAPE_OPTION_KEY]: 0.05
          },
          confidence: 0.87,
          route: 'auto'
        }
      }
    }))

    const res = await fuseVectorMatchWithDecision({
      file: {
        fileName: '2026Q4_差旅电子发票.pdf',
        tags: ['报销', '高铁票'],
        summary: '滴滴与高铁电子普通发票'
      },
      candidates,
      isReady: () => true,
      port,
      loggerFn: line => logs.push(line)
    })

    expect(res.fusionMode).toBe('fused')
    expect(res.oosVetoed).toBe(false)
    expect(res.topVectorDir).toBe('项目/会议纪要')
    expect(res.topFusedDir).toBe('财务/发票')
    expect(res.topCandidate?.relativePath).toBe('财务/发票')
    expect(res.topCandidate?.rankDelta).toBe(1)
    expect(res.topCandidate?.fusedScore).toBeGreaterThan(res.candidates[1].fusedScore)
    expect(res.topCandidate?.fusedScore).toBeGreaterThan(0.68)

    expect(logs.length).toBe(1)
    expect(logs[0]).toContain('[DecisionVectorFusion]')
    const parsed = JSON.parse(logs[0].replace('[DecisionVectorFusion] ', ''))
    expect(parsed.tier).toBe('tier2_cpu_onnx')
    expect(parsed.fusionMode).toBe('fused')
    expect(parsed.topVectorDir).toBe('项目/会议纪要')
    expect(parsed.topFusedDir).toBe('财务/发票')
    expect(parsed.oosVetoed).toBe(false)
    expect(typeof parsed.latencyMs).toBe('number')
  })

  it('(b) 灰区误匹配的 none_of_the_above 逃生舱负向否决（OOS Veto）', async () => {
    const logs: string[] = []
    const port = makeMockPort(async () => ({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        vdir_auto_route_choice: {
          questionId: 'vdir_auto_route_choice',
          type: 'choice',
          choiceKey: DECISION_ESCAPE_OPTION_KEY,
          probabilities: {
            dir_0: 0.1,
            [DECISION_ESCAPE_OPTION_KEY]: 0.9
          },
          confidence: 0.9,
          route: 'auto'
        }
      }
    }))

    // 灰区向量分 (0.72 < 0.88) -> 触发 OOS Veto
    const vetoRes = await fuseVectorMatchWithDecision({
      file: { fileName: 'random_meme.png', tags: ['表情包'] },
      candidates: [{ relativePath: '财务/发票', directoryName: '发票', vectorSim: 0.72 }],
      isReady: () => true,
      port,
      loggerFn: line => logs.push(line)
    })

    expect(vetoRes.fusionMode).toBe('oos_vetoed')
    expect(vetoRes.oosVetoed).toBe(true)
    expect(vetoRes.topCandidate).toBeNull()
    expect(vetoRes.topFusedDir).toBeNull()
    expect(vetoRes.candidates[0].fusedScore).toBeLessThan(0.68)
    expect(logs[0]).toContain('"oosVetoed":true')

    // 极高置信向量分 (0.95 >= 0.88) -> 不触发 OOS Veto
    const highVecRes = await fuseVectorMatchWithDecision({
      file: { fileName: '增值税专用发票.pdf', tags: ['发票'] },
      candidates: [{ relativePath: '财务/发票', directoryName: '发票', vectorSim: 0.95 }],
      isReady: () => true,
      port,
      loggerFn: () => {}
    })

    expect(highVecRes.oosVetoed).toBe(false)
    expect(highVecRes.fusionMode).toBe('fused')
    expect(highVecRes.topCandidate?.relativePath).toBe('财务/发票')
  })

  it('(c1) 未就绪时无损回退 vector_only', async () => {
    let called = false
    const port = makeMockPort(async () => {
      called = true
      return { tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }
    })

    const res = await fuseVectorMatchWithDecision({
      file: { fileName: 'test.pdf' },
      candidates: [
        { relativePath: 'A', directoryName: 'A', vectorSim: 0.8 },
        { relativePath: 'B', directoryName: 'B', vectorSim: 0.5 }
      ],
      isReady: () => false,
      port,
      loggerFn: () => {}
    })

    expect(called).toBe(false)
    expect(res.fusionMode).toBe('vector_only')
    expect(res.reason).toBe('not_ready')
    expect(res.topCandidate?.relativePath).toBe('A')
    expect(res.topCandidate?.fusedScore).toBe(0.8)
  })

  it('(c2) tier3_deterministic_fallback 时无损回退 vector_only', async () => {
    const port = makeMockPort(async () => ({
      tier: 'tier3_deterministic_fallback',
      degradeChain: [
        {
          from: 'tier2_cpu_onnx',
          to: 'tier3_deterministic_fallback',
          reason: 'MODEL_NOT_INSTALLED'
        }
      ],
      answers: {}
    }))

    const res = await fuseVectorMatchWithDecision({
      file: { fileName: 'test.pdf' },
      candidates: [{ relativePath: 'A', directoryName: 'A', vectorSim: 0.78 }],
      isReady: () => true,
      port,
      loggerFn: () => {}
    })

    expect(res.fusionMode).toBe('vector_only')
    expect(res.tier).toBe('tier3_deterministic_fallback')
    expect(res.reason).toBe('tier3_fallback')
    expect(res.topCandidate?.relativePath).toBe('A')
  })

  it('(c3) 超时与异常时无损回退 vector_only', async () => {
    const slowPort = makeMockPort(
      () =>
        new Promise<DecisionBatchResult>(resolve => {
          setTimeout(() => resolve({ tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }), 300)
        })
    )

    const timeoutRes = await fuseVectorMatchWithDecision({
      file: { fileName: 'slow.pdf' },
      candidates: [{ relativePath: 'A', directoryName: 'A', vectorSim: 0.75 }],
      timeoutMs: 30,
      isReady: () => true,
      port: slowPort,
      loggerFn: () => {}
    })

    expect(timeoutRes.fusionMode).toBe('vector_only')
    expect(timeoutRes.reason).toBe('timeout_or_error')
    expect(timeoutRes.topCandidate?.relativePath).toBe('A')

    const errorPort = makeMockPort(async () => {
      throw new Error('boom')
    })

    const errRes = await fuseVectorMatchWithDecision({
      file: { fileName: 'err.pdf' },
      candidates: [{ relativePath: 'B', directoryName: 'B', vectorSim: 0.71 }],
      isReady: () => true,
      port: errorPort,
      loggerFn: () => {}
    })

    expect(errRes.fusionMode).toBe('vector_only')
    expect(errRes.reason).toBe('timeout_or_error')
    expect(errRes.topCandidate?.relativePath).toBe('B')
  })

  describe('routeFileToAutoVirtualDirectoriesWithFusion 端到端接线', () => {
    let db: Database.Database

    beforeEach(() => {
      db = createCentroidTestDb()
      saveCentroidsForVirtualDirectory(db, {
        workspaceId: 1,
        virtualDirectoryId: 10,
        embeddingProfile: 'gemma_unified',
        embeddingDim: 4,
        autoRouteEnabled: true,
        leafClusters: [
          { relativePath: '项目/会议纪要', embeddings: [[1, 0, 0, 0]] },
          { relativePath: '财务/发票', embeddings: [[0, 1, 0, 0]] }
        ]
      })
      db.prepare(
        'INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name) VALUES (?, ?, ?, ?, ?)'
      ).run(501, 1, 'fp_501', '/docs/差旅发票.pdf', '差旅发票.pdf')
    })

    afterEach(() => {
      db.close()
    })

    it('决策模型将 Top-2 财务/发票提升为 #1 并正确落库，OOS Veto 则归入未归类', async () => {
      const rerankPort = makeMockPort(async () => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          vdir_auto_route_choice: {
            questionId: 'vdir_auto_route_choice',
            type: 'choice',
            choiceKey: 'dir_1',
            probabilities: { dir_0: 0.1, dir_1: 0.85, [DECISION_ESCAPE_OPTION_KEY]: 0.05 },
            confidence: 0.85,
            route: 'auto'
          }
        }
      }))

      // 向量略偏「项目/会议纪要」(0.74 vs 0.67)，但决策模型纠偏为「财务/发票」
      const rerankRes = await routeFileToAutoVirtualDirectoriesWithFusion(
        db,
        {
          workspaceId: 1,
          fileId: 501,
          fileFingerprint: 'fp_501',
          canonicalVectorState: 'ready',
          fileEmbedding: [0.74, 0.67, 0, 0],
          embeddingProfile: 'gemma_unified',
          embeddingDim: 4
        },
        { isReady: () => true, port: rerankPort, loggerFn: () => {} }
      )

      expect(rerankRes).toHaveLength(1)
      expect(rerankRes[0].routedPath).toBe('财务/发票')
      expect(rerankRes[0].matchedBy).toBe('centroid')
      expect(rerankRes[0].fusionMode).toBe('fused')
      expect(rerankRes[0].oosVetoed).toBe(false)

      // OOS veto -> SENTINEL_NAMES.UNCLASSIFIED
      const vetoPort = makeMockPort(async () => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          vdir_auto_route_choice: {
            questionId: 'vdir_auto_route_choice',
            type: 'choice',
            choiceKey: DECISION_ESCAPE_OPTION_KEY,
            probabilities: { dir_0: 0.05, dir_1: 0.05, [DECISION_ESCAPE_OPTION_KEY]: 0.9 },
            confidence: 0.9,
            route: 'auto'
          }
        }
      }))

      const vetoRes = await routeFileToAutoVirtualDirectoriesWithFusion(
        db,
        {
          workspaceId: 1,
          fileId: 501,
          fileFingerprint: 'fp_501',
          canonicalVectorState: 'ready',
          fileEmbedding: [0.74, 0.67, 0, 0],
          embeddingProfile: 'gemma_unified',
          embeddingDim: 4
        },
        { isReady: () => true, port: vetoPort, loggerFn: () => {} }
      )

      expect(vetoRes).toHaveLength(1)
      expect(vetoRes[0].routedPath).toBe(SENTINEL_NAMES.UNCLASSIFIED)
      expect(vetoRes[0].matchedBy).toBe('unclassified')
      expect(vetoRes[0].fusionMode).toBe('oos_vetoed')
      expect(vetoRes[0].oosVetoed).toBe(true)
    })
  })
})
