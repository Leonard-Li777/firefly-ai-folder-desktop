import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import type { AnalysisQueueItem } from '@firefly/types'

vi.mock('electron', () => {
  const mockApp = {
    getPath: vi.fn(() => '/tmp/mock-user-data'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  }
  return {
    default: { app: mockApp, ipcMain: { on: vi.fn(), handle: vi.fn() } },
    app: mockApp,
    ipcMain: { on: vi.fn(), handle: vi.fn() }
  }
})

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private _store: Record<string, any> = {}
    get(key: string, def?: any) {
      return this._store[key] ?? def
    }
    set(key: string, val: any) {
      this._store[key] = val
    }
    onDidChange() {}
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

vi.mock('../../workspace/workspace-admission-service', () => ({
  workspaceAdmissionService: {
    shouldAdmitFile: vi.fn(() => true)
  }
}))

vi.mock('../../analysis/analysis-ignore-service', () => ({
  shouldIgnoreFile: vi.fn(() => false)
}))

import { databaseService } from '../../database/database-service'
import { QueueDao } from '../../database/dao/queue-dao'
import { QueueManager, compareQueueItems, pickNextPending } from '../queue-manager'
import type { EnqueueInput } from '../types'

function makeQueueItem(overrides: Partial<AnalysisQueueItem>): AnalysisQueueItem {
  return {
    id: 1,
    workspaceId: 1,
    path: 'D:\\ws\\a.txt',
    name: 'a.txt',
    size: 100,
    type: '.txt',
    itemType: 'file',
    taskType: 'analysis',
    status: 'pending',
    addedAt: 1000,
    updatedAt: 1000,
    progress: 0,
    ...overrides
  }
}

function createInMemoryQueueDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspaces (
      workspace_id INTEGER PRIMARY KEY,
      is_active INTEGER NOT NULL DEFAULT 1,
      workspace_config TEXT NOT NULL DEFAULT '{"status":"ready"}'
    );
    CREATE TABLE workspace_directories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      is_analyzed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      file_fingerprint TEXT,
      is_analyzed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      extension TEXT,
      is_hit INTEGER DEFAULT 0,
      last_hit_at TEXT
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      analysis_stats TEXT
    );
    CREATE TABLE analysis_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER,
      item_type TEXT NOT NULL DEFAULT 'file',
      task_type TEXT NOT NULL DEFAULT 'analysis',
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 0,
      progress INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      result TEXT,
      claimed_at TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT,
      updated_at TEXT,
      meta TEXT
    );
  `)
  db.prepare(
    `INSERT INTO workspaces (workspace_id, is_active, workspace_config) VALUES (1, 1, '{"status":"ready"}')`
  ).run()
  return db
}

describe('文件分析列表进入排序：文件排最前，目录排最后', () => {
  describe('compareQueueItems 与 pickNextPending', () => {
    it('目录 id 更小时，文件仍应排在目录前面', () => {
      const dirEarly = makeQueueItem({
        id: 1,
        itemType: 'directory',
        path: 'D:\\ws\\sub',
        name: 'sub',
        type: ''
      })
      const fileLate = makeQueueItem({
        id: 10,
        itemType: 'file',
        path: 'D:\\ws\\a.txt',
        name: 'a.txt'
      })
      const fileLater = makeQueueItem({
        id: 12,
        itemType: 'file',
        path: 'D:\\ws\\b.txt',
        name: 'b.txt'
      })
      const dirLate = makeQueueItem({
        id: 2,
        itemType: 'directory',
        path: 'D:\\ws\\sub2',
        name: 'sub2',
        type: ''
      })

      const sorted = [dirLate, fileLater, dirEarly, fileLate].sort(compareQueueItems)
      expect(sorted.map(i => i.id)).toEqual([10, 12, 1, 2])
    })

    it('pickNextPending 优先选取 pending 文件而非更早入队的 pending 目录', () => {
      const items = [
        makeQueueItem({ id: 1, itemType: 'directory', status: 'pending', name: 'dir1' }),
        makeQueueItem({ id: 2, itemType: 'file', status: 'completed', name: 'done.txt' }),
        makeQueueItem({ id: 5, itemType: 'file', status: 'pending', name: 'b.txt' }),
        makeQueueItem({ id: 3, itemType: 'file', status: 'pending', name: 'a.txt' })
      ]
      expect(pickNextPending(items)?.id).toBe(3)
    })

    it('同类型按 priority 降序，高优先级目录仍排在普通文件之后', () => {
      const highPriDir = makeQueueItem({ id: 1, itemType: 'directory', name: 'dirHigh', type: '' })
      ;(highPriDir as any).priority = 100
      const normalFile = makeQueueItem({ id: 2, itemType: 'file', name: 'normal.txt' })
      ;(normalFile as any).priority = 0
      const highPriFile = makeQueueItem({ id: 3, itemType: 'file', name: 'urgent.txt' })
      ;(highPriFile as any).priority = 100

      const sorted = [highPriDir, normalFile, highPriFile].sort(compareQueueItems)
      expect(sorted.map(i => i.name)).toEqual(['urgent.txt', 'normal.txt', 'dirHigh'])
      expect(pickNextPending(sorted)?.name).toBe('urgent.txt')
    })

    it('仅剩 pending 目录时按 id 升序选取', () => {
      const items = [
        makeQueueItem({ id: 8, itemType: 'directory', status: 'pending', name: 'dir8' }),
        makeQueueItem({ id: 4, itemType: 'directory', status: 'pending', name: 'dir4' })
      ]
      expect(pickNextPending(items)?.id).toBe(4)
    })
  })

  describe('QueueManager.addItems 排序与分批入队', () => {
    let memDb: Database.Database
    let dao: QueueDao
    let qm: QueueManager

    beforeEach(async () => {
      memDb = createInMemoryQueueDb()
      dao = new QueueDao(memDb)
      memDb
        .prepare(
          `INSERT INTO workspace_directories (workspace_id, path, name, is_analyzed) VALUES (1, ?, ?, 0)`
        )
        .run('D:\\ws\\dirA', 'dirA')
      memDb
        .prepare(
          `INSERT INTO workspace_directories (workspace_id, path, name, is_analyzed) VALUES (1, ?, ?, 0)`
        )
        .run('D:\\ws\\dirB', 'dirB')
      memDb
        .prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, is_analyzed) VALUES (1, ?, ?, 0)`
        )
        .run('D:\\ws\\f1.txt', 'f1.txt')
      memDb
        .prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, is_analyzed) VALUES (1, ?, ?, 0)`
        )
        .run('D:\\ws\\f2.txt', 'f2.txt')

      vi.spyOn(databaseService, 'db', 'get').mockReturnValue(memDb as any)
      vi.spyOn(databaseService, 'getAnalysisQueue').mockImplementation(() => dao.getAnalysisQueue())
      vi.spyOn(databaseService, 'enqueueAnalysisSync').mockImplementation((item: any) =>
        dao.enqueueAnalysis(item)
      )
      vi.spyOn(databaseService, 'isWorkspaceConfigReady').mockResolvedValue(true)
      vi.spyOn(databaseService, 'updateAnalysisQueue').mockImplementation((item: any) =>
        dao.updateAnalysisQueue(item)
      )

      qm = new QueueManager([])
      await qm.loadFromDB()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      memDb?.close()
    })

    it('同批混合入队：文件排最前、目录排最后，且不篡改调用方入参数组', async () => {
      const inputs: EnqueueInput[] = [
        { path: 'D:\\ws\\dirA', name: 'dirA', size: 0, type: 'folder' },
        { path: 'D:\\ws\\f1.txt', name: 'f1.txt', size: 10, type: '.txt' },
        { path: 'D:\\ws\\dirB', name: 'dirB', size: 0, type: 'folder' },
        { path: 'D:\\ws\\f2.txt', name: 'f2.txt', size: 20, type: '.txt' }
      ]
      const originalOrder = inputs.map(i => i.name)

      const res = await qm.addItems(inputs)
      expect(res.addedCount).toBe(4)
      // 不原地修改调用方数组
      expect(inputs.map(i => i.name)).toEqual(originalOrder)

      const snapshot = qm.getSnapshot()
      expect(snapshot.items.map(i => `${i.itemType}:${i.name}`)).toEqual([
        'file:f1.txt',
        'file:f2.txt',
        'directory:dirA',
        'directory:dirB'
      ])
    })

    it('分批入队：先入目录、后入文件，文件依然排在目录前面', async () => {
      await qm.addItems([{ path: 'D:\\ws\\dirA', name: 'dirA', size: 0, type: 'folder' }])
      await qm.addItems([{ path: 'D:\\ws\\f1.txt', name: 'f1.txt', size: 10, type: '.txt' }])

      const snapshot = qm.getSnapshot()
      expect(snapshot.items.map(i => `${i.itemType}:${i.name}`)).toEqual([
        'file:f1.txt',
        'directory:dirA'
      ])
      expect(pickNextPending(snapshot.items)?.name).toBe('f1.txt')
    })

    it('QueueDao 查询、loadFromDB 重启恢复与 validateQueueConsistency 同步均保持文件在前、目录在后', async () => {
      const dirAId = dao.enqueueAnalysis({ item_id: 1, item_type: 'directory', status: 'pending' })
      const f1Id = dao.enqueueAnalysis({ item_id: 1, item_type: 'file', status: 'pending' })
      dao.enqueueAnalysis({ item_id: 2, item_type: 'directory', status: 'pending' })
      const f2Id = dao.enqueueAnalysis({ item_id: 2, item_type: 'file', status: 'pending' })

      // 给目录 dirA 设更高 priority=100、文件 f2 设 priority=50，验证文件仍恒在目录前且同类型按 priority 降序
      memDb.prepare(`UPDATE analysis_queue SET priority = 100 WHERE id = ?`).run(dirAId)
      memDb.prepare(`UPDATE analysis_queue SET priority = 50 WHERE id = ?`).run(f2Id)
      // 将 f1 标记为 analyzing，验证重启恢复后重置为 pending 且保持排序
      memDb.prepare(`UPDATE analysis_queue SET status = 'analyzing' WHERE id = ?`).run(f1Id)

      const rows = dao.getAnalysisQueue()
      expect(rows.map(r => `${r.item_type}:${r.file_name || r.dir_name}`)).toEqual([
        'file:f2.txt',
        'file:f1.txt',
        'directory:dirA',
        'directory:dirB'
      ])

      const nextRow = dao.fetchNextQueueItem()
      expect(nextRow?.item_type).toBe('file')
      expect(nextRow?.file_name).toBe('f2.txt')

      // 真实执行重启恢复 loadFromDB()，验证目录名正确恢复且顺序与 SQL 一致
      const restartedQm = new QueueManager([])
      await restartedQm.loadFromDB()
      const recovered = restartedQm.getSnapshot().items
      expect(recovered.map(i => `${i.itemType}:${i.name}:${i.status}`)).toEqual([
        'file:f2.txt:pending',
        'file:f1.txt:pending',
        'directory:dirA:pending',
        'directory:dirB:pending'
      ])

      // 模拟库中新增普通文件后 validateQueueConsistency() 同步，仍保持文件排在目录前
      memDb
        .prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, is_analyzed) VALUES (1, ?, ?, 0)`
        )
        .run('D:\\ws\\f3.txt', 'f3.txt')
      dao.enqueueAnalysis({ item_id: 3, item_type: 'file', status: 'pending' })
      await restartedQm.validateQueueConsistency()
      expect(restartedQm.getSnapshot().items.map(i => `${i.itemType}:${i.name}`)).toEqual([
        'file:f2.txt',
        'file:f1.txt',
        'file:f3.txt',
        'directory:dirA',
        'directory:dirB'
      ])
    })
  })
})
