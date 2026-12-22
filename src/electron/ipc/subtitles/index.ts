/**
 * 实时视频双语字幕 Electron IPC 处理器 (Ticket 06 / Spec §3.4)
 *
 * 11 条请求通道：
 * - subtitle:probe-tracks
 * - subtitle:start-session（绑定 webContents `destroyed` 自动 GC）
 * - subtitle:stop-session
 * - subtitle:seek
 * - subtitle:edit-cue
 * - subtitle:enqueue-immediate
 * - subtitle:enqueue-background
 * - subtitle:list-queue
 * - subtitle:control-queue
 * - subtitle:get-capability
 * - subtitle:set-auto-bg-extract
 *
 * 3 条推送事件：
 * - subtitle:cue-patch
 * - subtitle:job-progress
 * - subtitle:job-removed
 */

import { BrowserWindow, ipcMain } from 'electron'
import type {
  SubtitleControlQueueRequest,
  SubtitleCuePatchEvent,
  SubtitleEditCueRequest,
  SubtitleEnqueueBackgroundRequest,
  SubtitleEnqueueImmediateRequest,
  SubtitleJobProgressEvent,
  SubtitleJobRemovedEvent,
  SubtitleListQueueRequest,
  SubtitleProbeTracksRequest,
  SubtitleSeekRequest,
  SubtitleSetAutoBgExtractRequest,
  SubtitleStartSessionRequest,
  SubtitleStopSessionRequest
} from '@firefly/types'
import type {
  SubtitlePushBroadcaster,
  SubtitleRuntimeService
} from '../../runtime-services/ai/subtitle-runtime-service'

export const SUBTITLE_IPC_CHANNELS = [
  'subtitle:probe-tracks',
  'subtitle:start-session',
  'subtitle:stop-session',
  'subtitle:seek',
  'subtitle:edit-cue',
  'subtitle:enqueue-immediate',
  'subtitle:enqueue-background',
  'subtitle:list-queue',
  'subtitle:control-queue',
  'subtitle:get-capability',
  'subtitle:set-auto-bg-extract'
] as const

export const SUBTITLE_PUSH_EVENTS = {
  CUE_PATCH: 'subtitle:cue-patch',
  JOB_PROGRESS: 'subtitle:job-progress',
  JOB_REMOVED: 'subtitle:job-removed'
} as const

export interface IpcSenderLike {
  id: number
  isDestroyed: () => boolean
  send: (channel: string, payload: unknown) => void
  once: (event: 'destroyed', listener: () => void) => void
}

export interface IpcMainLike {
  handle: (
    channel: string,
    listener: (event: { sender: IpcSenderLike }, ...args: any[]) => any
  ) => void
  removeHandler?: (channel: string) => void
}

export function createElectronSubtitleBroadcaster(
  getWindows: () => Array<{ webContents: IpcSenderLike }> = () =>
    BrowserWindow.getAllWindows() as unknown as Array<{ webContents: IpcSenderLike }>
): SubtitlePushBroadcaster {
  return {
    sendCuePatch: (windowId: number, payload: SubtitleCuePatchEvent) => {
      for (const win of getWindows()) {
        if (!win.webContents.isDestroyed() && win.webContents.id === windowId) {
          win.webContents.send(SUBTITLE_PUSH_EVENTS.CUE_PATCH, payload)
        }
      }
    },
    broadcastJobProgress: (payload: SubtitleJobProgressEvent) => {
      for (const win of getWindows()) {
        if (!win.webContents.isDestroyed()) {
          win.webContents.send(SUBTITLE_PUSH_EVENTS.JOB_PROGRESS, payload)
        }
      }
    },
    broadcastJobRemoved: (payload: SubtitleJobRemovedEvent) => {
      for (const win of getWindows()) {
        if (!win.webContents.isDestroyed()) {
          win.webContents.send(SUBTITLE_PUSH_EVENTS.JOB_REMOVED, payload)
        }
      }
    }
  }
}

export interface RegisterSubtitleIpcOptions {
  ipc?: IpcMainLike
  getService: () => SubtitleRuntimeService | null
}

/**
 * 注册全部 11 条字幕 IPC 请求通道，并在 `subtitle:start-session` 时对每个 `webContents`
 * 幂等绑定 `once('destroyed')` 监听器，确保窗口关闭/崩溃时 P0 会话与租约 100% 自动回收。
 */
export function registerSubtitleIPCHandlers(options: RegisterSubtitleIpcOptions): {
  unregister: () => void
  trackedSenderIds: Set<number>
} {
  const ipc: IpcMainLike = options.ipc ?? (ipcMain as unknown as IpcMainLike)
  const trackedSenderIds = new Set<number>()

  const ensureService = (): SubtitleRuntimeService => {
    const svc = options.getService()
    if (!svc) {
      throw new Error('Subtitle runtime service is not initialized')
    }
    return svc
  }

  const bindDestroyGc = (sender: IpcSenderLike) => {
    if (!sender) return
    if (sender.isDestroyed()) {
      trackedSenderIds.delete(sender.id)
      const svc = options.getService()
      if (svc) {
        void svc.handleWindowDestroyed(sender.id)
      }
      return
    }
    if (trackedSenderIds.has(sender.id)) return
    trackedSenderIds.add(sender.id)
    sender.once('destroyed', () => {
      trackedSenderIds.delete(sender.id)
      const svc = options.getService()
      if (svc) {
        void svc.handleWindowDestroyed(sender.id)
      }
    })
  }

  ipc.handle('subtitle:probe-tracks', async (_event, req: SubtitleProbeTracksRequest) => {
    return ensureService().probeTracks(req)
  })

  ipc.handle('subtitle:start-session', async (event, req: SubtitleStartSessionRequest) => {
    bindDestroyGc(event.sender)
    return ensureService().startSession(event.sender.id, req)
  })

  ipc.handle('subtitle:stop-session', async (_event, req: SubtitleStopSessionRequest) => {
    return ensureService().stopSession(req)
  })

  ipc.handle('subtitle:seek', async (_event, req: SubtitleSeekRequest) => {
    return ensureService().seek(req)
  })

  ipc.handle('subtitle:edit-cue', async (_event, req: SubtitleEditCueRequest) => {
    return ensureService().editCue(req)
  })

  ipc.handle('subtitle:enqueue-immediate', async (_event, req: SubtitleEnqueueImmediateRequest) => {
    return ensureService().enqueueImmediate(req)
  })

  ipc.handle(
    'subtitle:enqueue-background',
    async (_event, req: SubtitleEnqueueBackgroundRequest) => {
      return ensureService().enqueueBackground(req)
    }
  )

  ipc.handle('subtitle:list-queue', async (_event, req: SubtitleListQueueRequest) => {
    return ensureService().listQueue(req)
  })

  ipc.handle('subtitle:control-queue', async (_event, req: SubtitleControlQueueRequest) => {
    return ensureService().controlQueue(req)
  })

  ipc.handle('subtitle:get-capability', async () => {
    return ensureService().getCapability()
  })

  ipc.handle(
    'subtitle:set-auto-bg-extract',
    async (_event, req: SubtitleSetAutoBgExtractRequest) => {
      return ensureService().setAutoBgExtract(req)
    }
  )

  return {
    trackedSenderIds,
    unregister: () => {
      for (const ch of SUBTITLE_IPC_CHANNELS) {
        ipc.removeHandler?.(ch)
      }
      trackedSenderIds.clear()
    }
  }
}
