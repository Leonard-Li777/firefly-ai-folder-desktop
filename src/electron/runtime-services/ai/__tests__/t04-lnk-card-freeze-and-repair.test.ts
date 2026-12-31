import { describe, expect, it, vi } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'
import {
  buildCanonicalFileCard,
  denoiseShortcutName,
  isUserPathSegmentAuthor
} from '../canonical-file-card'
import {
  isHallucinatedFileDescription,
  resolveFileDescription
} from '../../analysis-queue-service/file-processor/resolve-file-description'
import { CanonicalDao, CURRENT_LNK_REPAIR_VERSION } from '../../database/dao/canonical-dao'

function createMinimalRepairDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      smart_name TEXT,
      description TEXT,
      file_group TEXT,
      author TEXT,
      language TEXT,
      created_at TEXT,
      meta TEXT,
      canonical_text TEXT,
      canonical_text_hash TEXT,
      canonical_vector_state TEXT
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      is_analyzed INTEGER DEFAULT 1,
      last_analyzed_at INTEGER DEFAULT 0
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content TEXT,
      ocr TEXT,
      asr TEXT,
      lrc TEXT,
      quality_score REAL
    );
    CREATE TABLE tag_paths (
      path_id INTEGER PRIMARY KEY,
      code_path TEXT NOT NULL
    );
    CREATE TABLE file_tags_private (
      code TEXT PRIMARY KEY,
      name TEXT
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      tag_code TEXT NOT NULL,
      path_id INTEGER NOT NULL,
      via_parent_code TEXT DEFAULT '',
      tag_group TEXT DEFAULT 'subject',
      confidence REAL DEFAULT 0.8,
      source TEXT NOT NULL
    );
  `)
  return db
}

describe('T04 W4.2: resolveFileDescription hallucination guard', () => {
  it('blocks "指向未定义" and hallucinated shortcut descriptions from overwriting valid provenance', () => {
    expect(isHallucinatedFileDescription('指向未定义')).toBe(true)
    expect(isHallucinatedFileDescription('该快捷方式指向未定义目标')).toBe(true)
    expect(isHallucinatedFileDescription('信息不足')).toBe(true)
    expect(isHallucinatedFileDescription('未提供文件内容，信息不足')).toBe(true)
    expect(isHallucinatedFileDescription('快捷方式指向的链接，内容为未定义')).toBe(true)
    expect(isHallucinatedFileDescription('快捷方式指向未定义，内容为空')).toBe(true)
    expect(isHallucinatedFileDescription('快捷方式指向未定义的链接，内容为未知')).toBe(true)
    expect(isHallucinatedFileDescription('快捷方式指向未指明，仅显示名称为 Google Drive.lnk')).toBe(
      true
    )
    expect(isHallucinatedFileDescription('快捷方式指向未指明，仅显示名称与大小')).toBe(true)
    expect(isHallucinatedFileDescription('快捷方式，指向未指定的程序')).toBe(true)
    expect(isHallucinatedFileDescription('快捷方式，指向未知程序')).toBe(true)
    expect(isHallucinatedFileDescription('该快捷方式位于桌面，但内容为未定义')).toBe(true)
    expect(isHallucinatedFileDescription('可执行文件的快捷方式，大小为2.3KB')).toBe(true)
    expect(isHallucinatedFileDescription('Cursor AI 代码编辑器')).toBe(false)
    expect(isHallucinatedFileDescription('火绒安全软件客户端')).toBe(false)

    expect(
      resolveFileDescription({
        aiDescription: '指向未定义',
        omniDescription: 'Cursor - The AI Code Editor',
        hasValidProvenance: true
      })
    ).toBe('Cursor - The AI Code Editor')

    expect(
      resolveFileDescription({
        aiDescription: '指向未定义',
        omniDescription: null,
        hasValidProvenance: true
      })
    ).toBeNull()

    expect(
      resolveFileDescription({
        aiDescription: 'Docker 容器桌面管理工具',
        omniDescription: 'Docker Desktop'
      })
    ).toBe('Docker 容器桌面管理工具')
  })
})

describe('T04 W4.2: LNK denoising & CanonicalFileCard freeze', () => {
  it('strips shortcut template suffixes while preserving product names', () => {
    expect(denoiseShortcutName('Cursor - 快捷方式.lnk')).toBe('Cursor.lnk')
    expect(denoiseShortcutName('Docker Desktop 快捷方式.lnk')).toBe('Docker Desktop.lnk')
    expect(denoiseShortcutName('Beekeeper Studio - Shortcut.lnk')).toBe('Beekeeper Studio.lnk')
    expect(denoiseShortcutName('Notion - Shortcut')).toBe('Notion')
    expect(denoiseShortcutName('VSCode.lnk')).toBe('VSCode.lnk')
  })

  it('cleans only <user> path-segment auto-extracted author and preserves legitimate PE/manual author', () => {
    expect(isUserPathSegmentAuthor('lilun', 'C:\\Users\\lilun\\Desktop\\Cursor.lnk')).toBe(true)
    expect(isUserPathSegmentAuthor('LILUN', 'F:\\lilun\\Desktop\\Beekeeper.lnk')).toBe(true)
    expect(isUserPathSegmentAuthor('alice', '/Users/alice/Desktop/Tool.lnk')).toBe(true)
    expect(isUserPathSegmentAuthor('Desktop', 'C:\\Users\\lilun\\Desktop\\Tool.lnk')).toBe(true)

    // Legitimate PE / manual authors must be preserved
    expect(
      isUserPathSegmentAuthor('Microsoft Corporation', 'C:\\Users\\lilun\\Desktop\\Code.lnk')
    ).toBe(false)
    expect(isUserPathSegmentAuthor('Anysphere Inc.', 'C:\\Users\\lilun\\Desktop\\Cursor.lnk')).toBe(
      false
    )
    expect(isUserPathSegmentAuthor('Zhang San', 'C:\\Users\\lilun\\Desktop\\Note.lnk')).toBe(false)
  })

  it('freezes CanonicalFileCard contract with targetKind and no deprecated summary field', () => {
    const card = buildCanonicalFileCard(
      {
        fileId: 101,
        fileFingerprint: 'fp-cursor',
        rawName: 'Cursor - 快捷方式.lnk',
        smartName: 'Cursor 快捷方式',
        extension: '.lnk',
        fileGroup: 'other',
        fileCategory: 'other',
        path: 'C:\\Users\\lilun\\Desktop\\Cursor - 快捷方式.lnk',
        sizeBytes: 1800,
        mtimeMs: Date.UTC(2026, 3, 15),
        tags: ['code_editor'],
        ancestorTagNames: [],
        tagCodes: ['builtin.dev'],
        codePaths: [['builtin.dev']],
        canonicalTextHash: 'abc123',
        canonicalTextHashIsNull: false,
        description: 'Cursor AI Code Editor'
      },
      {
        provenanceMeta: {
          targetProgram: 'Cursor.exe',
          targetKind: 'pe_exe',
          productName: 'Cursor',
          fileDescription: 'Cursor AI Code Editor'
        }
      }
    )

    expect(card.rawName).toBe('Cursor.lnk')
    expect(card.smartName).toBe('Cursor')
    expect(card.summarySnippet).toBe('Cursor AI Code Editor')
    expect(card.provenanceMeta?.targetKind).toBe('pe_exe')
    expect(card.provenanceMeta?.productName).toBe('Cursor')
    expect('summary' in card).toBe(false)
  })
})

describe('T04 W4.2: four-step idempotent LNK repair pipeline', () => {
  it('scans only .lnk/.url, deletes source IN (ai, rule), preserves user tags and legit author, and supports crash-resume', async () => {
    const db = createMinimalRepairDb()
    const dao = new CanonicalDao(db)

    // 1. Polluted .lnk with auto-extracted <user> author
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, description, file_group, author, meta)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'fp-lnk-1',
      'Cursor - 快捷方式',
      '指向未定义',
      'other',
      'lilun',
      JSON.stringify({ existing: true })
    )
    db.prepare(`INSERT INTO workspace_files (file_fingerprint, name, path) VALUES (?, ?, ?)`).run(
      'fp-lnk-1',
      'Cursor - 快捷方式.lnk',
      'C:\\Users\\lilun\\Desktop\\Cursor - 快捷方式.lnk'
    )

    // Tags: ai (delete), rule (delete), user (KEEP)
    db.prepare(
      `INSERT INTO file_tag_relations VALUES ('fp-lnk-1', 'omw.ai', 1, '', 'subject', 0.9, 'ai')`
    ).run()
    db.prepare(
      `INSERT INTO file_tag_relations VALUES ('fp-lnk-1', 'omw.cursor', 1, '', 'subject', 0.8, 'rule')`
    ).run()
    db.prepare(
      `INSERT INTO file_tag_relations VALUES ('fp-lnk-1', 'user.fav', 1, '', 'subject', 1.0, 'user')`
    ).run()

    // 2. .url with legitimate PE/manual author (must be preserved)
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, description, file_group, author, meta)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('fp-url-1', 'Docs Shortcut', 'API Docs', 'other', 'Microsoft Corporation', null)
    db.prepare(`INSERT INTO workspace_files (file_fingerprint, name, path) VALUES (?, ?, ?)`).run(
      'fp-url-1',
      'Docs.url',
      'C:\\Users\\lilun\\Desktop\\Docs.url'
    )

    // 3. Non-shortcut .pdf (MUST NOT be scanned or touched)
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, description, file_group, author, meta)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('fp-pdf-1', 'Report', 'Q1 Report', 'document', 'lilun', null)
    db.prepare(`INSERT INTO workspace_files (file_fingerprint, name, path) VALUES (?, ?, ?)`).run(
      'fp-pdf-1',
      'Report.pdf',
      'C:\\Users\\lilun\\Documents\\Report.pdf'
    )
    db.prepare(
      `INSERT INTO file_tag_relations VALUES ('fp-pdf-1', 'ai.report', 1, '', 'subject', 0.9, 'ai')`
    ).run()

    // Verify scan scope
    const targets = dao.listShortcutTargetsNeedingRepair(50)
    expect(targets.map(t => t.fileFingerprint)).toEqual(['fp-lnk-1', 'fp-url-1'])

    // Simulate crash in Step 4 (between Step 2/3 and marking lnk_repair_version)
    const extractProv = vi.fn().mockResolvedValue({
      targetProgram: 'Cursor.exe',
      targetKind: 'pe_exe',
      productName: 'Cursor',
      fileDescription: 'Cursor Code Editor'
    })
    const failingReembed = vi.fn().mockRejectedValue(new Error('SIMULATED_CRASH_STEP_4'))

    await expect(
      dao.repairSingleShortcut(targets[0], {
        extractProvenance: extractProv,
        rebuildAndReembed: failingReembed
      })
    ).rejects.toThrow('SIMULATED_CRASH_STEP_4')

    // After crash: lnk_repair_version MUST NOT be written; target remains eligible for resume
    const afterCrash = db
      .prepare(
        `SELECT meta, author, smart_name, description FROM files WHERE file_fingerprint = 'fp-lnk-1'`
      )
      .get() as {
      meta: string
      author: string | null
      smart_name: string
      description: string | null
    }
    const afterCrashMeta = JSON.parse(afterCrash.meta)
    expect(afterCrashMeta.lnk_repair_version).toBeUndefined()
    expect(afterCrashMeta.existing).toBe(true)
    expect(afterCrashMeta.provenance.targetKind).toBe('pe_exe')
    expect(afterCrash.author).toBeNull()
    expect(afterCrash.smart_name).toBe('Cursor')
    expect(afterCrash.description).toBe('Cursor Code Editor')
    expect(dao.listShortcutTargetsNeedingRepair(50).map(t => t.fileFingerprint)).toContain(
      'fp-lnk-1'
    )

    // Verify Step 3 deleted 'ai' & 'rule', preserved 'user'
    const remainingTagsAfterCrash = db
      .prepare(
        `SELECT tag_code, source FROM file_tag_relations WHERE file_fingerprint = 'fp-lnk-1'`
      )
      .all() as Array<{ tag_code: string; source: string }>
    expect(remainingTagsAfterCrash).toEqual([{ tag_code: 'user.fav', source: 'user' }])

    // Resume (retry) with healthy Step 4
    const okReembed = vi.fn().mockResolvedValue(undefined)
    const res1 = await dao.repairSingleShortcut(targets[0], {
      extractProvenance: extractProv,
      rebuildAndReembed: okReembed
    })
    expect(res1.repaired).toBe(true)
    expect(okReembed).toHaveBeenCalledWith('fp-lnk-1')

    const afterDone = db
      .prepare(`SELECT meta FROM files WHERE file_fingerprint = 'fp-lnk-1'`)
      .get() as { meta: string }
    expect(JSON.parse(afterDone.meta).lnk_repair_version).toBe(CURRENT_LNK_REPAIR_VERSION)

    // Repair .url with legitimate author -> author MUST be preserved
    const res2 = await dao.repairSingleShortcut(targets[1], {
      extractProvenance: vi.fn().mockResolvedValue(null),
      rebuildAndReembed: okReembed
    })
    expect(res2.authorCleaned).toBe(false)
    const urlRow = db
      .prepare(`SELECT author, description, meta FROM files WHERE file_fingerprint = 'fp-url-1'`)
      .get() as { author: string; description: string | null; meta: string }
    expect(urlRow.author).toBe('Microsoft Corporation')
    expect(urlRow.description).toBe('API Docs')
    expect(JSON.parse(urlRow.meta).lnk_repair_version).toBe(CURRENT_LNK_REPAIR_VERSION)

    // Both shortcuts are now done; queue is empty; .pdf is untouched
    expect(dao.listShortcutTargetsNeedingRepair(50)).toEqual([])
    const pdfTags = db
      .prepare(
        `SELECT tag_code, source FROM file_tag_relations WHERE file_fingerprint = 'fp-pdf-1'`
      )
      .all()
    expect(pdfTags).toEqual([{ tag_code: 'ai.report', source: 'ai' }])

    db.close()
  })

  it('clears hallucinated .lnk description to null when provenance has no description', async () => {
    const db = createMinimalRepairDb()
    const dao = new CanonicalDao(db)

    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, description, file_group, author, meta)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('fp-lnk-empty', '火绒', '未提供文件内容，信息不足', 'unknown', null, null)
    db.prepare(`INSERT INTO workspace_files (file_fingerprint, name, path) VALUES (?, ?, ?)`).run(
      'fp-lnk-empty',
      '火绒.lnk',
      'F:\\lilun\\Desktop\\火绒.lnk'
    )

    const targets = dao.listShortcutTargetsNeedingRepair(10)
    expect(targets.map(t => t.fileFingerprint)).toEqual(['fp-lnk-empty'])

    await dao.repairSingleShortcut(targets[0], {
      extractProvenance: vi.fn().mockResolvedValue(null),
      rebuildAndReembed: vi.fn().mockResolvedValue(undefined)
    })

    const row = db
      .prepare(`SELECT description FROM files WHERE file_fingerprint = 'fp-lnk-empty'`)
      .get() as { description: string | null }
    expect(row.description).toBeNull()

    db.close()
  })

  it('upgrades v1 .lnk rows to v2 using existing meta.provenance when extractProvenance returns null', async () => {
    const db = createMinimalRepairDb()
    const dao = new CanonicalDao(db)

    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, description, file_group, author, meta)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'fp-lnk-v1-upgrade',
      '火绒',
      '未提供文件内容，信息不足',
      'unknown',
      null,
      JSON.stringify({
        lnk_repair_version: 1,
        provenance: {
          targetProgram: 'HipsMain.exe',
          targetKind: 'pe_exe',
          fileDescription: 'Huorong Internet Security Main UI',
          productName: 'Huorong Internet Security'
        }
      })
    )
    db.prepare(`INSERT INTO workspace_files (file_fingerprint, name, path) VALUES (?, ?, ?)`).run(
      'fp-lnk-v1-upgrade',
      '火绒.lnk',
      'F:\\lilun\\Desktop\\火绒.lnk'
    )

    const targets = dao.listShortcutTargetsNeedingRepair(10)
    expect(targets.map(t => t.fileFingerprint)).toEqual(['fp-lnk-v1-upgrade'])

    await dao.repairSingleShortcut(targets[0], {
      extractProvenance: vi.fn().mockResolvedValue(null),
      rebuildAndReembed: vi.fn().mockResolvedValue(undefined)
    })

    const row = db
      .prepare(`SELECT description, meta FROM files WHERE file_fingerprint = 'fp-lnk-v1-upgrade'`)
      .get() as { description: string | null; meta: string }
    expect(row.description).toBe('Huorong Internet Security Main UI')
    expect(JSON.parse(row.meta).lnk_repair_version).toBe(CURRENT_LNK_REPAIR_VERSION)
    // 幂等验证：二次扫描不再重复命中
    expect(dao.listShortcutTargetsNeedingRepair(10)).toEqual([])

    db.close()
  })
})
