import { describe, expect, it, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/mock-user-data'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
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

const mockAddItems = vi.fn().mockResolvedValue(undefined)
const mockStartVideoBackfill = vi.fn()
const mockRendererThumbEnqueue = vi.fn((tasks: any[]) => tasks.length)

vi.mock('../../filesystem/renderer-thumbnail-backfill-service', () => ({
  rendererThumbnailBackfillService: {
    enqueue: (...args: any[]) => mockRendererThumbEnqueue(...args),
    notifyThumbnailSaved: vi.fn()
  }
}))

vi.mock('../../analysis-queue-service', () => ({
  analysisQueueService: {
    addItems: (...args: any[]) => mockAddItems(...args),
    startVideoBackfill: (...args: any[]) => mockStartVideoBackfill(...args),
    notifyWorkspaceConfigChangedForBackfill: vi.fn()
  }
}))

// 精确扫描依赖工作区有效配置与会员权益缓存，单测中以固定基线替代，聚焦待补筛选口径
vi.mock('../workspace-analysis-context', () => ({
  resolveWorkspaceEffectiveConfig: vi.fn(async () => ({
    capabilities: { videoMaxAnalyzeSec: 300, videoVisualAnalysisEnabled: true },
    effectiveParams: { videoAnalyzeDurationSec: 300 },
    fields: { videoAnalyzeDurationSec: { desiredValue: 300 } }
  }))
}))

vi.mock('../../user-tier/user-tier-service', () => ({
  userTierService: { getCachedData: () => ({ computed_limits: null }) }
}))

import {
  scanRecoverableFilesLight,
  countRecoverableByCategory,
  listRecoverableFilesPrecise,
  enqueueRecovery,
  clearRecoverableFiles
} from '../workspace-recovery-queue-service'
import { FileCategory, getFileCategory, logger } from '@firefly/shared'
import { buildAppliedCapabilities } from '../../analysis-queue-service/file-processor/stage-shared'
import { databaseService } from '../../database/database-service'
import { GENESIS_FILE_VIDEO_SEGMENTS_DDL } from '../../database/database'

describe('WorkspaceRecoveryQueueService Bug Diagnosis', () => {
  let db: any

  beforeEach(() => {
    vi.clearAllMocks()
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
        is_analyzed BOOLEAN NOT NULL DEFAULT 1,
        FOREIGN KEY (file_fingerprint) REFERENCES files(file_fingerprint) ON DELETE CASCADE
      );

      CREATE TABLE file_contents (
        file_fingerprint TEXT PRIMARY KEY,
        content BLOB,
        ocr BLOB,
        lrc BLOB,
        asr BLOB,
        analysis_stats TEXT,
        FOREIGN KEY (file_fingerprint) REFERENCES files(file_fingerprint) ON DELETE CASCADE
      );

      ${GENESIS_FILE_VIDEO_SEGMENTS_DDL}
    `)
    ;(databaseService as any)._db = db
  })

  it('Bug-01: scanRecoverableFilesLight 应该能识别视频文件的 ASR 缺失缺口，而不是直接忽略', () => {
    // 插入一个视频文件，无 ASR / content
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_video_no_asr', 'movie.mp4', 50000000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(501, 'fp_video_no_asr', 1, 10, 'G:/person/H/AV/movie.mp4', 'movie.mp4', 50000000)

    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_video_no_asr')

    const items = scanRecoverableFilesLight(db, 1)

    // 核心断言：scanRecoverableFilesLight 必须能够检测出缺少 ASR，从而与 checkBasicDataCompleteness 保持一致
    expect(items).toHaveLength(1)
    expect(items[0].workspaceFileId).toBe(501)
    expect(items[0].missingReasons).toContain('missing_audio_transcript')
  })

  it('Bug-02: enqueueRecovery 指定单个视频文件 ID 补全时，不应返回 queued: 0', async () => {
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_video_no_asr', 'movie.mp4', 50000000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(501, 'fp_video_no_asr', 1, 10, 'G:/person/H/AV/movie.mp4', 'movie.mp4', 50000000)
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_video_no_asr')

    const res = await enqueueRecovery(1, [501])

    // 用户现象：toast 提示「已将 0 个文件加入分析队列补全内容」
    // 期望：应该成功将这 1 个文件加入队列
    expect(res.success).toBe(true)
    expect(res.queued).toBe(1)
    expect(mockAddItems).toHaveBeenCalledTimes(1)
  })

  it('Bug-03: clearRecoverableFiles 未传 ids 全量清除时，不能遗漏视频文件的缺口', () => {
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_video_no_asr', 'movie.mp4', 50000000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(501, 'fp_video_no_asr', 1, 10, 'G:/person/H/AV/movie.mp4', 'movie.mp4', 50000000)
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_video_no_asr')

    // 用户在页面上清空待补列表
    const res = clearRecoverableFiles(1)
    expect(res.success).toBe(true)
    expect(res.cleared).toBe(1)

    // 清除后，该文件的 meta.recovery_cleared 必须为 true
    const row = db.prepare('SELECT meta FROM workspace_files WHERE id = ?').get(501) as {
      meta: string
    }
    const meta = JSON.parse(row.meta)
    expect(meta.recovery_cleared).toBe(true)
  })

  it('Bug-04: 无指纹（尚未首次分析）的新入库文件不得进入待补清单', async () => {
    // 模拟「移除工作目录后重新添加」：文件监听全量同步插入 24 行，
    // file_fingerprint 为空、is_analyzed = 0，此时任何内容/OCR/转录都尚未产生
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, is_analyzed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(601, null, 2, 20, 'G:/person/H/AV/01凯蒂夫人1.avi', '01凯蒂夫人1.avi', 700000000, 0)

    // 横幅轻量计数不得把它算作待补
    const lightItems = scanRecoverableFilesLight(db, 2)
    expect(lightItems).toHaveLength(0)

    // 设置页精确清单（此前 no_fingerprint 会被当成「内容补全」缺口）同样不得列出
    const precise = await listRecoverableFilesPrecise(2)
    expect(precise.success).toBe(true)
    expect(precise.items).toHaveLength(0)

    // 全量清除也不应误碰该行
    const clearRes = clearRecoverableFiles(2)
    expect(clearRes.success).toBe(true)
    expect(clearRes.cleared).toBe(0)
  })

  it('Bug-05: 已有指纹但基础数据不完整的文件仍必须保留在待补清单（防过滤过度）', () => {
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_video_no_asr', 'movie.mp4', 50000000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, is_analyzed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(602, 'fp_video_no_asr', 2, 20, 'G:/person/H/AV/movie.mp4', 'movie.mp4', 50000000, 1)
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_video_no_asr')

    const lightItems = scanRecoverableFilesLight(db, 2)
    expect(lightItems.map(it => it.workspaceFileId)).toContain(602)
  })

  it('AC-4: scanRecoverableFilesLight 使用 octet_length 零正文投影且在 TEXT/BLOB/空串/脏JSON/attempted_empty 下语义等价', () => {
    // 1. 大文本 TEXT + 正常非空文档：不应报缺正文
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_doc_text', 'big.txt', 1024 * 1024, '.txt')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(701, 'fp_doc_text', 1, 10, 'D:/ws/big.txt', 'big.txt', 1024 * 1024, '{not-valid-json')
    db.prepare('INSERT INTO file_contents (file_fingerprint, content) VALUES (?, ?)').run(
      'fp_doc_text',
      'a'.repeat(128 * 1024)
    )

    // 2. Buffer (BLOB) 类型非空 OCR 的图片（带缩略图）：不应报缺 OCR
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_img_blob', 'pic.png', 1000, '.png')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(702, 'fp_img_blob', 1, 10, 'D:/ws/pic.png', 'pic.png', 1000, 'thumb.jpg')
    db.prepare('INSERT INTO file_contents (file_fingerprint, ocr) VALUES (?, ?)').run(
      'fp_img_blob',
      Buffer.from('hello ocr', 'utf8')
    )

    // 3. 空串 OCR + attempted_empty.ocrEmpty = true：不应报缺 OCR
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_img_empty_ok', 'blank.png', 1000, '.png')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(703, 'fp_img_empty_ok', 1, 10, 'D:/ws/blank.png', 'blank.png', 1000, 'thumb.jpg')
    db.prepare(
      'INSERT INTO file_contents (file_fingerprint, ocr, analysis_stats) VALUES (?, ?, ?)'
    ).run('fp_img_empty_ok', '', JSON.stringify({ attempted_empty: { ocrEmpty: true } }))

    // 4. 空 Buffer 正文文档：应报 missing_document_content
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_doc_empty_buf', 'empty.md', 10, '.md')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(704, 'fp_doc_empty_buf', 1, 10, 'D:/ws/empty.md', 'empty.md', 10)
    db.prepare('INSERT INTO file_contents (file_fingerprint, content) VALUES (?, ?)').run(
      'fp_doc_empty_buf',
      Buffer.alloc(0)
    )

    // 5. recovery_cleared = true 的缺失文档：应被跳过
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_doc_cleared', 'cleared.md', 10, '.md')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      705,
      'fp_doc_cleared',
      1,
      10,
      'D:/ws/cleared.md',
      'cleared.md',
      10,
      JSON.stringify({ recovery_cleared: true })
    )
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_doc_cleared')

    const prepareSpy = vi.spyOn(db, 'prepare')
    const lightItems = scanRecoverableFilesLight(db, 1)
    const firstSql = String(prepareSpy.mock.calls[0]?.[0] ?? '')
    prepareSpy.mockRestore()

    expect(firstSql).toContain('octet_length(')
    expect(firstSql).not.toMatch(/SELECT[\s\S]*\bfc\.content\s*,/i)
    expect(firstSql).not.toMatch(/SELECT[\s\S]*\bfc\.ocr\s*,/i)
    expect(firstSql).not.toMatch(/SELECT[\s\S]*\bfc\.lrc\s*,/i)
    expect(firstSql).not.toMatch(/SELECT[\s\S]*\bfc\.asr\s*,/i)

    expect(lightItems.map(it => it.workspaceFileId)).toEqual([704])
    expect(lightItems[0].missingReasons).toEqual(['missing_document_content'])
  })

  it('AC-4b (#155): pendingVideoIds 副查询不使用 SQL json_extract，wf.meta 脏 JSON 不抛错且经 logger.warn 上报，已清除视频仍被 JS isCleared 过滤', () => {
    const now = Date.now()
    // 1. 脏 JSON meta（含 recovery_cleared 字样以同时穿透 JS isCleared 的 JSON.parse catch 容错）
    //    + 待续跑长视频（已有 asr，仅 pending_video 缺口）：不得抛 malformed JSON，应命中 pending_video
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_video_dirty_meta', 'long_dirty.mp4', 80_000_000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      711,
      'fp_video_dirty_meta',
      1,
      10,
      'D:/ws/long_dirty.mp4',
      'long_dirty.mp4',
      80_000_000,
      '{recovery_cleared: broken'
    )
    db.prepare('INSERT INTO file_contents (file_fingerprint, asr) VALUES (?, ?)').run(
      'fp_video_dirty_meta',
      'existing transcript'
    )
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('seg_dirty_0', 'fp_video_dirty_meta', 0, 0, 300, 'completed', 'hash1', now, now)
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('seg_dirty_1', 'fp_video_dirty_meta', 1, 300, 600, 'pending', 'hash1', now, now)

    // 2. recovery_cleared = true 的待续跑长视频：仍须由 JS isCleared(row.meta) 过滤
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_video_cleared', 'long_cleared.mp4', 80_000_000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      712,
      'fp_video_cleared',
      1,
      10,
      'D:/ws/long_cleared.mp4',
      'long_cleared.mp4',
      80_000_000,
      JSON.stringify({ recovery_cleared: true })
    )
    db.prepare('INSERT INTO file_contents (file_fingerprint, asr) VALUES (?, ?)').run(
      'fp_video_cleared',
      'existing transcript'
    )
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('seg_cleared_0', 'fp_video_cleared', 0, 0, 300, 'completed', 'hash1', now, now)
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('seg_cleared_1', 'fp_video_cleared', 1, 300, 600, 'pending', 'hash1', now, now)

    const prepareSpy = vi.spyOn(db, 'prepare')
    const warnSpy = vi.spyOn(logger, 'warn')
    let lightItems: ReturnType<typeof scanRecoverableFilesLight>
    let executedSqls: string[]
    try {
      lightItems = scanRecoverableFilesLight(db, 1)
      executedSqls = prepareSpy.mock.calls.map(c => String(c[0] ?? ''))
    } finally {
      prepareSpy.mockRestore()
    }

    const videoSql = executedSqls.find(s => s.includes('file_video_segments'))
    expect(videoSql).toBeDefined()
    expect(videoSql).not.toContain('json_extract(')
    expect(warnSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('workspace_files.meta 脏 JSON'),
      expect.anything()
    )
    warnSpy.mockRestore()
    expect(lightItems.map(it => it.workspaceFileId)).toEqual([711])
    expect(lightItems[0].isPendingVideo).toBe(true)
    expect(lightItems[0].missingReasons).toEqual(['pending_video'])
  })

  it('Bug-06: 非文档/文本/代码分类（如 .lnk/.exe/.zip）无 content 时不得误判为 missing_document_content', () => {
    const nonDocFiles = [
      { id: 801, fp: 'fp_lnk_1', path: 'F:/Desktop/Chrome.lnk', name: 'Chrome.lnk', ext: '.lnk' },
      { id: 802, fp: 'fp_exe_1', path: 'F:/Desktop/setup.exe', name: 'setup.exe', ext: '.exe' },
      { id: 803, fp: 'fp_zip_1', path: 'F:/Desktop/backup.zip', name: 'backup.zip', ext: '.zip' }
    ]
    for (const f of nonDocFiles) {
      db.prepare(
        'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
      ).run(f.fp, f.name, 2048, f.ext)
      db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(f.id, f.fp, 1, 10, f.path, f.name, 2048)
      db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run(f.fp)
    }

    const items = scanRecoverableFilesLight(db, 1)
    expect(items).toHaveLength(0)

    const counts = countRecoverableByCategory(db, 1)
    expect(counts).toEqual({ nonVideoCount: 0, pendingVideoCount: 0, totalCount: 0 })
  })

  it('Bug-07: 轻量扫描严格遵循能力开关与有效视频时长上限门控，与精确清单口径一致', () => {
    const now = Date.now()
    // 1. .docx 有正文但无封面（关闭 enableOfficeCover 时不应计数）
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_docx_nocover', 'report.docx', 4096, '.docx')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(811, 'fp_docx_nocover', 1, 10, 'D:/ws/report.docx', 'report.docx', 4096)
    db.prepare('INSERT INTO file_contents (file_fingerprint, content) VALUES (?, ?)').run(
      'fp_docx_nocover',
      '正文内容'
    )

    // 2. .png 有缩略图但无 OCR（关闭 enableImageOcr 时不应计数）
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_img_noocr', 'photo.png', 4096, '.png')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(812, 'fp_img_noocr', 1, 10, 'D:/ws/photo.png', 'photo.png', 4096, 'thumb.jpg')
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_img_noocr')

    // 3. .mp4 无 ASR 且仅有超出 effectiveVideoLimitSec=300 的 pending 切片（start_pts_sec=300）
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_vid_capped', 'clip.mp4', 90_000_000, '.mp4')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(813, 'fp_vid_capped', 1, 10, 'D:/ws/clip.mp4', 'clip.mp4', 90_000_000)
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_vid_capped')
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('seg_cap_0', 'fp_vid_capped', 0, 0, 300, 'completed', 'h1', now, now)
    db.prepare(
      `INSERT INTO file_video_segments (id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('seg_cap_1', 'fp_vid_capped', 1, 300, 600, 'pending', 'h1', now, now)

    // 关闭对应能力 + 上限 300s：三者全部为 0
    const gatedCounts = countRecoverableByCategory(db, 1, {
      enableOfficeCover: false,
      enableImageOcr: false,
      asrEffectivelyEnabled: false,
      videoVisualAnalysisEnabled: true,
      effectiveVideoLimitSec: 300
    })
    expect(gatedCounts).toEqual({ nonVideoCount: 0, pendingVideoCount: 0, totalCount: 0 })

    // 开启能力 + 上限 600s：三者全部命中（2 非视频 + 1 待续跑长视频）
    const enabledCounts = countRecoverableByCategory(db, 1, {
      enableOfficeCover: true,
      enableImageOcr: true,
      asrEffectivelyEnabled: true,
      videoAsrDurationSec: 60,
      videoVisualAnalysisEnabled: true,
      effectiveVideoLimitSec: 600
    })
    expect(enabledCounts).toEqual({ nonVideoCount: 2, pendingVideoCount: 1, totalCount: 3 })
  })

  it('应该将缺失缩略图的 3D/BIM/游戏动效文件标为 missing_thumbnail，并在补分析入队时路由到后台低并发渲染补图服务', async () => {
    // 1. duck.glb 缺失缩略图
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_glb_no_thumb', 'duck.glb', 120000, '.glb')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(901, 'fp_glb_no_thumb', 1, 10, 'D:/ws/duck.glb', 'duck.glb', 120000, null)
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_glb_no_thumb')

    // 2. spiritedaway.ktx2 缺失缩略图
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_ktx2_no_thumb', 'spiritedaway.ktx2', 80000, '.ktx2')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      902,
      'fp_ktx2_no_thumb',
      1,
      10,
      'D:/ws/spiritedaway.ktx2',
      'spiritedaway.ktx2',
      80000,
      null
    )
    db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run('fp_ktx2_no_thumb')

    // 3. fzk_haus.ifc 已有缩略图且已完成视觉分析（不应再进入待补列表）
    db.prepare(
      'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
    ).run('fp_ifc_has_thumb', 'fzk_haus.ifc', 900000, '.ifc')
    db.prepare(
      'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      903,
      'fp_ifc_has_thumb',
      1,
      10,
      'D:/ws/fzk_haus.ifc',
      'fzk_haus.ifc',
      900000,
      'C:/thumbs/ab/fp_ifc_has_thumb.webp'
    )
    db.prepare('INSERT INTO file_contents (file_fingerprint, analysis_stats) VALUES (?, ?)').run(
      'fp_ifc_has_thumb',
      JSON.stringify({ appliedCapabilities: { visualTagsApplied: true } })
    )

    const items = scanRecoverableFilesLight(db, 1)
    expect(items).toHaveLength(2)
    expect(items.map(item => item.name).sort()).toEqual(['duck.glb', 'spiritedaway.ktx2'])
    expect(items.every(item => item.missingReasons.includes('missing_thumbnail'))).toBe(true)

    const result = await enqueueRecovery(1, [901, 902])
    expect(result.queued).toBe(2)
    expect(mockRendererThumbEnqueue).toHaveBeenCalledTimes(1)
    expect(mockRendererThumbEnqueue.mock.calls[0][0]).toHaveLength(2)
    // 仅缺缩略图的文件不应重复触发主分析队列重跑
    expect(mockAddItems).not.toHaveBeenCalled()
  })

  it('设计巡检回归: RAW(.cr3/.raf/.orf/.rw2)归属IMAGE、Omni提图设计稿(.fig/.sketch/.xd/.af*)命中missing_visual_analysis、.indd无图不误报、无缩略图图片不误写visualTagsApplied', () => {
    // 1. 校验 4 种 RAW 格式已纳入 FileCategory.IMAGE
    for (const ext of ['.cr3', '.raf', '.orf', '.rw2']) {
      expect(getFileCategory(`D:/ws/sample${ext}`)).toBe(FileCategory.IMAGE)
    }

    // 2. 校验 .dwg/.dxf/.stl 等 IMAGE 分类文件在无缩略图时不会误写 visualTagsApplied: true
    const noThumbCaps = buildAppliedCapabilities({
      isVideo: false,
      isAudio: false,
      isImage: true,
      hasThumbnail: false,
      isDocument: false,
      hasContent: false,
      hasOcr: false,
      hasLrc: false,
      hasAsr: false,
      hasVideoVisual: false
    })
    expect(noThumbCaps.visualTagsApplied).toBe(false)

    const withThumbCaps = buildAppliedCapabilities({
      isVideo: false,
      isAudio: false,
      isImage: true,
      hasThumbnail: true,
      isDocument: false,
      hasContent: false,
      hasOcr: false,
      hasLrc: false,
      hasAsr: false,
      hasVideoVisual: false
    })
    expect(withThumbCaps.visualTagsApplied).toBe(true)

    // 3. 写入数据库：Omni 提图设计稿（有缩略图但缺视觉分析）+ RAW（有缩略图但缺视觉分析）+ .indd（无内嵌预览，非前端可补图）
    const samples = [
      { id: 911, fp: 'fp_fig_1', name: 'ui.fig', ext: '.fig', thumb: 'thumb/fig.webp' },
      {
        id: 912,
        fp: 'fp_sketch_1',
        name: 'kit.sketch',
        ext: '.sketch',
        thumb: 'thumb/sketch.webp'
      },
      {
        id: 913,
        fp: 'fp_afdesign_1',
        name: 'logo.afdesign',
        ext: '.afdesign',
        thumb: 'thumb/af.webp'
      },
      { id: 914, fp: 'fp_cr3_1', name: 'canon.cr3', ext: '.cr3', thumb: 'thumb/cr3.webp' },
      { id: 915, fp: 'fp_indd_1', name: 'book.indd', ext: '.indd', thumb: null }
    ]
    for (const s of samples) {
      db.prepare(
        'INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, ?, ?)'
      ).run(s.fp, s.name, 4096, s.ext)
      db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, file_size, thumbnail_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(s.id, s.fp, 1, 10, `D:/ws/${s.name}`, s.name, 4096, s.thumb)
      db.prepare('INSERT INTO file_contents (file_fingerprint) VALUES (?)').run(s.fp)
    }

    const items = scanRecoverableFilesLight(db, 1, { enableImageOcr: false })
    const byName = new Map(items.map(it => [it.name, it.missingReasons]))
    expect(byName.get('ui.fig')).toContain('missing_visual_analysis')
    expect(byName.get('kit.sketch')).toContain('missing_visual_analysis')
    expect(byName.get('logo.afdesign')).toContain('missing_visual_analysis')
    expect(byName.get('canon.cr3')).toContain('missing_visual_analysis')
    // .indd 无内嵌预览且不在前端补图清单，不应误判为 missing_thumbnail
    expect(byName.has('book.indd')).toBe(false)
  })
})
