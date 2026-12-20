import { describe, it, expect, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/mock-user-data'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '4.1.5'),
    isPackaged: false
  }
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

vi.mock('../../../services/omni-client', () => ({
  omniClient: {
    checkVectorsExist: vi.fn(async () => ({ vectors: [] })),
    getVectors: vi.fn(async () => ({ vectors: [] }))
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified'
        if (key === 'EMBEDDING_MRL_DIMENSION') return 512
        if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
        return undefined
      }
    })
  }
}))

vi.mock('../../system/modular-resource-service', () => ({
  modularResourceService: {
    reconcileVisualVocabResource: vi.fn()
  }
}))

vi.mock('../visual-tagger-coordinator', () => ({
  resolveActiveVisualEncoderAndResource: vi.fn(() => ({
    encoderId: 101,
    resourceId: 'visual-vocab-test'
  })),
  visualTaggerCoordinator: {
    recordAssetFailureForBreaker: vi.fn(() => ({ newlyTripped: false })),
    notifyBreakerTripped: vi.fn(),
    handleEngineNotReady409: vi.fn(),
    resetBreakerForGeneration: vi.fn(),
    notifyRecoveryWake: vi.fn()
  }
}))

vi.mock('../../filesystem/renderer-thumbnail-backfill-service', () => ({
  rendererThumbnailBackfillService: {
    enqueue: vi.fn(() => 0),
    notifyThumbnailSaved: vi.fn()
  }
}))

vi.mock('../../analysis-queue-service', () => ({
  analysisQueueService: {
    addItems: vi.fn().mockResolvedValue(undefined),
    startVideoBackfill: vi.fn(),
    notifyWorkspaceConfigChangedForBackfill: vi.fn()
  }
}))

vi.mock('../../user-tier/user-tier-service', () => ({
  userTierService: {
    getCachedData: () => ({ tier: 'pro', computed_limits: null })
  }
}))

import { databaseService } from '../../database/database-service'
import { GENESIS_FILE_VIDEO_SEGMENTS_DDL } from '../../database/database'
import {
  CORRUPT_MEDIA_ANALYZER_VERSION,
  StageReusePlanner,
  isCorruptMediaBreakerActive
} from '../file-processor/stage-reuse-planner'
import {
  clearCorruptMediaMarkedCache,
  handleProcessFileError
} from '../file-processor/stage-error-handler'
import { OmniPerceptionHttpError } from '../../system/omni-service/types'
import {
  enqueueRecovery,
  scanRecoverableFilesLight
} from '../../system/workspace-recovery-queue-service'
import type { EffectiveWorkspaceAIConfigResult } from '../../system/workspace-analysis-context'

function makeEffectiveConfig(): EffectiveWorkspaceAIConfigResult {
  return {
    workspaceId: 1,
    capabilities: {
      asrEffectivelyEnabled: true,
      videoVisualAnalysisEnabled: true,
      nsfwEffectivelyEnabled: false,
      videoMaxAnalyzeSec: 300
    },
    effectiveParams: {
      reuseBasicAnalysisData: true,
      analysisMode: 'simple',
      enableImageOcr: true,
      ocrModelSize: 'small',
      enableOfficeCover: true,
      videoAsrDurationSec: 60,
      audioAnalysisDurationSec: 60,
      videoAnalyzeDurationSec: 300,
      videoFrameQuotaMax: 16,
      videoSoftTokenBudget: 140,
      videoCutSensitivity: 'medium'
    },
    fields: {}
  } as any
}

