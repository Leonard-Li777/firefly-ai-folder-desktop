import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => process.cwd(), getVersion: () => '4.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

import Database from 'better-sqlite3'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { DIMENSION_CODES, buildSubtreeLikePattern } from '@firefly/shared'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { applySqliteConnectionPragmas } from '../../database/database-service/sqlite-connection-setup'
import {
  CONTROLLED_TAG_EXCLUSION_SQL,
  DirectoryProfileAggregator,
  SUBTREE_DIRS_CTE_SQL,
  buildExclusiveDistributionFromProbeStats,
  getControlledTagExclusionParams
} from '../directory-profile-aggregator'
import type { DirectoryProfileResult } from '../directory-profiler-service'

function createGenesisTestDb(): Database.Database {
  const db = new Database(':memory:')
  applySqliteConnectionPragmas(db)
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('DirectoryProfileAggregator (Ticket 01 Electron ABI 集成验证)', () => {
  let db: Database.Database
  let aggregator: DirectoryProfileAggregator
  let tmpDir: string

  beforeEach(() => {
    db = createGenesisTestDb()
    aggregator = new DirectoryProfileAggregator()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-dir-profile-'))
  })

  afterEach(() => {
    aggregator.resetForTest()
    db.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('Phase 1 互斥分类计数总和严格等于 totalSampled（不受 categoryCounts 重复键与 code/doc 叠加影响）', () => {
    const dist = buildExclusiveDistributionFromProbeStats({
      totalSampled: 18,
      docCount: 7, // 含 3 个 codeCount
      codeCount: 3,
      imageCount: 4,
      videoCount: 2,
      audioCount: 1,
      executableCount: 2,
      installerCount: 2,
      archiveCount: 1,
      shortcutCount: 0,
      otherCount: 1,
      categoryCounts: {
        installer: 2,
        executable: 2,
        doc: 7,
        code: 3
      },
      topExtensions: [],
      durationMs: 12,
      hitTimeBudget: false
    })

    const sum = Object.values(dist).reduce((a, b) => a + b, 0)
    expect(sum).toBe(18)
    expect(dist.document).toBe(4)
    expect(dist.code).toBe(3)
    expect(dist.executable).toBe(2)
  })

  it('hitTimeBudget && totalSampled === 0 返回 cold_start + probeIncomplete=true，绝不误判 empty', async () => {
    const mockProfiler = {
      probeProfile: async (): Promise<DirectoryProfileResult> => ({
        detectedIntent: 'fast_archive',
        confidence: 0,
        stats: {
          totalSampled: 0,
          docCount: 0,
          imageCount: 0,
          videoCount: 0,
          otherCount: 0,
          topExtensions: [],
          durationMs: 255,
          hitTimeBudget: true
        }
      })
    }

    const res = await aggregator.getDirectoryProfileView(tmpDir, 'req-1', {
      db,
      profiler: mockProfiler
    })
    expect(res.errorCode).toBeUndefined()
    expect(res.view?.phase).toBe('cold_start')
    expect(res.view?.probeIncomplete).toBe(true)
    expect(res.view?.dataSource).toBe('probe')
    expect(res.view?.isSampled).toBe(true)
  })

  it('空目录完整探测返回 empty；不存在路径返回 PATH_NOT_FOUND 且 view === undefined', async () => {
    const emptyRes = await aggregator.getDirectoryProfileView(tmpDir, 'req-empty', { db })
    expect(emptyRes.errorCode).toBeUndefined()
    expect(emptyRes.view?.phase).toBe('empty')
    expect(emptyRes.view?.probeIncomplete).toBeUndefined()

    const missingPath = path.join(tmpDir, 'non-existent-dir')
    const missingRes = await aggregator.getDirectoryProfileView(missingPath, 'req-missing', { db })
    expect(missingRes.errorCode).toBe('PATH_NOT_FOUND')
    expect(missingRes.view).toBeUndefined()
  })

  it('EXPLAIN QUERY PLAN 命中 wd 路径索引与 wf 复合索引，且 10,000 文件 / 500 子目录 P95 <= 50ms、芯片计数 === 筛选 totalMatched', async () => {
    const rootPath = 'D:\\BenchmarkRoot'
    const wsId = Number(
      db
        .prepare(`INSERT INTO workspaces (name, path, is_active) VALUES ('bench', ?, 1)`)
        .run(rootPath).lastInsertRowid
    )

    const insertDir = db.prepare(
      `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, ?)`
    )
    const insertFile = db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, size, extension, file_group) VALUES (?, ?, ?, '.pdf', 'document')`
    )
    const insertWf = db.prepare(
      `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, file_size, mtime_ms, is_ignored)
       VALUES (?, ?, ?, ?, ?, 1, 1024, ?, 0)`
    )
    const insertTagPath = db.prepare(
      `INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth) VALUES (?, ?, ?, ?, ?)`
    )
    const insertAncestor = db.prepare(
      `INSERT INTO tag_path_ancestors (path_id, ancestor_code) VALUES (?, ?)`
    )
    const insertFtr = db.prepare(
      `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0.9, 'ai', '2025-05-01T00:00:00Z', '2025-05-01T00:00:00Z')`
    )

    // 准备合法受控标签路径 + 应被排除的 FILE_TYPE 根/子树、fact、_ext.*
    const validPathId = 1
    const fileTypeSelfPathId = 2
    const fileTypeChildPathId = 3
    const extPathId = 4
    const factPathId = 5

    insertTagPath.run(
      validPathId,
      'omw.contract',
      'builtin.content_tags',
      '/builtin.content_tags/omw.contract',
      2
    )
    insertTagPath.run(
      fileTypeSelfPathId,
      DIMENSION_CODES.FILE_TYPE,
      '',
      `/${DIMENSION_CODES.FILE_TYPE}`,
      1
    )
    insertTagPath.run(
      fileTypeChildPathId,
      'omw.pdf_doc',
      DIMENSION_CODES.FILE_TYPE,
      `/${DIMENSION_CODES.FILE_TYPE}/omw.pdf_doc`,
      2
    )
    insertAncestor.run(fileTypeChildPathId, DIMENSION_CODES.FILE_TYPE)
    insertTagPath.run(
      extPathId,
      '_ext.pdf',
      'builtin.content_tags',
      '/builtin.content_tags/_ext.pdf',
      2
    )
    insertTagPath.run(
      factPathId,
      'omw.fact_tag',
      'builtin.content_tags',
      '/builtin.content_tags/omw.fact_tag',
      2
    )

    const seed = db.transaction(() => {
      const dirIds: number[] = []
      dirIds.push(Number(insertDir.run(wsId, rootPath, 'BenchmarkRoot').lastInsertRowid))
      for (let d = 1; d < 500; d++) {
        const subPath = `${rootPath}\\sub_${String(d).padStart(3, '0')}`
        dirIds.push(Number(insertDir.run(wsId, subPath, `sub_${d}`).lastInsertRowid))
      }

      // 构造 10,000 个文件（每目录 20 个）
      const baseMs = new Date('2025-05-01T00:00:00Z').getTime()
      for (let i = 0; i < 10_000; i++) {
        const dirIdx = i % dirIds.length
        const dirId = dirIds[dirIdx]
        const fp = `fp_${i}`
        const fname = `contract_${i}.pdf`
        const fpath = `${rootPath}\\sub_${String(dirIdx).padStart(3, '0')}\\${fname}`
        insertFile.run(fp, `合同_${i}`, 2048)
        insertWf.run(fp, wsId, dirId, fpath, fname, baseMs + i * 1000)

        // 前 650 个文件打上有效受控标签（覆盖 > 500 截断边界）
        if (i < 650) {
          insertFtr.run(fp, 'omw.contract', 'builtin.content_tags', validPathId, 'ai')
        }
        // 前 1000 个文件打上应被排除的噪声标签
        if (i < 1000) {
          insertFtr.run(
            fp,
            DIMENSION_CODES.FILE_TYPE,
            DIMENSION_CODES.FILE_TYPE,
            fileTypeSelfPathId,
            'ai'
          )
          insertFtr.run(fp, 'omw.pdf_doc', DIMENSION_CODES.FILE_TYPE, fileTypeChildPathId, 'ai')
          insertFtr.run(fp, '_ext.pdf', 'builtin.content_tags', extPathId, 'ai')
          insertFtr.run(fp, 'omw.fact_tag', 'builtin.content_tags', factPathId, 'fact')
        }
      }
    })
    seed()
    db.exec('ANALYZE')

    // 1. EXPLAIN QUERY PLAN 断言：
    //    (a) 子树计数/分布查询双双命中 wd 路径覆盖索引与 wf 复合覆盖索引 idx_workspace_files_dir_state_mtime
    const likePattern = buildSubtreeLikePattern(rootPath)
    const [ftSelf, ftAnc] = getControlledTagExclusionParams()
    const countsEqpRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         ${SUBTREE_DIRS_CTE_SQL}
         SELECT COUNT(1), SUM(CASE WHEN wf.is_analyzed = 1 THEN 1 ELSE 0 END)
         FROM workspace_files wf
         JOIN sub ON wf.directory_id = sub.id
         WHERE wf.is_ignored = 0`
      )
      .all(rootPath, likePattern) as Array<{ detail: string }>
    const countsEqpText = countsEqpRows.map(r => r.detail).join('\n')
    expect(countsEqpText).toMatch(/workspace_directories USING (?:COVERING )?INDEX/)
    expect(countsEqpText).toMatch(/idx_workspace_files_dir_state_mtime/)

    //    (b) TopTags 联查同样命中 wd 路径索引与 wf 索引（零全表 SCAN wf）
    const eqpRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         ${SUBTREE_DIRS_CTE_SQL}
         SELECT ftr.tag_code, COUNT(DISTINCT wf.id)
         FROM workspace_files wf
         JOIN sub ON wf.directory_id = sub.id
         JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
         JOIN tag_paths tp ON tp.path_id = ftr.path_id
         WHERE wf.is_ignored = 0
           AND wf.is_analyzed = 1
           AND ${CONTROLLED_TAG_EXCLUSION_SQL}
         GROUP BY ftr.tag_code, ftr.via_parent_code, tp.code_path
         LIMIT 5`
      )
      .all(rootPath, likePattern, ftSelf, ftAnc) as Array<{ detail: string }>

    const eqpText = eqpRows.map(r => r.detail).join('\n')
    expect(eqpText).toMatch(/workspace_directories USING (?:COVERING )?INDEX/)
    expect(eqpText).toMatch(/SEARCH wf USING (?:COVERING )?INDEX/)
    expect(eqpText).not.toMatch(/SCAN wf/)

    // 2. 正确性断言：根目录恰计一次（totalFileCount === 10000）、排除谓词生效、芯片计数 === 筛选 totalMatched
    const profileRes = await aggregator.getDirectoryProfileView(rootPath, 'req-bench', {
      db,
      locale: 'zh-CN',
      forceRefresh: true
    })
    expect(profileRes.errorCode).toBeUndefined()
    expect(profileRes.view?.phase).toBe('evolved')
    expect(profileRes.view?.totalFileCount).toBe(10_000)
    expect(profileRes.view?.analyzedFileCount).toBe(10_000)
    expect(profileRes.view?.topTags.length).toBe(1)
    expect(profileRes.view?.topTags[0].tagCode).toBe('omw.contract')
    expect(profileRes.view?.topTags[0].fileCount).toBe(650)

    const filterRes = aggregator.filterDirectoryFilesByTag(
      {
        dirPath: rootPath,
        tagCode: 'omw.contract',
        viaParentCode: 'builtin.content_tags',
        codePath: '/builtin.content_tags/omw.contract'
      },
      { db }
    )
    expect(filterRes.totalMatched).toBe(650)
    expect(filterRes.items.length).toBe(500)
    expect(filterRes.truncated).toBe(true)

    // 3. 性能基准：20 次采样 P95 <= 50ms
    const aggTimes: number[] = []
    const filterTimes: number[] = []
    for (let k = 0; k < 20; k++) {
      const t0 = performance.now()
      await aggregator.getDirectoryProfileView(rootPath, `req-p95-${k}`, {
        db,
        locale: 'zh-CN',
        forceRefresh: true
      })
      aggTimes.push(performance.now() - t0)

      const t1 = performance.now()
      aggregator.filterDirectoryFilesByTag(
        {
          dirPath: rootPath,
          tagCode: 'omw.contract',
          viaParentCode: 'builtin.content_tags',
          codePath: '/builtin.content_tags/omw.contract'
        },
        { db }
      )
      filterTimes.push(performance.now() - t1)
    }
    aggTimes.sort((a, b) => a - b)
    filterTimes.sort((a, b) => a - b)
    const aggP95 = aggTimes[Math.floor(aggTimes.length * 0.95)]
    const filterP95 = filterTimes[Math.floor(filterTimes.length * 0.95)]
    expect(aggP95).toBeLessThanOrEqual(50)
    expect(filterP95).toBeLessThanOrEqual(50)
  })

  it('invalidateDirectoryCaches 支持向上祖先链与向下子孙双向失效并递增 dirEpoch', () => {
    const parent = 'D:\\Root'
    const child = 'D:\\Root\\Sub'
    expect(aggregator.getDirectoryEpoch(parent)).toBe(0)
    expect(aggregator.getDirectoryEpoch(child)).toBe(0)

    aggregator.invalidateDirectoryCaches(child, 'up', { emitProfileUpdate: false })
    expect(aggregator.getDirectoryEpoch(child)).toBe(1)
    expect(aggregator.getDirectoryEpoch(parent)).toBe(1)

    aggregator.invalidateDirectoryCaches(parent, 'down', { emitProfileUpdate: false })
    expect(aggregator.getDirectoryEpoch(parent)).toBe(2)
    expect(aggregator.getDirectoryEpoch(child)).toBe(2)
  })
})
