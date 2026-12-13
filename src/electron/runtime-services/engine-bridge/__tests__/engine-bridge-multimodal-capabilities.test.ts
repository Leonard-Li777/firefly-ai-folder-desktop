import * as os from 'node:os'
import { describe, it, expect, vi, afterEach } from 'vitest'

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

describe('EngineBridgeService 多模态能力与权威目录缓存', () => {
  const bridges: EngineBridgeService[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (bridges.length > 0) {
      const b = bridges.pop()
      await b?.stop()
    }
  })

  function createBridge() {
    const bridge = EngineBridgeService.createForTest({
      disableAutoBootstrap: true,
      disableLifecycleHooks: true
    })
    bridges.push(bridge)
    vi.spyOn(bridge, 'resolveEngineExecutable').mockReturnValue('C:\\fake\\firefly-ai-engine.exe')
    return bridge
  }

  it('refreshModelCount 保留 /api/models 的 isMultiModal 与 mmprojLocalPath，并派生 snapshot.activeMmproj', async () => {
    const bridge = createBridge()
    const modelPath =
      'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\Qwen3.5-0.8B-UD-Q4_K_XL.gguf'
    const mmprojPath =
      'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\mmproj-F16.gguf'

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/models/meta')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                id: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL',
                name: 'Qwen 3.5 0.8B (轻量识图)',
                source: 'modelscope',
                isMultiModal: true,
                mmproj: 'F16',
                capabilities: ['TEXT', 'IMAGE']
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify([
            {
              id: 'Qwen3.5-0.8B-UD-Q4_K_XL',
              name: 'Qwen3.5-0.8B-UD-Q4_K_XL',
              isDownloaded: true,
              isMultiModal: true,
              localPath: modelPath,
              mmprojLocalPath: mmprojPath,
              source: 'modelscope'
            }
          ]),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 200 })
    })
    ;(bridge as any).applyStatus({
      status: 'ready',
      current_model: modelPath,
      current_model_name: 'Qwen 3.5 0.8B (轻量识图)',
      active_language_model: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL@modelscope'
    })

    await (bridge as any).refreshModelCount()

    const caps = bridge.getDownloadedModelCapabilities()
    expect(caps).toEqual({
      isMultiModal: true,
      mmprojLocalPath: mmprojPath
    })

    const meta = bridge.getCachedEngineModelMeta()
    expect(meta?.id).toBe('unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL')
    expect(meta?.isMultiModal).toBe(true)

    const snap = bridge.getSnapshot()
    expect(snap.activeMmproj).toBe(mmprojPath)
  })

  it('引擎处于 stopped 状态时 activeMmproj 必须为 null；切换为 Embedding 模型时不得穿透继承旧语言模型的 mmproj', async () => {
    const bridge = createBridge()
    const vlmPath =
      'C:\\Users\\alice@corp.com\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\Qwen3.5-0.8B-UD-Q4_K_XL.gguf'
    const mmprojPath =
      'C:\\Users\\alice@corp.com\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\mmproj-F16.gguf'
    const embPath =
      'C:\\Users\\alice@corp.com\\models\\hub\\models\\Qwen\\Qwen3-Embedding-8B-GGUF\\Qwen3-Embedding-8B-Q6_K.gguf'

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/models/meta')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 })
      }
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify([
            {
              id: 'Qwen3.5-0.8B-UD-Q4_K_XL',
              name: 'Qwen3.5-0.8B-UD-Q4_K_XL',
              isDownloaded: true,
              isMultiModal: true,
              localPath: vlmPath,
              mmprojLocalPath: mmprojPath,
              source: 'modelscope'
            }
          ]),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 200 })
    })

    // 1) 路径含 @ 字符的用户名正常命中且不被截断
    ;(bridge as any).applyStatus({
      status: 'ready',
      current_model: vlmPath,
      active_language_model: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL@modelscope'
    })
    await (bridge as any).refreshModelCount()
    expect(bridge.getSnapshot().activeMmproj).toBe(mmprojPath)

    // 2) stopped 态必须清空 activeMmproj
    ;(bridge as any).applyStatus({
      status: 'stopped',
      current_model: vlmPath,
      active_language_model: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL@modelscope'
    })
    expect(bridge.getSnapshot().activeMmproj).toBeNull()

    // 3) 切换为未带 mmproj 的 Embedding 模型时，严禁穿透到 active_language_model
    ;(bridge as any).applyStatus({
      status: 'ready',
      current_model: embPath,
      active_language_model: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL@modelscope'
    })
    expect(bridge.getDownloadedModelCapabilities()).toBeNull()
    expect(bridge.getSnapshot().activeMmproj).toBeNull()
  })

  it('同名权重文件不劫持完整路径精确匹配、版本号不碰撞，且空白 active_mmproj 回退到本地 mmprojLocalPath', async () => {
    const bridge = createBridge()
    const vlPath = 'D:\\models\\orgB\\vl\\model.gguf'
    const vlMmproj = 'D:\\models\\orgB\\vl\\mmproj-F16.gguf'
    const textPath = 'D:\\models\\orgA\\text\\model.gguf'

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/models/meta')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 })
      }
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify([
            {
              id: 'orgB-vl-model',
              name: 'orgB-vl-model',
              fileName: 'model.gguf',
              isDownloaded: true,
              isMultiModal: true,
              localPath: vlPath,
              mmprojLocalPath: vlMmproj
            },
            {
              id: 'orgA-text-model',
              name: 'orgA-text-model',
              fileName: 'model.gguf',
              isDownloaded: true,
              isMultiModal: false,
              localPath: textPath
            },
            {
              id: 'qwen3.5-0.5b',
              name: 'qwen3.5-0.5b',
              isDownloaded: true,
              isMultiModal: true,
              localPath: 'D:\\models\\flat\\qwen3.5-0.5b.gguf',
              mmprojLocalPath: 'D:\\models\\flat\\mmproj-0.5b.gguf'
            }
          ]),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 200 })
    })
    ;(bridge as any).applyStatus({
      status: 'ready',
      current_model: vlPath,
      active_mmproj: '   '
    })
    await (bridge as any).refreshModelCount()

    // 1) 完整路径精确命中纯文本条目，不被前面同名的 model.gguf 劫持
    expect(bridge.getDownloadedModelCapabilities(textPath)).toEqual({
      isMultiModal: false,
      mmprojLocalPath: undefined
    })

    // 2) 版本号 0.8b 不会因正则剥离与 0.5b 碰撞；未入库的跨目录同名完整路径不会经 stem 误命中多模态目录
    expect(bridge.getDownloadedModelCapabilities('qwen3.5-0.8b')).toBeNull()
    expect(
      bridge.getDownloadedModelCapabilities('D:\\models\\unregistered-org\\model.gguf')
    ).toBeNull()

    // 3) 空白 active_mmproj 自动回退到已下载目录中的 mmprojLocalPath
    expect(bridge.getSnapshot().activeMmproj).toBe(vlMmproj)
  })
})
