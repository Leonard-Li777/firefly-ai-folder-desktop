import '@test/mocks/electron-mock'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ConflictResolver, isSamePhysicalFileBigInt } from '../ConflictResolver'
import { OrganizeRealDirectoryService } from '../index'

describe('Ticket 04: 物理导出轻量化、平台归一化冲突检测与 bigint dev+ino 幂等取消', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'firefly-export-t04-'))
  })

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  })

  it('ConflictResolver 批内同名/大小写碰撞检测与 O(N) skip/rename 解决', async () => {
    const resolver = new ConflictResolver()
    const f1 = path.join(tmpDir, 'src1.txt')
    const f2 = path.join(tmpDir, 'src2.txt')
    await fsp.writeFile(f1, 'alpha')
    await fsp.writeFile(f2, 'beta')

    const targetDir = path.join(tmpDir, 'out')
    await fsp.mkdir(targetDir, { recursive: true })

    const ops = [
      {
        fileId: 1,
        oldPath: f1,
        newPath: path.join(targetDir, 'Report.txt'),
        smartName: 'Report.txt'
      },
      {
        fileId: 2,
        oldPath: f2,
        newPath: path.join(targetDir, process.platform === 'linux' ? 'Report.txt' : 'report.txt'),
        smartName: 'report.txt'
      }
    ]

    const conflicts = await resolver.detectConflicts(ops)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].newFile.path).toBe(f2)

    const skipped = await resolver.resolveConflicts(
      ops.map(o => ({ ...o })),
      conflicts,
      { action: 'skip', applyToAll: true },
      async p => p
    )
    expect(skipped).toHaveLength(1)
    expect(skipped[0].fileId).toBe(1)

    const renamed = await resolver.resolveConflicts(
      ops.map(o => ({ ...o })),
      conflicts,
      { action: 'rename', applyToAll: true, renamePattern: 'number' },
      async p => p
    )
    expect(renamed).toHaveLength(2)
    expect(renamed[1].newPath).not.toBe(renamed[0].newPath)
    expect(renamed[1].newPath).toContain('(1)')
  })

  it('isSamePhysicalFileBigInt 同物理文件硬链接返回 true，同大小不同物理文件返回 false', async () => {
    const src = path.join(tmpDir, 'origin.txt')
    const link = path.join(tmpDir, 'hardlink.txt')
    const diff = path.join(tmpDir, 'different.txt')
    await fsp.writeFile(src, 'same-size-content')
    await fsp.writeFile(diff, 'same-size-content')
    await fsp.link(src, link)

    expect(await isSamePhysicalFileBigInt(src, link)).toBe(true)
    expect(await isSamePhysicalFileBigInt(src, diff)).toBe(false)
  })

  it('exportVirtualDirectoryById 支持按批进度上报与 AbortSignal 取消返回 cancelled/exportedFiles/remainingFiles', async () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE workspaces (path TEXT, workspace_config TEXT);
      CREATE TABLE workspace_files (id INTEGER PRIMARY KEY, path TEXT, name TEXT);
      CREATE TABLE files (file_fingerprint TEXT PRIMARY KEY, smart_name TEXT);
      CREATE TABLE virtual_directory_files (virtual_directory_id INTEGER, file_id INTEGER, file_fingerprint TEXT, relative_path TEXT);
    `)
    db.prepare('INSERT INTO workspaces (path, workspace_config) VALUES (?, ?)').run(tmpDir, '{}')

    const insertWf = db.prepare('INSERT INTO workspace_files (id, path, name) VALUES (?, ?, ?)')
    const insertF = db.prepare('INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)')
    const insertVdf = db.prepare(
      'INSERT INTO virtual_directory_files (virtual_directory_id, file_id, file_fingerprint, relative_path) VALUES (?, ?, ?, ?)'
    )

    for (let i = 1; i <= 5; i++) {
      const p = path.join(tmpDir, `item_${i}.txt`)
      await fsp.writeFile(p, `body-${i}`)
      insertWf.run(i, p, `item_${i}.txt`)
      insertF.run(`fp_${i}`, `item_${i}.txt`)
      insertVdf.run(1, i, `fp_${i}`, `cat/item_${i}.txt`)
    }

    const service = new OrganizeRealDirectoryService(db)
    const ac = new AbortController()
    let movedCalls = 0
    ;(service as any).fileOperationManager = {
      ensureDirectoryExists: async () => {},
      organizeFileWithHardlinks: async (op: any) => {
        movedCalls++
        if (movedCalls === 2) {
          ac.abort()
        }
        return {
          fileId: op.fileId,
          oldPath: op.oldPath,
          newPath: op.newPath,
          inode: 1,
          success: true
        }
      }
    }

    const res = await service.exportVirtualDirectoryById(1, tmpDir, {
      signal: ac.signal
    })

    expect(res.status).toBe('cancelled')
    expect(res.exportedFiles).toBe(2)
    expect(res.remainingFiles).toBe(3)
    expect(res.errors).toEqual([])
    db.close()
  })
})
