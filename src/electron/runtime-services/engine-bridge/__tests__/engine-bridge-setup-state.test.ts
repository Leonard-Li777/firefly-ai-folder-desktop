import * as os from 'node:os'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { AIErrorType } from '@firefly/types'

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn(() => os.tmpdir())
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  dialog: {
    showErrorBox: vi.fn(),
    showMessageBox: vi.fn()
  },
  powerMonitor: {
    on: vi.fn()
  },
  shell: {
    openPath: vi.fn()
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: vi.fn(() => ({
      getValue: vi.fn(),
      onValueChange: vi.fn(() => () => {})
    }))
  }
}))

import { EngineBridgeService } from '../engine-bridge-service/engine-bridge-service'

describe('EngineBridgeService setupState 与 lastErrorCode 快照派生', () => {
  const bridges: EngineBridgeService[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (bridges.length > 0) {
      const b = bridges.pop()
      await b?.stop()
    }
  })

  function createBridge(exePath: string | null = 'C:\\fake\\firefly-ai-engine.exe') {
    const bridge = EngineBridgeService.createForTest({ disableAutoBootstrap: true })
    bridges.push(bridge)
    vi.spyOn(bridge, 'resolveEngineExecutable').mockReturnValue(exePath)
    return bridge
  }

  it('未部署二进制时派生 needs_binary；已部署但离线时派生 offline 且 hasInstalledEngines 为 null', () => {
    const noBin = createBridge(null)
    expect(noBin.getSnapshot().setupState).toBe('needs_binary')

    const offline = createBridge('C:\\fake\\firefly-ai-engine.exe')
    offline.hasInstalledEngines = false
    const snap = offline.getSnapshot()
    expect(snap.setupState).toBe('offline')
    expect(snap.hasInstalledEngines).toBeNull()
  })

  it('在线且上报 GGUF 无模型错误时，lastErrorCode 归类为 MODEL_NOT_FOUND 且 setupState 为 needs_model', () => {
    const bridge = createBridge()
    bridge.applyStatus({
      status: 'error',
      last_error: '当前模型存储目录下未检测到任何 GGUF 模型文件，请先在模型管理中下载模型'
    })
    const snap = bridge.getSnapshot()
    expect(snap.connected).toBe(true)
    expect(snap.lastErrorCode).toBe(AIErrorType.MODEL_NOT_FOUND)
    expect(snap.setupState).toBe('needs_model')
  })

  it('stop() 会重置 hasInstalledEngines 与 lastErrorCode', async () => {
    const bridge = createBridge()
    bridge.applyStatus({
      status: 'error',
      last_error: '当前模型存储目录下未检测到任何 GGUF 模型文件，请先在模型管理中下载模型'
    })
    bridge.hasInstalledEngines = false
    expect(bridge.getSnapshot().setupState).toBe('needs_backend')

    await bridge.stop()
    expect(bridge.hasInstalledEngines).toBeNull()
    expect(bridge.getSnapshot().lastErrorCode).toBeNull()
    expect(bridge.getSnapshot().setupState).toBe('offline')
  })

  it('refreshBackendMatchType 收到空列表 [] 时将 hasInstalledEngines 从 null 置为 false 并广播，已就绪时派生 ready', async () => {
    const bridge = createBridge()
    vi.spyOn(bridge, 'ensureEventStream').mockImplementation(() => {})
    const broadcastSpy = vi.spyOn(bridge, 'broadcastStatus')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/list')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    })

    bridge.applyStatus({ status: 'stopped' })
    await vi.waitFor(() => {
      expect(bridge.hasInstalledEngines).toBe(false)
      expect(broadcastSpy).toHaveBeenCalled()
    })
    expect(bridge.getSnapshot().setupState).toBe('needs_backend')

    // 当引擎已安装且模型数 > 0 且状态为 ready 时，派生 ready
    fetchSpy.mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/list')) {
        return new Response(
          JSON.stringify([{ backend: 'cuda', isInstalled: true, matchType: 'best' }]),
          {
            status: 200
          }
        )
      }
      return new Response(JSON.stringify([]), { status: 200 })
    })
    ;(bridge as any).lastModelCount = 2
    bridge.hasInstalledEngines = true
    bridge.applyStatus({ status: 'ready' })
    expect(bridge.getSnapshot().setupState).toBe('ready')
  })
})
