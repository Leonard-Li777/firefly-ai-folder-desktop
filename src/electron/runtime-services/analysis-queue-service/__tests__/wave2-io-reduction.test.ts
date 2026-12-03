import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { deflateSync } from 'node:zlib'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'D:\\tmp'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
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
const mockGetVectors = vi.fn()

vi.mock('../../../services/omni-client', () => ({
  omniClient: {
    checkVectorsExist: (...args: any[]) => mockCheckVectorsExist(...args),
    getVectors: (...args: any[]) => mockGetVectors(...args)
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

const mockUpdateAnalysisQueue = vi.fn()
vi.mock('../../database/database-service', () => ({
  databaseService: {
    updateAnalysisQueue: (...args: any[]) => mockUpdateAnalysisQueue(...args)
  }
}))

import * as textCompressor from '../../../utils/text-compressor'
import { StageReusePlanner } from '../file-processor/stage-reuse-planner'
import { persistOmniVectors } from '../file-processor/omni-vector-persistence'
import { AnalysisWriteDispatcher } from '../analysis-write-dispatcher'
import {
  AnalysisWarmupBarrier,
  WARMUP_HOT_TTL_MS,
  deriveWindowWarmupPlan
} from '../analysis-warmup-barrier'
import { toZeroCopyBuffer } from '../worker-orchestrator/write-set-batch-dispatcher'

function createReuseDb() {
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
  `)
  return db
}

function makeEffectiveConfig(): any {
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
      audioAnalysisDurationSec: 60
    },
    capabilities: {
      videoVisualAnalysisEnabled: true,
      nsfwEffectivelyEnabled: false,
      asrEffectivelyEnabled: false
    }
  }
}

describe('Wave 2 Reuse Planner & I/O Reduction (Ticket 02)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('compressText 对空串与纯空白归一化为 null，不再写 1 字节 [0x00] 空头', () => {
    expect(textCompressor.compressText('')).toBeNull()
    expect(textCompressor.compressText('   \n\t  ')).toBeNull()
    expect(textCompressor.compressText(null)).toBeNull()
    expect(textCompressor.compressText('hello')).not.toBeNull()
  })

  it('防空头 SQL 存在性投影：NULL / [0x00] 空头 / 压缩纯空白判空；100KB 正文判非空且零 decompressText 调用', async () => {
    const db = createReuseDb()
    const statsJson = JSON.stringify({
      analysis_stage: 2,
      appliedCapabilities: {
        ocrSize: 'tiny',
        asrApplied: false,
        officeCoverApplied: false,
        analysisStage: 2,
        embeddingProfile: 'gemma_unified'
      }
    })

    // 4 类样本：NULL、历史 1 字节 [0x00] 空头、历史压缩纯空白 "  \n"、100KB 正文压缩块
    const legacyBlankBlob = Buffer.concat([Buffer.from([0x01]), deflateSync(Buffer.from('  \n'))])
    const big100KbBlob = textCompressor.compressText('正文段落内容_'.repeat(15000))!
    expect(big100KbBlob.length).toBeGreaterThan(16)

    db.prepare(
      `INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name, is_analyzed)
       VALUES
         (1, 'fp-null', 1, 'D:/ws/1.md', '1.md', 0),
         (2, 'fp-zero', 1, 'D:/ws/2.md', '2.md', 0),
         (3, 'fp-blank', 1, 'D:/ws/3.md', '3.md', 0),
         (4, 'fp-big', 1, 'D:/ws/4.md', '4.md', 0)`
    ).run()

    const ins = db.prepare(
      `INSERT INTO file_contents (file_fingerprint, content, analysis_stats) VALUES (?, ?, ?)`
    )
    ins.run('fp-null', null, statsJson)
    ins.run('fp-zero', Buffer.from([0x00]), statsJson)
    ins.run('fp-blank', legacyBlankBlob, statsJson)
    ins.run('fp-big', big100KbBlob, statsJson)

    mockCheckVectorsExist.mockResolvedValue({
      vectors: [
        { fileFingerprint: 'fp-null:tc0', encoderId: 4 },
        { fileFingerprint: 'fp-zero:tc0', encoderId: 4 },
        { fileFingerprint: 'fp-blank:tc0', encoderId: 4 },
        { fileFingerprint: 'fp-big:tc0', encoderId: 4 }
      ],
      count: 4
    })

    const decompressSpy = vi.spyOn(textCompressor, 'decompressText')

    // 先单独验证 100KB 大行：decompressText 调用次数必须严格为 0
    const bigOnly = await StageReusePlanner.planBatch(
      db,
      1,
      [{ id: 104, workspaceId: 1, path: 'D:/ws/4.md', name: '4.md' } as any],
      makeEffectiveConfig()
    )
    expect(bigOnly.get(104)?.action).toBe('reuse_cpu_refresh_ai')
    expect(decompressSpy).toHaveBeenCalledTimes(0)
    expect(mockCheckVectorsExist).toHaveBeenCalledTimes(1)

    // 再验证全部 4 类样本
    const all = await StageReusePlanner.planBatch(
      db,
      1,
      [
        { id: 101, workspaceId: 1, path: 'D:/ws/1.md', name: '1.md' } as any,
        { id: 102, workspaceId: 1, path: 'D:/ws/2.md', name: '2.md' } as any,
        { id: 103, workspaceId: 1, path: 'D:/ws/3.md', name: '3.md' } as any,
        { id: 104, workspaceId: 1, path: 'D:/ws/4.md', name: '4.md' } as any
      ],
      makeEffectiveConfig()
    )

    expect(all.get(101)?.missingReasons).toContain('missing_document_content')
    expect(all.get(102)?.missingReasons).toContain('missing_document_content')
    expect(all.get(103)?.missingReasons).toContain('missing_document_content')
    expect(all.get(104)?.action).toBe('reuse_cpu_refresh_ai')
    // 仅 fp-blank (1..16B) 触发了 1 次精确复核，fp-null / fp-zero / fp-big 零解压
    expect(decompressSpy).toHaveBeenCalledTimes(1)
    decompressSpy.mockRestore()
  })

  it('视频 seg_0 完成 replaceVideoChunksInRange 后传 skipVideoChunkMetaInsert=true 消除 insertVideoChunks 双写', async () => {
    const insertVideoChunks = vi.fn()
    await persistOmniVectors({
      vectorSaved: true,
      fileFingerprint: 'fp-vid-1',
      videoChunks: [{ chunk_index: 0, start_sec: 0, end_sec: 4 }],
      databaseService: {
        upsertFileVectorToOmni: vi.fn(),
        upsertFileVectorsToOmni: vi.fn(),
        insertVideoChunks
      },
      skipVideoChunkMetaInsert: true
    })
    expect(insertVideoChunks).not.toHaveBeenCalled()
  })

  it('AnalysisWriteDispatcher 进度写盘抑制：6 次同阶段进度推进 + 2 次状态/阶段跃迁仅触发 2 次 DB 写盘', () => {
    const item: any = {
      id: 42,
      path: 'D:/ws/long.mp4',
      name: 'long.mp4',
      workspaceId: 1,
      status: 'pending',
      progress: 0,
      analysisStage: 0
    }
    const qm: any = {
      getItemById: (id: number) => (id === 42 ? item : undefined),
      getQueue: () => [item]
    }
    const dispatcher = new AnalysisWriteDispatcher(
      () => qm,
      () => ({ items: [item], total: 1, pending: 0, analyzing: 1, completed: 0, failed: 0 }) as any
    )

    // 第 1 次跃迁：pending -> analyzing (stage 2) => 写盘 #1
    dispatcher.updateItemStatus(42, 'analyzing', 10, undefined, { analysisStage: 2 })
    // 6 次同状态同阶段纯进度推进 => 全部不写盘，仅更新内存
    for (const pct of [18, 25, 34, 42, 51, 60]) {
      dispatcher.updateItemStatus(42, 'analyzing', pct, undefined, { analysisStage: 2 })
    }
    expect(item.progress).toBe(60)
    expect(mockUpdateAnalysisQueue).toHaveBeenCalledTimes(1)

    // 第 2 次跃迁：analyzing -> completed (stage 4) => 写盘 #2
    dispatcher.updateItemStatus(42, 'completed', 100, undefined, { analysisStage: 4 })
    expect(mockUpdateAnalysisQueue).toHaveBeenCalledTimes(2)
    dispatcher.dispose()
  })

  it('AnalysisWarmupBarrier 30s 热态 TTL 节流：窗口内跳过冗余 warmup，超时或 Omni 代际变化后恢复触发', async () => {
    vi.useFakeTimers()
    const barrier = new AnalysisWarmupBarrier()
    const controller = new AbortController()
    const plan = deriveWindowWarmupPlan(
      [{ id: 1, path: 'D:/ws/a.txt', name: 'a.txt', status: 'pending' } as any],
      new Map(),
      makeEffectiveConfig(),
      { aiServiceMode: 'local', isCpuEngine: false, isParallelDispatch: true }
    )
    let omniGen = 1
    const warmupOmniEngine = vi.fn(async () => ({
      ready: true,
      visionReady: false,
      nsfwReady: false,
      ocrReady: false
    }))
    const deps = {
      warmupOmniEngine,
      warmupAsrModule: vi.fn(async () => false),
      acquireAsrLease: vi.fn(() => ({ release: vi.fn() })),
      acquireStage3Capability: vi.fn(async () => false),
      getCurrentEmbeddingProfile: () => 'gemma_unified',
      getOmniGeneration: () => omniGen
    }

    // 首次预热
    await barrier.run(plan, controller.signal, deps, vi.fn())
    expect(warmupOmniEngine).toHaveBeenCalledTimes(1)

    // 10s 内同能力同代际 -> 命中 30s 热态 TTL，跳过网络往返
    await vi.advanceTimersByTimeAsync(10_000)
    await barrier.run(plan, controller.signal, deps, vi.fn())
    expect(warmupOmniEngine).toHaveBeenCalledTimes(1)

    // 超过 WARMUP_HOT_TTL_MS (30s) -> 重新触发
    await vi.advanceTimersByTimeAsync(WARMUP_HOT_TTL_MS)
    await barrier.run(plan, controller.signal, deps, vi.fn())
    expect(warmupOmniEngine).toHaveBeenCalledTimes(2)

    // Omni 进程重启（代际递增）-> 即使在 30s 内也立即失效并重新预热
    omniGen = 2
    await vi.advanceTimersByTimeAsync(1_000)
    await barrier.run(plan, controller.signal, deps, vi.fn())
    expect(warmupOmniEngine).toHaveBeenCalledTimes(3)
  })

  it('WriteSetBatchDispatcher toZeroCopyBuffer 复用底层 ArrayBuffer 零拷贝视图', () => {
    const raw = new ArrayBuffer(32)
    const slice = new Uint8Array(raw, 8, 12)
    slice.set([1, 2, 3, 4])
    const buf = toZeroCopyBuffer(slice)!
    expect(buf.buffer).toBe(raw)
    expect(buf.byteOffset).toBe(8)
    expect(buf.byteLength).toBe(12)
    expect(buf[0]).toBe(1)
    expect(buf[3]).toBe(4)
    expect(toZeroCopyBuffer(null)).toBeNull()
  })
})
