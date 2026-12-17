import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { logger } from '@firefly/shared'
import { decompressText } from '../../../../utils/text-compressor'
import { GENESIS_V1_SCHEMA } from '../../../database/database'
import { addFilesFromPathsBatch } from '../../../database/database-service/query-proxy-batch-ingest'
import {
  resetWriterLeaseHandshakeForTest,
  setWriterLeaseHandshake
} from '../../../database/database-service/writer-lease-seam'
import { classifyWorkerErrorKind } from '../../file-processor/analysis-error-classifier'
import {
  prepareWriteSetTransfer,
  TRANSFERABLE_THRESHOLD_BYTES,
  WriteSetBatchDispatcher,
  Stage2OrchestratorRuntime,
  WorkerOrchestratorBridge,
  compressFieldSync,
  SerialGate,
  type AnalysisWriteSet,
  type WorkerOutMessage
} from '..'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function seedWorkspaceAndQueue(
  db: Database.Database,
  opts: {
    filePath: string
    fileName: string
    size: number
    mtimeMs: number
    fingerprint?: string | null
  }
): { workspaceId: number; directoryId: number; workspaceFileId: number; queueId: number } {
  const wsPath = path.dirname(opts.filePath)
  db.prepare(
    `INSERT OR IGNORE INTO workspaces (name, path, is_active) VALUES ('test-ws', ?, 1)`
  ).run(wsPath)
  const wsRow = db.prepare(`SELECT workspace_id FROM workspaces WHERE path = ?`).get(wsPath) as {
    workspace_id: number
  }
  const workspaceId = wsRow.workspace_id

  db.prepare(
    `INSERT OR IGNORE INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, 'root')`
  ).run(workspaceId, wsPath)
  const dirRow = db
    .prepare(`SELECT id FROM workspace_directories WHERE workspace_id = ? AND path = ?`)
    .get(workspaceId, wsPath) as { id: number }
  const directoryId = dirRow.id

  if (opts.fingerprint) {
    db.prepare(
      `INSERT INTO files (file_fingerprint, size, extension, smart_name, rating_user_override, sync_status)
       VALUES (?, ?, '.txt', 'existing_smart_name', 'r15', 2)`
    ).run(opts.fingerprint, opts.size)
  }

  const wfRes = db
    .prepare(
      `INSERT INTO workspace_files
         (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, file_size, mtime_ms)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
    )
    .run(
      opts.fingerprint ?? null,
      workspaceId,
      directoryId,
      opts.filePath,
      opts.fileName,
      opts.size,
      opts.mtimeMs
    )
  const workspaceFileId = Number(wfRes.lastInsertRowid)

  const qRes = db
    .prepare(
      `INSERT INTO analysis_queue (item_id, item_type, task_type, status, claimed_at)
       VALUES (?, 'file', 'analysis', 'analyzing', CURRENT_TIMESTAMP)`
    )
    .run(workspaceFileId)
  const queueId = Number(qRes.lastInsertRowid)

  return { workspaceId, directoryId, workspaceFileId, queueId }
}

describe('Stage 2 Worker Orchestrator (B1~B8 闭环契约)', () => {
  let tmpDir: string
  let db: Database.Database

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-stage2-worker-'))
    db = createGenesisDb()
  })

  afterEach(() => {
    try {
      db.close()
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('B1/§7.2: Transferable 安全阈值（<16KB 走克隆，>=16KB 独立切片转移且不投毒 Slab）', () => {
    const smallBuf = Buffer.from('small-payload')
    const bigBuf = Buffer.alloc(TRANSFERABLE_THRESHOLD_BYTES + 128, 0x61)

    const ws: AnalysisWriteSet = {
      queueId: 1,
      guard: { workspaceFileId: 1, workspaceId: 1, size: 100, mtimeMs: 1000 },
      fileFingerprint: 'fp-transfer-test',
      workspaceFileId: 1,
      physicalPath: '/tmp/a.txt',
      fileName: 'a.txt',
      filesUpdate: { extension: '.txt' },
      fileContents: {
        contentBlob: new Uint8Array(smallBuf.buffer, smallBuf.byteOffset, smallBuf.byteLength),
        ocrBlob: new Uint8Array(bigBuf.buffer, bigBuf.byteOffset, bigBuf.byteLength)
      }
    }

    const { payload, transferList } = prepareWriteSetTransfer(ws)
    expect(transferList.length).toBe(1)
    expect(transferList[0].byteLength).toBe(bigBuf.byteLength)
    expect(payload.fileContents?.contentBlob?.byteLength).toBe(smallBuf.byteLength)
    expect(payload.fileContents?.ocrBlob?.buffer).toBe(transferList[0])
    // 原始 bigBuf 未与 transferList 共享引用，不会导致 Slab detach
    expect(transferList[0]).not.toBe(bigBuf.buffer)
  })

  it('B1/B7/§9.1: Stage2OrchestratorRuntime 真实计算 SHA-256、deflateSync 压缩并遵守 YIELD_FOR_UI 与 Omni 串行闸', async () => {
    const filePath = path.join(tmpDir, 'note.txt')
    const textBody = 'Firefly AI Folder Stage 2 Worker 测试正文内容'
    fs.writeFileSync(filePath, textBody, 'utf8')
    const stat = fs.statSync(filePath)

    const outMessages: WorkerOutMessage[] = []
    let omniMaxConcurrencyObserved = 0
    let omniActive = 0
    const mockFetch = (async () => {
      omniActive++
      omniMaxConcurrencyObserved = Math.max(omniMaxConcurrencyObserved, omniActive)
      await new Promise(r => setTimeout(r, 20))
      omniActive--
      return new Response(
        JSON.stringify({
          description: '测试描述',
          tagRelations: [
            {
              tagCode: 'builtin.document',
              viaParentCode: 'builtin.file_type',
              codePath: '/builtin.file_type/builtin.document',
              tagGroup: 'fact',
              confidence: 0.95,
              source: 'ai'
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as unknown as typeof fetch

    const runtime = new Stage2OrchestratorRuntime({
      initialConfig: { omniBaseUrl: 'http://127.0.0.1:19999', maxConcurrent: 2 },
      fetchFn: mockFetch,
      postMessage: msg => outMessages.push(msg)
    })

    // 先进入 YIELD_FOR_UI：入队任务不应立即执行
    runtime.handleMessage({ type: 'YIELD_FOR_UI', timeoutMs: 2000 })
    runtime.handleMessage({
      type: 'ENQUEUE',
      items: [
        {
          queueId: 101,
          workspaceId: 1,
          workspaceFileId: 10,
          physicalPath: filePath,
          fileName: 'note.txt',
          extension: '.txt',
          priority: 1,
          guard: { workspaceFileId: 10, workspaceId: 1, size: stat.size, mtimeMs: stat.mtimeMs }
        }
      ]
    })
    expect(runtime.getState().yielded).toBe(true)
    expect(runtime.getState().activeCount).toBe(0)

    // RESUME 恢复执行
    runtime.handleMessage({ type: 'RESUME' })
    await vi.waitFor(() => {
      expect(outMessages.some(m => m.type === 'WRITE_SET')).toBe(true)
    })

    const wsMsg = outMessages.find(m => m.type === 'WRITE_SET') as Extract<
      WorkerOutMessage,
      { type: 'WRITE_SET' }
    >
    expect(wsMsg.payload.fileFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(wsMsg.payload.filesUpdate.description).toBe('测试描述')
    expect(wsMsg.payload.fileContents?.contentBlob).toBeTruthy()
    // 验证 compressFieldSync 与 text-compressor.ts::decompressText 字节级同源无损解压
    const inflated = decompressText(Buffer.from(wsMsg.payload.fileContents!.contentBlob!))
    expect(inflated).toBe(textBody)
    expect(omniMaxConcurrencyObserved).toBeLessThanOrEqual(1)

    // 验证 SerialGate 硬串行并发 = 1
    const gate = new SerialGate(1)
    let peak = 0
    let cur = 0
    await Promise.all(
      [1, 2, 3].map(() =>
        gate.run(async () => {
          cur++
          peak = Math.max(peak, cur)
          await new Promise(r => setTimeout(r, 10))
          cur--
        })
      )
    )
    expect(peak).toBe(1)

    runtime.shutdown()
  })

  it('B2/B3/B4/B5: 事务外 Pre-step stat + 事务内 8 步 SAVEPOINT + FileGuard 保护白名单 + 尾钩子', async () => {
    const fileOk = path.join(tmpDir, 'ok.txt')
    const fileStaleLogic = path.join(tmpDir, 'stale-logic.txt')
    const fileMissing = path.join(tmpDir, 'missing.txt')
    fs.writeFileSync(fileOk, 'hello world body', 'utf8')
    fs.writeFileSync(fileStaleLogic, 'stale content', 'utf8')
    const statOk = fs.statSync(fileOk)
    const statStale = fs.statSync(fileStaleLogic)

    const fpOk = 'fp-ok-001'
    const fpStale = 'fp-stale-002'
    const seededOk = seedWorkspaceAndQueue(db, {
      filePath: fileOk,
      fileName: 'ok.txt',
      size: statOk.size,
      mtimeMs: statOk.mtimeMs,
      fingerprint: fpOk
    })
    const seededStale = seedWorkspaceAndQueue(db, {
      filePath: fileStaleLogic,
      fileName: 'stale-logic.txt',
      size: statStale.size,
      mtimeMs: statStale.mtimeMs,
      fingerprint: fpStale
    })
    // 模拟扫描器在入队后更新了 workspace_files 的 mtime_ms → 触发逻辑层 FileGuard
    db.prepare(`UPDATE workspace_files SET mtime_ms = ? WHERE id = ?`).run(
      statStale.mtimeMs + 9999,
      seededStale.workspaceFileId
    )
    const seededMissing = seedWorkspaceAndQueue(db, {
      filePath: fileMissing,
      fileName: 'missing.txt',
      size: 10,
      mtimeMs: 1000
    })

    const wakeups: string[][] = []
    let cloudSyncCount = 0
    const dispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      onWakeCanonicalMaintenance: fps => wakeups.push(fps),
      onTriggerCloudSync: () => {
        cloudSyncCount++
      },
      tailHookDebounceMs: 10
    })

    const acks = await dispatcher.executeBatch([
      // 1. 缺失文件（Pre-step stat ENOENT → stale，但不连坐同批其他文件）
      {
        queueId: seededMissing.queueId,
        guard: {
          workspaceFileId: seededMissing.workspaceFileId,
          workspaceId: seededMissing.workspaceId,
          size: 10,
          mtimeMs: 1000
        },
        fileFingerprint: 'fp-missing',
        workspaceFileId: seededMissing.workspaceFileId,
        physicalPath: fileMissing,
        fileName: 'missing.txt',
        filesUpdate: { extension: '.txt' }
      },
      // 2. 逻辑层过期文件（Step 2 changes==0 → ROLLBACK TO SAVEPOINT + 重置 pending + CONTINUE）
      {
        queueId: seededStale.queueId,
        guard: {
          workspaceFileId: seededStale.workspaceFileId,
          workspaceId: seededStale.workspaceId,
          size: statStale.size,
          mtimeMs: statStale.mtimeMs
        },
        fileFingerprint: fpStale,
        workspaceFileId: seededStale.workspaceFileId,
        physicalPath: fileStaleLogic,
        fileName: 'stale-logic.txt',
        filesUpdate: { extension: '.txt', description: 'should_not_commit' }
      },
      // 3. 正常文件（完整 8 步落库 + 保护白名单 + FTS + canonical_vector_state='pending'）
      {
        queueId: seededOk.queueId,
        guard: {
          workspaceFileId: seededOk.workspaceFileId,
          workspaceId: seededOk.workspaceId,
          size: statOk.size,
          // 模拟 FAT32 1000ms 微漂移：Pre-step 容差放行，Step 2 比对入队 guard 命中
          mtimeMs: statOk.mtimeMs
        },
        fileFingerprint: fpOk,
        workspaceFileId: seededOk.workspaceFileId,
        physicalPath: fileOk,
        fileName: 'ok.txt',
        filesUpdate: { extension: '.txt', description: 'new_desc', author: 'alice' },
        fileContents: {
          contentBlob: compressFieldSync('hello world body'),
          plainContent: 'hello world body'
        },
        tagRelations: [
          {
            tagCode: 'builtin.document',
            viaParentCode: 'builtin.file_type',
            codePath: '/builtin.file_type/builtin.document',
            tagGroup: 'fact',
            confidence: 0.98,
            source: 'ai'
          }
        ],
        queueUpdate: { status: 'completed', endTime: new Date().toISOString(), progress: 100 },
        canonicalVectorWakeup: true
      }
    ])

    expect(acks.find(a => a.queueId === seededMissing.queueId)).toMatchObject({
      result: 'stale',
      reason: 'file_stat_failed'
    })
    expect(acks.find(a => a.queueId === seededStale.queueId)).toMatchObject({
      result: 'stale',
      reason: 'workspace_row_changed'
    })
    expect(acks.find(a => a.queueId === seededOk.queueId)).toMatchObject({ result: 'ok' })

    // 校验逻辑层过期文件已重置 pending（未卡在 analyzing）且 description 未被写入
    const staleQueue = db
      .prepare(`SELECT status, claimed_at FROM analysis_queue WHERE id = ?`)
      .get(seededStale.queueId) as { status: string; claimed_at: string | null }
    expect(staleQueue.status).toBe('pending')
    expect(staleQueue.claimed_at).toBeNull()

    // 校验正常文件：白名单保护 rating_user_override / smart_name / sync_status 不被覆盖
    const fileRow = db
      .prepare(
        `SELECT id, description, smart_name, rating_user_override, sync_status, canonical_vector_state, pinyin_state
         FROM files WHERE file_fingerprint = ?`
      )
      .get(fpOk) as any
    expect(fileRow.description).toBe('new_desc')
    expect(fileRow.smart_name).toBe('existing_smart_name')
    expect(fileRow.rating_user_override).toBe('r15')
    expect(fileRow.sync_status).toBe(2)
    expect(fileRow.canonical_vector_state).toBe('pending')
    expect(fileRow.pinyin_state).toBe(0)

    // 校验 Step 1 + Step 5b：tag_paths 物化 + file_tag_relations.path_id 非 NULL
    const relRow = db
      .prepare(`SELECT tag_code, path_id FROM file_tag_relations WHERE file_fingerprint = ?`)
      .get(fpOk) as { tag_code: string; path_id: number }
    expect(relRow.tag_code).toBe('builtin.document')
    expect(relRow.path_id).toBeGreaterThan(0)

    // 校验 Step 6：热元数据 + 冷正文 FTS5 同步成功
    const bodyHit = db
      .prepare(`SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH 'hello'`)
      .get() as { rowid: number } | undefined
    expect(bodyHit?.rowid).toBe(fileRow.id)

    // 校验 Step 8：队列 completed + claimed_at 清空
    const okQueue = db
      .prepare(`SELECT status, claimed_at FROM analysis_queue WHERE id = ?`)
      .get(seededOk.queueId) as { status: string; claimed_at: string | null }
    expect(okQueue.status).toBe('completed')
    expect(okQueue.claimed_at).toBeNull()

    // 校验 B5 COMMIT 尾钩子防抖唤醒
    dispatcher.flushTailHooks()
    await new Promise<void>(r => setImmediate(r))
    expect(wakeups.length).toBe(1)
    expect(wakeups[0]).toContain(fpOk)
    expect(cloudSyncCount).toBe(1)

    dispatcher.dispose()
  })

  it('B6/B8: 真实 worker_threads 崩溃自动回滚在途行 + canceled_by_user + 500/503/EBUSY 分类', async () => {
    const filePath = path.join(tmpDir, 'crash.txt')
    fs.writeFileSync(filePath, 'crash test', 'utf8')
    const stat = fs.statSync(filePath)
    const seeded = seedWorkspaceAndQueue(db, {
      filePath,
      fileName: 'crash.txt',
      size: stat.size,
      mtimeMs: stat.mtimeMs
    })

    // 写一个会在收到 ENQUEUE 时异常退出的真实 worker_threads 脚本
    const crashScript = path.join(tmpDir, 'crash-worker.cjs')
    fs.writeFileSync(
      crashScript,
      `const { workerData } = require('node:worker_threads');
       const port = workerData.port;
       port.postMessage({ type: 'READY' });
       port.on('message', (msg) => {
         if (msg.type === 'ENQUEUE') {
           process.exit(2);
         }
       });`,
      'utf8'
    )

    const dispatcher = new WriteSetBatchDispatcher({ getDb: () => db })
    const bridge = new WorkerOrchestratorBridge({
      getDb: () => db,
      writeDispatcher: dispatcher,
      workerScriptPath: crashScript
    })

    expect(bridge.start()).toBe(true)
    await vi.waitFor(() => expect(bridge.isReady()).toBe(true))

    bridge.enqueue([
      {
        queueId: seeded.queueId,
        workspaceId: seeded.workspaceId,
        workspaceFileId: seeded.workspaceFileId,
        physicalPath: filePath,
        fileName: 'crash.txt',
        extension: '.txt',
        priority: 1,
        guard: {
          workspaceFileId: seeded.workspaceFileId,
          workspaceId: seeded.workspaceId,
          size: stat.size,
          mtimeMs: stat.mtimeMs
        }
      }
    ])

    // 验证 Worker 崩溃后在途队列行自动回滚为 pending + claimed_at=NULL
    await vi.waitFor(() => {
      const row = db
        .prepare(`SELECT status, claimed_at, retry_count FROM analysis_queue WHERE id = ?`)
        .get(seeded.queueId) as { status: string; claimed_at: string | null; retry_count: number }
      expect(row.status).toBe('pending')
      expect(row.claimed_at).toBeNull()
      expect(row.retry_count).toBeGreaterThanOrEqual(1)
    })

    // 验证用户取消写入 failed + error='canceled_by_user'
    bridge.cancelItem(seeded.queueId, true)
    const canceledRow = db
      .prepare(`SELECT status, error FROM analysis_queue WHERE id = ?`)
      .get(seeded.queueId) as { status: string; error: string }
    expect(canceledRow.status).toBe('failed')
    expect(canceledRow.error).toBe('canceled_by_user')

    await bridge.dispose()
    dispatcher.dispose()

    // B8 结构化错误分类器验证
    expect(classifyWorkerErrorKind({ status: 500, message: 'ProcessStatus::Failed' })).toEqual({
      kind: 'ENGINE_FAILED',
      retryable: false
    })
    expect(classifyWorkerErrorKind({ status: 503, message: 'engine_swapping' })).toEqual({
      kind: 'ENGINE_503',
      retryable: true
    })
    expect(classifyWorkerErrorKind({ code: 'EBUSY', message: 'resource busy' })).toEqual({
      kind: 'FILE_LOCKED',
      retryable: true
    })
    expect(
      classifyWorkerErrorKind({ code: 'SQLITE_FULL', message: 'database or disk is full' })
    ).toEqual({
      kind: 'DISK_FULL',
      retryable: false
    })
    expect(
      classifyWorkerErrorKind({
        code: 'SQLITE_CORRUPT',
        message: 'database disk image is malformed'
      })
    ).toEqual({
      kind: 'SQLITE_CORRUPT',
      retryable: false
    })
  })

  it('ADR-0092 (B1/B8)：WriteSetBatchDispatcher 构造注入 maxBatchSize 按执行域分档（本地 4 vs 写进程 32）', async () => {
    const makeBatchInputs = (prefix: string, count: number): AnalysisWriteSet[] => {
      const items: AnalysisWriteSet[] = []
      for (let i = 0; i < count; i++) {
        const fileName = `${prefix}-${i}.txt`
        const filePath = path.join(tmpDir, fileName)
        fs.writeFileSync(filePath, `payload-${prefix}-${i}`, 'utf8')
        const stat = fs.statSync(filePath)
        const seeded = seedWorkspaceAndQueue(db, {
          filePath,
          fileName,
          size: stat.size,
          mtimeMs: stat.mtimeMs
        })
        items.push({
          queueId: seeded.queueId,
          workspaceId: seeded.workspaceId,
          workspaceFileId: seeded.workspaceFileId,
          physicalPath: filePath,
          guard: {
            workspaceFileId: seeded.workspaceFileId,
            workspaceId: seeded.workspaceId,
            size: stat.size,
            mtimeMs: stat.mtimeMs
          },
          fileFingerprint: `fp-${prefix}-${i}`,
          fileUpdate: {
            size: stat.size,
            extension: '.txt',
            description: `desc-${prefix}-${i}`
          },
          tagPaths: [],
          extractedEntities: []
        })
      }
      return items
    }

    // 1. 主进程本地执行域（maxBatchSize: 4）：10 条写集按 [4, 4, 2] 切分，且满 4 条立即触发冲刷
    const localBatchSizes: number[] = []
    const localDispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      maxBatchSize: 4,
      coalesceWindowMs: 5000,
      onBatchExecuted: batchSize => localBatchSizes.push(batchSize)
    })
    const immediateBatches: number[] = []
    const localImmediate = new WriteSetBatchDispatcher({
      getDb: () => db,
      maxBatchSize: 4,
      coalesceWindowMs: 5000,
      onBatchExecuted: batchSize => immediateBatches.push(batchSize)
    })
    const writerBatchSizes: number[] = []
    const writerDispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      maxBatchSize: 32,
      coalesceWindowMs: 5000,
      onBatchExecuted: batchSize => writerBatchSizes.push(batchSize)
    })

    try {
      // 先暂停确保 10 条全部入缓冲后再统一冲刷，精确验证 doFlush 的分批切分行为
      localDispatcher.pauseForUi(5000, 'test-local-batch')
      for (const item of makeBatchInputs('local', 10)) {
        localDispatcher.enqueue(item)
      }
      localDispatcher.resumeFromUi('test-local-batch')
      await vi.waitFor(() => {
        expect(localBatchSizes).toEqual([4, 4, 2])
      })

      // 再验证 enqueue 达到 maxBatchSize=4 时不等 5000ms 攒批窗口立即触发 flush
      for (const item of makeBatchInputs('local-imm', 4)) {
        localImmediate.enqueue(item)
      }
      await vi.waitFor(() => {
        expect(immediateBatches).toEqual([4])
      })

      // 2. 独立写进程执行域（maxBatchSize: 32）：入队 4 条不提前冲刷，35 条按 [32, 3] 切分
      const writerItems = makeBatchInputs('writer', 35)
      for (let i = 0; i < 4; i++) {
        writerDispatcher.enqueue(writerItems[i])
      }
      // 4 条未达 32 上限且窗口 5000ms 未到期，不应立即冲刷
      expect(writerDispatcher.getPendingCount()).toBe(4)
      expect(writerBatchSizes).toEqual([])

      writerDispatcher.pauseForUi(5000, 'test-writer-batch')
      for (let i = 4; i < writerItems.length; i++) {
        writerDispatcher.enqueue(writerItems[i])
      }
      writerDispatcher.resumeFromUi('test-writer-batch')
      await vi.waitFor(() => {
        expect(writerBatchSizes).toEqual([32, 3])
      })
      // 3. 边界防御：非法/越界 maxBatchSize 夹取至 [1, 32]（0/-3 → 1，3.9 → 3，NaN/999 → 32）
      const clampCases: Array<{
        input: number | undefined
        sampleCount: number
        expected: number[]
      }> = [
        { input: 0, sampleCount: 2, expected: [1, 1] },
        { input: -3, sampleCount: 2, expected: [1, 1] },
        { input: 3.9, sampleCount: 5, expected: [3, 2] },
        { input: Number.NaN, sampleCount: 34, expected: [32, 2] },
        { input: 999, sampleCount: 34, expected: [32, 2] }
      ]
      for (let idx = 0; idx < clampCases.length; idx++) {
        const c = clampCases[idx]
        const sizes: number[] = []
        const d = new WriteSetBatchDispatcher({
          getDb: () => db,
          maxBatchSize: c.input,
          coalesceWindowMs: 5000,
          onBatchExecuted: batchSize => sizes.push(batchSize)
        })
        try {
          d.pauseForUi(5000, `test-clamp-${idx}`)
          for (const item of makeBatchInputs(`clamp-${idx}`, c.sampleCount)) {
            d.enqueue(item)
          }
          d.resumeFromUi(`test-clamp-${idx}`)
          await vi.waitFor(() => {
            expect(sizes).toEqual(c.expected)
          })
        } finally {
          d.dispose()
        }
      }
    } finally {
      localImmediate.dispose()
      localDispatcher.dispose()
      writerDispatcher.dispose()
    }
  })

  it('ADR-0092 (B7)：commitVideoSegment 严守单事务原子性，中途崩溃回滚后重入幂等落库且事务外解析受控码', () => {
    const fp = 'fp-video-b7-idempotent'
    const segmentId = 'seg-b7-001'
    const nowMs = Date.now()
    db.prepare(
      `INSERT INTO files (file_fingerprint, size, extension, smart_name) VALUES (?, 102400, '.mp4', 'demo.mp4')`
    ).run(fp)
    db.prepare(
      `INSERT INTO file_video_segments
         (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, 0, 0, 60, 'processing', 'hash-v1', ?, ?)`
    ).run(segmentId, fp, nowMs, nowMs)

    // 预置一条旧切片模拟重跑覆盖区间，验证失败回滚不破坏旧状态、成功重入完整区间替换
    db.prepare(
      `INSERT INTO file_video_chunks
         (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec, meta, sampling_interval_seconds)
       VALUES (?, 1, 10, 20, 15, '{"stale":true}', 1.0)`
    ).run(fp)

    // 注入触发器模拟写入第 3 个切片（chunk_index=2）时进程/磁盘故障
    db.exec(`
      CREATE TRIGGER trg_test_fail_chunk_2
      BEFORE INSERT ON file_video_chunks
      WHEN NEW.chunk_index = 2
      BEGIN
        SELECT RAISE(ABORT, 'simulated_mid_segment_crash');
      END;
    `)

    const persistedCodes: string[][] = []
    const dispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      onControlledCodesPersisted: codes => persistedCodes.push(codes)
    })

    const segPayload = {
      queueId: 9001,
      fileFingerprint: fp,
      segmentId,
      chunks: [
        {
          chunkIndex: 0,
          startSec: 0,
          endSec: 15,
          repPtsSec: 7.5,
          meta: JSON.stringify({ visual_tags: [{ code: 'omw.00001740.n' }] }),
          samplingIntervalSeconds: 1.0
        },
        {
          chunkIndex: 1,
          startSec: 15,
          endSec: 30,
          repPtsSec: 22.5,
          meta: '{invalid-json',
          samplingIntervalSeconds: 1.0
        },
        {
          chunkIndex: 2,
          startSec: 30,
          endSec: 45,
          repPtsSec: 37.5,
          meta: JSON.stringify({ visual_tags: [{ code: 'hownet.000000012345.n' }] }),
          samplingIntervalSeconds: 1.0
        },
        {
          chunkIndex: 3,
          startSec: 45,
          endSec: 60,
          repPtsSec: 52.5,
          meta: '{}',
          samplingIntervalSeconds: 1.0
        }
      ]
    }

    // 第 1 次提交：中途崩溃 → 单事务整段回滚，旧切片仍在、段状态仍为 processing、尾回调未触发
    const failedAck = dispatcher.commitVideoSegment(segPayload)
    expect(failedAck.result).toBe('error')
    expect(failedAck.reason).toContain('simulated_mid_segment_crash')
    expect(db.inTransaction).toBe(false)

    const chunksAfterCrash = db
      .prepare(
        `SELECT chunk_index, meta FROM file_video_chunks WHERE file_fingerprint = ? ORDER BY chunk_index`
      )
      .all(fp) as { chunk_index: number; meta: string }[]
    expect(chunksAfterCrash).toEqual([{ chunk_index: 1, meta: '{"stale":true}' }])

    const segAfterCrash = db
      .prepare(`SELECT status FROM file_video_segments WHERE id = ?`)
      .get(segmentId) as { status: string }
    expect(segAfterCrash.status).toBe('processing')
    expect(persistedCodes).toEqual([])

    // 解除故障后重入同一段：单事务幂等替换区间 [0,3] 并标记 completed
    db.exec(`DROP TRIGGER trg_test_fail_chunk_2;`)
    const okAck = dispatcher.commitVideoSegment(segPayload)
    expect(okAck.result).toBe('ok')

    const chunksAfterRetry = db
      .prepare(
        `SELECT chunk_index, start_sec, end_sec FROM file_video_chunks WHERE file_fingerprint = ? ORDER BY chunk_index`
      )
      .all(fp) as { chunk_index: number; start_sec: number; end_sec: number }[]
    expect(chunksAfterRetry).toEqual([
      { chunk_index: 0, start_sec: 0, end_sec: 15 },
      { chunk_index: 1, start_sec: 15, end_sec: 30 },
      { chunk_index: 2, start_sec: 30, end_sec: 45 },
      { chunk_index: 3, start_sec: 45, end_sec: 60 }
    ])

    const segAfterRetry = db
      .prepare(`SELECT status FROM file_video_segments WHERE id = ?`)
      .get(segmentId) as { status: string }
    expect(segAfterRetry.status).toBe('completed')
    expect(persistedCodes).toHaveLength(1)
    expect(new Set(persistedCodes[0])).toEqual(new Set(['omw.00001740.n', 'hownet.000000012345.n']))

    // 再次重入（幂等性复验）：不产生重复行
    const secondRetryAck = dispatcher.commitVideoSegment(segPayload)
    expect(secondRetryAck.result).toBe('ok')
    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM file_video_chunks WHERE file_fingerprint = ?`)
      .get(fp) as { cnt: number }
    expect(countRow.cnt).toBe(4)

    // 空切片数组路径：不触发 DELETE ... BETWEEN Infinity AND -Infinity，仍正常标记段 completed
    const emptySegId = 'seg-b7-empty'
    db.prepare(
      `INSERT INTO file_video_segments
         (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, 1, 60, 120, 'processing', 'hash-v1', ?, ?)`
    ).run(emptySegId, fp, nowMs, nowMs)
    const emptyAck = dispatcher.commitVideoSegment({
      queueId: 9002,
      fileFingerprint: fp,
      segmentId: emptySegId,
      chunks: []
    })
    expect(emptyAck.result).toBe('ok')
    const emptySegRow = db
      .prepare(`SELECT status FROM file_video_segments WHERE id = ?`)
      .get(emptySegId) as { status: string }
    expect(emptySegRow.status).toBe('completed')

    // 坏 meta JSON 聚合告警路径：2 条损坏 meta 仅输出 1 条汇总 logger.warn，不阻断落库
    const badMetaSegId = 'seg-b7-bad-meta'
    db.prepare(
      `INSERT INTO file_video_segments
         (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, 2, 120, 180, 'processing', 'hash-v1', ?, ?)`
    ).run(badMetaSegId, fp, nowMs, nowMs)
    const warnSpy = vi.spyOn(logger, 'warn')
    try {
      const badMetaAck = dispatcher.commitVideoSegment({
        queueId: 9003,
        fileFingerprint: fp,
        segmentId: badMetaSegId,
        chunks: [
          { chunkIndex: 10, startSec: 120, endSec: 150, summary: '坏 meta 1', meta: '{bad-json-1' },
          { chunkIndex: 11, startSec: 150, endSec: 180, summary: '坏 meta 2', meta: '{bad-json-2' }
        ]
      })
      expect(badMetaAck.result).toBe('ok')
      const badMetaWarns = warnSpy.mock.calls.filter(
        call => typeof call[1] === 'string' && call[1].includes('视频切片 meta JSON 解析失败')
      )
      expect(badMetaWarns).toHaveLength(1)
      expect(badMetaWarns[0][1]).toContain('2 条')
      expect(badMetaWarns[0][1]).toContain('firstChunkIndex=10')
    } finally {
      warnSpy.mockRestore()
    }

    dispatcher.dispose()
  })

  it('OBS-4 Phase 1：addFilesFromPathsBatch 按小批次切片并在批间通过 setImmediate / YIELD_FOR_UI 让出事件循环', async () => {
    const wsPath = path.join(tmpDir, 'bulk-ws')
    fs.mkdirSync(wsPath, { recursive: true })
    db.prepare(`INSERT INTO workspaces (name, path, is_active) VALUES ('bulk-ws', ?, 1)`).run(
      wsPath
    )
    const wsRow = db.prepare(`SELECT workspace_id FROM workspaces WHERE path = ?`).get(wsPath) as {
      workspace_id: number
    }

    const totalFiles = 250
    const nowDate = new Date()
    const fakeStats = {
      size: 128,
      mtimeMs: nowDate.getTime(),
      mtime: nowDate,
      birthtime: nowDate,
      atime: nowDate
    } as unknown as fs.Stats

    const fileInfos = Array.from({ length: totalFiles }, (_, i) => ({
      filePath: path.join(wsPath, `doc-${i}.txt`),
      stats: fakeStats
    }))

    const yieldCalls: string[] = []
    const resumeCalls: string[] = []
    const lockWaitSamples: number[] = []
    const checkpointReasons: string[] = []
    const setImmediateSpy = vi.spyOn(globalThis, 'setImmediate')
    try {
      setWriterLeaseHandshake({
        isWriterProcessActive: () => true,
        sendYieldAndWaitAck: async leaseId => {
          yieldCalls.push(leaseId)
          return true
        },
        resumeLease: leaseId => {
          resumeCalls.push(leaseId)
        },
        observeWriteLockWaitMs: ms => {
          lockWaitSamples.push(ms)
        }
      })
      const mockHost = {
        db,
        scheduleIdleCheckpoint: (reason: string) => checkpointReasons.push(reason)
      } as unknown as Parameters<typeof addFilesFromPathsBatch>[0]

      // 250 条按默认上限 200 分为 2 批（200 + 50），批间触发 1 次 setImmediate 让出与 2 次 YIELD_FOR_UI 租约握手
      await addFilesFromPathsBatch(mockHost, fileInfos, wsRow.workspace_id)

      expect(setImmediateSpy).toHaveBeenCalled()
      expect(yieldCalls).toHaveLength(2)
      expect(new Set(yieldCalls).size).toBe(2)
      expect(resumeCalls).toEqual(yieldCalls)
      expect(lockWaitSamples).toHaveLength(2)
      expect(lockWaitSamples.every(ms => Number.isFinite(ms) && ms >= 0)).toBe(true)
      expect(checkpointReasons).toEqual(['addFilesFromPathsBatch'])

      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM workspace_files WHERE workspace_id = ?`)
        .get(wsRow.workspace_id) as { cnt: number }
      expect(row.cnt).toBe(totalFiles)

      // 空数组早退：不触发 checkpoint 也不发起无意义握手
      const prevYields = yieldCalls.length
      const prevCheckpoints = checkpointReasons.length
      await addFilesFromPathsBatch(mockHost, [], wsRow.workspace_id)
      expect(yieldCalls).toHaveLength(prevYields)
      expect(checkpointReasons).toHaveLength(prevCheckpoints)

      // 异常路径 1：observeWriteLockWaitMs 内部抛错时绝不阻断入库且仍成对释放租约
      const obsThrowYields: string[] = []
      const obsThrowResumes: string[] = []
      setWriterLeaseHandshake({
        isWriterProcessActive: () => true,
        sendYieldAndWaitAck: async leaseId => {
          obsThrowYields.push(leaseId)
          return true
        },
        resumeLease: leaseId => {
          obsThrowResumes.push(leaseId)
        },
        observeWriteLockWaitMs: () => {
          throw new Error('simulated_observer_failure')
        }
      })
      await addFilesFromPathsBatch(
        mockHost,
        [{ filePath: path.join(wsPath, 'obs-throw.txt'), stats: fakeStats }],
        wsRow.workspace_id
      )
      expect(obsThrowYields).toHaveLength(1)
      expect(obsThrowResumes).toEqual(obsThrowYields)

      // 异常路径 2：握手超时返回 false 且事务抛错时，finally 仍必须上报写锁等待并释放租约（无租约泄漏/无监控盲区）
      const errYieldCalls: string[] = []
      const errResumeCalls: string[] = []
      const errLockWaits: number[] = []
      setWriterLeaseHandshake({
        isWriterProcessActive: () => true,
        sendYieldAndWaitAck: async leaseId => {
          errYieldCalls.push(leaseId)
          return false
        },
        resumeLease: leaseId => {
          errResumeCalls.push(leaseId)
        },
        observeWriteLockWaitMs: ms => {
          errLockWaits.push(ms)
        }
      })
      db.exec(`
        CREATE TRIGGER trg_test_fail_wf_insert
        BEFORE INSERT ON workspace_files
        WHEN NEW.name = 'boom.txt'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_batch_ingest_failure');
        END;
      `)
      try {
        await expect(
          addFilesFromPathsBatch(
            mockHost,
            [{ filePath: path.join(wsPath, 'boom.txt'), stats: fakeStats }],
            wsRow.workspace_id
          )
        ).rejects.toThrow('simulated_batch_ingest_failure')
        expect(errYieldCalls).toHaveLength(1)
        expect(errResumeCalls).toEqual(errYieldCalls)
        expect(errLockWaits).toHaveLength(1)
        expect(Number.isFinite(errLockWaits[0]) && errLockWaits[0] >= 0).toBe(true)
      } finally {
        db.exec(`DROP TRIGGER IF EXISTS trg_test_fail_wf_insert;`)
      }

      // 异常路径 3：BEGIN IMMEDIATE 本身因 SQLITE_BUSY 失败（lockAcquired === false 分支），
      // 仍须上报写锁等待耗时并成对释放租约
      const busyDbPath = path.join(tmpDir, 'busy-lock.db')
      const busyDb = new Database(busyDbPath)
      const blockerDb = new Database(busyDbPath)
      try {
        busyDb.pragma('journal_mode = WAL')
        busyDb.pragma('foreign_keys = ON')
        busyDb.pragma('busy_timeout = 0')
        busyDb.exec(GENESIS_V1_SCHEMA)
        busyDb
          .prepare(`INSERT INTO workspaces (name, path, is_active) VALUES ('busy-ws', ?, 1)`)
          .run(wsPath)
        const busyWsRow = busyDb
          .prepare(`SELECT workspace_id FROM workspaces WHERE path = ?`)
          .get(wsPath) as { workspace_id: number }

        const busyYields: string[] = []
        const busyResumes: string[] = []
        const busyLockWaits: number[] = []
        setWriterLeaseHandshake({
          isWriterProcessActive: () => true,
          sendYieldAndWaitAck: async leaseId => {
            busyYields.push(leaseId)
            return true
          },
          resumeLease: leaseId => {
            busyResumes.push(leaseId)
          },
          observeWriteLockWaitMs: ms => {
            busyLockWaits.push(ms)
          }
        })
        const busyHost = {
          db: busyDb,
          scheduleIdleCheckpoint: () => {}
        } as unknown as Parameters<typeof addFilesFromPathsBatch>[0]

        blockerDb.exec('BEGIN IMMEDIATE')
        try {
          await expect(
            addFilesFromPathsBatch(
              busyHost,
              [{ filePath: path.join(wsPath, 'locked.txt'), stats: fakeStats }],
              busyWsRow.workspace_id
            )
          ).rejects.toThrow(/database is locked|SQLITE_BUSY/i)
        } finally {
          if (blockerDb.inTransaction) blockerDb.exec('ROLLBACK')
        }
        expect(busyYields).toHaveLength(1)
        expect(busyResumes).toEqual(busyYields)
        expect(busyLockWaits).toHaveLength(1)
        expect(Number.isFinite(busyLockWaits[0]) && busyLockWaits[0] >= 0).toBe(true)
      } finally {
        blockerDb.close()
        busyDb.close()
      }
    } finally {
      setImmediateSpy.mockRestore()
      resetWriterLeaseHandshakeForTest()
    }
  })
})
