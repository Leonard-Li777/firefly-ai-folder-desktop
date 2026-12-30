import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const handlers = new Map<string, (...args: any[]) => any>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: any[]) => any) => {
      handlers.set(channel, fn)
    })
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  dialog: {
    showOpenDialog: vi.fn()
  },
  app: {
    isPackaged: false,
    getPath: vi.fn(() => 'D:\\tmp')
  }
}))

import {
  initStartupGates,
  resetStartupGatesForTesting,
  settleGateFailed,
  settleGateOk
} from '../../../main/startup-gates'
import {
  ensureModularResourceDbReady,
  registerModularResourceIpcHandlers
} from '../modular-resource-ipc-handler'

describe('modular-resource IPC dbReady 启动门闸防竞态', () => {
  beforeEach(() => {
    handlers.clear()
    resetStartupGatesForTesting()
  })

  afterEach(() => {
    resetStartupGatesForTesting()
  })

  it('dbReady 未落地前挂起等待，正式主库就绪后再查询真实模块列表（避免误读空暂存库打回欢迎向导）', async () => {
    initStartupGates({ bypassAll: false })

    let dbInitialized = false
    const listModules = vi.fn(() =>
      dbInitialized ? [{ id: 'engine_gemma_unified', install_state: 'active' }] : []
    )
    registerModularResourceIpcHandlers({ listModules } as any)

    const listHandler = handlers.get('modular-resource:list')!
    const pendingResult = listHandler({}, { scope: 'installed' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(listModules).not.toHaveBeenCalled()

    dbInitialized = true
    settleGateOk('dbReady')

    const modules = await pendingResult
    expect(listModules).toHaveBeenCalledTimes(1)
    expect(modules).toEqual([{ id: 'engine_gemma_unified', install_state: 'active' }])
  })

  it('dbReady 门闸失败落地时抛错上浮，禁止将 DB 启动故障伪装成空列表触发向导误判', async () => {
    initStartupGates({ bypassAll: false })

    const listModules = vi.fn(() => [])
    registerModularResourceIpcHandlers({ listModules } as any)

    const listHandler = handlers.get('modular-resource:list')!
    const pendingResult = listHandler({}, { scope: 'installed' })

    settleGateFailed('dbReady', new Error('db init failed'))

    await expect(pendingResult).rejects.toThrow('DB_GATE_FAILED: db init failed')
    expect(listModules).not.toHaveBeenCalled()
  })

  it('调用前 dbReady 已提前 settleGateFailed 时仍显式抛错，不静默跳过', async () => {
    initStartupGates({ bypassAll: false })
    settleGateFailed('dbReady', new Error('early db crash'))

    const listModules = vi.fn(() => [])
    registerModularResourceIpcHandlers({ listModules } as any)

    const listHandler = handlers.get('modular-resource:list')!
    await expect(listHandler({}, { scope: 'installed' })).rejects.toThrow(
      'DB_GATE_FAILED: early db crash'
    )
    expect(listModules).not.toHaveBeenCalled()
  })

  it('调用前 dbReady 已提前 settleGateOk 或 bypassAll=true 时直接快路径放行', async () => {
    initStartupGates({ bypassAll: true })

    const listModules = vi.fn(() => [{ id: 'engine_classic_light', install_state: 'active' }])
    registerModularResourceIpcHandlers({ listModules } as any)

    const listHandler = handlers.get('modular-resource:list')!
    await expect(listHandler({}, { scope: 'installed' })).resolves.toEqual([
      { id: 'engine_classic_light', install_state: 'active' }
    ])
    expect(listModules).toHaveBeenCalledTimes(1)
  })

  it('未初始化 startup gates（如隔离单测）时直接放行不阻塞', async () => {
    const listModules = vi.fn(() => [{ id: 'engine_classic_light', install_state: 'active' }])
    registerModularResourceIpcHandlers({ listModules } as any)

    const listHandler = handlers.get('modular-resource:list')!
    await expect(listHandler({}, { scope: 'installed' })).resolves.toEqual([
      { id: 'engine_classic_light', install_state: 'active' }
    ])
    expect(listModules).toHaveBeenCalledTimes(1)
  })

  it('dbReady 就绪后若当前区域库无已安装基础引擎，modular-resource:list 触发磁盘逆向自愈并返回自愈后的已安装列表', async () => {
    initStartupGates({ bypassAll: true })

    let healed = false
    const listModules = vi.fn(() =>
      healed
        ? [
            {
              id: 'engine_gemma_unified',
              capability_slot: 'base_embedding',
              install_state: 'active'
            }
          ]
        : []
    )
    const reconcileBuiltinModuleBindingsSync = vi.fn()
    const healInstalledModulesFromDisk = vi.fn(async () => {
      healed = true
      return ['engine_gemma_unified']
    })

    registerModularResourceIpcHandlers({
      listModules,
      reconcileBuiltinModuleBindingsSync,
      healInstalledModulesFromDisk
    } as any)

    const listHandler = handlers.get('modular-resource:list')!
    const modules = await listHandler({}, { scope: 'installed' })

    expect(reconcileBuiltinModuleBindingsSync).toHaveBeenCalledTimes(1)
    expect(healInstalledModulesFromDisk).toHaveBeenCalledTimes(1)
    expect(listModules).toHaveBeenCalledTimes(2)
    expect(modules).toEqual([
      { id: 'engine_gemma_unified', capability_slot: 'base_embedding', install_state: 'active' }
    ])
  })

  it('modular-resource:list 带非引擎 category 过滤时不误触发磁盘逆向自愈', async () => {
    initStartupGates({ bypassAll: true })

    const listModules = vi.fn(() => [])
    const reconcileBuiltinModuleBindingsSync = vi.fn()
    const healInstalledModulesFromDisk = vi.fn(async () => ['engine_gemma_unified'])

    registerModularResourceIpcHandlers({
      listModules,
      reconcileBuiltinModuleBindingsSync,
      healInstalledModulesFromDisk
    } as any)

    const listHandler = handlers.get('modular-resource:list')!
    const modules = await listHandler({}, { scope: 'installed', category: 'perception' })

    expect(modules).toEqual([])
    expect(reconcileBuiltinModuleBindingsSync).not.toHaveBeenCalled()
    expect(healInstalledModulesFromDisk).not.toHaveBeenCalled()
  })

  it('modular-resource:list 带 category=ai-engine 过滤时正常触发磁盘逆向自愈', async () => {
    initStartupGates({ bypassAll: true })

    let healed = false
    const listModules = vi.fn(() =>
      healed
        ? [
            {
              id: 'engine_gemma_unified',
              capability_slot: 'base_embedding',
              install_state: 'active'
            }
          ]
        : []
    )
    const reconcileBuiltinModuleBindingsSync = vi.fn()
    const healInstalledModulesFromDisk = vi.fn(async () => {
      healed = true
      return ['engine_gemma_unified']
    })

    registerModularResourceIpcHandlers({
      listModules,
      reconcileBuiltinModuleBindingsSync,
      healInstalledModulesFromDisk
    } as any)

    const listHandler = handlers.get('modular-resource:list')!
    const modules = await listHandler({}, { scope: 'installed', category: 'ai-engine' })

    expect(reconcileBuiltinModuleBindingsSync).toHaveBeenCalledTimes(1)
    expect(healInstalledModulesFromDisk).toHaveBeenCalledTimes(1)
    expect(modules).toEqual([
      { id: 'engine_gemma_unified', capability_slot: 'base_embedding', install_state: 'active' }
    ])
  })

  it('install/uninstall/update-state/reconcile 等写入型 IPC 同样受 dbReady 门闸保护', async () => {
    initStartupGates({ bypassAll: false })

    const updateModuleState = vi.fn(async () => ({ ok: true }))
    registerModularResourceIpcHandlers({ updateModuleState } as any)

    const updateHandler = handlers.get('modular-resource:update-state')!
    const pending = updateHandler({}, 'engine_gemma_unified', { active: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(updateModuleState).not.toHaveBeenCalled()

    settleGateOk('dbReady')
    await expect(pending).resolves.toEqual({ ok: true })
    expect(updateModuleState).toHaveBeenCalledTimes(1)
  })

  it('dbReady 门闸超限时按 fail-closed 抛 DB_GATE_TIMEOUT，绝不放行命中空暂存库', async () => {
    initStartupGates({ bypassAll: false })

    await expect(ensureModularResourceDbReady('timeout-test', 30)).rejects.toThrow(
      'DB_GATE_TIMEOUT: timeout-test timed out after 30ms'
    )
  })
})
