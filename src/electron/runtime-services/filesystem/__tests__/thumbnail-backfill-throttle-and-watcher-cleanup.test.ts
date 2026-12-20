import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockSend, mockNotifyChanged } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockNotifyChanged: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
    getVersion: vi.fn(() => '4.2.0'),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: mockSend
        }
      }
    ])
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn()
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    store: Record<string, unknown> = {}
    get() {
      return undefined
    }
    set() {}
    has() {
      return false
    }
    delete() {}
    onDidAnyChange() {
      return () => {}
    }
  }
}))

vi.mock('../../system/workspace-runtime-context-service', () => ({
  workspaceRuntimeContextService: {
    notifyChanged: mockNotifyChanged
  }
}))

import {
  RendererThumbnailBackfillService,
  DIR_BROADCAST_DEBOUNCE_MS,
  DIR_BROADCAST_MAX_WAIT_MS,
  THUMBNAIL_UPDATE_DEDUP_WINDOW_MS
} from '../renderer-thumbnail-backfill-service'
import { fileWatcherService } from '../file-watcher-service'

describe('Ticket 02: 缩略图回填广播节流与 FileWatcherService cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockSend.mockClear()
    mockNotifyChanged.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('同目录连续触发 100 次，250ms 窗口内 directory-files-updated 仅发 1 次（降幅 >= 95%）且尾部仅通知 1 次 runtime context', async () => {
    const svc = new RendererThumbnailBackfillService()
    for (let i = 0; i < 100; i++) {
      await svc.broadcastThumbnailReady(
        `C:\\workspace\\photos\\img_${i}.glb`,
        `fp_${i}`,
        `C:\\cache\\thumb_${i}.png`,
        null
      )
    }

    // 窗口未到时不应发射 directory-files-updated
    expect(mockSend.mock.calls.filter(c => c[0] === 'directory-files-updated')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(DIR_BROADCAST_DEBOUNCE_MS)

    const dirCalls = mockSend.mock.calls.filter(c => c[0] === 'directory-files-updated')
    expect(dirCalls).toHaveLength(1)
    expect(dirCalls[0][1]).toBe('C:\\workspace\\photos')
    expect(mockNotifyChanged).toHaveBeenCalledTimes(1)
    expect(mockNotifyChanged).toHaveBeenCalledWith('renderer_thumbnail_backfilled')

    svc.dispose()
  })

  it('持续 1s 流式触发期间因 maxWait=1000ms 至少发射 1 次 directory-files-updated（防大目录饥饿）', async () => {
    const svc = new RendererThumbnailBackfillService()
    // 每 100ms 持续触发一次（始终小于 250ms debounce），持续 1100ms
    for (let i = 0; i < 11; i++) {
      await svc.broadcastThumbnailReady(
        `C:\\workspace\\stream\\item_${i}.glb`,
        `stream_fp_${i}`,
        `C:\\cache\\stream_${i}.png`,
        null
      )
      await vi.advanceTimersByTimeAsync(100)
    }

    const dirCalls = mockSend.mock.calls.filter(c => c[0] === 'directory-files-updated')
    expect(DIR_BROADCAST_MAX_WAIT_MS).toBe(1000)
    expect(dirCalls.length).toBeGreaterThanOrEqual(1)

    svc.dispose()
  })

  it('thumbnail-updated 保持单条 Payload 兼容并在 100ms 窗口内去重同指纹', async () => {
    const svc = new RendererThumbnailBackfillService()
    await svc.broadcastThumbnailReady('C:\\ws\\a.glb', 'same_fp', 'C:\\cache\\old.png', null)
    await svc.broadcastThumbnailReady('C:\\ws\\a.glb', 'same_fp', 'C:\\cache\\new.png', null)
    await svc.broadcastThumbnailReady('C:\\ws\\b.glb', 'other_fp', 'C:\\cache\\b.png', null)

    await vi.advanceTimersByTimeAsync(THUMBNAIL_UPDATE_DEDUP_WINDOW_MS)

    const thumbCalls = mockSend.mock.calls.filter(c => c[0] === 'thumbnail-updated')
    expect(thumbCalls).toHaveLength(2)
    expect(thumbCalls[0][1]).toEqual({
      filePath: 'C:\\ws\\a.glb',
      fileFingerprint: 'same_fp',
      thumbnailPath: 'C:\\cache\\new.png'
    })
    expect(thumbCalls[1][1]).toEqual({
      filePath: 'C:\\ws\\b.glb',
      fileFingerprint: 'other_fp',
      thumbnailPath: 'C:\\cache\\b.png'
    })

    svc.dispose()
  })

  it('dispose() / stop() 清空全部挂起定时器且后续推进时间不再发射 IPC', async () => {
    const svc = new RendererThumbnailBackfillService()
    await svc.broadcastThumbnailReady('C:\\ws\\x.glb', 'fp_x', 'C:\\cache\\x.png', null)
    expect(svc.getPendingBroadcastTimerCount()).toBeGreaterThan(0)

    svc.dispose()
    expect(svc.getPendingBroadcastTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(5000)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('fileWatcherService.cleanup() 清空 notificationTimers、fileEventLogTimers 与全部缓存 Map', async () => {
    const internal = fileWatcherService as any
    const t1 = setTimeout(() => {}, 10_000)
    const t2 = setTimeout(() => {}, 10_000)
    internal.notificationTimers.set('C:\\dir', t1)
    internal.fileEventLogTimers.set('新增', t2)
    internal.workspaceWhitelistCache.set(1, new Set(['.png']))
    internal.autoWatchMuteUntil.set(1, Date.now() + 1000)
    internal.syncingPaths.add('C:\\dir')
    internal.processingFiles.set('C:\\dir\\a.png', Symbol('tok'))
    internal.lastSyncTime.set('C:\\dir', Date.now())
    internal.fileEventLogCounts.set('新增', 3)
    internal.fileEventLogOmitted.set('新增', 2)

    await fileWatcherService.cleanup()

    expect(internal.notificationTimers.size).toBe(0)
    expect(internal.fileEventLogTimers.size).toBe(0)
    expect(internal.workspaceWhitelistCache.size).toBe(0)
    expect(internal.autoWatchMuteUntil.size).toBe(0)
    expect(internal.syncingPaths.size).toBe(0)
    expect(internal.processingFiles.size).toBe(0)
    expect(internal.lastSyncTime.size).toBe(0)
    expect(internal.fileEventLogCounts.size).toBe(0)
    expect(internal.fileEventLogOmitted.size).toBe(0)
  })
})
