import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BrowserWindow } from 'electron'
import {
  AnalysisWriteDispatcher,
  MAX_DELTA_ITEMS_PER_BUCKET,
  type AnalysisQueueUpdatePayload
} from './analysis-write-dispatcher'
import type { AnalysisQueueSnapshot } from '@firefly/types'

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  }
}))

vi.mock('@app/languages', () => ({
  t: (text: string) => text
}))

vi.mock('../database/database-service', () => ({
  databaseService: {
    updateAnalysisQueue: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn()
    }
  }
})

describe('AnalysisWriteDispatcher.updateItemStatus 超时通知结构化契约（工单 B8）', () => {
  let mockItem: any
  let mockQueueManager: any
  let notifyFrontend: ReturnType<typeof vi.fn>
  let dispatcher: AnalysisWriteDispatcher

  beforeEach(() => {
    vi.clearAllMocks()
    mockItem = {
      id: 42,
      name: 'demo.pdf',
      path: 'D:\\docs\\demo.pdf',
      status: 'analyzing',
      progress: 50,
      updatedAt: 0
    }
    mockQueueManager = {
      getQueue: () => [mockItem]
    }
    notifyFrontend = vi.fn()
    dispatcher = new AnalysisWriteDispatcher(
      () => mockQueueManager,
      () => ({ items: [mockItem] }) as unknown as AnalysisQueueSnapshot,
      notifyFrontend
    )
  })

  it('仅当 extra.isTimeout === true 且 status === failed 时触发超时警告通知', () => {
    dispatcher.updateItemStatus(42, 'failed', 100, 'request failed', { isTimeout: true })

    expect(notifyFrontend).toHaveBeenCalledTimes(1)
    expect(notifyFrontend).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('demo.pdf'),
      false,
      'timeout-42',
      5000,
      expect.objectContaining({ category: 'AI_ENGINE_CONFIG' })
    )
  })

  it('错误文案包含中文「超时」或英文「timeout」但未传 extra.isTimeout 时，不得触发超时通知', () => {
    dispatcher.updateItemStatus(42, 'failed', 100, '模型响应超时 timeout')

    expect(notifyFrontend).not.toHaveBeenCalled()
  })
})

