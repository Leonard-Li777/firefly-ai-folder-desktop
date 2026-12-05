import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const captureEventMock = vi.fn()
const getAnalysisQueueMock = vi.fn()
const getCurrentWorkspaceDirectoryMock = vi.fn()
const checkExtensionMismatchMock = vi.fn()

vi.mock('../../lib/posthog', () => ({
  captureEvent: (...args: any[]) => captureEventMock(...args)
}))
vi.mock('../../lib/cloud-engine-probe', () => ({
  notifyCloudAnalyzeSuccess: vi.fn(),
  notifyCloudAnalyzeFailure: vi.fn()
}))
vi.mock('../../components/common/Toast', () => ({
  toast: { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() }
}))
vi.mock('@app/languages', () => ({
  t: (text: string) => text
}))
vi.mock('../virtual-directory-store', () => {
  const state = { currentWorkspaceDirectory: { id: 1, path: 'D:\\ws' } }
  return {
    useVirtualDirectoryStore: {
      getState: () => state,
      subscribe: vi.fn(() => () => {})
    }
  }
})
vi.mock('../settings-store', () => ({
  useSettingsStore: {
    getState: () => ({ config: { aiServiceMode: 'local' }, openSettings: vi.fn() })
  }
}))

// 在导入 store 前准备最小 window/localStorage 垫片（Node Electron ABI 环境）
const storageMap = new Map<string, string>()
const globalAny = globalThis as any
globalAny.localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k)
}
globalAny.window = {
  innerHeight: 900,
  electronAPI: {
    getAnalysisQueue: (...args: any[]) => getAnalysisQueueMock(...args),
    getCurrentWorkspaceDirectory: (...args: any[]) => getCurrentWorkspaceDirectoryMock(...args),
    checkExtensionMismatch: (...args: any[]) => checkExtensionMismatchMock(...args),
    onAnalysisQueueUpdated: vi.fn(() => () => {}),
    onQueueViewModeChanged: vi.fn(() => () => {}),
    onAnalysisQueueLatchBrake: vi.fn(() => () => {}),
    utils: {
      normalizeForCache: (p: string) => p.toLowerCase().replace(/[\\/]+$/, '')
    }
  }
}

import type { AnalysisQueueItem, AnalysisQueueSnapshot } from '@firefly/types/types'
import {
  useAnalysisQueueStore,
  enqueueAnalysisQueueUpdate,
  flushAnalysisQueueUpdates,
  resetAnalysisQueueCoalescerForTest,
  getQueueMapRebuildCountForTest,
  getQueueMapsForTest
} from '../analysis-queue-store'

function makeItem(id: number, overrides: Partial<AnalysisQueueItem> = {}): AnalysisQueueItem {
  return {
    id,
    workspaceId: 1,
    itemType: 'file',
    name: `file-${id}.txt`,
    path: `D:\\ws\\file-${id}.txt`,
    size: 1024,
    type: '.txt',
    status: 'pending',
    progress: 0,
    updatedAt: 1000,
    ...overrides
  } as AnalysisQueueItem
}

