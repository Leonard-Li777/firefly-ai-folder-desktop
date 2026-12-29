import '@test/mocks/electron-mock'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { VirtualDirectoryService } from '../VirtualDirectoryService'
import {
  enqueueVirtualDirectoryDelta,
  flushVirtualDirectoryDelta,
  registerBeforeQuitDeltaFlush,
  organizeTaskRegistry,
  releaseTask
} from '../../../../main/ipc-handlers/virtual-directory-organize-ipc'

function createInMemoryVdirDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE workspaces (
      workspace_id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE virtual_directories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      strategy TEXT NOT NULL DEFAULT 'ai',
      source TEXT NOT NULL DEFAULT 'ai',
      icon TEXT,
      perspective TEXT,
      rationale TEXT,
      source_analyzed_directory_id TEXT,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE virtual_directory_files (
      virtual_directory_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (virtual_directory_id, file_id, relative_path),
      FOREIGN KEY (virtual_directory_id) REFERENCES virtual_directories(id) ON DELETE CASCADE,
      FOREIGN KEY (file_id) REFERENCES workspace_files(id) ON DELETE CASCADE
    ) WITHOUT ROWID;
  `)

  db.prepare('INSERT INTO workspaces (workspace_id, path) VALUES (1, ?)').run('D:/ws')
  db.prepare('INSERT INTO virtual_directories (id, workspace_id, name) VALUES (10, 1, ?)').run(
    '测试目录'
  )
  const insFile = db.prepare(
    'INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name) VALUES (?, 1, ?, ?, ?)'
  )
  insFile.run(1, 'fp-1', 'D:/ws/b.txt', 'b.txt')
  insFile.run(2, 'fp-2', 'D:/ws/c.txt', 'c.txt')
  insFile.run(3, 'fp-3', 'D:/ws/report.keep', 'report.keep')
  return db
}

describe('VirtualDirectoryService.upsertDirectoryFilesBatch (Ticket 02)', () => {
  let db: Database.Database
  let service: VirtualDirectoryService

  beforeEach(() => {
    db = createInMemoryVdirDb()
    service = new VirtualDirectoryService(db)
  })

  afterEach(() => {
    db.close()
  })

  it('过滤幽灵 fileId 并补齐指纹，正常写入有效行', async () => {
    const res = await service.upsertDirectoryFilesBatch(10, [
      { fileId: 1, relativePath: '文档/b.txt' },
      { fileId: 9999, relativePath: '文档/ghost.txt' }
    ])

    expect(res.upsertedCount).toBe(1)
    expect(res.skippedGhostFileIds).toEqual([9999])

    const rows = db
      .prepare(
        'SELECT file_id, file_fingerprint, relative_path FROM virtual_directory_files WHERE virtual_directory_id = 10'
      )
      .all() as Array<{ file_id: number; file_fingerprint: string; relative_path: string }>
    expect(rows).toEqual([{ file_id: 1, file_fingerprint: 'fp-1', relative_path: '文档/b.txt' }])
  })

  it('replaceFileIds 移出清理：仅删除目标 fileId 的失效行，保留其他文件', async () => {
    await service.upsertDirectoryFilesBatch(10, [
      { fileId: 1, relativePath: 'A/b.txt' },
      { fileId: 2, relativePath: 'B/c.txt' }
    ])

    const res = await service.upsertDirectoryFilesBatch(10, [], {
      replaceFileIds: [1]
    })

    expect(res.deletedCount).toBe(1)
    const rows = db
      .prepare('SELECT file_id, relative_path FROM virtual_directory_files ORDER BY file_id')
      .all() as Array<{ file_id: number; relative_path: string }>
    expect(rows).toEqual([{ file_id: 2, relative_path: 'B/c.txt' }])
  })

  it('先迁后差：预置反斜杠旧行 a\\b.txt 提交 a/b.txt 时仅留唯一行且保留 meta 与 created_at', async () => {
    const originalCreatedAt = '2025-01-01T00:00:00.000Z'
    const originalMeta = JSON.stringify({ pinned: true })
    db.prepare(
      `INSERT INTO virtual_directory_files
         (virtual_directory_id, file_id, file_fingerprint, relative_path, meta, created_at)
       VALUES (10, 1, 'fp-1', ?, ?, ?)`
    ).run('a\\b.txt', originalMeta, originalCreatedAt)

    const res = await service.upsertDirectoryFilesBatch(
      10,
      [{ fileId: 1, relativePath: 'a/b.txt' }],
      { replaceFileIds: [1] }
    )

    expect(res.migratedBackslashCount).toBe(1)
    const rows = db
      .prepare(
        'SELECT relative_path, meta, created_at FROM virtual_directory_files WHERE file_id = 1'
      )
      .all() as Array<{ relative_path: string; meta: string; created_at: string }>
    expect(rows).toEqual([
      {
        relative_path: 'a/b.txt',
        meta: originalMeta,
        created_at: originalCreatedAt
      }
    ])
  })

  it('双形态共存夹具：a\\b.txt 与 a/b.txt 共存时提交 a/b.txt 不触发 PK 冲突并保留既有 meta/created_at', async () => {
    const slashCreatedAt = '2025-02-02T00:00:00.000Z'
    const slashMeta = JSON.stringify({ source: 'slash' })
    db.prepare(
      `INSERT INTO virtual_directory_files
         (virtual_directory_id, file_id, file_fingerprint, relative_path, meta, created_at)
       VALUES (10, 1, 'fp-1', 'a\\b.txt', '{"source":"backslash"}', '2025-01-01T00:00:00.000Z')`
    ).run()
    db.prepare(
      `INSERT INTO virtual_directory_files
         (virtual_directory_id, file_id, file_fingerprint, relative_path, meta, created_at)
       VALUES (10, 1, 'fp-1', 'a/b.txt', ?, ?)`
    ).run(slashMeta, slashCreatedAt)

    const res = await service.upsertDirectoryFilesBatch(
      10,
      [{ fileId: 1, relativePath: 'a/b.txt' }],
      { replaceFileIds: [1] }
    )

    expect(res.migratedBackslashCount).toBe(1)
    const rows = db
      .prepare(
        'SELECT relative_path, meta, created_at FROM virtual_directory_files WHERE file_id = 1'
      )
      .all() as Array<{ relative_path: string; meta: string; created_at: string }>
    expect(rows).toEqual([
      {
        relative_path: 'a/b.txt',
        meta: slashMeta,
        created_at: slashCreatedAt
      }
    ])
  })

  it('精确 .keep 过滤：真实文件 report.keep 被差量清理，空目录 .keep 锚点（含 / 与 \\）完整保留', async () => {
    db.prepare(
      `INSERT INTO virtual_directory_files
         (virtual_directory_id, file_id, file_fingerprint, relative_path, meta, created_at)
       VALUES
         (10, 3, 'fp-3', '旧目录/report.keep', '{}', '2025-01-01T00:00:00.000Z'),
         (10, 3, 'fp-3', '空目录A/.keep', '{}', '2025-01-01T00:00:00.000Z'),
         (10, 3, 'fp-3', '空目录B\\.keep', '{}', '2025-01-01T00:00:00.000Z'),
         (10, 3, 'fp-3', '.keep', '{}', '2025-01-01T00:00:00.000Z')`
    ).run()

    await service.upsertDirectoryFilesBatch(
      10,
      [{ fileId: 3, relativePath: '新目录/report.keep' }],
      { replaceFileIds: [3] }
    )

    const rows = db
      .prepare(
        'SELECT relative_path FROM virtual_directory_files WHERE file_id = 3 ORDER BY relative_path'
      )
      .all() as Array<{ relative_path: string }>
    expect(rows.map(r => r.relative_path)).toEqual([
      '.keep',
      '新目录/report.keep',
      '空目录A/.keep',
      '空目录B\\.keep'
    ])
  })

  it('hasExplicitMeta=true 显式覆盖 meta，而 hasExplicitMeta=false 保留原 meta', async () => {
    await service.upsertDirectoryFilesBatch(10, [
      { fileId: 1, relativePath: 'A/b.txt', meta: '{"k":"v1"}', hasExplicitMeta: true }
    ])
    await service.upsertDirectoryFilesBatch(10, [
      { fileId: 1, relativePath: 'A/b.txt', meta: '{"k":"v2"}', hasExplicitMeta: false }
    ])
    const row1 = db.prepare('SELECT meta FROM virtual_directory_files WHERE file_id = 1').get() as {
      meta: string
    }
    expect(row1.meta).toBe('{"k":"v1"}')

    await service.upsertDirectoryFilesBatch(10, [
      { fileId: 1, relativePath: 'A/b.txt', meta: '{"k":"v3"}', hasExplicitMeta: true }
    ])
    const row2 = db.prepare('SELECT meta FROM virtual_directory_files WHERE file_id = 1').get() as {
      meta: string
    }
    expect(row2.meta).toBe('{"k":"v3"}')
  })

  it('主进程 300ms 尾沿防抖合并：replaceFileIds 取并集、按 fileId 取最新版映射，flush 立即刷盘', async () => {
    const p1 = enqueueVirtualDirectoryDelta(
      {
        virtualDirectoryId: 10,
        files: [{ fileId: 1, relativePath: '旧目录/b.txt' }],
        replaceFileIds: [1]
      },
      300,
      service
    )
    const p2 = enqueueVirtualDirectoryDelta(
      {
        virtualDirectoryId: 10,
        files: [
          { fileId: 1, relativePath: '新目录/b.txt' },
          { fileId: 2, relativePath: '目录B/c.txt' }
        ],
        replaceFileIds: [1, 2]
      },
      300,
      service
    )

    await flushVirtualDirectoryDelta(10, service)
    await Promise.all([p1, p2])

    const rows = db
      .prepare('SELECT file_id, relative_path FROM virtual_directory_files ORDER BY file_id')
      .all() as Array<{ file_id: number; relative_path: string }>
    expect(rows).toEqual([
      { file_id: 1, relative_path: '新目录/b.txt' },
      { file_id: 2, relative_path: '目录B/c.txt' }
    ])
  })

  it('before-quit 异步刷盘防重入：有挂起差量时先 preventDefault 刷盘后再 app.quit()', async () => {
    let beforeQuitCb: ((event: { preventDefault: () => void }) => void) | null = null
    const quitMock = vi.fn()
    const mockApp = {
      on: vi.fn((evt: string, cb: any) => {
        if (evt === 'before-quit') beforeQuitCb = cb
      }),
      quit: quitMock
    }

    registerBeforeQuitDeltaFlush(mockApp as any, 3000, service)
    const pendingPromise = enqueueVirtualDirectoryDelta(
      {
        virtualDirectoryId: 10,
        files: [{ fileId: 1, relativePath: '退出前/b.txt' }],
        replaceFileIds: [1]
      },
      10000,
      service
    )

    const preventDefault = vi.fn()
    beforeQuitCb!({ preventDefault })
    // 再次触发 before-quit 应因 isQuitting 防重入不重复 preventDefault
    const preventDefault2 = vi.fn()
    beforeQuitCb!({ preventDefault: preventDefault2 })

    await pendingPromise
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(preventDefault2).toHaveBeenCalledTimes(0)
    expect(quitMock).toHaveBeenCalledTimes(1)

    const rows = db
      .prepare('SELECT file_id, relative_path FROM virtual_directory_files WHERE file_id = 1')
      .all() as Array<{ file_id: number; relative_path: string }>
    expect(rows).toEqual([{ file_id: 1, relative_path: '退出前/b.txt' }])
  })

  it('releaseTask(taskId, expectedEpoch) 仅在 epoch 精确匹配时释放任务，防旧任务误删新任务', () => {
    organizeTaskRegistry.set('t-epoch', {
      taskId: 't-epoch',
      ownerWebContentsId: 1,
      epoch: 2,
      status: 'running',
      abortController: new AbortController(),
      resumeResolve: null
    })
    expect(releaseTask('t-epoch', 1)).toBe(false)
    expect(organizeTaskRegistry.has('t-epoch')).toBe(true)
    expect(releaseTask('t-epoch', 2)).toBe(true)
    expect(organizeTaskRegistry.has('t-epoch')).toBe(false)
  })
})
