import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'D:\\tmp'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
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

const mockPreResolveControlledCandidates = vi.fn(async (..._args: any[]) => {})

vi.mock('@pro', () => ({
  preResolveControlledCandidates: (...args: any[]) => mockPreResolveControlledCandidates(...args)
}))

const mockDbRows: any[] = []
vi.mock('../../database/database-service', () => ({
  databaseService: {
    db: {
      transaction: (fn: () => void) => () => fn()
    },
    getAnalysisQueue: vi.fn(() => mockDbRows),
    deleteAnalysis: vi.fn(),
    deleteAnalysisQueueItem: vi.fn(),
    deleteAnalysisQueueItemByPath: vi.fn(),
    clearPendingAnalysisQueue: vi.fn(),
    clearAnalysisQueue: vi.fn(),
    getWorkspaceById: vi.fn(() => ({ id: 1, name: 'ws-1', path: 'D:\\ws' }))
  }
}))

import {
  preResolveAndReconcileTags,
  preResolveControlledCandidatesBeforePersist,
  MAX_ATTEMPT_MEMORY_SIZE,
  getAttemptMemorySize,
  clearAttemptMemory
} from '../file-processor/pre-resolve-candidates'
import { QueueManager } from '../queue-manager'

describe('Wave 1 Pipeline Hardening (Ticket 01)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearAttemptMemory()
    mockDbRows.length = 0
  })

  it('preResolveAndReconcileTags 统一收口并将 authors / fileGroup / keywords 全量送入受控回源后再调用对账', async () => {
    const callOrder: string[] = []
    mockPreResolveControlledCandidates.mockImplementationOnce(async () => {
      callOrder.push('preResolve')
    })

    const reconcileFn = vi.fn((params: any) => {
      callOrder.push('reconcile')
      return { ok: true, id: params.fileId }
    })

    const result = await preResolveAndReconcileTags(
      {
        fileId: 'fp-1',
        preflightContext: { groundTruthTags: [{ tagValue: '摄影' }] },
        dimResult: { dimensionTags: { theme: ['风景'] }, tags: ['自然'] },
        authors: ['宫崎骏'],
        fileGroup: 'video',
        language: 'zh-CN'
      },
      reconcileFn,
      {
        authors: ['久石让'],
        keywords: ['动画', '配乐']
      }
    )

    expect(result).toEqual({ ok: true, id: 'fp-1' })
    expect(callOrder).toEqual(['preResolve', 'reconcile'])
    expect(mockPreResolveControlledCandidates).toHaveBeenCalledTimes(1)

    const [sentLemmas, locale] = mockPreResolveControlledCandidates.mock.calls[0]
    expect(locale).toBe('zh-CN')
    expect(sentLemmas).toEqual(
      expect.arrayContaining(['摄影', '风景', '自然', '宫崎骏', '久石让', 'video', '动画', '配乐'])
    )
    expect(reconcileFn).toHaveBeenCalledTimes(1)
  })

  it('attemptMemory 具备 MAX_ATTEMPT_MEMORY_SIZE 有界上限，超容时惰性淘汰旧条目防止内存泄漏', async () => {
    const batchSize = 2500
    // 连续写入超过 10,000 条不同词形
    for (let b = 0; b < 5; b++) {
      const keywords = Array.from({ length: batchSize }, (_, i) => `kw_${b}_${i}`)
      await preResolveControlledCandidatesBeforePersist({ keywords }, 'zh-CN')
    }
    expect(getAttemptMemorySize()).toBeLessThanOrEqual(MAX_ATTEMPT_MEMORY_SIZE)
    expect(getAttemptMemorySize()).toBeGreaterThan(0)
  })

  it('QueueManager O(1) itemById 索引与 queue 数组在加载、查询、删除与清空全路径严格同步', async () => {
    mockDbRows.push(
      {
        id: 11,
        workspace_id: 1,
        item_type: 'file',
        task_type: 'analysis',
        file_path: 'D:\\ws\\a.md',
        file_name: 'a.md',
        file_size: 100,
        file_extension: '.md',
        status: 'pending',
        progress: 0,
        added_at: '2026-12-01T00:00:00.000Z'
      },
      {
        id: 12,
        workspace_id: 1,
        item_type: 'file',
        task_type: 'analysis',
        file_path: 'D:\\ws\\sub\\b.png',
        file_name: 'b.png',
        file_size: 200,
        file_extension: '.png',
        status: 'analyzing',
        progress: 50,
        added_at: '2026-12-01T00:00:01.000Z'
      },
      {
        id: 13,
        workspace_id: 1,
        item_type: 'file',
        task_type: 'analysis',
        file_path: 'D:\\ws\\c.mp4',
        file_name: 'c.mp4',
        file_size: 300,
        file_extension: '.mp4',
        status: 'failed',
        progress: 10,
        added_at: '2026-12-01T00:00:02.000Z'
      }
    )

    const qm = new QueueManager()
    await qm.loadFromDB()

    expect(qm.hasItem(11)).toBe(true)
    expect(qm.getItemById(12)?.name).toBe('b.png')
    expect(qm.getItemStatus(13)).toBe('failed')
    expect(qm.getItemStatus(999)).toBeUndefined()

    // deleteItem
    qm.deleteItem(11)
    expect(qm.hasItem(11)).toBe(false)
    expect(qm.getItemById(11)).toBeUndefined()
    expect(qm.getQueue().map(i => i.id)).toEqual([12, 13])

    // deleteItemsByDirectory
    qm.deleteItemsByDirectory('D:\\ws\\sub')
    expect(qm.hasItem(12)).toBe(false)
    expect(qm.getItemById(12)).toBeUndefined()
    expect(qm.getQueue().map(i => i.id)).toEqual([13])

    // clearAll
    qm.clearAll()
    expect(qm.hasItem(13)).toBe(false)
    expect(qm.getItemStatus(13)).toBeUndefined()
    expect(qm.getQueue()).toHaveLength(0)
  })

  it('源码契约守卫：4 处受控回源全收口、videoCreepTimer 在 finally 清理、无 progress=2 倒退、workerBridge 受环境变量门控', () => {
    const baseDir = path.resolve(__dirname, '..')
    const fpDir = path.join(baseDir, 'file-processor')
    const stageFiles = [
      'index.ts',
      'stage1-identity-and-cache.ts',
      'stage2-video-seg0-runner.ts',
      'stage2-perception-runner.ts',
      'stage2-tag-and-persist.ts',
      'stage3-gpu-runner.ts',
      'stage3-ai-runner.ts'
    ]
    const fpSource = stageFiles.map(f => fs.readFileSync(path.join(fpDir, f), 'utf8')).join('\n')
    const aqsSource = fs.readFileSync(path.join(baseDir, 'analysis-queue-service.ts'), 'utf8')

    // 1. 全部 4 处均调用 preResolveAndReconcileTags，无残留裸 preResolveControlledCandidatesBeforePersist 调用
    const unifiedCalls = fpSource.match(/await\s+preResolveAndReconcileTags\s*\(/g) ?? []
    expect(unifiedCalls.length).toBe(4)
    expect(fpSource).not.toMatch(/preResolveControlledCandidatesBeforePersist\s*\(/)

    // 2. videoCreepTimer 具备 finally 清理与 aborted/终态守卫
    expect(fpSource).toMatch(/finally\s*\{[\s\S]{0,200}clearInterval\(videoCreepTimer\)/)
    expect(fpSource).toMatch(
      /if\s*\(signal\?\.aborted\s*\|\|\s*item\.status\s*===\s*'completed'\s*\|\|\s*item\.status\s*===\s*'failed'\)\s*return/
    )

    // 3. Stage 2 并行提取后不再存在 progress = 2 进度倒退回写
    expect(fpSource).not.toMatch(
      /this\.updateItemStatus\(\s*item\.id\s*,\s*'analyzing'\s*,\s*2\s*\)/
    )

    // 4. workerBridge.start() 受 ANALYSIS_USE_STAGE2_WORKER === '1' 门控
    expect(aqsSource).toMatch(
      /if\s*\(\s*process\.env\.ANALYSIS_USE_STAGE2_WORKER\s*===\s*'1'\s*\)\s*\{\s*this\.workerBridge\.start\(\)/
    )
  })
})