describe('Ticket 05 (S6.1): 损坏媒体分模态 422 原子熔断（file_contents.analysis_stats）', () => {
  let db: Database.Database

  beforeEach(() => {
    vi.clearAllMocks()
    clearCorruptMediaMarkedCache()
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(`
      CREATE TABLE files (
        file_fingerprint TEXT PRIMARY KEY,
        smart_name TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        extension TEXT NOT NULL
      );

      CREATE TABLE workspace_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_fingerprint TEXT,
        workspace_id INTEGER NOT NULL,
        directory_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        file_size INTEGER NOT NULL DEFAULT 0,
        thumbnail_path TEXT,
        meta TEXT NOT NULL DEFAULT '{}',
        is_analyzed BOOLEAN NOT NULL DEFAULT 0,
        FOREIGN KEY (file_fingerprint) REFERENCES files(file_fingerprint) ON DELETE CASCADE
      );

      CREATE TABLE file_contents (
        file_fingerprint TEXT PRIMARY KEY,
        content BLOB,
        ocr BLOB,
        lrc BLOB,
        asr BLOB,
        exif BLOB,
        analysis_stats TEXT,
        FOREIGN KEY (file_fingerprint) REFERENCES files(file_fingerprint) ON DELETE CASCADE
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
        tag_group TEXT NOT NULL
      );

      ${GENESIS_FILE_VIDEO_SEGMENTS_DDL}
    `)
    ;(databaseService as any)._db = db
  })

  function seedMediaFile(params: {
    fp: string
    path: string
    name: string
    ext: string
    analysisStats: string | null
    isAnalyzed?: number
  }): number {
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run(params.fp, params.name, 1024, params.ext)
    const info = db
      .prepare(
        'INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, file_size, is_analyzed) VALUES (?, 1, 1, ?, ?, 1024, ?)'
      )
      .run(params.fp, params.path, params.name, params.isAnalyzed ?? 0)
    db.prepare(
      'INSERT INTO file_contents (file_fingerprint, analysis_stats) VALUES (?, ?)'
    ).run(params.fp, params.analysisStats)
    return Number(info.lastInsertRowid)
  }

  it('覆盖 6 种 file_contents.analysis_stats 列值形态与双模态互不覆盖，以及坏 JSON / NULL 手动清除不报错', () => {
    const cases: Array<{ label: string; fp: string; initial: string | null }> = [
      { label: 'NULL', fp: 'fp_null', initial: null },
      { label: 'empty_string', fp: 'fp_empty', initial: '' },
      { label: 'empty_object', fp: 'fp_obj', initial: '{}' },
      { label: 'malformed_json', fp: 'fp_bad', initial: '{bad' },
      { label: 'array_json', fp: 'fp_arr', initial: '[]' },
      {
        label: 'existing_attempted_empty',
        fp: 'fp_existing',
        initial: JSON.stringify({
          analysis_stage: 2,
          appliedCapabilities: { visualTagsApplied: true },
          attempted_empty: { ocrEmpty: true, fileFingerprint: 'fp_existing' }
        })
      }
    ]

    for (const c of cases) {
      seedMediaFile({
        fp: c.fp,
        path: `D:\\media\\${c.fp}.mp4`,
        name: `${c.fp}.mp4`,
        ext: '.mp4',
        analysisStats: c.initial
      })

      // 1. 写入视频模态熔断
      expect(
        databaseService.markCorruptInputAttemptedEmpty(
          c.fp,
          'video',
          CORRUPT_MEDIA_ANALYZER_VERSION
        )
      ).toBe(true)

      // 2. 再写入音频模态熔断：双模态必须并存互不覆盖
      expect(
        databaseService.markCorruptInputAttemptedEmpty(
          c.fp,
          'audio',
          CORRUPT_MEDIA_ANALYZER_VERSION
        )
      ).toBe(true)

      const row = db
        .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
        .get(c.fp) as { analysis_stats: string }
      const parsed = JSON.parse(row.analysis_stats)
      expect(parsed.attempted_empty.corruptVideoFp).toBe(c.fp)
      expect(parsed.attempted_empty.corruptVideoCode).toBe('INPUT_REJECTED')
      expect(parsed.attempted_empty.corruptVideoVer).toBe(CORRUPT_MEDIA_ANALYZER_VERSION)
      expect(parsed.attempted_empty.corruptAudioFp).toBe(c.fp)
      expect(parsed.attempted_empty.corruptAudioCode).toBe('INPUT_REJECTED')
      expect(parsed.attempted_empty.corruptAudioVer).toBe(CORRUPT_MEDIA_ANALYZER_VERSION)

      if (c.label === 'existing_attempted_empty') {
        expect(parsed.attempted_empty.ocrEmpty).toBe(true)
        expect(parsed.appliedCapabilities.visualTagsApplied).toBe(true)
      }

      // 3. 手动重分析幂等清除 6 键，且保留其他 attempted_empty 键
      expect(databaseService.clearCorruptInputAttemptedEmpty(c.fp)).toBe(true)
      const afterClear = db
        .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
        .get(c.fp) as { analysis_stats: string }
      const clearedParsed = JSON.parse(afterClear.analysis_stats)
      expect(clearedParsed.attempted_empty.corruptVideoFp).toBeUndefined()
      expect(clearedParsed.attempted_empty.corruptVideoCode).toBeUndefined()
      expect(clearedParsed.attempted_empty.corruptVideoVer).toBeUndefined()
      expect(clearedParsed.attempted_empty.corruptAudioFp).toBeUndefined()
      expect(clearedParsed.attempted_empty.corruptAudioCode).toBeUndefined()
      expect(clearedParsed.attempted_empty.corruptAudioVer).toBeUndefined()
      if (c.label === 'existing_attempted_empty') {
        expect(clearedParsed.attempted_empty.ocrEmpty).toBe(true)
      }
    }

    // 4. 直接对 NULL / 坏 JSON / 数组行调用 clearCorruptInputAttemptedEmpty 安全不报错
    for (const raw of [null, '', '{bad', '[]']) {
      const fp = `fp_clear_raw_${raw ?? 'null'}`
      seedMediaFile({
        fp,
        path: `D:\\media\\${fp}.mp4`,
        name: `${fp}.mp4`,
        ext: '.mp4',
        analysisStats: raw
      })
      expect(() => databaseService.clearCorruptInputAttemptedEmpty(fp)).not.toThrow()
      const row = db
        .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
        .get(fp) as { analysis_stats: string | null }
      expect(row.analysis_stats).toBe(raw)
    }

    // 5. 空指纹/空版本直接返回 false
    expect(
      databaseService.markCorruptInputAttemptedEmpty('', 'video', CORRUPT_MEDIA_ANALYZER_VERSION)
    ).toBe(false)
    expect(databaseService.markCorruptInputAttemptedEmpty('fp_null', 'video', '')).toBe(false)
  })

  it('stage-error-handler 命中 422 INPUT_REJECTED 时按模态写 file_contents 且进程内 per-fp 去重', async () => {
    const fpVideo = 'fp_corrupt_video_422'
    const videoPath = 'D:\\media\\broken.mp4'
    seedMediaFile({
      fp: fpVideo,
      path: videoPath,
      name: 'broken.mp4',
      ext: '.mp4',
      analysisStats: '{}'
    })

    const getFpSpy = vi
      .spyOn(databaseService, 'getFileFingerprintByPath')
      .mockReturnValue(fpVideo)
    const recordQueueSpy = vi
      .spyOn(databaseService, 'recordQueueVisualFailureTx')
      .mockReturnValue({ failureGeneration: 0 })
    const recordSegSpy = vi
      .spyOn(databaseService, 'recordVideoSegmentVisualFailureTx')
      .mockReturnValue({ failureGeneration: 0 })
    const markSpy = vi.spyOn(databaseService, 'markCorruptInputAttemptedEmpty')

    const err422 = new OmniPerceptionHttpError({
      status: 422,
      code: 'INPUT_REJECTED',
      message: 'corrupt video container'
    })
    const host = { updateItemStatus: vi.fn() } as any
    const item = { id: 1, name: 'broken.mp4', path: videoPath } as any

    await handleProcessFileError({
      error: err422,
      item,
      phase: 'cpu',
      filePath: videoPath,
      currentWorkspaceId: 1,
      tier1FallbackName: null,
      host
    })

    expect(markSpy).toHaveBeenCalledTimes(1)
    expect(markSpy).toHaveBeenCalledWith(fpVideo, 'video', CORRUPT_MEDIA_ANALYZER_VERSION)
    const row = db
      .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
      .get(fpVideo) as { analysis_stats: string }
    const parsed = JSON.parse(row.analysis_stats)
    expect(parsed.attempted_empty.corruptVideoFp).toBe(fpVideo)
    expect(parsed.attempted_empty.corruptVideoCode).toBe('INPUT_REJECTED')

    // 第二次同 fp 触发 422：命中进程内 per-fp 去重，不再重复写 DB
    await handleProcessFileError({
      error: err422,
      item,
      phase: 'cpu',
      filePath: videoPath,
      currentWorkspaceId: 1,
      tier1FallbackName: null,
      host
    })
    expect(markSpy).toHaveBeenCalledTimes(1)

    getFpSpy.mockRestore()
    recordQueueSpy.mockRestore()
    recordSegSpy.mockRestore()
    markSpy.mockRestore()
  })

  it('StageReusePlanner 与 WorkspaceRecoveryQueueService 分模态隔离、analyzerVer 变更自愈及手动重分析清除', async () => {
    const fp = 'fp_video_corrupt_audio_ok'
    const videoPath = 'D:\\media\\corrupt_v_ok_a.mp4'
    const wfId = seedMediaFile({
      fp,
      path: videoPath,
      name: 'corrupt_v_ok_a.mp4',
      ext: '.mp4',
      analysisStats: JSON.stringify({
        analysis_stage: 2
      })
    })
    // 插入待补长视频切片（seg_0 completed, seg_1 pending）以验证 scanRecoverableFilesLight 的 pending_video 熔断
    const nowTs = Date.now()
    db.prepare(
      `INSERT INTO file_video_segments (file_fingerprint, segment_index, start_pts_sec, end_pts_sec, params_hash, status, created_at, updated_at)
       VALUES (?, 0, 0, 60, 'hash-v1', 'completed', ?, ?), (?, 1, 60, 120, 'hash-v1', 'pending', ?, ?)`
    ).run(fp, nowTs, nowTs, fp, nowTs, nowTs)

    databaseService.markCorruptInputAttemptedEmpty(fp, 'video', CORRUPT_MEDIA_ANALYZER_VERSION)

    // 1. 视频熔断：StageReusePlanner 跳过视频 3 项，但不误杀完好音轨（仍检出 missing_audio_transcript）
    const cfg = makeEffectiveConfig()
    const checkVideoBroken = await StageReusePlanner.checkSingleCompleteness(
      db,
      1,
      videoPath,
      cfg,
      fp
    )
    expect(checkVideoBroken.missingReasons).not.toContain('missing_video_chunks')
    expect(checkVideoBroken.missingReasons).not.toContain('incomplete_video_segments')
    expect(checkVideoBroken.missingReasons).not.toContain('missing_visual_tags')
    expect(checkVideoBroken.missingReasons).toContain('missing_audio_transcript')

    // 轻量扫描同样跳过 pending_video 但保留 missing_audio_transcript
    const lightVideoBroken = scanRecoverableFilesLight(db, 1)
    expect(lightVideoBroken).toHaveLength(1)
    expect(lightVideoBroken[0].missingReasons).not.toContain('pending_video')
    expect(lightVideoBroken[0].missingReasons).toContain('missing_audio_transcript')

    // 2. 再补写音频模态熔断：双模态均熔断后，不再检出 missing_audio_transcript
    databaseService.markCorruptInputAttemptedEmpty(fp, 'audio', CORRUPT_MEDIA_ANALYZER_VERSION)
    const checkBothBroken = await StageReusePlanner.checkSingleCompleteness(
      db,
      1,
      videoPath,
      cfg,
      fp
    )
    expect(checkBothBroken.isComplete).toBe(true)
    expect(checkBothBroken.missingReasons).toEqual([])

    const lightBothBroken = scanRecoverableFilesLight(db, 1)
    expect(lightBothBroken).toHaveLength(0)

    // 3. analyzerVer 升级（版本失配）自动解除熔断，允许重入队自愈
    expect(
      isCorruptMediaBreakerActive(
        { corruptVideoFp: fp, corruptVideoVer: CORRUPT_MEDIA_ANALYZER_VERSION },
        fp,
        'video',
        'corrupt-media-422-v2'
      )
    ).toBe(false)
    const checkUpgraded = await StageReusePlanner.checkSingleCompleteness(
      db,
      1,
      videoPath,
      cfg,
      fp,
      'corrupt-media-422-v2'
    )
    expect(checkUpgraded.missingReasons).toContain('missing_video_chunks')
    expect(checkUpgraded.missingReasons).toContain('missing_audio_transcript')

    const lightUpgraded = scanRecoverableFilesLight(db, 1, {
      corruptMediaAnalyzerVer: 'corrupt-media-422-v2'
    })
    expect(lightUpgraded).toHaveLength(1)
    expect(lightUpgraded[0].missingReasons).toContain('pending_video')
    expect(lightUpgraded[0].missingReasons).toContain('missing_audio_transcript')

    // 4. 用户手动重分析（forceReanalyze: true）幂等清除 6 键
    await StageReusePlanner.planBatch(
      db,
      1,
      [{ id: 10, path: videoPath, name: 'corrupt_v_ok_a.mp4', forceReanalyze: true } as any],
      cfg
    )
    const afterForce = db
      .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
      .get(fp) as { analysis_stats: string }
    const afterForceParsed = JSON.parse(afterForce.analysis_stats)
    expect(afterForceParsed.attempted_empty?.corruptVideoFp).toBeUndefined()
    expect(afterForceParsed.attempted_empty?.corruptAudioFp).toBeUndefined()

    // 5. 手动恢复入队（enqueueRecovery source='manual'）也清除 6 键
    databaseService.markCorruptInputAttemptedEmpty(fp, 'video', CORRUPT_MEDIA_ANALYZER_VERSION)
    await enqueueRecovery(1, [wfId], { source: 'manual' })
    const afterManualRecovery = db
      .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
      .get(fp) as { analysis_stats: string }
    const afterManualParsed = JSON.parse(afterManualRecovery.analysis_stats)
    expect(afterManualParsed.attempted_empty?.corruptVideoFp).toBeUndefined()
  })
})
