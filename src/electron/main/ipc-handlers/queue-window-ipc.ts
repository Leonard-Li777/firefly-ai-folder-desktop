import { ipcMain, BrowserWindow } from 'electron'
import { createQueueWindow, closeQueueWindow, getQueueWindow } from '../window'
import { logger, LogCategory } from '@firefly/shared'

export interface QueueWindowLocatePayload {
  tab: 'main' | 'videos' | 'env' | 'av'
  /** 音画增强（av）页签精准定位到的子阶段：stage2=阶段1，stage3=阶段2 */
  avStage?: 'stage2' | 'stage3'
  workspaceId?: number
  statusFilter?: string
  filePath?: string
  fileFingerprint?: string
  itemId?: number
  highlight?: boolean
}

export interface PendingQueueLocatePayload extends QueueWindowLocatePayload {
  nonce: number
}

let locateNonceSeq = 0
let pendingLocateTarget: PendingQueueLocatePayload | null = null

export function resetQueueWindowLocateStateForTest(): void {
  locateNonceSeq = 0
  pendingLocateTarget = null
}

export function locateInQueueWindow(payload: QueueWindowLocatePayload): PendingQueueLocatePayload {
  const stamped: PendingQueueLocatePayload = {
    ...payload,
    nonce: ++locateNonceSeq
  }
  pendingLocateTarget = stamped
  let win = getQueueWindow()
  if (!win || win.isDestroyed()) {
    win = createQueueWindow()
  } else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send('queue-window:located', stamped)
  }
  return stamped
}

export function consumePendingQueueLocate(): PendingQueueLocatePayload | null {
  const current = pendingLocateTarget
  pendingLocateTarget = null
  return current
}

export function registerQueueWindowIPCHandlers() {
  ipcMain.handle('open-queue-window', async () => {
    logger.info(LogCategory.MAIN, '[IPC] 打开/唤起独立分析队列窗口')
    createQueueWindow()
  })

  ipcMain.handle('close-queue-window', async () => {
    logger.info(LogCategory.MAIN, '[IPC] 关闭独立分析队列窗口')
    closeQueueWindow()
  })

  ipcMain.handle('focus-queue-window', async () => {
    const win = getQueueWindow()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })

  ipcMain.handle('toggle-queue-window', async () => {
    const win = getQueueWindow()
    if (win && !win.isDestroyed()) {
      if (win.isFocused() && !win.isMinimized()) {
        win.close()
      } else {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    } else {
      createQueueWindow()
    }
  })

  ipcMain.handle(
    'set-queue-view-mode',
    async (_event, data: { mode: 'split' | 'window'; isSplitOpen: boolean }) => {
      logger.info(LogCategory.MAIN, '[IPC] 切换分析队列视图模式:', data)
      if (data.mode === 'window') {
        createQueueWindow()
      } else {
        closeQueueWindow()
      }

      // 广播给所有窗口同步状态
      BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
          win.webContents.send('queue-view-mode-changed', data)
        }
      })
    }
  )

  ipcMain.handle(
    'queue-window-control',
    async (event, action: 'minimize' | 'maximize' | 'unmaximize' | 'close') => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender)
      if (!senderWindow || senderWindow.isDestroyed()) return

      switch (action) {
        case 'minimize':
          senderWindow.minimize()
          break
        case 'maximize':
          if (senderWindow.isMaximized()) {
            senderWindow.unmaximize()
          } else {
            senderWindow.maximize()
          }
          break
        case 'unmaximize':
          senderWindow.unmaximize()
          break
        case 'close':
          senderWindow.close()
          break
      }
    }
  )

  ipcMain.handle('queue-window:locate', async (_event, payload: QueueWindowLocatePayload) => {
    logger.info(LogCategory.MAIN, '[IPC] 跨窗口定位分析队列目标:', payload)
    return locateInQueueWindow(payload)
  })

  ipcMain.handle('queue-window:consume-pending-locate', async () => {
    return consumePendingQueueLocate()
  })
}
