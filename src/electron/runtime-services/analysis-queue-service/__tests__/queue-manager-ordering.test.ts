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

const { mockResolveWorkspaceEffectiveConfig } = vi.hoisted(() => ({
  mockResolveWorkspaceEffectiveConfig: vi.fn(async (..._args: any[]) => ({
    effectiveParams: { analysisMode: 'full' as 'full' | 'simple' | 'quick_name' }
  }))
}))

vi.mock('../../system/workspace-analysis-context', () => ({
  resolveWorkspaceEffectiveConfig: (...args: any[]) => mockResolveWorkspaceEffectiveConfig(...args)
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

    it('模式升级补全：已完成【标准分析】的文件在【全面分析】模式下非强制入队（不在队列中 / 已在队列中 completed）均允许入队或重置为 pending', async () => {
      mockResolveWorkspaceEffectiveConfig.mockResolvedValue({
        effectiveParams: { analysisMode: 'full' }
      })

      // f1: 仅完成标准分析 (stage=2, completed_mode='simple')，不在队列中
      memDb
        .prepare(
          `UPDATE workspace_files SET is_analyzed = 1, file_fingerprint = 'fp-simple-1' WHERE path = 'D:\\ws\\f1.txt'`
        )
        .run()
      memDb
        .prepare(`INSERT INTO file_contents (file_fingerprint, analysis_stats) VALUES (?, ?)`)
        .run('fp-simple-1', JSON.stringify({ analysis_stage: 2, completed_mode: 'simple' }))

      // f2: 已完成全面分析 (stage=4, completed_mode='full')，不在队列中，应被跳过
      memDb
        .prepare(
          `UPDATE workspace_files SET is_analyzed = 1, file_fingerprint = 'fp-full-2' WHERE path = 'D:\\ws\\f2.txt'`
        )
        .run()
      memDb
        .prepare(`INSERT INTO file_contents (file_fingerprint, analysis_stats) VALUES (?, ?)`)
        .run('fp-full-2', JSON.stringify({ analysis_stage: 4, completed_mode: 'full' }))

      // 1. 不在队列中：f1 (simple) 应被加入队列且 forceReanalyze=false，f2 (full) 跳过
      const res1 = await qm.addItems(
        [
          { path: 'D:\\ws\\f1.txt', name: 'f1.txt', size: 10, type: '.txt' },
          { path: 'D:\\ws\\f2.txt', name: 'f2.txt', size: 20, type: '.txt' }
        ],
        false
      )
      expect(res1.addedCount).toBe(1)
      expect(res1.updatedCount).toBe(0)
      const f1Item = qm.getSnapshot().items.find(i => i.path === 'D:\\ws\\f1.txt')
      expect(f1Item?.status).toBe('pending')
      expect(f1Item?.forceReanalyze).toBe(false)

      // 2. 已在队列中且状态为 completed（含残留 fromCache/analysisStats 及非对象 meta="null"）：
      //    再次在 full 模式下非强制入队，应重置为 pending、清理终态字段且不因 meta="null" 回滚整批事务
      memDb
        .prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, is_analyzed) VALUES (1, ?, ?, 0)`
        )
        .run('D:\\ws\\f3-untouched.txt', 'f3-untouched.txt')
      f1Item!.status = 'completed'
      f1Item!.fromCache = true
      f1Item!.analysisStats = { analysis_stage: 2, durationMs: 300 }
      dao.updateAnalysisQueue({ id: f1Item!.id, status: 'completed', progress: 100 })
      memDb.prepare('UPDATE analysis_queue SET meta = ? WHERE id = ?').run('null', f1Item!.id)

      const res2 = await qm.addItems(
        [
          { path: 'D:\\ws\\f1.txt', name: 'f1.txt', size: 10, type: '.txt' },
          { path: 'D:\\ws\\f3-untouched.txt', name: 'f3-untouched.txt', size: 30, type: '.txt' }
        ],
        false
      )
      expect(res2.addedCount).toBe(1)
      expect(res2.updatedCount).toBe(1)
      const f1After = qm.getSnapshot().items.find(i => i.path === 'D:\\ws\\f1.txt')
      expect(f1After?.status).toBe('pending')
      expect(f1After?.progress).toBe(0)
      expect(f1After?.forceReanalyze).toBe(false)
      expect(f1After?.fromCache).toBeUndefined()
      expect(f1After?.analysisStats).toBeUndefined()
      expect(f1After?.analysisStage).toBe(2)

      // 3. quick_name (stage=4, completed_mode='quick_name') 在 full 模式下允许补全；
      //    而 full (stage=4, completed_mode='full') 切回 simple 模式时向下兼容直接跳过
      memDb
        .prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, is_analyzed, file_fingerprint) VALUES (1, ?, ?, 1, 'fp-qn-4')`
        )
        .run('D:\\ws\\f4-qn.txt', 'f4-qn.txt')
      memDb
        .prepare(`INSERT INTO file_contents (file_fingerprint, analysis_stats) VALUES (?, ?)`)
        .run('fp-qn-4', JSON.stringify({ analysis_stage: 4, completed_mode: 'quick_name' }))
      const res3 = await qm.addItems(
        [{ path: 'D:\\ws\\f4-qn.txt', name: 'f4-qn.txt', size: 40, type: '.txt' }],
        false
      )
      expect(res3.addedCount).toBe(1)

      mockResolveWorkspaceEffectiveConfig.mockResolvedValue({
        effectiveParams: { analysisMode: 'simple' }
      })
      const res4 = await qm.addItems(
        [{ path: 'D:\\ws\\f2.txt', name: 'f2.txt', size: 20, type: '.txt' }],
        false
      )
      expect(res4.addedCount).toBe(0)
      expect(res4.updatedCount).toBe(0)

      // 4. 失败项非强制重试时，同步清理 DB analysis_queue.meta 中的残留 force_reanalyze
      f1After!.status = 'failed'
      dao.updateAnalysisQueue({ id: f1After!.id, status: 'failed', progress: 100, error: 'err' })
      memDb
        .prepare('UPDATE analysis_queue SET meta = ? WHERE id = ?')
        .run(JSON.stringify({ force_reanalyze: true, other: 1 }), f1After!.id)
      const res5 = await qm.addItems(
        [{ path: 'D:\\ws\\f1.txt', name: 'f1.txt', size: 10, type: '.txt' }],
        false
      )
      expect(res5.updatedCount).toBe(1)
      const metaRow = memDb
        .prepare('SELECT meta FROM analysis_queue WHERE id = ?')
        .get(f1After!.id) as { meta?: string }
      const parsedMeta = JSON.parse(metaRow.meta || '{}')
      expect(parsedMeta.force_reanalyze).toBeUndefined()
      expect(parsedMeta.other).toBe(1)
    })

    it('目录 is_analyzed=1 或队列中已 completed 时，以默认展开模式入队不得被静默跳过；仅 expand=false 时跳过', async () => {
      // 1. 模拟 dirA 已生成目录画像（workspace_directories.is_analyzed = 1），尚未在队列中
      memDb
        .prepare(`UPDATE workspace_directories SET is_analyzed = 1 WHERE path = 'D:\\ws\\dirA'`)
        .run()

      // expand=false（纯目录画像任务）应跳过
      const resNoExpand = await qm.addItems(
        [{ path: 'D:\\ws\\dirA', name: 'dirA', size: 0, type: 'folder', expand: false }],
        false
      )
      expect(resNoExpand.addedCount).toBe(0)
      expect(resNoExpand.updatedCount).toBe(0)

      // 默认展开模式（expand !== false）必须入队以便展开分析子文件
      const resExpand = await qm.addItems(
        [{ path: 'D:\\ws\\dirA', name: 'dirA', size: 0, type: 'folder' }],
        false
      )
      expect(resExpand.addedCount).toBe(1)
      const dirItem = qm.getSnapshot().items.find(i => i.path === 'D:\\ws\\dirA')
      expect(dirItem?.status).toBe('pending')

      // 2. 模拟 dirA 在队列中已标记为 completed（如先前仅跑过 expand=false），再次以展开模式入队应重置为 pending
      dirItem!.status = 'completed'
      dirItem!.expand = false
      dao.updateAnalysisQueue({ id: dirItem!.id, status: 'completed', progress: 100 })

      const resReExpand = await qm.addItems(
        [{ path: 'D:\\ws\\dirA', name: 'dirA', size: 0, type: 'folder' }],
        false
      )
      expect(resReExpand.updatedCount).toBe(1)
      const dirAfter = qm.getSnapshot().items.find(i => i.path === 'D:\\ws\\dirA')
      expect(dirAfter?.status).toBe('pending')
      expect(dirAfter?.expand).toBeUndefined()
    })
  })
})
