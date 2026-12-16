/**
 * 离屏抓拍隐藏窗口最小化安全 Preload 脚本 (`offscreen-preload.ts`)
 *
 * 规格对齐：Pro Design Asset Parsing & Multimodal Pipeline Spec v1.8.4 §2.2 / Ticket 05
 *
 * 安全不变量：
 * 1. 置空 `window.alert`、`window.confirm`、`window.prompt`，彻底防止恶意或异常页面弹窗阻塞离屏队列。
 * 2. Bootstrap 断言 WebGL 双保险禁用：`getContext('webgl') === null && getContext('webgl2') === null`。
 * 3. 通过 `contextBridge` 仅暴露极小只读握手接口 `__FF_OFFSCREEN__`：
 *    在 `document.readyState === 'complete'` + 渲染器显式 `ready` + 连续 2 次 `requestAnimationFrame`
 *    之后向主进程发送就绪信号，严禁暴露 Node/FS/通用 IPC 能力。
 */

import { contextBridge, ipcRenderer } from 'electron'

export const OFFSCREEN_IPC_CHANNELS = {
  RENDERER_READY: 'ff-offscreen:renderer-ready',
  RENDERER_ERROR: 'ff-offscreen:renderer-error',
  BOOTSTRAP_ASSERTION: 'ff-offscreen:bootstrap-assertion'
} as const

export interface WebGLDisableCheckResult {
  ok: boolean
  webglContextIsNull: boolean
  webgl2ContextIsNull: boolean
  experimentalWebglContextIsNull: boolean
  reason?: string
}

export interface OffscreenReadyPayload {
  taskId?: string
  width?: number
  height?: number
  webglDisabled: boolean
  readyState: string
}

export interface OffscreenErrorPayload {
  taskId?: string
  code: string
  message: string
}

export interface OffscreenBridgeApi {
  signalReady: (payload?: { taskId?: string; width?: number; height?: number }) => Promise<OffscreenReadyPayload>
  signalError: (payload: OffscreenErrorPayload) => void
  assertWebGLDisabled: () => WebGLDisableCheckResult
}

export interface OffscreenPreloadWindowLike {
  alert?: (...args: unknown[]) => unknown
  confirm?: (...args: unknown[]) => unknown
  prompt?: (...args: unknown[]) => unknown
  addEventListener?: (
    type: string,
    listener: () => void,
    options?: { once?: boolean }
  ) => void
  requestAnimationFrame?: (cb: (timestamp: number) => void) => number
}

export interface OffscreenPreloadDocumentLike {
  readyState: string
  createElement: (tagName: string) => {
    getContext?: (contextId: string) => unknown
  }
}

export interface OffscreenContextBridgeLike {
  exposeInMainWorld: (apiKey: string, api: unknown) => void
}

export interface OffscreenIpcRendererLike {
  send: (channel: string, ...args: unknown[]) => void
}

/**
 * 置空弹窗 API（`alert` / `confirm` / `prompt`），阻断任何同步模态对话框阻塞渲染器。
 */
export function neutralizeBlockingDialogs(targetWindow: OffscreenPreloadWindowLike): void {
  const noopAlert = (): undefined => undefined
  const noopConfirm = (): false => false
  const noopPrompt = (): null => null

  const defineSafe = (key: 'alert' | 'confirm' | 'prompt', fn: unknown): void => {
    try {
      Object.defineProperty(targetWindow, key, {
        value: fn,
        writable: false,
        configurable: true,
        enumerable: true
      })
    } catch {
      ;(targetWindow as Record<string, unknown>)[key] = fn
    }
  }

  defineSafe('alert', noopAlert)
  defineSafe('confirm', noopConfirm)
  defineSafe('prompt', noopPrompt)
}

/**
 * Bootstrap WebGL 禁用断言：
 * 强制验证 `canvas.getContext('webgl') === null && canvas.getContext('webgl2') === null`。
 */
export function assertWebGLDisabled(
  doc: OffscreenPreloadDocumentLike | undefined
): WebGLDisableCheckResult {
  if (!doc || typeof doc.createElement !== 'function') {
    return {
      ok: false,
      webglContextIsNull: false,
      webgl2ContextIsNull: false,
      experimentalWebglContextIsNull: false,
      reason: 'document_unavailable'
    }
  }

  try {
    const canvas = doc.createElement('canvas')
    if (!canvas || typeof canvas.getContext !== 'function') {
      return {
        ok: true,
        webglContextIsNull: true,
        webgl2ContextIsNull: true,
        experimentalWebglContextIsNull: true
      }
    }

    const webglCtx = canvas.getContext('webgl')
    const webgl2Ctx = canvas.getContext('webgl2')
    const expWebglCtx = canvas.getContext('experimental-webgl')

    const webglContextIsNull = webglCtx === null || webglCtx === undefined
    const webgl2ContextIsNull = webgl2Ctx === null || webgl2Ctx === undefined
    const experimentalWebglContextIsNull = expWebglCtx === null || expWebglCtx === undefined
    const ok = webglContextIsNull && webgl2ContextIsNull && experimentalWebglContextIsNull

    return {
      ok,
      webglContextIsNull,
      webgl2ContextIsNull,
      experimentalWebglContextIsNull,
      ...(ok ? {} : { reason: 'webgl_context_unexpectedly_available' })
    }
  } catch {
    // 某些无头/禁用环境下 getContext 抛异常亦等同于 WebGL 不可用
    return {
      ok: true,
      webglContextIsNull: true,
      webgl2ContextIsNull: true,
      experimentalWebglContextIsNull: true
    }
  }
}

