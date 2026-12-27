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

function assertObject(val: unknown, name: string): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`Invalid IPC payload: ${name} must be an object`)
  }
  return val as Record<string, unknown>
}

function assertNonEmptyString(val: unknown, field: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Invalid IPC payload: ${field} must be a non-empty string`)
  }
  return val
}

function assertFiniteNumber(val: unknown, field: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Invalid IPC payload: ${field} must be a finite number`)
  }
  return val
}

function assertBoolean(val: unknown, field: string): boolean {
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid IPC payload: ${field} must be a boolean`)
  }
  return val
}

function assertOptionalString(val: unknown, field: string): void {
  if (val !== undefined && val !== null && typeof val !== 'string') {
    throw new Error(`Invalid IPC payload: ${field} must be a string`)
  }
}

function assertOptionalFiniteNumber(val: unknown, field: string): void {
  if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
    throw new Error(`Invalid IPC payload: ${field} must be a finite number`)
  }
}

function assertOptionalBoolean(val: unknown, field: string): void {
  if (val !== undefined && typeof val !== 'boolean') {
    throw new Error(`Invalid IPC payload: ${field} must be a boolean`)
  }
}

function assertOptionalStringArray(val: unknown, field: string): void {
  if (val !== undefined) {
    if (!Array.isArray(val) || val.some(item => typeof item !== 'string')) {
      throw new Error(`Invalid IPC payload: ${field} must be an array of strings`)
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
  sessionOwners: Map<string, number>
} {
  const ipc: IpcMainLike = options.ipc ?? (ipcMain as unknown as IpcMainLike)
  const trackedSenderIds = new Set<number>()
  /** sessionId -> sender.id 归属映射，防跨窗口误停/越权 seek */
  const sessionOwners = new Map<string, number>()

  const ensureService = (): SubtitleRuntimeService => {
    const svc = options.getService()
    if (!svc) {
      throw new Error('Subtitle runtime service is not initialized')
    }
    return svc
  }

  const clearSessionsForSender = (senderId: number) => {
    for (const [sid, ownerId] of sessionOwners.entries()) {
      if (ownerId === senderId) {
        sessionOwners.delete(sid)
      }
    }
  }

  const assertSessionOwner = (sessionId: string, senderId: number) => {
    const ownerId = sessionOwners.get(sessionId)
    if (ownerId !== undefined && ownerId !== senderId) {
      throw new Error('Unauthorized: session belongs to another window')
    }
  }

  const bindDestroyGc = (sender: IpcSenderLike) => {
    if (!sender) return
    if (sender.isDestroyed()) {
      trackedSenderIds.delete(sender.id)
      clearSessionsForSender(sender.id)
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
      clearSessionsForSender(sender.id)
      const svc = options.getService()
      if (svc) {
        void svc.handleWindowDestroyed(sender.id)
      }
    })
  }

  ipc.handle('subtitle:probe-tracks', async (_event, req: SubtitleProbeTracksRequest) => {
    const p = assertObject(req, 'probe-tracks')
    assertFiniteNumber(p.workspaceId, 'workspaceId')
    assertNonEmptyString(p.fileFingerprint, 'fileFingerprint')
    assertNonEmptyString(p.filePath, 'filePath')
    assertOptionalString(p.tgtLang, 'tgtLang')
    return ensureService().probeTracks(req)
  })

  ipc.handle('subtitle:start-session', async (event, req: SubtitleStartSessionRequest) => {
    const p = assertObject(req, 'start-session')
    assertFiniteNumber(p.workspaceId, 'workspaceId')
    assertNonEmptyString(p.fileFingerprint, 'fileFingerprint')
    assertNonEmptyString(p.filePath, 'filePath')
    assertNonEmptyString(p.tgtLang, 'tgtLang')
    assertBoolean(p.bilingualMode, 'bilingualMode')
    assertOptionalFiniteNumber(p.playheadMs, 'playheadMs')
    assertOptionalString(p.selectedTrack, 'selectedTrack')
    assertOptionalString(p.srcLang, 'srcLang')
    assertOptionalBoolean(p.forceRefreshAsr, 'forceRefreshAsr')

    if (!event?.sender || event.sender.isDestroyed()) {
      if (event?.sender) {
        bindDestroyGc(event.sender)
      }
      return { cancelled: true, error: 'SENDER_DESTROYED' }
    }

    bindDestroyGc(event.sender)
    const result = await ensureService().startSession(event.sender.id, req)
    if (result?.sessionId) {
      sessionOwners.set(result.sessionId, event.sender.id)
    }
    return result
  })

  ipc.handle('subtitle:stop-session', async (event, req: SubtitleStopSessionRequest) => {
    const p = assertObject(req, 'stop-session')
    const sessionId = assertNonEmptyString(p.sessionId, 'sessionId')
    assertSessionOwner(sessionId, event.sender.id)
    const res = await ensureService().stopSession(req)
    sessionOwners.delete(sessionId)
    return res
  })

  ipc.handle('subtitle:seek', async (event, req: SubtitleSeekRequest) => {
    const p = assertObject(req, 'seek')
    const sessionId = assertNonEmptyString(p.sessionId, 'sessionId')
    assertFiniteNumber(p.positionMs, 'positionMs')
    assertSessionOwner(sessionId, event.sender.id)
    return ensureService().seek(req)
  })

  ipc.handle('subtitle:edit-cue', async (_event, req: SubtitleEditCueRequest) => {
    const p = assertObject(req, 'edit-cue')
    assertNonEmptyString(p.sourceKey, 'sourceKey')
    assertNonEmptyString(p.cueId, 'cueId')
    assertNonEmptyString(p.tgtLang, 'tgtLang')
    assertOptionalString(p.srcText, 'srcText')
    assertOptionalString(p.tgtText, 'tgtText')
    assertOptionalFiniteNumber(p.startMs, 'startMs')
    assertOptionalFiniteNumber(p.endMs, 'endMs')
    assertOptionalBoolean(p.clearNeedsReview, 'clearNeedsReview')
    return ensureService().editCue(req)
  })

  ipc.handle('subtitle:enqueue-immediate', async (_event, req: SubtitleEnqueueImmediateRequest) => {
    const p = assertObject(req, 'enqueue-immediate')
    assertFiniteNumber(p.workspaceId, 'workspaceId')
    assertNonEmptyString(p.fileFingerprint, 'fileFingerprint')
    assertNonEmptyString(p.sourceKey, 'sourceKey')
    assertNonEmptyString(p.tgtLang, 'tgtLang')
    assertNonEmptyString(p.triggerSource, 'triggerSource')
    assertOptionalFiniteNumber(p.playheadMs, 'playheadMs')
    return ensureService().enqueueImmediate(req)
  })

  ipc.handle(
    'subtitle:enqueue-background',
    async (_event, req: SubtitleEnqueueBackgroundRequest) => {
      const p = assertObject(req, 'enqueue-background')
      assertFiniteNumber(p.workspaceId, 'workspaceId')
      if (
        !Array.isArray(p.fileFingerprints) ||
        p.fileFingerprints.some(fp => typeof fp !== 'string' || !fp.trim())
      ) {
        throw new Error('Invalid IPC payload: fileFingerprints must be a non-empty string array')
      }
      assertNonEmptyString(p.tgtLang, 'tgtLang')
      assertNonEmptyString(p.triggerSource, 'triggerSource')
      return ensureService().enqueueBackground(req)
    }
  )

  ipc.handle('subtitle:list-queue', async (_event, req: SubtitleListQueueRequest) => {
    const p = assertObject(req, 'list-queue')
    assertFiniteNumber(p.workspaceId, 'workspaceId')
    assertOptionalStringArray(p.statuses, 'statuses')
    assertOptionalFiniteNumber(p.limit, 'limit')
    assertOptionalFiniteNumber(p.offset, 'offset')
    return ensureService().listQueue(req)
  })

  ipc.handle('subtitle:control-queue', async (_event, req: SubtitleControlQueueRequest) => {
    const p = assertObject(req, 'control-queue')
    const action = assertNonEmptyString(p.action, 'action')
    if (!['promote', 'pause', 'resume', 'retry', 'cancel'].includes(action)) {
      throw new Error(`Invalid IPC payload: unsupported action "${action}"`)
    }
    assertOptionalBoolean(p.applyToAll, 'applyToAll')
    if (p.applyToAll) {
      assertFiniteNumber(p.workspaceId, 'workspaceId')
    } else {
      assertNonEmptyString(p.jobId, 'jobId')
    }
    return ensureService().controlQueue(req)
  })

  ipc.handle('subtitle:get-capability', async () => {
    return ensureService().getCapability()
  })

  ipc.handle(
    'subtitle:set-auto-bg-extract',
    async (_event, req: SubtitleSetAutoBgExtractRequest) => {
      const p = assertObject(req, 'set-auto-bg-extract')
      assertBoolean(p.enabled, 'enabled')
      assertOptionalBoolean(p.onlyWhenIdle, 'onlyWhenIdle')
      assertOptionalBoolean(p.onlyOnAcPower, 'onlyOnAcPower')
      assertOptionalString(p.defaultTargetLang, 'defaultTargetLang')
      return ensureService().setAutoBgExtract(req)
    }
  )

  return {
    trackedSenderIds,
    sessionOwners,
    unregister: () => {
      for (const ch of SUBTITLE_IPC_CHANNELS) {
        ipc.removeHandler?.(ch)
      }
      trackedSenderIds.clear()
      sessionOwners.clear()
    }
  }
}
