import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'D:\\tmp'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private _store: Record<string, any> = {}
    get(key: string, def?: any) {
      return this._store[key] ?? def
    }
    set(key: string, val: any) {
      this._store[key] = val
    }
  }
}))

const mockCheckVectorsExist = vi.fn()

vi.mock('../../../services/omni-client', () => ({
  omniClient: {
    checkVectorsExist: (...args: any[]) => mockCheckVectorsExist(...args),
    getVectors: (...args: any[]) => mockCheckVectorsExist(...args)
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified'
        if (key === 'EMBEDDING_MRL_DIMENSION') return 512
        return undefined
      }
    })
  }
}))

import { computeVideoVisualParamsHash } from '@firefly/shared'
import { GENESIS_FILE_VIDEO_SEGMENTS_DDL } from '../../database/database'
import { compressText } from '../../../utils/text-compressor'
import {
  StageReusePlanner,
  resolveEffectiveVideoLimitSec
} from '../file-processor/stage-reuse-planner'

function createVideoDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      extension TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      thumbnail_path TEXT,
      is_analyzed BOOLEAN NOT NULL DEFAULT 0
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content BLOB,
      ocr BLOB,
      lrc BLOB,
      asr BLOB,
      exif BLOB,
      analysis_stats TEXT
    );
    CREATE TABLE file_video_chunks (
      file_fingerprint TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      sampling_interval_seconds REAL,
      start_sec REAL,
      end_sec REAL,
      meta TEXT
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      tag_code TEXT NOT NULL,
      tag_group TEXT NOT NULL DEFAULT ''
    );
    ${GENESIS_FILE_VIDEO_SEGMENTS_DDL}
  `)
  return db
}

function makeVideoConfig(overrides: Record<string, any> = {}): any {
  return {
    effectiveParams: {
      analysisMode: 'full',
      reuseBasicAnalysisData: true,
      enableImageOcr: false,
      ocrModelSize: 'tiny',
      enableOfficeCover: false,
      videoFrameQuotaMax: 30,
      videoSoftTokenBudget: 140,
      videoCutSensitivity: 'medium',
      videoAsrDurationSec: 60,
      audioAnalysisDurationSec: 60,
      ...overrides
    },
    capabilities: {
      videoVisualAnalysisEnabled: true,
      nsfwEffectivelyEnabled: true,
      asrEffectivelyEnabled: false
    }
  }
}

describe('Wave 3a FileProcessor Stage Decomposition & Single Reuse Kernel (Ticket 03)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('file-processor/index.ts 及所有拆出的阶段模块各自严格 <= 650 行，且导出不可变 Stage1Artifact / Stage2Artifact', () => {
    const fpDir = path.resolve(__dirname, '../file-processor')
    const modules = [
      'index.ts',
      'stage-shared.ts',
      'stage-persistence-helpers.ts',
      'stage-error-handler.ts',
      'stage1-identity-and-cache.ts',
      'stage2-thumbnail-helper.ts',
      'stage2-video-seg0-runner.ts',
      'stage2-perception-runner.ts',
      'stage2-tag-and-persist.ts',
      'stage3-gpu-runner.ts',
      'stage3-ai-runner.ts'
    ]
    for (const file of modules) {
      const content = fs.readFileSync(path.join(fpDir, file), 'utf8')
      const lineCount = content.split(/\r?\n/).length
      expect(lineCount, `${file} 行数 (${lineCount}) 超过 650 行红线`).toBeLessThanOrEqual(650)
    }

    const indexSrc = fs.readFileSync(path.join(fpDir, 'index.ts'), 'utf8')
    expect(indexSrc).toMatch(/export type \{.*Stage1Artifact.*Stage2Artifact.*\}/)
    const stage1Src = fs.readFileSync(path.join(fpDir, 'stage1-identity-and-cache.ts'), 'utf8')
    const stage2Src = fs.readFileSync(path.join(fpDir, 'stage2-perception-runner.ts'), 'utf8')
    expect(stage1Src).toContain('Object.freeze(')
    expect(stage2Src).toContain('Object.freeze(')
  })

  it('planBatch 与 checkSingleCompleteness 对长视频多切片窗口内 pending 与窗口外超限尾巴返回 100% 一致结果', async () => {
    const db = createVideoDb()
    const paramsHash = computeVideoVisualParamsHash(30, 140, 'medium')
    const nowIso = new Date().toISOString()

    db.prepare(
      `INSERT INTO files (file_fingerprint, extension) VALUES ('fp-long-vid', '.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name, thumbnail_path, is_analyzed)
       VALUES (1, 'fp-long-vid', 10, 'D:/ws/long.mp4', 'long.mp4', 'thumb/long.webp', 0)`
    ).run()
    db.prepare(
      `INSERT INTO file_contents (file_fingerprint, content, analysis_stats) VALUES (?, ?, ?)`
    ).run(
      'fp-long-vid',
      compressText('这是一段长视频的基础描述正文内容，长度超过十六字节阈值'),
      JSON.stringify({
        analysis_stage: 2,
        appliedCapabilities: {
          ocrSize: 'tiny',
          asrApplied: false,
          officeCoverApplied: false,
          analysisStage: 2,
          visualTagsApplied: true,
          nsfwApplied: true,
          embeddingProfile: 'gemma_unified'
        }
      })
    )
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, sampling_interval_seconds, start_sec, end_sec) VALUES ('fp-long-vid', 0, 1.0, 0, 4)`
    ).run()
    // seg_0 (0~300s) completed, seg_1 (300~600s) pending, seg_2 (600~900s) pending
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, frame_count, visual_embedded_count, status, params_hash, created_at, updated_at)
       VALUES
         ('fp-long-vid_seg_0', 'fp-long-vid', 0, 0, 300, 10, 10, 'completed', ?, ?, ?),
         ('fp-long-vid_seg_1', 'fp-long-vid', 1, 300, 600, 0, 0, 'pending', ?, ?, ?),
         ('fp-long-vid_seg_2', 'fp-long-vid', 2, 600, 900, 0, 0, 'pending', ?, ?, ?)`
    ).run(paramsHash, nowIso, nowIso, paramsHash, nowIso, nowIso, paramsHash, nowIso, nowIso)

    mockCheckVectorsExist.mockResolvedValue({
      vectors: [{ fileFingerprint: 'fp-long-vid:c0', encoderId: 4 }],
      count: 1
    })

    // 场景 A：effectiveLimitSec = Math.min(900, 600) = 600s -> seg_1 (300..600) 落在窗口内且 pending -> 两者均判 incomplete_video_segments
    const cfg600 = makeVideoConfig({ videoMaxAnalyzeSec: 900, videoAnalyzeDurationSec: 600 })
    expect(resolveEffectiveVideoLimitSec(cfg600)).toBe(600)

    const batchA = await StageReusePlanner.planBatch(
      db,
      10,
      [{ id: 1, workspaceId: 10, path: 'D:/ws/long.mp4', name: 'long.mp4' } as any],
      cfg600
    )
    const singleA = await StageReusePlanner.checkSingleCompleteness(
      db,
      10,
      'D:/ws/long.mp4',
      cfg600,
      'fp-long-vid'
    )
    expect(batchA.get(1)?.missingReasons).toEqual(singleA.missingReasons)
    expect(singleA.missingReasons).toContain('incomplete_video_segments')

    // 场景 B：免费版上限 videoMaxAnalyzeSec = 300s（effectiveLimitSec = 300s）-> seg_1 (300s) 与 seg_2 (600s) 均在窗口外超限尾巴 -> 两者均返回空 missingReasons，不触发死循环
    const cfgFree300 = makeVideoConfig({ videoMaxAnalyzeSec: 300, videoAnalyzeDurationSec: 1200 })
    expect(resolveEffectiveVideoLimitSec(cfgFree300)).toBe(300)

    const batchB = await StageReusePlanner.planBatch(
      db,
      10,
      [{ id: 1, workspaceId: 10, path: 'D:/ws/long.mp4', name: 'long.mp4' } as any],
      cfgFree300
    )
    const singleB = await StageReusePlanner.checkSingleCompleteness(
      db,
      10,
      'D:/ws/long.mp4',
      cfgFree300,
      'fp-long-vid'
    )
    expect(batchB.get(1)?.missingReasons).toEqual(singleB.missingReasons)
    expect(singleB.missingReasons).toEqual([])
    expect(batchB.get(1)?.action).toBe('reuse_cpu_refresh_ai')
  })

  it('Stage 1 文件指纹：大体积压缩包动态超时(15s/30s)、并发上限为 2 且支持 AbortSignal 立即中止', async () => {
    const { resolveFingerprintTimeoutMs, calculateStage1FileFingerprint } =
      await import('../file-processor/stage-shared')

    // 1. 动态超时分级（含大写与分卷后缀 .001/.r00）
    expect(
      resolveFingerprintTimeoutMs('D:/models/Qwen-Image-2.1-DMD2-2Steps.part1.rar', 1.5 * 1024 ** 3)
    ).toBe(30_000)
    expect(resolveFingerprintTimeoutMs('D:/models/BACKUP.RAR', 10 * 1024 ** 2)).toBe(15_000)
    expect(resolveFingerprintTimeoutMs('D:/models/model.7z.001', 10 * 1024 ** 2)).toBe(15_000)
    expect(resolveFingerprintTimeoutMs('D:/videos/raw.mp4', 600 * 1024 ** 2)).toBe(30_000)
    expect(resolveFingerprintTimeoutMs('D:/docs/notes.txt', 12 * 1024)).toBe(8_000)

    // 2. 4 个大压缩包并发计算时，同时执行的底层 I/O 不超过 2 个；排队中的第 3 个任务中止后第 4 个正常获槽
    let inFlight = 0
    let maxInFlight = 0
    const resolvers: Array<() => void> = []
    const slowHash = vi.fn(async (targetPath: string) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>(resolve => {
        resolvers.push(resolve)
      })
      inFlight--
      return `fp:${path.basename(targetPath)}`
    })

    const queuedAbort = new AbortController()
    try {
      const task1 = calculateStage1FileFingerprint(
        'D:/models/Qwen.part1.rar',
        1024 ** 3,
        undefined,
        slowHash
      )
      const task2 = calculateStage1FileFingerprint(
        'D:/models/Qwen.part2.rar',
        1024 ** 3,
        undefined,
        slowHash
      )
      const task3Queued = calculateStage1FileFingerprint(
        'D:/models/Qwen.part3.rar',
        1024 ** 3,
        queuedAbort.signal,
        slowHash
      )
      const task4 = calculateStage1FileFingerprint(
        'D:/models/Qwen.part4.rar',
        1024 ** 3,
        undefined,
        slowHash
      )

      await Promise.resolve()
      await Promise.resolve()
      expect(maxInFlight).toBe(2)
      expect(resolvers.length).toBe(2)

      // 第 3 个任务在排队期间中止，应立即以 AbortError 退出且不阻塞第 4 个任务
      queuedAbort.abort()
      await expect(task3Queued).rejects.toMatchObject({ name: 'AbortError' })

      resolvers.shift()?.()
      resolvers.shift()?.()
      await new Promise(r => setTimeout(r, 10))
      expect(maxInFlight).toBe(2)
      expect(resolvers.length).toBe(1)

      resolvers.shift()?.()
      expect(await Promise.all([task1, task2, task4])).toEqual([
        'fp:Qwen.part1.rar',
        'fp:Qwen.part2.rar',
        'fp:Qwen.part4.rar'
      ])
    } finally {
      while (resolvers.length > 0) resolvers.shift()?.()
    }

    // 3. 执行中 AbortSignal 中止时立即以 AbortError 退出，并在 finally 清理槽位
    const ac = new AbortController()
    let releaseHung: (() => void) | null = null
    try {
      const hungPromise = calculateStage1FileFingerprint(
        'D:/models/SenseNova.part2.rar',
        1024 ** 3,
        ac.signal,
        () =>
          new Promise<string>(resolve => {
            releaseHung = () => resolve('late-fp')
          })
      )
      await Promise.resolve()
      ac.abort()
      await expect(hungPromise).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      releaseHung?.()
    }

    // 4. 真实超时路径：抛出结构化 TimeoutError（REQUEST_TIMEOUT）并带动态秒数文案
    vi.useFakeTimers()
    let releaseTimeoutIo: (() => void) | null = null
    try {
      const timeoutPromise = calculateStage1FileFingerprint(
        'D:/models/SenseNova.part2.rar',
        1024 ** 3,
        undefined,
        () =>
          new Promise<string>(resolve => {
            releaseTimeoutIo = () => resolve('late-after-timeout')
          })
      )
      const expectation = expect(timeoutPromise).rejects.toMatchObject({
        name: 'TimeoutError',
        errorType: 'REQUEST_TIMEOUT',
        message: expect.stringContaining('(30s)')
      })
      await vi.advanceTimersByTimeAsync(30_000)
      await expectation
    } finally {
      releaseTimeoutIo?.()
      vi.useRealTimers()
    }
  })
})
