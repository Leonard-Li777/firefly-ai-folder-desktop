// @oss-thin-shell: OSS public preload IPC boundary contract regression test
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockIpcRenderer, mockLoggerWarn } = vi.hoisted(() => {
  const { EventEmitter } = require('events') as typeof import('events')
  const emitter = new EventEmitter()
  return {
    mockIpcRenderer: Object.assign(emitter, {
      invoke: vi.fn(),
      send: vi.fn()
    }),
    mockLoggerWarn: vi.fn()
  }
})

vi.mock('electron', () => ({
  ipcRenderer: mockIpcRenderer
}))

vi.mock('../shared-context', () => ({
  logger: {
    log: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn()
  }
}))

import { organizeApi } from '../organize'

describe('preload/organize IPC listener callback guards', () => {
  beforeEach(() => {
    mockIpcRenderer.removeAllListeners()
    mockIpcRenderer.invoke.mockReset()
    mockIpcRenderer.send.mockReset()
    mockLoggerWarn.mockReset()
  })

  const singleArgSubscriptions = [
    {
      name: 'organizeBatch.onScanProgress',
      channel: 'duplicate:scan-progress',
      subscribe: (cb: any) => organizeApi.organizeBatch.onScanProgress(cb),
      samplePayload: { scanned: 10, total: 20 }
    },
    {
      name: 'virtualDirectory.onReorganizeProgress',
      channel: 'virtual-directory/reorganize-progress',
      subscribe: (cb: any) => organizeApi.virtualDirectory.onReorganizeProgress(cb),
      samplePayload: { currentStep: 1 }
    },
    {
      name: 'analyzedDirectory.onDimensionGroupsPatched',
      channel: 'analyzed-directory/dimension-groups-patched',
      subscribe: (cb: any) => organizeApi.analyzedDirectory.onDimensionGroupsPatched(cb),
      samplePayload: { workspaceId: 1, patches: [] }
    },
    {
      name: 'organizeRealDirectory.onCosineProgress',
      channel: 'organize-real-directory/cosine-progress',
      subscribe: (cb: any) => organizeApi.organizeRealDirectory.onCosineProgress(cb),
      samplePayload: {
        taskId: 't1',
        batchSeq: 1,
        phase: 'matching',
        processedFiles: 3,
        totalFiles: 10
      }
    },
    {
      name: 'organizeRealDirectory.onSmartClusterProgress',
      channel: 'organize-real-directory/smart-cluster-progress',
      subscribe: (cb: any) => organizeApi.organizeRealDirectory.onSmartClusterProgress(cb),
      samplePayload: {
        taskId: 't2',
        batchSeq: 1,
        phase: 'clustering',
        completed: 4,
        total: 8
      }
    },
    {
      name: 'organizeRealDirectory.onProgressUpdate',
      channel: 'organize-progress-update',
      subscribe: (cb: any) => organizeApi.organizeRealDirectory.onProgressUpdate(cb),
      samplePayload: { progress: 50 }
    },
    {
      name: 'organizeRealDirectory.onPlanProgress',
      channel: 'organize-plan-progress',
      subscribe: (cb: any) => organizeApi.organizeRealDirectory.onPlanProgress(cb),
      samplePayload: { step: 1 }
    }
  ]

  for (const item of singleArgSubscriptions) {
    it(`${item.name} 传入非函数 callback 时拒绝注册监听器、记录细粒度告警并返回安全退订函数`, () => {
      const invalidCases: Array<[unknown, string]> = [
        [undefined, 'undefined'],
        [null, 'null'],
        [[], 'array'],
        [{}, 'object'],
        ['not-a-fn', 'string'],
        [123, 'number']
      ]
      for (const [invalidCallback, expectedType] of invalidCases) {
        const unsub = item.subscribe(invalidCallback)
        expect(typeof unsub).toBe('function')
        expect(() => unsub()).not.toThrow()
        expect(() => unsub()).not.toThrow()
        expect(mockIpcRenderer.listenerCount(item.channel)).toBe(0)
        expect(mockLoggerWarn).toHaveBeenLastCalledWith(
          'IPC',
          expect.stringContaining(item.name),
          expect.objectContaining({
            channel: item.channel,
            callbackType: expectedType,
            stack: expect.any(String)
          })
        )
      }

      expect(mockLoggerWarn).toHaveBeenCalledTimes(invalidCases.length)

      // 触发主进程推送时不得抛出 callback is not a function
      expect(() => mockIpcRenderer.emit(item.channel, {}, item.samplePayload)).not.toThrow()
    })

    it(`${item.name} 传入合法函数 callback 时正常透传 payload 并支持幂等退订`, () => {
      const cb = vi.fn()
      const unsub = item.subscribe(cb)
      expect(mockIpcRenderer.listenerCount(item.channel)).toBe(1)

      mockIpcRenderer.emit(item.channel, { senderId: 1 }, item.samplePayload)
      expect(cb).toHaveBeenCalledTimes(1)
      expect(cb).toHaveBeenCalledWith(item.samplePayload)

      unsub()
      unsub()
      expect(mockIpcRenderer.listenerCount(item.channel)).toBe(0)

      mockIpcRenderer.emit(item.channel, { senderId: 1 }, item.samplePayload)
      expect(cb).toHaveBeenCalledTimes(1)
      expect(mockLoggerWarn).not.toHaveBeenCalled()
    })
  }

  it('organizeRealDirectory.removePlanProgressListener 仍可批量清空所有 organize-plan-progress 监听器', () => {
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    organizeApi.organizeRealDirectory.onPlanProgress(cb1)
    organizeApi.organizeRealDirectory.onPlanProgress(cb2)
    expect(mockIpcRenderer.listenerCount('organize-plan-progress')).toBe(2)

    organizeApi.organizeRealDirectory.removePlanProgressListener()
    expect(mockIpcRenderer.listenerCount('organize-plan-progress')).toBe(0)
  })

  it('onAIClassificationRequest 传入非函数 callback 时安全退订，合法函数透传 (event, request)', () => {
    const unsubInvalid = organizeApi.onAIClassificationRequest(undefined as any)
    expect(typeof unsubInvalid).toBe('function')
    expect(() => unsubInvalid()).not.toThrow()
    expect(mockIpcRenderer.listenerCount('ai-classification-request')).toBe(0)
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    expect(() => mockIpcRenderer.emit('ai-classification-request', {}, { id: 'r1' })).not.toThrow()

    const cb = vi.fn()
    const unsub = organizeApi.onAIClassificationRequest(cb)
    expect(mockIpcRenderer.listenerCount('ai-classification-request')).toBe(1)

    const fakeEvent = { senderId: 42 }
    const fakeReq = { requestId: 'req-1' }
    mockIpcRenderer.emit('ai-classification-request', fakeEvent, fakeReq)
    expect(cb).toHaveBeenCalledWith(fakeEvent, fakeReq)

    unsub()
    expect(mockIpcRenderer.listenerCount('ai-classification-request')).toBe(0)
  })
})