/**
 * 等待 `document.readyState === 'complete'`。
 */
export function waitForDocumentComplete(
  win: OffscreenPreloadWindowLike,
  doc: OffscreenPreloadDocumentLike | undefined
): Promise<void> {
  if (!doc || doc.readyState === 'complete') {
    return Promise.resolve()
  }
  if (typeof win.addEventListener !== 'function') {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    win.addEventListener!('load', () => resolve(), { once: true })
  })
}

/**
 * 等待连续 2 次 `requestAnimationFrame`，确保 2D DOM/SVG/Canvas 首帧完成光栅提交。
 */
export function waitForTwoAnimationFrames(win: OffscreenPreloadWindowLike): Promise<void> {
  const raf =
    typeof win.requestAnimationFrame === 'function'
      ? win.requestAnimationFrame.bind(win)
      : (cb: (ts: number) => void) => {
          setTimeout(() => cb(Date.now()), 0)
          return 0
        }

  return new Promise((resolve) => {
    raf(() => {
      raf(() => {
        resolve()
      })
    })
  })
}

/**
 * 初始化离屏 Preload 环境（可被 Electron 运行时直接调用，也可在无头 Vitest 中传入 mock 对象单测）。
 */
export function bootstrapOffscreenPreload(deps: {
  windowObj: OffscreenPreloadWindowLike
  documentObj: OffscreenPreloadDocumentLike | undefined
  bridge: OffscreenContextBridgeLike
  ipc: OffscreenIpcRendererLike
}): OffscreenBridgeApi {
  const { windowObj, documentObj, bridge, ipc } = deps

  // 1. 立即置空阻塞弹窗 API
  neutralizeBlockingDialogs(windowObj)

  // 2. 构造极小只读桥接对象
  const api: OffscreenBridgeApi = {
    assertWebGLDisabled: () => assertWebGLDisabled(documentObj),

    signalReady: async (payload?: { taskId?: string; width?: number; height?: number }) => {
      await waitForDocumentComplete(windowObj, documentObj)
      await waitForTwoAnimationFrames(windowObj)
      const webglCheck = assertWebGLDisabled(documentObj)
      const readyPayload: OffscreenReadyPayload = {
        taskId: payload?.taskId,
        width: payload?.width,
        height: payload?.height,
        webglDisabled: webglCheck.ok,
        readyState: documentObj?.readyState ?? 'complete'
      }
      if (!webglCheck.ok) {
        ipc.send(OFFSCREEN_IPC_CHANNELS.RENDERER_ERROR, {
          taskId: payload?.taskId,
          code: 'WEBGL_ASSERTION_FAILED',
          message: webglCheck.reason ?? 'WebGL context must be null in offscreen-snapshot'
        } satisfies OffscreenErrorPayload)
      } else {
        ipc.send(OFFSCREEN_IPC_CHANNELS.RENDERER_READY, readyPayload)
      }
      return readyPayload
    },

    signalError: (payload: OffscreenErrorPayload) => {
      ipc.send(OFFSCREEN_IPC_CHANNELS.RENDERER_ERROR, {
        taskId: payload.taskId,
        code: String(payload.code || 'RENDERER_ERROR'),
        message: String(payload.message || 'Unknown offscreen renderer error')
      } satisfies OffscreenErrorPayload)
    }
  }

  bridge.exposeInMainWorld('__FF_OFFSCREEN__', api)

  // 3. 在文档就绪时自动上报一次 WebGL 禁用 bootstrap 断言
  void waitForDocumentComplete(windowObj, documentObj).then(() => {
    const assertion = assertWebGLDisabled(documentObj)
    try {
      ipc.send(OFFSCREEN_IPC_CHANNELS.BOOTSTRAP_ASSERTION, assertion)
    } catch {
      // ignore if window already closed
    }
  })

  return api
}

// 仅在 Electron Preload 上下文中自动执行初始化（避免在 Node 单测 import 时触发空 contextBridge）
const isElectronPreloadRuntime =
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  typeof contextBridge?.exposeInMainWorld === 'function' &&
  typeof ipcRenderer?.send === 'function'

if (isElectronPreloadRuntime) {
  bootstrapOffscreenPreload({
    windowObj: window as unknown as OffscreenPreloadWindowLike,
    documentObj: document as unknown as OffscreenPreloadDocumentLike,
    bridge: contextBridge,
    ipc: ipcRenderer
  })
}
