import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import path from 'node:path'
import { EventEmitter } from 'node:events'

const { mockLoggerWarn, mockLoggerDebug, mockEmitRuntimeContextChange, mockTranscribe } =
  vi.hoisted(() => ({
    mockLoggerWarn: vi.fn(),
    mockLoggerDebug: vi.fn(),
    mockEmitRuntimeContextChange: vi.fn(),
    mockTranscribe: vi.fn()
  }))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private _store: Record<string, any> = {}
    constructor(options?: { defaults?: Record<string, any> }) {
      if (options?.defaults) this._store = { ...options.defaults }
    }
    get(key: string) {
      return this._store[key]
    }
    set(key: string, value: any) {
      this._store[key] = value
    }
    onDidChange() {
      return () => {}
    }
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/firefly-ticket05'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false,
    on: vi.fn(),
    whenReady: vi.fn(async () => {})
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  powerMonitor: {
    on: vi.fn()
  },
  net: {
    isOnline: vi.fn(() => true)
  }
}))

vi.mock('@firefly/shared', async () => {
  const actual = await vi.importActual<any>('@firefly/shared')
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: (...args: any[]) => mockLoggerWarn(...args),
      error: vi.fn(),
      debug: (...args: any[]) => mockLoggerDebug(...args),
      trace: vi.fn()
    }
  }
})

vi.mock('../../../system/workspace-runtime-context-bus', async () => {
  const actual = await vi.importActual<any>('../../../system/workspace-runtime-context-bus')
  return {
    ...actual,
    emitRuntimeContextChange: (...args: any[]) => mockEmitRuntimeContextChange(...args)
  }
})

vi.mock('../../../ai/voice-seam-dispatcher', () => ({
  VoiceSeamDispatcher: {
    getInstance: () => ({
      transcribe: (...args: any[]) => mockTranscribe(...args)
    })
  },
  VoiceSeamError: class VoiceSeamError extends Error {
    code: string
    constructor(code: string, message: string) {
      super(message)
      this.code = code
    }
  }
}))

import { isWorkspaceConfigReady, UserTier } from '@firefly/types'
import { DatabaseService, databaseService } from '../../database-service'
import { WriteSetBatchDispatcher } from '../../../analysis-queue-service/worker-orchestrator/write-set-batch-dispatcher'
import { createWriterProcessStack } from '../../../analysis-queue-service/worker-orchestrator/writer-process-wiring'
import { WorkerOrchestratorBridge } from '../../../analysis-queue-service/worker-orchestrator/worker-bridge'
import { AISkillApiService } from '../../../ai-skill-api-service'
import { QueueManager } from '../../../analysis-queue-service/queue-manager'
import { UserTierService } from '../../../user-tier/user-tier-service'
import { HybridSearchArbiter } from '../../../filesystem/virtual-directory-service/HybridSearchArbiter'
import { FileDao } from '../../dao/file-dao'