describe('AnalysisWriteDispatcher Delta IPC 与 BucketDeltaBuffer 三条不变量（Wave 3c / Ticket 05）', () => {
  let sentPayloads: AnalysisQueueUpdatePayload[]
  let mockWindows: any[]
  let mockItem: any
  let snapshotState: AnalysisQueueSnapshot
  let dispatcher: AnalysisWriteDispatcher

  beforeEach(() => {
    vi.clearAllMocks()
    sentPayloads = []
    mockWindows = [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn((_channel: string, payload: AnalysisQueueUpdatePayload) => {
            sentPayloads.push(payload)
          })
        }
      }
    ]
    vi.mocked(BrowserWindow.getAllWindows).mockImplementation(() => mockWindows)

    mockItem = {
      id: 42,
      workspaceId: 7,
      name: 'demo.pdf',
      path: 'D:\\docs\\demo.pdf',
      status: 'failed',
      progress: 100,
      error: 'old error',
      analysisStatus: 'analysis_degraded',
      degradedMetadata: { degraded_reason: 'pre_elapsed' },
      updatedAt: 100
    }
    snapshotState = {
      items: [mockItem],
      running: true,
      activeRunningWorkspaceId: 7,
      runningWorkspaceStack: [7],
      lifecyclePhase: 'analyzing',
      warmupHintCode: undefined
    } as AnalysisQueueSnapshot

    dispatcher = new AnalysisWriteDispatcher(
      () =>
        ({
          getQueue: () => [mockItem],
          getItemById: (id: number) => (id === mockItem.id ? mockItem : undefined)
        }) as any,
      () => snapshotState,
      vi.fn(),
      5000
    )
  })

  afterEach(() => {
    delete process.env.FF_PUSH_COALESCE
    dispatcher.dispose()
  })

  it('不变量 #1：同窗口 full 优先覆盖 delta 并清空待发增量', () => {
    // 先发首沿打开 5000ms 合帧窗口，再清空记录以观察同一合帧窗口内的仲裁行为
    dispatcher.emitUpdate({ wsId: 7, frameType: 'full' })
    sentPayloads.length = 0

    // 同一合帧窗口内先后到达 delta、full、delta：full 必须优先覆盖并清空增量
    dispatcher.updateItemStatus(42, 'analyzing', 60)
    dispatcher.emitUpdate({ wsId: 7, frameType: 'full' })
    dispatcher.updateItemStatus(42, 'analyzing', 75)
    dispatcher.flush(7)

    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0].frameType).toBe('full')
    expect('snapshot' in sentPayloads[0]).toBe(true)
  })

  it('可清空字段显式传 null：失败项转 pending/analyzing 显式发送 error=null / analysisStatus=null / degradedMetadata=null / warmupHintCode=null', () => {
    dispatcher.updateItemStatus(42, 'pending', 0)
    dispatcher.flush(7)

    expect(sentPayloads).toHaveLength(1)
    const payload = sentPayloads[0]
    expect(payload.frameType).toBe('delta')
    if (payload.frameType === 'delta') {
      expect(payload.metaPatch.warmupHintCode).toBeNull()
      expect(payload.metaPatch.currentItemId).toBeNull()
      expect(payload.itemDeltas).toHaveLength(1)
      expect(payload.itemDeltas[0]).toMatchObject({
        id: 42,
        status: 'pending',
        progress: 0,
        error: null,
        analysisStatus: null,
        degradedMetadata: null
      })
    }
  })

  it('不变量 #2 & #3：增量 > 500 自动升级 full；无存活窗口时保留缓冲并标记 resyncRequired，窗口恢复后一次发送并消费', () => {
    mockWindows = []

    for (let i = 1; i <= MAX_DELTA_ITEMS_PER_BUCKET + 5; i++) {
      dispatcher.emitUpdate({
        wsId: 7,
        frameType: 'delta',
        itemDelta: {
          id: i,
          workspaceId: 7,
          status: 'analyzing',
          progress: 50,
          updatedAt: Date.now()
        }
      })
    }

    // 无窗口时 flush 不丢缓冲
    dispatcher.flush(7)
    expect(sentPayloads).toHaveLength(0)

    // 窗口恢复后触发发送：应以 frameType='full' 且 resyncRequired=true 下发
    mockWindows = [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn((_channel: string, payload: AnalysisQueueUpdatePayload) => {
            sentPayloads.push(payload)
          })
        }
      }
    ]
    dispatcher.emitUpdate({
      wsId: 7,
      frameType: 'delta',
      itemDelta: {
        id: 999,
        workspaceId: 7,
        status: 'analyzing',
        progress: 10,
        updatedAt: Date.now()
      }
    })
    dispatcher.flush(7)

    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0].frameType).toBe('full')
    expect(sentPayloads[0].resyncRequired).toBe(true)

    // 发送成功消费后，下一条普通增量恢复 delta 且不再携带 resyncRequired
    dispatcher.emitUpdate({
      wsId: 7,
      frameType: 'delta',
      itemDelta: {
        id: 42,
        workspaceId: 7,
        status: 'analyzing',
        progress: 80,
        updatedAt: Date.now()
      }
    })
    dispatcher.flush(7)
    expect(sentPayloads).toHaveLength(2)
    expect(sentPayloads[1].frameType).toBe('delta')
    expect(sentPayloads[1].resyncRequired).toBeUndefined()
  })

  it('保留 FF_PUSH_COALESCE=0 调试回退开关立即发送', () => {
    process.env.FF_PUSH_COALESCE = '0'
    dispatcher.updateItemStatus(42, 'analyzing', 30)
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0].frameType).toBe('delta')
  })

  it('delta 帧优先调用轻量 getMetaSnapshot，不触发全量 getSnapshot() 拷贝', () => {
    const getFullSnapshotSpy = vi.fn(() => snapshotState)
    const getMetaSnapshotSpy = vi.fn(() => ({
      running: true,
      status: 'running',
      activeRunningWorkspaceId: 7,
      runningWorkspaceStack: [7],
      currentItemId: 42,
      currentAnalyzingItem: null,
      lifecyclePhase: 'analyzing' as const,
      warmupHintCode: null
    }))
    const lightDispatcher = new AnalysisWriteDispatcher(
      () =>
        ({
          getQueue: () => [mockItem],
          getItemById: (id: number) => (id === mockItem.id ? mockItem : undefined)
        }) as any,
      getFullSnapshotSpy,
      vi.fn(),
      5000,
      undefined,
      getMetaSnapshotSpy
    )

    // 纯控制面元数据 delta 与常规进度 delta 均不调用全量 getSnapshot()
    lightDispatcher.emitUpdate({ wsId: 7, frameType: 'delta' })
    lightDispatcher.flush(7)
    lightDispatcher.updateItemStatus(42, 'analyzing', 88)
    lightDispatcher.flush(7)

    expect(getMetaSnapshotSpy).toHaveBeenCalledTimes(2)
    expect(getFullSnapshotSpy).not.toHaveBeenCalled()
    expect(sentPayloads.every(p => p.frameType === 'delta')).toBe(true)
    lightDispatcher.dispose()
  })

  it('不变量 #3（部分发送失败）：2 个存活窗口中 1 个 send 抛错时保留缓冲并标记 resyncRequired=true', () => {
    let failSecondWindow = true
    mockWindows = [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn((_channel: string, payload: AnalysisQueueUpdatePayload) => {
            sentPayloads.push(payload)
          })
        }
      },
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn(() => {
            if (failSecondWindow) {
              throw new Error('renderer pipe broken')
            }
          })
        }
      }
    ]

    dispatcher.updateItemStatus(42, 'analyzing', 40)
    dispatcher.flush(7)
    expect(sentPayloads).toHaveLength(1)

    // 第 2 窗口恢复后再次发送：上一帧未清空且被标记 resyncRequired=true
    failSecondWindow = false
    dispatcher.emitUpdate({
      wsId: 7,
      frameType: 'delta',
      itemDelta: {
        id: 42,
        workspaceId: 7,
        status: 'analyzing',
        progress: 60,
        updatedAt: Date.now()
      }
    })
    dispatcher.flush(7)
    expect(sentPayloads).toHaveLength(2)
    expect(sentPayloads[1].resyncRequired).toBe(true)
  })
})