describe('analysis-queue-store 增量 Delta IPC 合并与自动重同步（Wave 3c / Ticket 05）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAnalysisQueueCoalescerForTest()
    useAnalysisQueueStore.setState({
      snapshot: { items: [], running: false },
      isCheckingReconciliation: false,
      showReconciliationDialog: false,
      reconciliationFiles: []
    })
    getAnalysisQueueMock.mockResolvedValue({ items: [], running: false })
    getCurrentWorkspaceDirectoryMock.mockResolvedValue({ id: 1 })
    checkExtensionMismatchMock.mockResolvedValue([])
  })

  afterEach(() => {
    resetAnalysisQueueCoalescerForTest()
  })

  it('AC2: 10,000 项基线队列连续应用 100 条 delta 帧（增/删/进度/清 error/清 warmupHintCode）与全量快照 100% 深度等价且 getQueueMaps 零全量重建', () => {
    const baselineItems: AnalysisQueueItem[] = []
    const expectedById = new Map<number, AnalysisQueueItem>()
    for (let i = 1; i <= 10_000; i++) {
      const item = makeItem(
        i,
        i <= 20
          ? ({
              status: 'failed',
              progress: 100,
              error: `err-${i}`,
              analysisStatus: 'analysis_degraded',
              degradedMetadata: { degraded_reason: 'pre_elapsed' }
            } as Partial<AnalysisQueueItem>)
          : {}
      )
      baselineItems.push(item)
      expectedById.set(i, { ...item })
    }

    // 1. 下发首帧 full 基线快照（带 warmupHintCode）
    const baselineSnapshot: AnalysisQueueSnapshot = {
      items: baselineItems,
      running: true,
      activeRunningWorkspaceId: 1,
      runningWorkspaceStack: [1],
      lifecyclePhase: 'warming_up',
      warmupHintCode: 'warming_up_models' as any
    }
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'full',
      wsId: '1',
      seq: 1,
      snapshotSeq: 1,
      snapshot: baselineSnapshot,
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()

    // 预热 Map 缓存一次
    getQueueMapsForTest(useAnalysisQueueStore.getState().snapshot)
    expect(getQueueMapRebuildCountForTest()).toBe(1)

    // 2. 连续应用 100 条 delta 帧
    for (let step = 1; step <= 100; step++) {
      const addedItems: AnalysisQueueItem[] = []
      const removedIds: number[] = []
      const itemDeltas: any[] = []

      if (step <= 20) {
        // 失败项重试回 pending，显式清空 error / analysisStatus / degradedMetadata
        const id = step
        itemDeltas.push({
          id,
          workspaceId: 1,
          status: 'pending',
          progress: 0,
          error: null,
          analysisStatus: null,
          degradedMetadata: null,
          updatedAt: 2000 + step
        })
        const prev = expectedById.get(id)!
        const next: any = { ...prev, status: 'pending', progress: 0, updatedAt: 2000 + step }
        delete next.error
        delete next.analysisStatus
        delete next.degradedMetadata
        expectedById.set(id, next)
      } else if (step <= 40) {
        // 新增队列项
        const newId = 10_000 + step
        const added = makeItem(newId, { status: 'pending', progress: 0, updatedAt: 2000 + step })
        addedItems.push(added)
        expectedById.set(newId, { ...added })
      } else if (step <= 60) {
        // 移除队列项
        const removeId = 9000 + step
        removedIds.push(removeId)
        expectedById.delete(removeId)
      } else {
        // 常规进度与状态推进
        const id = 100 + step
        const status = step >= 90 ? 'completed' : 'analyzing'
        const progress = step >= 90 ? 100 : step
        itemDeltas.push({
          id,
          workspaceId: 1,
          status,
          progress,
          analysisStage: step >= 90 ? 4 : 2,
          updatedAt: 2000 + step
        })
        const prev = expectedById.get(id)!
        expectedById.set(id, {
          ...prev,
          status,
          progress,
          analysisStage: step >= 90 ? 4 : 2,
          updatedAt: 2000 + step
        })
      }

      enqueueAnalysisQueueUpdate({
        channel: 'analysis-queue-updated',
        frameType: 'delta',
        wsId: '1',
        seq: 1 + step,
        snapshotSeq: 1 + step,
        metaPatch: {
          running: true,
          activeRunningWorkspaceId: 1,
          runningWorkspaceStack: [1],
          lifecyclePhase: 'analyzing',
          // warming_up → analyzing 显式清除 warmupHintCode
          warmupHintCode: null
        },
        ...(addedItems.length > 0 ? { addedItems } : {}),
        ...(removedIds.length > 0 ? { removedIds } : {}),
        itemDeltas,
        terminalDeltas: []
      })
      flushAnalysisQueueUpdates()

      // 每帧后通过 getQueueMapsForTest 读取缓存，断言不触发全量重建
      getQueueMapsForTest(useAnalysisQueueStore.getState().snapshot)
    }

    const finalSnap = useAnalysisQueueStore.getState().snapshot
    expect(finalSnap.lifecyclePhase).toBe('analyzing')
    expect(finalSnap.warmupHintCode).toBeUndefined()
    expect(finalSnap.items.length).toBe(expectedById.size)

    // 抽样 + 全量深度等价校验
    const actualById = new Map(finalSnap.items.map(i => [i.id, i]))
    expect(actualById.size).toBe(expectedById.size)
    for (const [id, expectedItem] of expectedById.entries()) {
      expect(actualById.get(id)).toEqual(expectedItem)
    }

    // 核心性能红线：100 条 delta 帧期间 getQueueMaps 未发生任何全量重建
    expect(getQueueMapRebuildCountForTest()).toBe(1)
  })

  it('AC3: 缺失本地基线收到 delta 帧，或收到 resyncRequired=true 时自动触发 refresh() 回拉全量', async () => {
    // 1. 无基线直接收到 delta
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'delta',
      wsId: '1',
      seq: 1,
      snapshotSeq: 1,
      metaPatch: { running: true, activeRunningWorkspaceId: 1, runningWorkspaceStack: [1] },
      itemDeltas: [{ id: 1, workspaceId: 1, status: 'analyzing', progress: 20, updatedAt: 2000 }],
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()
    expect(getAnalysisQueueMock).toHaveBeenCalledTimes(1)

    // 2. 先建立基线，再收到 resyncRequired=true
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'full',
      wsId: '1',
      seq: 2,
      snapshotSeq: 2,
      snapshot: { items: [makeItem(1)], running: true },
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()
    expect(getAnalysisQueueMock).toHaveBeenCalledTimes(1)

    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'delta',
      wsId: '1',
      seq: 3,
      snapshotSeq: 3,
      resyncRequired: true,
      metaPatch: { running: true, activeRunningWorkspaceId: 1, runningWorkspaceStack: [1] },
      itemDeltas: [{ id: 1, workspaceId: 1, status: 'analyzing', progress: 50, updatedAt: 2500 }],
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()
    expect(getAnalysisQueueMock).toHaveBeenCalledTimes(2)
  })

  it('AC4: 会话结束（running: true -> false）经 delta 帧触发 applyTerminalSideEffects 与 checkExtensionMismatch', async () => {
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'full',
      wsId: '1',
      seq: 1,
      snapshotSeq: 1,
      snapshot: { items: [makeItem(1, { status: 'analyzing', progress: 50 })], running: true },
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()

    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'delta',
      wsId: '1',
      seq: 2,
      snapshotSeq: 2,
      metaPatch: {
        running: false,
        activeRunningWorkspaceId: null,
        runningWorkspaceStack: [],
        lifecyclePhase: 'idle',
        currentItemId: null,
        currentAnalyzingItem: null,
        warmupHintCode: null
      },
      itemDeltas: [{ id: 1, workspaceId: 1, status: 'completed', progress: 100, updatedAt: 3000 }],
      terminalDeltas: [
        {
          id: 1,
          path: 'D:\\ws\\file-1.txt',
          workspaceId: 1,
          status: 'completed',
          updatedAt: 3000,
          itemType: 'file'
        }
      ]
    })
    flushAnalysisQueueUpdates()

    await vi.waitFor(() => {
      expect(captureEventMock).toHaveBeenCalledWith(
        '分析会话结束',
        expect.objectContaining({ total_items: 1, completed_count: 1, failed_count: 0 })
      )
      expect(checkExtensionMismatchMock).toHaveBeenCalledWith(1)
    })
  })

  it('P1 回归：full 帧/refresh() 后、UI 尚未读取 getQueueMaps 前到达 delta 帧，绝不将旧快照脏 cachedIdMap 错绑到新 snapshot', async () => {
    // 1. 建立旧基线 [id=1] 并由 UI 读取预热 cachedIdMap
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'full',
      wsId: '1',
      seq: 1,
      snapshotSeq: 1,
      snapshot: {
        items: [makeItem(1, { name: 'old.txt', path: 'D:\\ws\\old.txt' })],
        running: true
      },
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()
    const mapsOld = getQueueMapsForTest(useAnalysisQueueStore.getState().snapshot)
    expect(mapsOld.idMap.has(1)).toBe(true)

    // 2. 收到新 full 帧 [id=2]（替换掉 id=1），此时 UI 尚未调用 getQueueMaps
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'full',
      wsId: '1',
      seq: 2,
      snapshotSeq: 2,
      snapshot: {
        items: [makeItem(2, { name: 'new.txt', path: 'D:\\ws\\new.txt' })],
        running: true
      },
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()

    // 3. 紧接着到达一条 delta 帧更新 id=2 的进度
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'delta',
      wsId: '1',
      seq: 3,
      snapshotSeq: 3,
      metaPatch: { running: true, activeRunningWorkspaceId: 1, runningWorkspaceStack: [1] },
      itemDeltas: [{ id: 2, workspaceId: 1, status: 'analyzing', progress: 45, updatedAt: 2000 }],
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()

    // 4. UI 此时读取 getQueueMaps：绝不能残留旧的 id=1，且 id=2 必须为最新进度 45
    const mapsNew = getQueueMapsForTest(useAnalysisQueueStore.getState().snapshot)
    expect(mapsNew.idMap.has(1)).toBe(false)
    expect(mapsNew.pathMap.has('d:\\ws\\old.txt')).toBe(false)
    expect(mapsNew.idMap.get(2)?.progress).toBe(45)
    expect(mapsNew.pathMap.get('d:\\ws\\new.txt')?.progress).toBe(45)
  })

  it('delta 帧通过 addedItems 追加文件时，应维持文件排最前、目录排最后顺序', () => {
    // 1. 建立含既有目录项的 full 基线
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'full',
      wsId: '1',
      seq: 1,
      snapshotSeq: 1,
      snapshot: {
        items: [
          makeItem(1, {
            itemType: 'directory',
            name: 'dirA',
            path: 'D:\\ws\\dirA',
            type: ''
          })
        ],
        running: true
      },
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()

    // 2. 通过 delta 帧 addedItems 追加一个新文件与一个新目录
    enqueueAnalysisQueueUpdate({
      channel: 'analysis-queue-updated',
      frameType: 'delta',
      wsId: '1',
      seq: 2,
      snapshotSeq: 2,
      metaPatch: { running: true, activeRunningWorkspaceId: 1, runningWorkspaceStack: [1] },
      addedItems: [
        makeItem(2, { itemType: 'directory', name: 'dirB', path: 'D:\\ws\\dirB', type: '' }),
        makeItem(3, { itemType: 'file', name: 'later.txt', path: 'D:\\ws\\later.txt' })
      ],
      terminalDeltas: []
    })
    flushAnalysisQueueUpdates()

    const items = useAnalysisQueueStore.getState().snapshot.items
    expect(items.map(i => `${i.itemType}:${i.name}`)).toEqual([
      'file:later.txt',
      'directory:dirA',
      'directory:dirB'
    ])
  })
})
