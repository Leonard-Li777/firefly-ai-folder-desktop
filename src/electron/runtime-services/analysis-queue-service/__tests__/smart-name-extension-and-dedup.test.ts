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
import { GENESIS_V1_SCHEMA } from '../../database/database'
import {
  ensureSmartNameExtension,
  resolveUniqueSmartNameWithDb
} from '../../database/dao/file-dao/smart-name-unique'
import { WriteSetBatchDispatcher } from '../worker-orchestrator/write-set-batch-dispatcher'
import type { AnalysisWriteSet } from '../worker-orchestrator/protocol'

function seedWorkspaceAndQueue(
  db: Database.Database,
  opts: {
    workspacePath: string
    filePath: string
    fileName: string
    size: number
    mtimeMs: number
  }
): { workspaceId: number; workspaceFileId: number; queueId: number } {
  db.prepare(`INSERT OR IGNORE INTO workspaces (name, path, is_active) VALUES (?, ?, 1)`).run(
    path.basename(opts.workspacePath),
    opts.workspacePath
  )
  const wsRow = db
    .prepare(`SELECT workspace_id FROM workspaces WHERE path = ?`)
    .get(opts.workspacePath) as { workspace_id: number }
  const workspaceId = wsRow.workspace_id

  db.prepare(
    `INSERT OR IGNORE INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, 'root')`
  ).run(workspaceId, opts.workspacePath)
  const dirRow = db
    .prepare(`SELECT id FROM workspace_directories WHERE workspace_id = ? AND path = ?`)
    .get(workspaceId, opts.workspacePath) as { id: number }

  const wfRes = db
    .prepare(
      `INSERT INTO workspace_files
         (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, file_size, mtime_ms)
       VALUES (NULL, ?, ?, ?, ?, 0, ?, ?)`
    )
    .run(workspaceId, dirRow.id, opts.filePath, opts.fileName, opts.size, opts.mtimeMs)
  const workspaceFileId = Number(wfRes.lastInsertRowid)
  const qRes = db
    .prepare(
      `INSERT INTO analysis_queue (item_id, item_type, task_type, status, claimed_at)
       VALUES (?, 'file', 'analysis', 'analyzing', CURRENT_TIMESTAMP)`
    )
    .run(workspaceFileId)
  return { workspaceId, workspaceFileId, queueId: Number(qRes.lastInsertRowid) }
}

describe('ensureSmartNameExtension', () => {
  it('为缺失扩展名的智能文件名自动补全扩展名', () => {
    expect(ensureSmartNameExtension('橘猫', '.jpg', 'IMG_001.jpg')).toBe('橘猫.jpg')
    expect(ensureSmartNameExtension('日落风景', 'png', 'IMG_002.png')).toBe('日落风景.png')
  })

  it('大小写不敏感去重并避免重复扩展名', () => {
    expect(ensureSmartNameExtension('橘猫.JPG', '.jpg', 'IMG_001.jpg')).toBe('橘猫.jpg')
    expect(ensureSmartNameExtension('照片.jpg.jpg', '.jpg', 'IMG_001.jpg')).toBe('照片.jpg')
    expect(ensureSmartNameExtension('照片.jpg..jpg', '.jpg', 'IMG_001.jpg')).toBe('照片.jpg')
  })

  it('保留文件名主干中的正常点号', () => {
    expect(ensureSmartNameExtension('报告 v1.2', '.pdf', 'report.pdf')).toBe('报告 v1.2.pdf')
    expect(ensureSmartNameExtension('Node.js 指南', '.md', 'guide.md')).toBe('Node.js 指南.md')
  })

  it('无扩展名文件类型时保持原清洗名', () => {
    expect(ensureSmartNameExtension('纯文本说明', '', 'README')).toBe('纯文本说明')
  })

  it('防御仅含扩展名或尾随点号的非法词干输入', () => {
    expect(ensureSmartNameExtension('.png', '.png', 'fallback.png')).toBe('fallback.png')
    expect(ensureSmartNameExtension('报告.', '.pdf', 'report.pdf')).toBe('报告.pdf')
    expect(ensureSmartNameExtension('算法笔记', '.c++', 'main.c++')).toBe('算法笔记.c++')
    expect(ensureSmartNameExtension('算法笔记.C++', '.c++', 'main.c++')).toBe('算法笔记.c++')
  })
})

