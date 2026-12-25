import os from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    getLocale: () => 'zh-CN'
  },
  BrowserWindow: {
    getAllWindows: () => []
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    store: Record<string, unknown> = {}
    get(key: string, defaultValue?: unknown) {
      return key in this.store ? this.store[key] : defaultValue
    }
    set(key: string, value: unknown) {
      this.store[key] = value
    }
    has(key: string) {
      return key in this.store
    }
    delete(key: string) {
      delete this.store[key]
    }
    clear() {
      this.store = {}
    }
  }
}))

import Database from 'better-sqlite3'
import { logger } from '@firefly/shared'
import { databaseService } from '../../database/database-service'
import { CanonicalDao } from '../../database/dao/canonical-dao'
import { FileCrudMixin, resolveMergedFileGroupInTx } from '../../database/dao/file-dao/file-crud'
import { DirectoryContextAnchorService } from '../../filesystem/directory-context-anchor-service'
import {
  batchFixFileExtensions,
  checkExtensionMismatchFiles
} from '../extension-and-precheck-helpers'
import { WriteSetBatchDispatcher } from '../worker-orchestrator/write-set-batch-dispatcher'

function createTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_directories (
      id INTEGER PRIMARY KEY,
      workspace_id INTEGER,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      context_analysis TEXT,
      is_analyzed INTEGER DEFAULT 0,
      last_analyzed_at TEXT,
      created_at TEXT,
      modified_at TEXT
    );
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT UNIQUE NOT NULL,
      smart_name TEXT,
      raw_smart_name TEXT,
      smart_name_source TEXT,
      smart_name_template_source TEXT,
      description TEXT,
      size INTEGER DEFAULT 0,
      extension TEXT,
      file_group TEXT,
      author TEXT,
      language TEXT,
      meta TEXT DEFAULT '{}',
      is_hit INTEGER DEFAULT 0,
      last_hit_at TEXT,
      sync_status INTEGER DEFAULT 0,
      canonical_text TEXT,
      canonical_hash TEXT,
      canonical_version INTEGER DEFAULT 0,
      canonical_vector_state TEXT,
      canonical_updated_at TEXT,
      pinyin_state INTEGER DEFAULT 0,
      created_at TEXT,
      modified_at TEXT,
      accessed_at TEXT
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      directory_id INTEGER,
      file_fingerprint TEXT,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      file_size INTEGER DEFAULT 100,
      mtime_ms INTEGER DEFAULT 1000,
      status INTEGER DEFAULT 1,
      is_analyzed INTEGER DEFAULT 1,
      is_ignored INTEGER DEFAULT 0,
      last_analyzed_at TEXT,
      thumbnail_path TEXT,
      created_at TEXT,
      modified_at TEXT,
      accessed_at TEXT
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content BLOB,
      multimodal_content BLOB,
      ocr BLOB,
      lrc BLOB,
      asr BLOB,
      exif BLOB,
      analysis_stats TEXT,
      quality_score REAL,
      quality_confidence REAL,
      quality_reasoning TEXT,
      quality_criteria TEXT,
      grouping_reason TEXT,
      grouping_confidence REAL,
      meta TEXT DEFAULT '{}'
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      tag_code TEXT NOT NULL,
      path_id INTEGER DEFAULT 0,
      via_parent_code TEXT,
      tag_group TEXT,
      source TEXT DEFAULT 'ai',
      confidence REAL DEFAULT 0.9
    );
    CREATE TABLE file_tags_private (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE tag_path_ancestors (
      path_id INTEGER,
      ancestor_code TEXT
    );
    CREATE TABLE analysis_queue (
      id INTEGER PRIMARY KEY,
      status TEXT DEFAULT 'analyzing',
      error TEXT,
      end_time TEXT,
      claimed_at TEXT,
      updated_at TEXT
    );
  `)
  return db
}

describe('Extension Reconciliation SSOT — SQLite DAO & 4 处写回点集成测试 (AC-3 / AC-4 / AC-5 / AC-6)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createTestDb()
    vi.spyOn(databaseService, 'db', 'get').mockReturnValue(db)
    db.prepare(
      `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:\\ws', 'ws')`
    ).run()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    db.close()
  })

  it('AC-3: CanonicalDao 与 DirectoryContextAnchorService 在纯字符串 + JSON + NULL + 畸形 JSON 混存表中零异常且精准命中', async () => {
    const insertFile = db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, smart_name_source, size, extension, file_group)
       VALUES (?, ?, 'user', 100, ?, ?)`
    )
    const insertWf = db.prepare(
      `INSERT INTO workspace_files (workspace_id, directory_id, file_fingerprint, path, name, is_analyzed, is_ignored)
       VALUES (1, 1, ?, ?, ?, 1, 0)`
    )

    insertFile.run('fp-plain', '旧版视频_01.mp4', '.mp4', 'video')
    insertWf.run('fp-plain', 'D:\\ws\\a.mp4', 'a.mp4')

    insertFile.run(
      'fp-json',
      '新版视频_02.mp4',
      '.mp4',
      JSON.stringify({ group: 'video', label: 'mp4', extensions: ['mp4'], score: 1.0 })
    )
    insertWf.run('fp-json', 'D:\\ws\\b.mp4', 'b.mp4')

    insertFile.run('fp-null', '空分组.mp4', '.mp4', null)
    insertWf.run('fp-null', 'D:\\ws\\c.mp4', 'c.mp4')

    insertFile.run('fp-broken', '畸形分组.mp4', '.mp4', '{broken')
    insertWf.run('fp-broken', 'D:\\ws\\d.mp4', 'd.mp4')

    insertFile.run(
      'fp-image',
      '图片.png',
      '.png',
      JSON.stringify({ group: 'image', label: 'png', extensions: ['png'], score: 1.0 })
    )
    insertWf.run('fp-image', 'D:\\ws\\e.png', 'e.png')

    // 边界：{"group": null} 与非对象合法 JSON '123' 均不得抛出异常也不得误命中 video
    insertFile.run('fp-null-group', '空组.mp4', '.mp4', '{"group": null}')
    insertWf.run('fp-null-group', 'D:\\ws\\f.mp4', 'f.mp4')
    insertFile.run('fp-scalar-json', '标量.mp4', '.mp4', '123')
    insertWf.run('fp-scalar-json', 'D:\\ws\\g.mp4', 'g.mp4')

    const canonicalDao = new CanonicalDao(db)
    const videoFps = canonicalDao.listAnalyzedFingerprintsByFileGroup({
      fileGroups: ['video'],
      batchSize: 50
    })
    expect(videoFps.sort()).toEqual(['fp-json', 'fp-plain'])

    // 验证 directory-context-anchor-service 混存查询不抛 malformed JSON 且命中同组兄弟样本
    const anchorService = new DirectoryContextAnchorService()
    const anchor = anchorService.resolveDirectoryContextAnchor({
      dirPath: 'D:\\ws',
      filePath: 'D:\\ws\\target.mkv',
      supportsComplexContextExamples: true
    })
    expect(anchor.siblingNamingExamples).toEqual(
      expect.arrayContaining(['旧版视频_01.mp4', '新版视频_02.mp4'])
    )
    expect(anchor.siblingNamingExamples).not.toContain('图片.png')
  })

  it('AC-4 & AC-6: 精确过滤低置信/无后缀/macOS白名单/CE generic-zip 派生容器，且对畸形 JSON 仅记录 1 次 warn', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const insertFile = db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, size, extension, file_group) VALUES (?, ?, 100, ?, ?)`
    )
    const insertWf = db.prepare(
      `INSERT INTO workspace_files (workspace_id, directory_id, file_fingerprint, path, name, is_analyzed)
       VALUES (1, 1, ?, ?, ?, 1)`
    )

    // 应命中：真实 PNG 伪装为 .jpg
    insertFile.run(
      'fp-png-as-jpg',
      'fake.jpg',
      '.jpg',
      JSON.stringify({
        group: 'image',
        label: 'png',
        extensions: ['png'],
        score: 1.0,
        source: 'magic_header'
      })
    )
    insertWf.run('fp-png-as-jpg', 'D:\\ws\\01_fake.jpg', 'fake.jpg')

    // 应命中（反向对照）：真实 ZIP 伪装为 .txt，CE magic_header+zip 不应跳过
    insertFile.run(
      'fp-zip-as-txt',
      'archive.txt',
      '.txt',
      JSON.stringify({
        group: 'archive',
        label: 'zip',
        extensions: ['zip'],
        score: 1.0,
        source: 'magic_header'
      })
    )
    insertWf.run('fp-zip-as-txt', 'D:\\ws\\02_archive.txt', 'archive.txt')

    // 应跳过：无后缀
    insertFile.run(
      'fp-noext',
      'noext',
      '',
      JSON.stringify({ group: 'image', label: 'png', extensions: ['png'], score: 1.0 })
    )
    insertWf.run('fp-noext', 'D:\\ws\\03_noext', 'noext')

    // 应跳过：extension 为 NULL
    insertFile.run(
      'fp-nullext',
      'nullext',
      null,
      JSON.stringify({ group: 'image', label: 'png', extensions: ['png'], score: 1.0 })
    )
    insertWf.run('fp-nullext', 'D:\\ws\\04_nullext', 'nullext')

    // 应跳过：低置信度 0.79
    insertFile.run(
      'fp-low-score',
      'novel.txt',
      '.txt',
      JSON.stringify({ group: 'text', label: 'bin', extensions: ['bin'], score: 0.79 })
    )
    insertWf.run('fp-low-score', 'D:\\ws\\05_novel.txt', 'novel.txt')

    // 应跳过：macOS 白名单 .pages
    insertFile.run(
      'fp-pages',
      'doc.pages',
      '.pages',
      JSON.stringify({
        group: 'archive',
        label: 'zip',
        extensions: ['zip'],
        score: 1.0,
        source: 'magika_onnx'
      })
    )
    insertWf.run('fp-pages', 'D:\\ws\\06_doc.pages', 'doc.pages')

    // 应跳过：CE magic_header + zip 命中 .docx / .epub / .jar
    for (const [idx, ext] of [
      ['07', '.docx'],
      ['08', '.epub'],
      ['09', '.jar']
    ]) {
      insertFile.run(
        `fp-ce-${idx}`,
        `file${ext}`,
        ext,
        JSON.stringify({
          group: 'archive',
          label: 'zip',
          extensions: ['zip'],
          score: 1.0,
          source: 'magic_header'
        })
      )
      insertWf.run(`fp-ce-${idx}`, `D:\\ws\\${idx}_file${ext}`, `file${ext}`)
    }

    // 应静默跳过（零 warn）：存量纯字符串 'video'
    insertFile.run('fp-plain-video', 'clip.mp4', '.mp4', 'video')
    insertWf.run('fp-plain-video', 'D:\\ws\\10_clip.mp4', 'clip.mp4')

    // 应跳过且触发 1 次 logger.warn：畸形 JSON "{broken"
    insertFile.run('fp-broken-json', 'broken.jpg', '.jpg', '{broken')
    insertWf.run('fp-broken-json', 'D:\\ws\\11_broken.jpg', 'broken.jpg')

    const mismatches = await checkExtensionMismatchFiles(1)
    expect(mismatches.map(m => m.fileFingerprint)).toEqual(['fp-png-as-jpg', 'fp-zip-as-txt'])
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // macOS 受保护后缀即使经 batchFixFileExtensions 传入也拒绝改名
    const res = await batchFixFileExtensions([
      { fileFingerprint: 'fp-pages', chosenExtension: 'zip' }
    ])
    expect(res.count).toBe(0)
    const pagesRow = db
      .prepare('SELECT extension FROM files WHERE file_fingerprint = ?')
      .get('fp-pages') as { extension: string }
    expect(pagesRow.extension).toBe('.pages')
  })

  it('AC-5: "不更名"后经 4 处写回路径（含 null/空串/纯字符串/{}/畸形JSON）重分析均保留 user_ignored_extensions 且零嵌套事务报错', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const initialGroup = JSON.stringify({
      group: 'image',
      label: 'png',
      extensions: ['png'],
      score: 1.0,
      source: 'magika_onnx'
    })
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, size, extension, file_group) VALUES ('fp-ignore', 'photo.jpg', 100, '.jpg', ?)`
    ).run(initialGroup)
    db.prepare(
      `INSERT INTO workspace_files (id, workspace_id, directory_id, file_fingerprint, path, name, file_size, mtime_ms, is_analyzed)
       VALUES (10, 1, 1, 'fp-ignore', 'D:\\ws\\photo.jpg', 'photo.jpg', 100, 1000, 1)`
    ).run()

    // 1. 用户选择“不更名”
    const fixRes = await batchFixFileExtensions([
      { fileFingerprint: 'fp-ignore', chosenExtension: null }
    ])
    expect(fixRes).toEqual({ success: true, count: 1 })
    expect(await checkExtensionMismatchFiles(1)).toHaveLength(0)

    // 2. 经 FileCrudMixin.updateFileAnalysisResult（写回点 #4，位于 capturedDb.transaction().immediate()）重分析
    const fileCrud = new FileCrudMixin(db)
    await fileCrud.updateFileAnalysisResult('10', {
      contentHash: 'fp-ignore',
      extension: '.jpg',
      fileGroup: JSON.stringify({
        group: 'image',
        label: 'png',
        extensions: ['png'],
        score: 0.99,
        source: 'magika_onnx'
      })
    })
    expect(await checkExtensionMismatchFiles(1)).toHaveLength(0)

    // 3. 经 resolveMergedFileGroupInTx 覆盖无效 incoming（null / '' / 'video' / '{}' / '{broken'）
    for (const incoming of [null, '', 'video', '{}', '{broken']) {
      db.transaction(() => {
        const merged = resolveMergedFileGroupInTx(db, 'fp-ignore', incoming)
        db.prepare(
          `UPDATE files SET file_group = COALESCE(NULLIF(?, ''), file_group) WHERE file_fingerprint = ?`
        ).run(merged, 'fp-ignore')
      }).immediate()
    }
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(await checkExtensionMismatchFiles(1)).toHaveLength(0)

    // 4. 经 WriteSetBatchDispatcher（写回点 #2，BEGIN IMMEDIATE 事务内批量循环）重分析
    db.prepare(`INSERT INTO analysis_queue (id, status) VALUES (101, 'analyzing')`).run()
    const dispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      onWriteAck: () => {},
      statFile: async () => ({ size: 100, mtimeMs: 1000 })
    })
    dispatcher.enqueue({
      queueId: 101,
      workspaceFileId: 10,
      physicalPath: 'D:\\ws\\photo.jpg',
      fileName: 'photo.jpg',
      fileFingerprint: 'fp-ignore',
      guard: { workspaceId: 1, size: 100, mtimeMs: 1000 },
      filesUpdate: {
        extension: '.jpg',
        fileGroup: JSON.stringify({
          group: 'image',
          label: 'png',
          extensions: ['png'],
          score: 1.0,
          source: 'magic_header'
        })
      }
    } as any)
    await dispatcher.flush()
    expect(await checkExtensionMismatchFiles(1)).toHaveLength(0)
  })

  it('AC-5: "更名"写入 smart_name_source="user" 后，经 FileCrud 与 WriteSetBatchDispatcher 重分析均不回滚 extension 与 smart_name', async () => {
    const initialGroup = JSON.stringify({
      group: 'image',
      label: 'png',
      extensions: ['png'],
      score: 1.0,
      source: 'magic_header'
    })
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, size, extension, file_group) VALUES ('fp-rename', '旅行照片.jpg', 100, '.jpg', ?)`
    ).run(initialGroup)
    db.prepare(
      `INSERT INTO workspace_files (id, workspace_id, directory_id, file_fingerprint, path, name, file_size, mtime_ms, is_analyzed)
       VALUES (20, 1, 1, 'fp-rename', 'D:\\ws\\a.jpg', 'a.jpg', 100, 1000, 1)`
    ).run()

    // 1. 用户选择更名为 .png
    const fixRes = await batchFixFileExtensions([
      { fileFingerprint: 'fp-rename', chosenExtension: 'png' }
    ])
    expect(fixRes).toEqual({ success: true, count: 1 })
    const afterFix = db
      .prepare(
        'SELECT extension, smart_name, smart_name_source FROM files WHERE file_fingerprint = ?'
      )
      .get('fp-rename') as { extension: string; smart_name: string; smart_name_source: string }
    expect(afterFix.extension).toBe('.png')
    expect(afterFix.smart_name).toBe('旅行照片.png')
    expect(afterFix.smart_name_source).toBe('user')

    // 2. 经 FileCrudMixin.updateFileAnalysisResult 重分析（未显式传 smartNameSource: 'user'）
    const fileCrud = new FileCrudMixin(db)
    await fileCrud.updateFileAnalysisResult('20', {
      contentHash: 'fp-rename',
      smartName: 'AI覆盖名.jpg',
      smartNameSource: 'ai',
      extension: '.jpg',
      fileGroup: initialGroup
    })
    const afterCrud = db
      .prepare(
        'SELECT extension, smart_name, smart_name_source FROM files WHERE file_fingerprint = ?'
      )
      .get('fp-rename') as { extension: string; smart_name: string; smart_name_source: string }
    expect(afterCrud.extension).toBe('.png')
    expect(afterCrud.smart_name).toBe('旅行照片.png')
    expect(afterCrud.smart_name_source).toBe('user')

    // 3. 经 WriteSetBatchDispatcher 重分析
    db.prepare(`INSERT INTO analysis_queue (id, status) VALUES (202, 'analyzing')`).run()
    const dispatcher = new WriteSetBatchDispatcher({
      getDb: () => db,
      onWriteAck: () => {},
      statFile: async () => ({ size: 100, mtimeMs: 1000 })
    })
    dispatcher.enqueue({
      queueId: 202,
      workspaceFileId: 20,
      physicalPath: 'D:\\ws\\a.jpg',
      fileName: 'a.jpg',
      fileFingerprint: 'fp-rename',
      guard: { workspaceId: 1, size: 100, mtimeMs: 1000 },
      filesUpdate: {
        extension: '.jpg',
        fileGroup: initialGroup
      },
      machineSmartName: {
        smartName: '机器名.jpg',
        rawSmartName: '机器名.jpg',
        source: 'machine'
      }
    } as any)
    await dispatcher.flush()
    const afterDispatch = db
      .prepare(
        'SELECT extension, smart_name, smart_name_source FROM files WHERE file_fingerprint = ?'
      )
      .get('fp-rename') as { extension: string; smart_name: string; smart_name_source: string }
    expect(afterDispatch.extension).toBe('.png')
    expect(afterDispatch.smart_name).toBe('旅行照片.png')
    expect(afterDispatch.smart_name_source).toBe('user')
    expect(await checkExtensionMismatchFiles(1)).toHaveLength(0)
  })
})