describe('Ticket 05 Runtime Fixes (#23, #27, #32, #61, #77, #79, #92, #120)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('#23: isWorkspaceConfigReady 拒绝将数组作为 baseAIConfig，仅接受非空普通对象', () => {
    const arrayBaseAiConfig: any = {
      schemaVersion: 1,
      status: 'ready',
      policyVersion: 1,
      customExcludeRules: [],
      customIncludeRules: [],
      baseAIConfig: ['not-an-object']
    }
    expect(isWorkspaceConfigReady(arrayBaseAiConfig)).toBe(false)

    const validConfig: any = {
      schemaVersion: 1,
      status: 'ready',
      policyVersion: 1,
      customExcludeRules: [],
      customIncludeRules: [],
      baseAIConfig: { analysisMode: 'full' }
    }
    expect(isWorkspaceConfigReady(validConfig)).toBe(true)
  })

  it('#27: 降级双路径 (write_set + video_segment) 透传 source=degraded，WorkerBridge 精准区分降级双 ACK 与常规重复 ACK', async () => {
    const receivedAcks: any[] = []
    const localDispatcher = new WriteSetBatchDispatcher({
      getDb: () => null,
      onWriteAck: ack => receivedAcks.push(ack)
    })

    const bridge = new WorkerOrchestratorBridge({
      getDb: () => null,
      writeDispatcher: localDispatcher
    })
    // 模拟已下发至 Worker 的在途任务
    ;(bridge as any).inflightQueueIds.add(101)
    ;(bridge as any).inflightQueueIds.add(102)
    ;(bridge as any).inflightQueueIds.add(103)

    const stack = createWriterProcessStack({
      dbWriterProcess: {
        enqueue: vi.fn(),
        commitVideoSegment: vi.fn(),
        yieldForUi: vi.fn(),
        resumeFromUi: vi.fn()
      } as any,
      localDispatcher,
      onDegradedAck: ack => bridge.sendWriteAck(ack),
      useDbWriterProcess: () => true
    })

    // 1. write_set 降级路径：enqueue 透传 source: 'degraded'，flush 产出的 ack 携带 source: 'degraded'
    stack.handleDegraded('writer_exit', [
      {
        kind: 'write_set',
        writeSet: { queueId: 101, fileFingerprint: 'fp-101' } as any
      }
    ])
    const flushedAcks = await localDispatcher.flush()
    expect(flushedAcks).toHaveLength(1)
    expect(flushedAcks[0].source).toBe('degraded')
    expect(receivedAcks[0].source).toBe('degraded')

    // 模拟主路径先 ACK(101)，随后降级路径再次 ACK(101) -> 命中降级重复 ACK
    bridge.sendWriteAck({ queueId: 101, result: 'ok' })
    expect(bridge.getDuplicateAckMetrics()).toEqual({ total: 0, degraded: 0, regular: 0 })
    bridge.sendWriteAck(flushedAcks[0])
    expect(bridge.getDuplicateAckMetrics()).toEqual({ total: 1, degraded: 1, regular: 0 })

    // 2. video_segment 降级路径：主路径先 ACK(102)，随后 handleDegraded 触发 onDegradedAck 携带 source: 'degraded'
    bridge.sendWriteAck({ queueId: 102, result: 'ok' })
    stack.handleDegraded('writer_exit', [
      {
        kind: 'video_segment',
        videoSeg: { queueId: 102, segmentId: 'seg-1', fileFingerprint: 'fp-102' } as any
      }
    ])
    expect(bridge.getDuplicateAckMetrics()).toEqual({ total: 2, degraded: 2, regular: 0 })

    // 3. 常规重复 ACK（无 source: 'degraded'）计入 regular
    bridge.sendWriteAck({ queueId: 103, result: 'ok' })
    bridge.sendWriteAck({ queueId: 103, result: 'ok' })
    expect(bridge.getDuplicateAckMetrics()).toEqual({ total: 3, degraded: 2, regular: 1 })
    expect(mockLoggerWarn).toHaveBeenCalledTimes(3)
  })

  it('#32 & #77: resetWorkspaceDirectoryAnalysis 同步清空 raw_smart_name/canonical_text/ocr/asr，ESCAPE | 防通配符误伤，dirIdSet 内存过滤保留共享指纹', async () => {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE workspace_directories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace_id INTEGER NOT NULL,
          path TEXT NOT NULL,
          name TEXT NOT NULL,
          context_analysis TEXT,
          is_analyzed INTEGER DEFAULT 0,
          last_analyzed_at TEXT
        );
        CREATE TABLE workspace_files (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace_id INTEGER NOT NULL,
          directory_id INTEGER NOT NULL,
          path TEXT NOT NULL,
          name TEXT NOT NULL,
          file_fingerprint TEXT,
          is_analyzed INTEGER DEFAULT 0,
          last_analyzed_at TEXT,
          analysis_error TEXT
        );
        CREATE TABLE files (
          file_fingerprint TEXT PRIMARY KEY,
          smart_name TEXT,
          raw_smart_name TEXT,
          smart_name_source TEXT,
          smart_name_template_source TEXT,
          description TEXT,
          author TEXT,
          language TEXT,
          is_hit INTEGER DEFAULT 0,
          last_hit_at TEXT,
          canonical_vector_state TEXT,
          canonical_text TEXT,
          canonical_text_hash TEXT
        );
        CREATE TABLE file_contents (
          file_fingerprint TEXT PRIMARY KEY,
          content TEXT,
          multimodal_content TEXT,
          lrc TEXT,
          ocr TEXT,
          asr TEXT,
          exif TEXT,
          analysis_stats TEXT,
          quality_score REAL,
          quality_confidence REAL,
          quality_criteria TEXT,
          quality_reasoning TEXT,
          grouping_reason TEXT,
          grouping_confidence REAL,
          meta TEXT DEFAULT '{}'
        );
        CREATE TABLE file_tag_relations (file_fingerprint TEXT);
        CREATE TABLE file_video_segments (file_fingerprint TEXT);
        CREATE TABLE file_video_chunks (file_fingerprint TEXT, chunk_index INTEGER);
        CREATE TABLE analysis_queue (id INTEGER PRIMARY KEY, item_type TEXT, item_id INTEGER);
      `)

      const sep = path.sep
      const targetRoot = `C:${sep}work${sep}proj_100%`
      const targetSub = `${targetRoot}${sep}sub`
      // 含通配符易误匹配的兄弟目录（若未 ESCAPE '|'，'proj_100%' 会匹配 'projX100ABC'）
      const siblingDir = `C:${sep}work${sep}projX100ABC${sep}sub`

      db.prepare(
        `INSERT INTO workspace_directories (id, workspace_id, path, name, is_analyzed) VALUES (?, 1, ?, 'root', 1)`
      ).run(1, targetRoot)
      db.prepare(
        `INSERT INTO workspace_directories (id, workspace_id, path, name, is_analyzed) VALUES (?, 1, ?, 'sub', 1)`
      ).run(2, targetSub)
      db.prepare(
        `INSERT INTO workspace_directories (id, workspace_id, path, name, is_analyzed) VALUES (?, 2, ?, 'sib', 1)`
      ).run(3, siblingDir)

      // 独占孤儿文件 fp-orphan 仅在 targetRoot
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, directory_id, path, name, file_fingerprint, is_analyzed) VALUES (10, 1, 1, ?, 'orphan.mp4', 'fp-orphan', 1)`
      ).run(`${targetRoot}${sep}orphan.mp4`)
      // 共享文件 fp-shared 同时在 targetSub 和 siblingDir
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, directory_id, path, name, file_fingerprint, is_analyzed) VALUES (11, 1, 2, ?, 'shared.pdf', 'fp-shared', 1)`
      ).run(`${targetSub}${sep}shared.pdf`)
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, directory_id, path, name, file_fingerprint, is_analyzed) VALUES (12, 2, 3, ?, 'shared.pdf', 'fp-shared', 1)`
      ).run(`${siblingDir}${sep}shared.pdf`)
      // 兄弟目录独有文件 fp-sib
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, directory_id, path, name, file_fingerprint, is_analyzed) VALUES (13, 2, 3, ?, 'sib.png', 'fp-sib', 1)`
      ).run(`${siblingDir}${sep}sib.png`)

      for (const fp of ['fp-orphan', 'fp-shared', 'fp-sib']) {
        db.prepare(
          `INSERT INTO files (file_fingerprint, smart_name, raw_smart_name, canonical_text, canonical_text_hash, canonical_vector_state, description)
           VALUES (?, 'smart', 'raw_smart', 'canon_text', 'hash', 'ready', 'desc')`
        ).run(fp)
        db.prepare(
          `INSERT INTO file_contents (file_fingerprint, content, ocr, asr, meta)
           VALUES (?, 'body', 'ocr_text', 'asr_text', '{"perception":{"ok":1}}')`
        ).run(fp)
      }

      const proxy = new DatabaseService()
      ;(proxy as any)._db = db

      const orphanVectors = await proxy.resetWorkspaceDirectoryAnalysis(targetRoot)
      expect(orphanVectors).toEqual(['fp-orphan'])

      // #32: 孤儿文件的 raw_smart_name / canonical_text / ocr / asr 均被清空
      const orphanFile = db
        .prepare(
          `SELECT raw_smart_name, canonical_text, description FROM files WHERE file_fingerprint = 'fp-orphan'`
        )
        .get() as any
      expect(orphanFile.raw_smart_name).toBeNull()
      expect(orphanFile.canonical_text).toBeNull()
      expect(orphanFile.description).toBeNull()

      const orphanContent = db
        .prepare(`SELECT ocr, asr, content FROM file_contents WHERE file_fingerprint = 'fp-orphan'`)
        .get() as any
      expect(orphanContent.ocr).toBeNull()
      expect(orphanContent.asr).toBeNull()
      expect(orphanContent.content).toBeNull()

      // #77: 共享文件在 dirIdSet 内存过滤下未被当作孤儿，全局摘要保留，仅目标目录 is_analyzed=0
      const sharedFile = db
        .prepare(
          `SELECT raw_smart_name, canonical_text FROM files WHERE file_fingerprint = 'fp-shared'`
        )
        .get() as any
      expect(sharedFile.raw_smart_name).toBe('raw_smart')
      expect(sharedFile.canonical_text).toBe('canon_text')

      // #77: 兄弟目录（含通配符易误伤路径）完全不受影响
      const sibDir = db
        .prepare(`SELECT is_analyzed FROM workspace_directories WHERE id = 3`)
        .get() as any
      expect(sibDir.is_analyzed).toBe(1)
      const sibContent = db
        .prepare(`SELECT ocr, asr FROM file_contents WHERE file_fingerprint = 'fp-sib'`)
        .get() as any
      expect(sibContent.ocr).toBe('ocr_text')
      expect(sibContent.asr).toBe('asr_text')
    } finally {
      db.close()
    }
  })

  it('#61: /api/ai/transcribe 响应透出 durationSec 且不含 truncated', async () => {
    mockTranscribe.mockResolvedValue({
      text: '你好世界',
      segments: [{ startMs: 0, endMs: 1200, text: '你好世界' }],
      durationSec: 12.5,
      decodeFailed: false
    })

    const service = new AISkillApiService()
    const payload = JSON.stringify({
      audioBase64: Buffer.from('RIFF....WAVEfmt ').toString('base64')
    })

    const req = new EventEmitter() as any
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    req.destroy = vi.fn()

    let rawBody = ''
    const res = new EventEmitter() as any
    res.statusCode = 0
    res.writableEnded = false
    res.destroyed = false
    res.setHeader = vi.fn()
    res.writeHead = vi.fn((code: number) => {
      res.statusCode = code
    })
    res.end = vi.fn((chunk?: string) => {
      if (chunk) rawBody += chunk
      res.writableEnded = true
    })

    const handlePromise = (service as any).handleMultimodalRequest('/api/ai/transcribe', req, res)
    req.emit('data', Buffer.from(payload))
    req.emit('end')
    await handlePromise

    expect(res.statusCode).toBe(200)
    const parsed = JSON.parse(rawBody)
    expect(parsed.success).toBe(true)
    expect(parsed.text).toBe('你好世界')
    expect(parsed.durationSec).toBe(12.5)
    expect('truncated' in parsed).toBe(false)
  })

  it('#79: queue-manager 孤儿队列清理 catch 分支使用 logger.warn 且携带错误对象', async () => {
    const err = new Error('sqlite busy on orphan cleanup')
    const origGetQueue = (databaseService as any).getAnalysisQueue
    const origDb = (databaseService as any)._db
    try {
      ;(databaseService as any).getAnalysisQueue = vi.fn(() => [
        { id: 1, item_type: 'file', item_id: 999, status: 'pending', path: '' }
      ])
      ;(databaseService as any)._db = {
        prepare: vi.fn(() => {
          throw err
        })
      }

      const qm = new QueueManager()
      await qm.loadFromDB()

      const warnMatch = mockLoggerWarn.mock.calls.find(
        call => typeof call[1] === 'string' && call[1].includes('清理无效队列项失败')
      )
      expect(warnMatch).toBeDefined()
      expect(warnMatch?.[2]).toBe(err)
      const debugMatch = mockLoggerDebug.mock.calls.find(
        call => typeof call[1] === 'string' && call[1].includes('清理无效队列项失败')
      )
      expect(debugMatch).toBeUndefined()
    } finally {
      ;(databaseService as any).getAnalysisQueue = origGetQueue
      ;(databaseService as any)._db = origDb
    }
  })

  it('#92: user-tier-service 余额扣费不重复广播 user_tier_changed，等级实变与解绑共用去重闸口不双发', () => {
    UserTierService.resetDataManagerForTest()
    const svc = UserTierService.getInstance() as any
    let currentTier: UserTier = UserTier.PRO
    svc.dataManager = {
      getData: () => ({ tier: currentTier, firecoreBalance: 100 })
    }

    // 首次同步广播 PRO
    expect(svc.emitRuntimeContextIfTierChanged()).toBe(true)
    expect(mockEmitRuntimeContextChange).toHaveBeenCalledTimes(1)
    expect(mockEmitRuntimeContextChange).toHaveBeenLastCalledWith('user_tier_changed')

    // 扣费导致 onDataChanged 但 tier/isProTier 未变 -> 严禁重复广播
    expect(svc.emitRuntimeContextIfTierChanged()).toBe(false)
    expect(mockEmitRuntimeContextChange).toHaveBeenCalledTimes(1)

    // 解绑降级至 FREE -> 广播一次；紧接着 onDataChanged 再次回调 FREE -> 去重不双发
    currentTier = UserTier.FREE
    expect(svc.emitRuntimeContextIfTierChanged()).toBe(true)
    expect(svc.emitRuntimeContextIfTierChanged()).toBe(false)
    expect(mockEmitRuntimeContextChange).toHaveBeenCalledTimes(2)
  })

  it('#120: HybridSearchArbiter db:j09:pinyin-reconcile 确定性批大小为 50 / 50', () => {
    let scheduledTask: (() => void) | null = null
    const mockIdleScheduler = {
      runWhenIdle: vi.fn((_name: string, fn: () => void) => {
        scheduledTask = fn
        return { cancel: vi.fn() }
      })
    }
    const mockDao = {
      hasPinyinBacklog: vi.fn(() => true),
      syncPinyinPendingBatch: vi.fn(() => 50),
      syncPinyinIndexDirty: vi.fn(() => 50)
    }

    const arbiter = new HybridSearchArbiter({} as any) as any
    arbiter.pinyinIdleScheduler = mockIdleScheduler
    arbiter.fileDaoInstance = mockDao
    ;(HybridSearchArbiter as any).lastPinyinReconcileAt = 0

    arbiter.reconcilePinyinIndexTick()
    expect(mockIdleScheduler.runWhenIdle).toHaveBeenCalledWith(
      'db:j09:pinyin-reconcile',
      expect.any(Function),
      { priority: 'normal' }
    )
    expect(scheduledTask).toBeTypeOf('function')
    scheduledTask!()

    expect(mockDao.syncPinyinPendingBatch).toHaveBeenCalledWith(50)
    expect(mockDao.syncPinyinIndexDirty).toHaveBeenCalledWith(50)
  })

  it('关闭数据库连接后 HybridSearchArbiter reconciler 自动销毁且 FileDao 拼音探测不抛错', async () => {
    const clearTimer = vi.fn()
    let scheduledTask: (() => void) | null = null
    const mockIdleScheduler = {
      runWhenIdle: vi.fn((_name: string, fn: () => void) => {
        scheduledTask = fn
        return { cancel: vi.fn() }
      })
    }
    const mockDao = {
      hasPinyinBacklog: vi.fn(() => true),
      syncPinyinPendingBatch: vi.fn(() => 0),
      syncPinyinIndexDirty: vi.fn(() => 0)
    }

    const fakeDb = { open: true }
    const arbiter = new HybridSearchArbiter(fakeDb as any, {
      enablePinyinReconcileTimer: true,
      pinyinReconcileTimerFactory: () => ({ clear: clearTimer }),
      idleScheduler: mockIdleScheduler
    }) as any
    arbiter.fileDaoInstance = mockDao
    ;(HybridSearchArbiter as any).lastPinyinReconcileAt = 0

    // 场景 1：排队后、空闲片执行前关库 -> 空闲回调自动 dispose，不调用 hasPinyinBacklog
    arbiter.reconcilePinyinIndexTick()
    expect(scheduledTask).toBeTypeOf('function')
    fakeDb.open = false
    scheduledTask!()
    expect(clearTimer).toHaveBeenCalledTimes(1)
    expect(mockDao.hasPinyinBacklog).not.toHaveBeenCalled()

    // 场景 2：关库后再触发 tick -> 直接早退不挂空闲任务
    mockIdleScheduler.runWhenIdle.mockClear()
    ;(HybridSearchArbiter as any).lastPinyinReconcileAt = 0
    arbiter.reconcilePinyinIndexTick()
    expect(mockIdleScheduler.runWhenIdle).not.toHaveBeenCalled()

    // 场景 3：真实 better-sqlite3 连接关闭后 FileDao.hasPinyinBacklog / syncPinyin* 安全返回
    const memDb = new Database(':memory:')
    const dao = new FileDao(memDb)
    memDb.close()
    expect(dao.hasPinyinBacklog()).toBe(false)
    expect(dao.countPinyinIndexRows()).toBe(0)
    expect(dao.syncPinyinPendingBatch(50)).toBe(0)
    expect(dao.syncPinyinIndexDirty(50)).toBe(0)
    expect(dao.syncPinyinIndexBackfill(100)).toBe(0)
  })
})