describe('WriteSetBatchDispatcher machineSmartName 扩展名补全与同工作区重名去重', () => {
  let tmpDir: string
  let db: Database.Database

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-smartname-dedup-'))
    db = new Database(':memory:')
    db.exec(GENESIS_V1_SCHEMA)
  })

  afterEach(() => {
    db.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('同批次同工作区多个相同无扩展名 machineSmartName 自动补扩展名并编号去重，跨工作区隔离', async () => {
    const ws1Dir = path.join(tmpDir, 'ws1')
    const ws2Dir = path.join(tmpDir, 'ws2')
    fs.mkdirSync(ws1Dir, { recursive: true })
    fs.mkdirSync(ws2Dir, { recursive: true })
    const f1 = path.join(ws1Dir, 'a.jpg')
    const f2 = path.join(ws1Dir, 'b.jpg')
    const f3 = path.join(ws2Dir, 'c.jpg')
    fs.writeFileSync(f1, 'img-a')
    fs.writeFileSync(f2, 'img-b')
    fs.writeFileSync(f3, 'img-c')
    const s1 = fs.statSync(f1)
    const s2 = fs.statSync(f2)
    const s3 = fs.statSync(f3)

    const seed1 = seedWorkspaceAndQueue(db, {
      workspacePath: ws1Dir,
      filePath: f1,
      fileName: 'a.jpg',
      size: s1.size,
      mtimeMs: s1.mtimeMs
    })
    const seed2 = seedWorkspaceAndQueue(db, {
      workspacePath: ws1Dir,
      filePath: f2,
      fileName: 'b.jpg',
      size: s2.size,
      mtimeMs: s2.mtimeMs
    })
    const seed3 = seedWorkspaceAndQueue(db, {
      workspacePath: ws2Dir,
      filePath: f3,
      fileName: 'c.jpg',
      size: s3.size,
      mtimeMs: s3.mtimeMs
    })

    const dispatcher = new WriteSetBatchDispatcher(
      { getDb: () => db },
      { tailHookDebounceMs: 10_000 }
    )
    const makeWs = (
      seed: { workspaceId: number; workspaceFileId: number; queueId: number },
      fp: string,
      filePath: string,
      fileName: string,
      stat: fs.Stats
    ): AnalysisWriteSet => ({
      queueId: seed.queueId,
      guard: {
        workspaceFileId: seed.workspaceFileId,
        workspaceId: seed.workspaceId,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      },
      fileFingerprint: fp,
      workspaceFileId: seed.workspaceFileId,
      physicalPath: filePath,
      fileName,
      machineSmartName: { smartName: '橘猫', source: 'machine' },
      filesUpdate: { extension: '.jpg', size: stat.size },
      queueUpdate: { status: 'completed', progress: 100 }
    })

    const acks = await dispatcher.executeBatch([
      makeWs(seed1, 'fp-cat-1', f1, 'a.jpg', s1),
      makeWs(seed2, 'fp-cat-2', f2, 'b.jpg', s2),
      makeWs(seed3, 'fp-cat-3', f3, 'c.jpg', s3)
    ])

    expect(acks.every(a => a.result === 'ok')).toBe(true)

    const r1 = db
      .prepare(`SELECT smart_name, raw_smart_name FROM files WHERE file_fingerprint = ?`)
      .get('fp-cat-1') as { smart_name: string; raw_smart_name: string }
    const r2 = db
      .prepare(`SELECT smart_name, raw_smart_name FROM files WHERE file_fingerprint = ?`)
      .get('fp-cat-2') as { smart_name: string; raw_smart_name: string }
    const r3 = db
      .prepare(`SELECT smart_name, raw_smart_name FROM files WHERE file_fingerprint = ?`)
      .get('fp-cat-3') as { smart_name: string; raw_smart_name: string }

    expect(r1.smart_name).toBe('橘猫.jpg')
    expect(r2.smart_name).toBe('橘猫 (1).jpg')
    expect(r2.raw_smart_name).toBe('橘猫.jpg')
    expect(r3.smart_name).toBe('橘猫.jpg')

    // 直接验证 resolveUniqueSmartNameWithDb 对已有冲突继续顺延编号，且支持超过 100 次冲突无界递增
    expect(resolveUniqueSmartNameWithDb(db, '橘猫.jpg', 'fp-cat-new', seed1.workspaceId)).toBe(
      '橘猫 (2).jpg'
    )
    const manyReserved = new Set<string>(['橘猫.jpg'])
    for (let i = 1; i <= 105; i++) {
      manyReserved.add(`橘猫 (${i}).jpg`)
    }
    expect(
      resolveUniqueSmartNameWithDb(db, '橘猫.jpg', 'fp-cat-106', seed1.workspaceId, manyReserved)
    ).toBe('橘猫 (106).jpg')
    // 同批次同指纹 Map 预占不得触发自碰撞
    const selfMap = new Map<string, string>([['独一无二.jpg', 'fp-self']])
    expect(
      resolveUniqueSmartNameWithDb(db, '独一无二.jpg', 'fp-self', seed1.workspaceId, selfMap)
    ).toBe('独一无二.jpg')
  })
})
