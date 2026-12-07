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

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { ensureTagPath } from '@firefly/shared'
import {
  compressText,
  decompressText,
  setCompressionDisabled
} from '../../../utils/text-compressor'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import {
  compressFieldSync,
  Stage2OrchestratorRuntime
} from '../worker-orchestrator/orchestrator-thread'
import {
  WriteSetBatchDispatcher,
  FILE_GUARD_MTIME_TOLERANCE_MS,
  type WriteAckItem
} from '../worker-orchestrator/write-set-batch-dispatcher'
import { buildWriteSetFromPerceptionRaw } from '../worker-orchestrator/stage2-thin-worker-glue'
import type {
  AnalysisWriteSet,
  WorkerOutMessage,
  WorkerQueueItem
} from '../worker-orchestrator/protocol'
import { StageNotifier } from '../stage-notifier'
import { OrphanWatchdog } from '../orphan-watchdog'

function seedFileAndQueue(
  db: Database.Database,
  opts: {
    workspaceId?: number
    filePath: string
    name: string
    size: number
    mtimeMs: number
    fingerprint?: string | null
  }
): { workspaceId: number; workspaceFileId: number; queueId: number } {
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

  if (opts.fingerprint) {
    db.prepare(
      `INSERT OR IGNORE INTO files (file_fingerprint, size, extension) VALUES (?, ?, ?)`
    ).run(opts.fingerprint, opts.size, path.extname(opts.filePath) || '.bin')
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
      dirRow.id,
      opts.filePath,
      opts.name,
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

  return { workspaceId, workspaceFileId, queueId: Number(qRes.lastInsertRowid) }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

describe('Wave 3b Thin Worker & AnalysisWriteSet Cutover (Ticket 04)', () => {
  let tmpDir: string
  let db: Database.Database

  beforeEach(() => {
    setCompressionDisabled(false)
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-wave3b-'))
    db = new Database(path.join(tmpDir, 'test.db'))
    db.pragma('journal_mode = WAL')
    db.exec(GENESIS_V1_SCHEMA)
  })

  afterEach(() => {
    setCompressionDisabled(null)
    try {
      db.close()
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('AC1: compressFieldSync 与 text-compressor.ts::decompressText 字节级双向互通', () => {
    // 1. 空串与纯空白均归 null
    expect(compressFieldSync('')).toBeNull()
    expect(compressFieldSync('   \n\t\r  ')).toBeNull()
    expect(compressFieldSync(null)).toBeNull()
    expect(compressFieldSync(undefined)).toBeNull()

    // 2. <= 64B 短文本旁路（0x00 RAW 头）
    const shortText = '短文本 hello world 64B bypass'
    const shortBlob = compressFieldSync(shortText)!
    expect(shortBlob[0]).toBe(0x00)
    expect(decompressText(Buffer.from(shortBlob))).toBe(shortText)
    expect(Buffer.from(shortBlob).equals(compressText(shortText)!)).toBe(true)

    // 3. 不可压缩高熵随机串（压缩膨胀回退 0x00 RAW 头）
    const randomStr = crypto.randomBytes(96).toString('base64')
    const randomBlob = compressFieldSync(randomStr)!
    expect(randomBlob[0]).toBe(0x00)
    expect(decompressText(Buffer.from(randomBlob))).toBe(randomStr)

    // 4. 100KB 可压缩正文（0x01 ZLIB 头，压缩率高且双向无损）
    const largeText = '萤火 AI 文件夹 Stage 2 薄 Worker 同步压缩验证正文。'.repeat(2400)
    expect(Buffer.byteLength(largeText, 'utf8')).toBeGreaterThan(100 * 1024)
    const largeBlob = compressFieldSync(largeText)!
    expect(largeBlob[0]).toBe(0x01)
    expect(largeBlob.byteLength).toBeLessThan(Buffer.byteLength(largeText, 'utf8') * 0.2)
    expect(decompressText(Buffer.from(largeBlob))).toBe(largeText)
    expect(Buffer.from(largeBlob).equals(compressText(largeText)!)).toBe(true)
  })

  it('AC2: WriteSetBatchDispatcher 扩展契约（markAnalyzed / FAT32 2s / clearTagGroups 护 user / pending end_time / videoSeg0 / WriteAck.fileFingerprint）', async () => {
    const file1 = path.join(tmpDir, 'full-mode.mp4')
    const file2 = path.join(tmpDir, 'out-of-tolerance.txt')
    fs.writeFileSync(file1, 'video-payload-data', 'utf8')
    fs.writeFileSync(file2, 'stale-payload', 'utf8')
    const stat1 = fs.statSync(file1)
    const stat2 = fs.statSync(file2)

    // 数据库中写入 ±1800ms 偏移（FAT32 2s 容差内应放行）
    const seeded1 = seedFileAndQueue(db, {
      filePath: file1,
      name: 'full-mode.mp4',
      size: stat1.size,
      mtimeMs: stat1.mtimeMs + 1800,
      fingerprint: 'fp-full-video-01'
    })
    // 数据库中写入 +2500ms 偏移（超过 2000ms 容差应拒绝）
    const seeded2 = seedFileAndQueue(db, {
      filePath: file2,
      name: 'out-of-tolerance.txt',
      size: stat2.size,
      mtimeMs: stat2.mtimeMs + FILE_GUARD_MTIME_TOLERANCE_MS + 500,
      fingerprint: 'fp-stale-02'
    })

    // 预置 1 条 user 手动标签（哪怕异常落入 fact 组，也绝不能被 clearTagGroups 误删）和 1 条旧 rule 标签
    db.prepare(
      `UPDATE files SET smart_name = '用户手改名', smart_name_source = 'user' WHERE file_fingerprint = 'fp-full-video-01'`
    ).run()
    const existingPathId = ensureTagPath(db, '/builtin.file_type/builtin.video')
    const now = Date.now()
    db.prepare(
      `INSERT INTO file_tag_relations
         (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at, meta)
       VALUES
         ('fp-full-video-01', 'user.keep_me', 'builtin.file_type', ?, 'fact', 1.0, 'user', 0, ?, ?, '{}'),
         ('fp-full-video-01', 'rule.old_fact', 'builtin.file_type', ?, 'fact', 0.9, 'rule', 0, ?, ?, '{}')`
    ).run(existingPathId, now, now, existingPathId, now, now)

    const acks: WriteAckItem[] = []
    const dispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      onWriteAck: ack => acks.push(ack)
    })

    const ws1: AnalysisWriteSet = {
      queueId: seeded1.queueId,
      guard: {
        workspaceFileId: seeded1.workspaceFileId,
        workspaceId: 1,
        size: stat1.size,
        mtimeMs: stat1.mtimeMs
      },
      fileFingerprint: 'fp-full-video-01',
      workspaceFileId: seeded1.workspaceFileId,
      physicalPath: file1,
      fileName: 'full-mode.mp4',
      markAnalyzed: false,
      thumbnailPath: '.VirtualDirectory/.thumbnail/fp-full-video-01.webp',
      machineSmartName: { smartName: '机器不应覆盖用户手改名', source: 'machine' },
      videoSeg0Upsert: {
        startPtsSec: 0,
        endPtsSec: 60,
        frameCount: 12,
        visualEmbeddedCount: 12,
        asrTranscriptChars: 240,
        paramsHash: 'hash-v1',
        status: 'completed'
      },
      filesUpdate: {
        extension: '.mp4',
        description: '视频描述',
        size: stat1.size
      },
      tagRelations: [
        {
          tagCode: 'builtin.video',
          viaParentCode: 'builtin.file_type',
          codePath: '/builtin.file_type/builtin.video',
          tagGroup: 'fact',
          confidence: 0.95,
          source: 'rule'
        }
      ],
      tagClearPolicy: { clearTagGroups: ['fact', 'fused', 'visual'] },
      queueUpdate: {
        status: 'pending',
        analysisStage: 2,
        progress: 50
      }
    }

    const ws2: AnalysisWriteSet = {
      queueId: seeded2.queueId,
      guard: {
        workspaceFileId: seeded2.workspaceFileId,
        workspaceId: 1,
        size: stat2.size,
        mtimeMs: stat2.mtimeMs
      },
      fileFingerprint: 'fp-stale-02',
      workspaceFileId: seeded2.workspaceFileId,
      physicalPath: file2,
      fileName: 'out-of-tolerance.txt',
      filesUpdate: { extension: '.txt', size: stat2.size },
      queueUpdate: { status: 'completed', progress: 100 }
    }

    const batchAcks = await dispatcher.executeBatch([ws1, ws2])
    const ack1 = batchAcks.find(a => a.queueId === seeded1.queueId)!
    const ack2 = batchAcks.find(a => a.queueId === seeded2.queueId)!

    expect(ack1.result).toBe('ok')
    expect(ack1.fileFingerprint).toBe('fp-full-video-01')
    expect(ack2.result).toBe('stale')
    expect(ack2.reason).toBe('workspace_row_changed')
    expect(ack2.fileFingerprint).toBe('fp-stale-02')

    // markAnalyzed: false 保持 is_analyzed = 0，同时写入 thumbnail_path
    const wf1 = db
      .prepare(`SELECT is_analyzed, thumbnail_path FROM workspace_files WHERE id = ?`)
      .get(seeded1.workspaceFileId) as { is_analyzed: number; thumbnail_path: string | null }
    expect(wf1.is_analyzed).toBe(0)
    expect(wf1.thumbnail_path).toBe('.VirtualDirectory/.thumbnail/fp-full-video-01.webp')

    // machineSmartName 绝不覆盖 source='user' 的手工命名
    const fRow = db
      .prepare(`SELECT smart_name, smart_name_source FROM files WHERE file_fingerprint = ?`)
      .get('fp-full-video-01') as { smart_name: string; smart_name_source: string }
    expect(fRow.smart_name).toBe('用户手改名')
    expect(fRow.smart_name_source).toBe('user')

    // clearTagGroups 清除旧 rule.old_fact，保留 user.keep_me，写入新 builtin.video
    const tags = db
      .prepare(`SELECT tag_code, source FROM file_tag_relations WHERE file_fingerprint = ?`)
      .all('fp-full-video-01') as Array<{ tag_code: string; source: string }>
    expect(tags.map(t => t.tag_code).sort()).toEqual(['builtin.video', 'user.keep_me'])

    // videoSeg0Upsert 落库成功
    const seg0 = db
      .prepare(
        `SELECT status, frame_count, visual_embedded_count, asr_transcript_chars, params_hash
         FROM file_video_segments WHERE file_fingerprint = ? AND segment_index = 0`
      )
      .get('fp-full-video-01') as {
      status: string
      frame_count: number
      visual_embedded_count: number
      asr_transcript_chars: number
      params_hash: string
    }
    expect(seg0).toEqual({
      status: 'completed',
      frame_count: 12,
      visual_embedded_count: 12,
      asr_transcript_chars: 240,
      params_hash: 'hash-v1'
    })

    // queueUpdate.status='pending' 保持 end_time IS NULL
    const q1 = db
      .prepare(`SELECT status, end_time, progress FROM analysis_queue WHERE id = ?`)
      .get(seeded1.queueId) as { status: string; end_time: string | null; progress: number }
    expect(q1.status).toBe('pending')
    expect(q1.end_time).toBeNull()
    expect(q1.progress).toBe(50)

    dispatcher.dispose()
  })

  it('AC3: 静态依赖门禁 — orchestrator-thread.ts 及其直接依赖零 @firefly/shared / electron / better-sqlite3', () => {
    const workerDir = path.resolve(__dirname, '../worker-orchestrator')
    const visited = new Set<string>()
    const forbidden = ['@firefly/shared', 'electron', 'better-sqlite3']

    const checkFile = (absPath: string) => {
      if (visited.has(absPath)) return
      visited.add(absPath)
      const src = fs.readFileSync(absPath, 'utf8')
      const importMatches = [
        ...src.matchAll(/from\s+['"]([^'"]+)['"]|require\(['"]([^'"]+)['"]\)/g)
      ]
      for (const m of importMatches) {
        const spec = m[1] || m[2]
        for (const banned of forbidden) {
          expect(
            spec === banned || spec.startsWith(`${banned}/`),
            `${path.basename(absPath)} 违规依赖禁用模块: ${spec}`
          ).toBe(false)
        }
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const target = path.resolve(path.dirname(absPath), `${spec}.ts`)
          if (fs.existsSync(target)) {
            checkFile(target)
          }
        }
      }
    }

    checkFile(path.join(workerDir, 'orchestrator-thread.ts'))
    expect(visited.size).toBeGreaterThanOrEqual(3)
  })

  it('AC4: 64 文件混合夹具（文本/图片/PDF/视频）三段式端到端切流 + 事件循环/批写性能与 OrphanWatchdog 写锁租约', async () => {
    const exts = ['.txt', '.jpg', '.pdf', '.mp4'] as const
    const items: WorkerQueueItem[] = []

    for (let i = 0; i < 64; i++) {
      const ext = exts[i % 4]
      const fileName = `fixture-${String(i).padStart(2, '0')}${ext}`
      const filePath = path.join(tmpDir, fileName)
      const body =
        ext === '.txt' ? `混合夹具文本文档 #${i} 内容：`.repeat(40) : `binary-fixture-${ext}-${i}`
      fs.writeFileSync(filePath, body, 'utf8')
      const stat = fs.statSync(filePath)
      const seeded = seedFileAndQueue(db, {
        filePath,
        name: fileName,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      })
      items.push({
        queueId: seeded.queueId,
        workspaceId: 1,
        workspaceFileId: seeded.workspaceFileId,
        physicalPath: filePath,
        fileName,
        extension: ext,
        priority: 1,
        guard: {
          workspaceFileId: seeded.workspaceFileId,
          workspaceId: 1,
          size: stat.size,
          mtimeMs: stat.mtimeMs
        },
        thinMode: true,
        analysisMode: 'full',
        thumbnailPath: `.VirtualDirectory/.thumbnail/${fileName}.webp`
      })
    }

    const stageNotifier = new StageNotifier()
    const batchDurationsMs: number[] = []
    const ackedIds = new Set<number>()
    const ackFingerprints = new Map<number, string>()

    const dispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      coalesceWindowMs: 10,
      onBatchExecuted: (_size, durationMs) => {
        batchDurationsMs.push(durationMs)
      },
      onWriteAck: ack => {
        expect(ack.result).toBe('ok')
        expect(ack.fileFingerprint).toMatch(/^[0-9a-f]{64}$/)
        expect(ackedIds.has(ack.queueId)).toBe(false)
        ackedIds.add(ack.queueId)
        ackFingerprints.set(ack.queueId, ack.fileFingerprint!)
        stageNotifier.notify(ack.queueId, {
          outcome: 'proceed',
          fingerprint: ack.fileFingerprint!,
          cpuSkipped: false
        })
      }
    })

    const mockFetch: typeof fetch = (async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body ?? '{}'))
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: `perceived content for ${reqBody.file_name}`,
          description: `desc-${reqBody.file_name}`,
          tag_candidates: [
            {
              name: '文档',
              tagCode: 'builtin.document',
              viaParentCode: 'builtin.file_type',
              codePath: '/builtin.file_type/builtin.document',
              tagGroup: 'fact',
              confidence: 0.9,
              source: 'rule'
            }
          ]
        })
      } as Response
    }) as typeof fetch

    const eld = monitorEventLoopDelay({ resolution: 10 })
    eld.enable()

    const runtime = new Stage2OrchestratorRuntime({
      initialConfig: { omniBaseUrl: 'http://127.0.0.1:18765', maxConcurrent: 2 },
      fetchFn: mockFetch,
      postMessage: (msg: WorkerOutMessage) => {
        if (msg.type === 'PERCEPTION_RAW') {
          void buildWriteSetFromPerceptionRaw(msg.payload).then(ws => {
            dispatcher.enqueue(ws)
          })
        }
      }
    })

    runtime.handleMessage({ type: 'ENQUEUE', items })

    await vi.waitFor(
      () => {
        expect(ackedIds.size).toBe(64)
      },
      { timeout: 15_000 }
    )
    eld.disable()

    // 验证 full 模式 Stage 2→3 交接：64 项全部唤醒 StageNotifier、无重复、is_analyzed 保持 0、status='pending'
    for (const item of items) {
      const outcome = await stageNotifier.waitForStage2(item.queueId, () => false, undefined, 1000)
      expect(outcome.outcome).toBe('proceed')
      if (outcome.outcome === 'proceed') {
        expect(outcome.fingerprint).toBe(ackFingerprints.get(item.queueId))
      }
    }

    const pendingCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM analysis_queue WHERE status = 'pending' AND end_time IS NULL`
        )
        .get() as { cnt: number }
    ).cnt
    expect(pendingCount).toBe(64)

    const analyzedCount = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM workspace_files WHERE is_analyzed = 1`).get() as {
        cnt: number
      }
    ).cnt
    expect(analyzedCount).toBe(0)

    // 量化性能检查：单批写耗时 p99 与事件循环延迟均受控
    const batchP99Ms = percentile(batchDurationsMs, 99)
    const eldP99Ms = eld.percentile(99) / 1e6
    expect(batchDurationsMs.length).toBeGreaterThanOrEqual(2)
    expect(batchP99Ms).toBeLessThanOrEqual(200)
    expect(eldP99Ms).toBeLessThanOrEqual(100)

    // 验证 OrphanWatchdog 写锁让路租约保护顺序
    const leaseEvents: string[] = []
    const watchdog = new OrphanWatchdog(
      () => false,
      () => {},
      {
        isWriterActive: () => true,
        acquireLease: async leaseId => {
          leaseEvents.push(`acquire:${leaseId}`)
          return true
        },
        releaseLease: leaseId => {
          leaseEvents.push(`release:${leaseId}`)
        }
      }
    )
    await watchdog.reclaimOrphanedQueueRowsWithLease()
    expect(leaseEvents).toEqual(['acquire:orphan-watchdog:1', 'release:orphan-watchdog:1'])

    runtime.shutdown()
    dispatcher.dispose()
  })
})
