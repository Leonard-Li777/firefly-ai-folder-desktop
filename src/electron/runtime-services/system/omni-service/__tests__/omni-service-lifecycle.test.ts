// @vitest-environment node
/**
 * OmniService 防自杀生命周期、四级 omniFetch、20 端口并发扫描、
 * 60s 自愈恢复终态与 Per-launch LaunchContext 精准归因单测 (Ticket 02 / Spec v1.7.3)
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockSpawn,
  mockBroadcastOmniStatus,
  mockAppState,
  mockDbState,
  mockKillProcessTree,
  mockAlivePids,
  mockConfigListeners
} = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockBroadcastOmniStatus: vi.fn(),
  mockAppState: { userDataDir: '' },
  mockDbState: { dbPath: null as string | null },
  mockKillProcessTree: vi.fn(),
  mockAlivePids: new Set<number>([51000, 51001, 51002]),
  mockConfigListeners: new Map<string, Array<(newVal: any, oldVal: any) => void>>()
}))

vi.mock('@pro/omni/pro-handshake', async () => {
  return await import('../../../../../shared/pro-stub/omni/pro-handshake')
})

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    killProcessTree: (pid: number) => mockKillProcessTree(pid),
    isPidAlive: (pid: number) => mockAlivePids.has(pid)
  }
})

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: any[]) => mockSpawn(...args)
  }
})

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: any[]) => mockSpawn(...args)
  }
})

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return mockAppState.userDataDir
      return os.tmpdir()
    })
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
  powerMonitor: { on: vi.fn() },
  shell: { openPath: vi.fn() }
}))

vi.mock('../helpers', () => ({
  broadcastOmniStatus: mockBroadcastOmniStatus
}))

vi.mock('../../../../main/worktree-env', () => ({
  isLocalDevRuntime: vi.fn(() => false)
}))

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: vi.fn(() => ({
      getValue: vi.fn(),
      onValueChange: vi.fn((key: string, cb: (newVal: any, oldVal: any) => void) => {
        const list = mockConfigListeners.get(key) ?? []
        list.push(cb)
        mockConfigListeners.set(key, list)
        return () => {
          const cur = mockConfigListeners.get(key)
          if (cur) {
            const idx = cur.indexOf(cb)
            if (idx >= 0) cur.splice(idx, 1)
          }
        }
      })
    }))
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s,
  i18nScope: { activeLanguage: 'zh-CN' }
}))

vi.mock('../../../database/database-service', () => ({
  databaseService: {
    getDbPath: vi.fn(() => mockDbState.dbPath)
  }
}))

vi.mock('../../modular-resource-service', () => ({
  modularResourceService: {
    getPluginsRootDir: vi.fn(() => ''),
    isRootUnavailable: vi.fn(() => false),
    listModules: vi.fn(() => []),
    getMountableResourcesSnapshot: vi.fn(() => [])
  }
}))

import { OmniService } from '../omni-service'
import { omniRestartDetailed } from '../omni-service-restart'

function createFakeChild(pid: number) {
  const child = new EventEmitter() as any
  child.pid = pid
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stderr.destroy = vi.fn()
  child.stdin = new EventEmitter()
  child.kill = vi.fn(() => {
    child.killed = true
    return true
  })
  return child
}

function resetOmniSingleton(): OmniService {
  const prev = (OmniService as any).instance as OmniService | undefined
  if (prev) {
    try {
      prev.stopImmediatelySync()
    } catch {}
  }
  ;(OmniService as any).instance = undefined
  return OmniService.getInstance()
}

describe('Ticket 02: OmniService 生命周期、四级 omniFetch、20 端口扫描与精准归因', () => {
  let tmpDir: string
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-lifecycle-t02-'))
    mockAppState.userDataDir = tmpDir
    mockDbState.dbPath = path.join(tmpDir, 'firefly-ai-folder.db')
    mockSpawn.mockReset()
    mockBroadcastOmniStatus.mockReset()
    mockKillProcessTree.mockReset()
    mockAlivePids.clear()
    mockAlivePids.add(51000)
    mockAlivePids.add(51001)
    mockAlivePids.add(51002)
    mockConfigListeners.clear()
    // 隔离防污染护栏：禁止单测默认穿透真实 fetch 访问本机运行中的开发态 firefly-omni (127.0.0.1:38200)
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      ) as any
  })

  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    const inst = (OmniService as any).instance as OmniService | undefined
    if (inst) {
      try {
        inst.stopImmediatelySync()
      } catch {}
      ;(OmniService as any).instance = undefined
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('停机早退守卫：stopImmediatelySync 清空状态、先递增代际再发 onLifecycleInactive，停机期禁拉起', async () => {
    const svc = resetOmniSingleton()
    const inactiveEvents: number[] = []
    svc.onLifecycleInactive(gen => inactiveEvents.push(gen))

    const initGen = svc.getGeneration()
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).expectedIdentity = { pid: 51000, instanceId: 'inst-a', port: 38200 }
    ;(svc as any).lastVerifiedAtMs = Date.now()
    expect(svc.isReady()).toBe(true)

    svc.stopImmediatelySync()

    expect(svc.getGeneration()).toBe(initGen + 1)
    expect(inactiveEvents).toEqual([initGen + 1])
    expect(svc.isReady()).toBe(false)
    expect((svc as any).cachedVersion).toBeNull()
    expect((svc as any).expectedIdentity).toBeNull()
    expect((svc as any).lastVerifiedAtMs).toBe(0)

    // 停机期 ensureRunning / doStart 必须立即返回 false，绝不 spawn
    expect(await svc.ensureRunning()).toBe(false)
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('复用态 isReady() 纯同步 30s TTL + X-Omni-Instance-Id 匹配刷新与不匹配自失效 + ECONNREFUSED 自失效', async () => {
    const svc = resetOmniSingleton()
    ;(svc as any).actualPort = 38200
    ;(svc as any).baseUrl = 'http://127.0.0.1:38200'
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).expectedIdentity = { pid: 51000, instanceId: 'boot-1', port: 38200 }
    ;(svc as any).lastVerifiedAtMs = Date.now() - 29_000
    expect(svc.isReady()).toBe(true)

    // 超 30s 同步返回 false
    ;(svc as any).lastVerifiedAtMs = Date.now() - 31_000
    expect(svc.isReady()).toBe(false)

    // 收到同源 2xx + 匹配 X-Omni-Instance-Id 立即刷新 TTL
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'X-Omni-Instance-Id': 'boot-1' }
      })
    }) as any
    await svc.omniFetch('http://127.0.0.1:38200/api/ping', { kind: 'call' })
    expect(svc.isReady()).toBe(true)

    // 收到不匹配 X-Omni-Instance-Id（即使 internal:true）立即自失效
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'X-Omni-Instance-Id': 'boot-foreign-999' }
      })
    }) as any
    await svc.omniFetch('http://127.0.0.1:38200/api/v1/engine/status', {
      kind: 'probe',
      internal: true
    })
    expect(svc.isReady()).toBe(false)
    expect((svc as any).expectedIdentity).toBeNull()

    // 重新建立复用态后，遇目标 baseUrl ECONNREFUSED 立即自失效
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).expectedIdentity = { pid: 51000, instanceId: 'boot-2', port: 38200 }
    ;(svc as any).lastVerifiedAtMs = Date.now()
    globalThis.fetch = vi.fn(async () => {
      const err: any = new TypeError('fetch failed')
      err.cause = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }
      throw err
    }) as any
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/v1/engine/status', {
        kind: 'probe',
        internal: true
      })
    ).rejects.toThrow()
    expect(svc.isReady()).toBe(false)
    expect((svc as any).expectedIdentity).toBeNull()

    // 若当前本来就未采纳任何外部实例（冷启动初次探测期），遇 ECONNREFUSED 不应误报「身份失效，清零采纳状态」
    const { logger } = await import('@firefly/shared')
    const warnSpy = vi.spyOn(logger, 'warn')
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/v1/engine/status', {
        kind: 'probe',
        internal: true
      })
    ).rejects.toThrow()
    expect(warnSpy.mock.calls.some(c => String(c[1]).includes('检测到当前实例身份失效'))).toBe(
      false
    )
    warnSpy.mockRestore()
  })

  it('20 端口并发扫描遇 3 个外来不同源实例时，绝不改动已采纳 expectedIdentity', async () => {
    const svc = resetOmniSingleton()
    const myIdentity = { pid: 51000, instanceId: 'my-own-boot', port: 38200 }
    ;(svc as any).actualPort = 38200
    ;(svc as any).baseUrl = 'http://127.0.0.1:38200'
    ;(svc as any).expectedIdentity = { ...myIdentity }
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).lastVerifiedAtMs = Date.now()

    const probedPorts: number[] = []
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const u = new URL(typeof url === 'string' ? url : url.toString())
      const port = Number(u.port)
      probedPorts.push(port)
      if (port === 38201 || port === 38202 || port === 38203) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            port,
            pid: 99000 + port,
            instanceId: `foreign-${port}`,
            userDataDir: 'D:\\other-worktree\\userData',
            masterDbPath: 'D:\\other-worktree\\firefly-ai-folder.db',
            targetVectorsDir: 'D:\\other-worktree\\vectors'
          }),
          {
            status: 200,
            headers: { 'X-Omni-Instance-Id': `foreign-${port}` }
          }
        )
      }
      const err: any = new TypeError('fetch failed')
      err.cause = { code: 'ECONNREFUSED' }
      throw err
    }) as any

    // 直接对 38201..38203 发起 verifyOmniInstance（模拟 20 端口扫描探测其他端口）
    const results = await Promise.all([
      (svc as any).verifyOmniInstance(38201, undefined, { timeoutMs: 3000, internal: true }),
      (svc as any).verifyOmniInstance(38202, undefined, { timeoutMs: 3000, internal: true }),
      (svc as any).verifyOmniInstance(38203, undefined, { timeoutMs: 3000, internal: true })
    ])

    expect(results.every((r: any) => r.ok === false)).toBe(true)
    expect(probedPorts).toEqual(expect.arrayContaining([38201, 38202, 38203]))
    // 已采纳身份纹丝不动
    expect((svc as any).expectedIdentity).toEqual(myIdentity)
    expect(svc.isReady()).toBe(true)
  })

  it('restartUnhealthyManaged 三项护栏：自失败计数扣除、internal:true 防递归、静默 10 分钟单次失败不重启且强杀前二次核验', async () => {
    vi.useFakeTimers()
    const svc = resetOmniSingleton()
    const fakeChild = createFakeChild(51000)
    ;(svc as any).process = fakeChild
    ;(svc as any).actualPort = 38200
    ;(svc as any).baseUrl = 'http://127.0.0.1:38200'
    ;(svc as any).cachedVersion = '1.8.0'

    const restartSpy = vi.spyOn(svc, 'restart').mockResolvedValue(true)

    // 1) internal:true 失败绝不累计 unhealthySince，也绝不触发重启
    globalThis.fetch = vi.fn(async () => {
      const err: any = new Error('timeout')
      err.name = 'TimeoutError'
      throw err
    }) as any

    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/v1/engine/status', {
        kind: 'probe',
        internal: true
      })
    ).rejects.toThrow()
    expect((svc as any).unhealthySince).toBeNull()
    expect(restartSpy).not.toHaveBeenCalled()

    // 2) 首次非 internal 失败记录 unhealthySince；静默 10 分钟后再失败一次应重置 unhealthySince，绝不立即重启
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    const firstUnhealthy = (svc as any).unhealthySince
    expect(typeof firstUnhealthy).toBe('number')

    vi.advanceTimersByTime(10 * 60 * 1000)
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    expect((svc as any).unhealthySince).toBeGreaterThan(firstUnhealthy)
    expect(restartSpy).not.toHaveBeenCalled()

    // 3) 持续不健康达 60s（中间每 20s 失败一次保持窗口不重置）：
    //    若有另一条在途请求（inflightCount 额外 +1）时不触发；仅本请求自身（otherInflight === 0）时触发
    vi.advanceTimersByTime(20_000)
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    vi.advanceTimersByTime(20_000)
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()

    // 模拟另有一条在途 long 请求：此时满 60s 不得触发重启
    ;(svc as any).inflightCount = 1
    vi.advanceTimersByTime(21_000)
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    expect(restartSpy).not.toHaveBeenCalled()

    // 清除外部在途请求后，仅本请求自身失败（otherInflight === 0）→ 触发单飞 restartUnhealthyManaged
    // 先验证：若二次核验 verifyOmniInstance(internal:true) 成功，则取消强杀重启
    ;(svc as any).inflightCount = 0
    const verifySpy = vi.spyOn(svc as any, 'verifyOmniInstance').mockResolvedValueOnce({ ok: true })
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    await vi.runOnlyPendingTimersAsync()
    expect(verifySpy).toHaveBeenCalledTimes(1)
    expect(restartSpy).not.toHaveBeenCalled()

    // 再次持续 60s 且二次核验确证失败 → 恰好触发 1 次有序 restart
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    vi.advanceTimersByTime(20_000)
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    vi.advanceTimersByTime(20_000)
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    vi.advanceTimersByTime(21_000)
    verifySpy.mockResolvedValueOnce({ ok: false, timedOut: true })
    await expect(
      svc.omniFetch('http://127.0.0.1:38200/api/test', { kind: 'call' })
    ).rejects.toThrow()
    await vi.runOnlyPendingTimersAsync()
    expect(restartSpy).toHaveBeenCalledTimes(1)
  })

  it('启动期 Rust OOM 崩溃（无换行 stderr 残段）精准归因 rust_oom 不写 DML 标记，过期代 close 不污染新实例', async () => {
    const svc = resetOmniSingleton()
    const fakeExe = path.join(tmpDir, 'firefly-omni.exe')
    fs.writeFileSync(fakeExe, 'stub')
    // 契约预检后择优：直接固定返回桩路径，避免真实候选遍历与 spawn 探针
    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: fakeExe,
      contractMismatch: null
    })
    vi.spyOn(svc as any, 'verifyOmniInstance').mockResolvedValue({
      ok: false,
      portRefused: true,
      explicitNonTimeoutFailure: true
    })

    const child1 = createFakeChild(51001)
    let resolveSpawned!: () => void
    const spawnedPromise = new Promise<void>(r => {
      resolveSpawned = r
    })
    mockSpawn.mockImplementationOnce(() => {
      resolveSpawned()
      return child1
    })

    const inactiveGens: number[] = []
    svc.onLifecycleInactive(gen => inactiveGens.push(gen))

    const startPromise = svc.start()
    await spawnedPromise
    expect(mockSpawn).toHaveBeenCalledTimes(1)
    const gen1 = svc.getGeneration()

    // 模拟先 exit 后排空无换行 stderr 尾段（Rust OOM __fastfail 0xC0000409）
    child1.exitCode = 0xc0000409
    child1.emit('exit', 0xc0000409, null)
    child1.stderr.emit('data', Buffer.from('memory allocation of 1073741824 bytes failed'))
    child1.emit('close', 0xc0000409, null)

    const started = await startPromise
    expect(started).toBe(false)
    // 精准归因 rust_oom：绝不写入 .omni-dml-crash.json，且触发了 onLifecycleInactive(gen1 + 1)
    const markerFile = path.join(tmpDir, '.omni-dml-crash.json')
    expect(fs.existsSync(markerFile)).toBe(false)
    expect(inactiveGens).toContain(gen1 + 1)

    // 模拟过期代（旧 child）延迟 close：绝不发回调、绝不污染当前新实例 this.process
    const child2 = createFakeChild(51002)
    ;(svc as any).process = child2
    const currentGenBeforeStaleClose = svc.getGeneration()
    const inactiveCountBefore = inactiveGens.length

    // 再次触发已过期代 child1 的 close（模拟迟到关闭）
    child1.emit('close', 1, null)
    await new Promise(r => setTimeout(r, 20))
    expect((svc as any).process).toBe(child2)
    expect(svc.getGeneration()).toBe(currentGenBeforeStaleClose)
    expect(inactiveGens.length).toBe(inactiveCountBefore)
  })

  it('GuardedKill 防误抹：已死亡子进程在 close 前触发 doStart 时，绝不调用 forceKillProcessTree 抹掉真实 DML 崩溃', async () => {
    const svc = resetOmniSingleton()
    const fakeExe = path.join(tmpDir, 'firefly-omni.exe')
    fs.writeFileSync(fakeExe, 'stub')
    // 契约预检后择优：直接固定返回桩路径，避免真实候选遍历与 spawn 探针
    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: fakeExe,
      contractMismatch: null
    })

    // 第 1 次启动成功：让 child1 挂载真实 close 监听并就绪
    let scanPhase = true
    const verifySpy = vi.spyOn(svc as any, 'verifyOmniInstance').mockImplementation(async () => ({
      ok: false,
      portRefused: true,
      explicitNonTimeoutFailure: true
    }))
    const healthSpy = vi.spyOn(svc, 'checkHealth').mockImplementation(async () => !scanPhase)
    vi.spyOn(svc, 'verifyMountManifestStatus').mockResolvedValue({
      ok: true,
      statusData: {
        status: 'ok',
        pid: 51001,
        instanceId: 'boot-51001',
        version: '1.8.0'
      }
    })

    const child1 = createFakeChild(51001)
    mockSpawn.mockImplementationOnce(() => {
      // emit FIREFLY_READY on next tick after listeners attach
      queueMicrotask(() => {
        scanPhase = false
        child1.stdout.emit(
          'data',
          Buffer.from('FIREFLY_READY:{"port":38200,"pid":51001,"instanceId":"boot-51001"}\n')
        )
      })
      return child1
    })

    expect(await svc.start()).toBe(true)
    const ctx1 = (svc as any).currentLaunchCtx
    expect(ctx1).toBeTruthy()
    expect(ctx1.spawnedWithDml).toBe(true)

    // 模拟 OS 进程已崩死（!isPidAlive），checkHealth 与 verifyOmniInstance 均失败，但 exit/close 尚未投递
    scanPhase = true
    mockAlivePids.delete(51001)
    verifySpy.mockResolvedValue({
      ok: false,
      portRefused: true,
      explicitNonTimeoutFailure: true
    })
    healthSpy.mockResolvedValue(false)

    const child2 = createFakeChild(51002)
    let resolveSpawn2!: () => void
    const spawn2Promise = new Promise<void>(r => {
      resolveSpawn2 = r
    })
    mockSpawn.mockImplementationOnce(() => {
      resolveSpawn2()
      return child2
    })

    // 在触发第二次 start() 期间投递迟到的 DirectML 原生崩溃 stderr + close
    const restartPromise = svc.start()
    setTimeout(() => {
      child1.exitCode = 0xc0000005
      child1.stderr.emit('data', Buffer.from('DirectML DXGI device removed\n'))
      child1.emit('close', 0xc0000005, null)
    }, 30)

    await spawn2Promise
    expect(mockKillProcessTree).not.toHaveBeenCalled()
    expect(ctx1.intentionalKill).toBe(false)

    // 结束新拉起的 child2 并验证 DML 崩溃标记已真实落盘
    child2.exitCode = 1
    child2.emit('close', 1, null)
    await restartPromise

    const markerFile = path.join(tmpDir, '.omni-dml-crash.json')
    expect(fs.existsSync(markerFile)).toBe(true)
  })

  it('Round1 修复：child close 同源外部接管完整刷新 expectedIdentity 与 isReady，且同 instanceId 复用刷探不假换代', async () => {
    const svc = resetOmniSingleton()
    const fakeExe = path.join(tmpDir, 'firefly-omni.exe')
    fs.writeFileSync(fakeExe, 'stub')
    // 契约预检后择优：直接固定返回桩路径，避免真实候选遍历与 spawn 探针
    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: fakeExe,
      contractMismatch: null
    })

    const instanceChangedGens: number[] = []
    svc.onInstanceChanged(g => instanceChangedGens.push(g))

    // 模拟 38200 上的活跃 HTTP 端点响应（避免无本地监听端口导致 kickEventStreamReconnect / ensureEventStream 真实 OS ECONNREFUSED 自失效）
    vi.spyOn(svc as any, 'kickEventStreamReconnect').mockImplementation(() => {})
    vi.spyOn(svc as any, 'ensureEventStream').mockImplementation(() => {})
    vi.spyOn(svc as any, 'syncConfigFromDesktop').mockResolvedValue(undefined)

    // 第 1 次走托管 spawn 启动成功（child1）
    let scanPhase = true
    const verifySpy = vi.spyOn(svc as any, 'verifyOmniInstance').mockImplementation(async () => ({
      ok: false,
      portRefused: true,
      explicitNonTimeoutFailure: true
    }))
    vi.spyOn(svc, 'checkHealth').mockImplementation(async () => !scanPhase)
    vi.spyOn(svc, 'verifyMountManifestStatus').mockResolvedValue({
      ok: true,
      statusData: {
        status: 'ok',
        pid: 52001,
        instanceId: 'child-52001',
        version: '1.8.0'
      }
    })
    const child1 = createFakeChild(52001)
    mockSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        scanPhase = false
        child1.stdout.emit(
          'data',
          Buffer.from('FIREFLY_READY:{"port":38200,"pid":52001,"instanceId":"child-52001"}\n')
        )
      })
      return child1
    })

    expect(await svc.start()).toBe(true)
    const genAfterBoot = svc.getGeneration()
    const spawnTsAfterBoot = (svc as any).lastSpawnedAt

    // 模拟托管 child1 关闭，但 38200 端口已有同源外部接管实例 ext-52002
    scanPhase = false
    verifySpy.mockResolvedValue({
      ok: true,
      data: { status: 'ok', pid: 52002, instanceId: 'ext-52002', version: '1.8.1' },
      headerInstanceId: 'ext-52002'
    })
    child1.exitCode = 1
    child1.emit('close', 1, null)
    await vi.waitFor(() => {
      expect((svc as any).expectedIdentity?.instanceId).toBe('ext-52002')
    })

    expect(svc.isReady()).toBe(true)
    expect((svc as any).connectedTarget?.instanceId).toBe('ext-52002')
    expect((svc as any).cachedVersion).toBe('1.8.1')
    const genAfterTakeover = svc.getGeneration()
    expect(genAfterTakeover).toBeGreaterThan(genAfterBoot)
    expect(instanceChangedGens).toContain(genAfterTakeover)

    // 模拟 30s TTL 过期后进入 doStart() 重扫并命中同一个外部实例 ext-52002：绝不假递增 generation 也绝不发射 onInstanceChanged
    const prevChangedCount = instanceChangedGens.length
    const prevLastSpawned = (svc as any).lastSpawnedAt
    await new Promise(r => setTimeout(r, 15))
    expect(await (svc as any).doStart()).toBe(true)
    expect(svc.getGeneration()).toBe(genAfterTakeover)
    expect(instanceChangedGens).toHaveLength(prevChangedCount)
    expect((svc as any).lastSpawnedAt).toBe(prevLastSpawned)
    expect(spawnTsAfterBoot).toBeGreaterThan(0)
  })

  it('Ticket 06: 仅通过 --bootstrap 启动并原子写入 omni-bootstrap.json，且 verifyMountManifestStatus 降级态不调用 stop()', async () => {
    const svc = resetOmniSingleton()
    const fakeExe = path.join(tmpDir, 'firefly-omni.exe')
    fs.writeFileSync(fakeExe, 'stub')
    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: fakeExe,
      contractMismatch: null
    })
    let scanPhase = true
    vi.spyOn(svc as any, 'verifyOmniInstance').mockResolvedValue({
      ok: false,
      portRefused: true,
      explicitNonTimeoutFailure: true
    })
    vi.spyOn(svc, 'checkHealth').mockImplementation(async () => !scanPhase)
    vi.spyOn(svc, 'verifyMountManifestStatus').mockResolvedValue({
      ok: false,
      transient: false,
      error: 'visualVocab status=stale',
      statusData: {
        status: 'ok',
        pid: 53001,
        instanceId: 'boot-53001',
        version: '0.1.9'
      }
    })
    const stopSpy = vi.spyOn(svc, 'stop')

    const child = createFakeChild(53001)
    let capturedArgs: string[] = []
    let capturedEnv: Record<string, string | undefined> = {}
    mockSpawn.mockImplementationOnce((_exe: string, args: string[], opts: any) => {
      capturedArgs = args
      capturedEnv = opts?.env || {}
      queueMicrotask(() => {
        scanPhase = false
        child.stdout.emit(
          'data',
          Buffer.from('FIREFLY_READY:{"port":38200,"pid":53001,"instanceId":"boot-53001"}\n')
        )
      })
      return child
    })

    const started = await svc.start()
    expect(started).toBe(true)
    expect(stopSpy).not.toHaveBeenCalled()
    expect(capturedArgs[0]).toBe('serve')
    expect(capturedArgs[1]).toBe('--bootstrap')
    const bootstrapPath = capturedArgs[2]
    expect(fs.existsSync(bootstrapPath)).toBe(true)
    const bootstrapJson = JSON.parse(fs.readFileSync(bootstrapPath, 'utf-8'))
    expect(bootstrapJson.schemaVersion).toBe(1)
    expect(bootstrapJson.storage.dbPath).toBe(mockDbState.dbPath)
    expect(capturedEnv.OMNI_PORT).toBeUndefined()
    expect(capturedEnv.OMNI_DB_PATH).toBeUndefined()
    expect(capturedEnv.FIREFLY_ONNX_DIR).toBeUndefined()
  })

  it('冷却期重入不抹掉 lastMountValidationError，且拓扑变更直接透传真实失败原因', async () => {
    const svc = resetOmniSingleton()
    vi.spyOn(svc, 'checkHealth').mockResolvedValue(false)
    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: null,
      contractMismatch: '检索式引擎组件版本过旧，引擎未启动'
    })

    // 首次拉起命中 CLI 契约不兼容，写入具体诊断并进入冷却
    expect(await svc.start()).toBe(false)
    expect(svc.getLastMountValidationError()).toContain('检索式引擎组件版本过旧')

    // 冷却期内再次拉起（如欢迎向导离线导入后触发拓扑变更）必须保留原错误，不得清空退回通用兜底
    expect(await svc.start()).toBe(false)
    expect(svc.getLastMountValidationError()).toContain('检索式引擎组件版本过旧')

    await expect(
      svc.handleTopologyChanged({
        moduleId: 'engine_gemma_unified',
        reason: 'offline_bundle_import',
        restartPolicy: 'ensure-running'
      })
    ).rejects.toThrow('检索式引擎组件版本过旧')
  })

  it('缺失可执行文件时记录明确失败原因，避免退回单轨挂载清单双向校验失败兜底', async () => {
    const svc = resetOmniSingleton()
    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: null,
      contractMismatch: null
    })

    expect(await svc.start()).toBe(false)
    expect(svc.getLastMountValidationError()).toContain('未找到 firefly-omni 可执行文件')

    // 缺失冷却期内二次触发仍保留明确原因
    expect(await svc.start()).toBe(false)
    expect(svc.getLastMountValidationError()).toContain('未找到 firefly-omni 可执行文件')
  })

  it('AC-06: resolveOmniRunDirCandidates 绝不回退 process.cwd()，且 ensureWritableDir 在只读目录时自动回退至下一级可写目录', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { resolveOmniRunDirCandidates, ensureWritableDir } =
      await import('../omni-service-launcher')

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-rundir-test-'))
    try {
      const userDataDir = path.join(tmpRoot, 'userData')
      const candidatesNoDb = resolveOmniRunDirCandidates(null, userDataDir, tmpRoot)
      expect(candidatesNoDb.length).toBeGreaterThanOrEqual(2)
      for (const c of candidatesNoDb) {
        expect(c.toLowerCase()).not.toContain(path.join(process.cwd(), '.run').toLowerCase())
      }
      expect(candidatesNoDb[0]).toBe(path.resolve(path.join(userDataDir, 'run')))

      // 模拟首候选为一个常规文件（mkdirSync 会报 EEXIST/ENOTDIR），自动回退到第二候选
      const fakeFileAsDir = path.join(tmpRoot, 'blocked-file')
      fs.writeFileSync(fakeFileAsDir, 'readonly-blocker')
      const chosen = ensureWritableDir([
        path.join(fakeFileAsDir, 'run'),
        path.join(userDataDir, 'run')
      ])
      expect(chosen).toBe(path.join(userDataDir, 'run'))
      expect(fs.existsSync(chosen!)).toBe(true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('AC-07 & R5: OmniInstanceLock 原子 wx 锁、bootTimeMs ±120s 容差、损坏锁接管、跨 PID 活锁不自动删、token 防误删与同 PID 安全重入', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { OmniInstanceLock, OMNI_LOCK_BOOT_TOLERANCE_MS } = await import('../../omni-security')

    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-lock-test-'))
    try {
      const baseBoot = 1_700_000_000_000

      // 1) 同次开机内跨 PID 活锁（含同 boot PID 复用）：不自动删除，返回 false
      const lockPath = path.join(runDir, 'firefly-omni.lock')
      const foreignToken = 'foreign-token-1234'
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, bootTimeMs: baseBoot + 30_000, token: foreignToken })
      )
      const contender = new OmniInstanceLock(runDir, {
        getBootTimeMs: () => baseBoot,
        isPidAlive: () => 'alive'
      })
      expect(contender.acquire(false)).toBe(false)
      expect(contender.isAcquired()).toBe(false)
      // 锁文件未被删除，调用 release() 也绝不误删他人锁
      contender.release()
      expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(foreignToken)

      // 2) 跨重启（bootDelta > 120s）：自动清理陈旧锁并原子接管
      const afterReboot = new OmniInstanceLock(runDir, {
        getBootTimeMs: () => baseBoot + OMNI_LOCK_BOOT_TOLERANCE_MS + 60_000,
        isPidAlive: () => 'alive'
      })
      expect(afterReboot.acquire(false)).toBe(true)
      expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(afterReboot.getToken())

      // 3) token 不匹配绝不误删新锁（模拟旧实例 late-close release）
      const staleOld = new OmniInstanceLock(runDir, {
        getBootTimeMs: () => baseBoot + OMNI_LOCK_BOOT_TOLERANCE_MS + 60_000
      })
      ;(staleOld as any).acquired = true
      staleOld.release()
      expect(fs.existsSync(lockPath)).toBe(true)
      expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(afterReboot.getToken())

      // 4) 同 PID 无活子进程重入接管零告警；有活子进程则拒
      const samePidBusy = new OmniInstanceLock(runDir, {
        getBootTimeMs: () => baseBoot + OMNI_LOCK_BOOT_TOLERANCE_MS + 60_000
      })
      expect(samePidBusy.acquire(true)).toBe(false)

      const samePidReentry = new OmniInstanceLock(runDir, {
        getBootTimeMs: () => baseBoot + OMNI_LOCK_BOOT_TOLERANCE_MS + 60_000
      })
      expect(samePidReentry.acquire(false)).toBe(true)
      samePidReentry.release()
      expect(fs.existsSync(lockPath)).toBe(false)

      // 5) 锁文件内容为空/截断损坏时自动判定陈旧并安全接管
      fs.writeFileSync(lockPath, '{broken-json')
      const recoverCorrupt = new OmniInstanceLock(runDir, {
        getBootTimeMs: () => baseBoot
      })
      expect(recoverCorrupt.acquire(false)).toBe(true)
      recoverCorrupt.release()
      expect(fs.existsSync(lockPath)).toBe(false)
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('优雅重启竞态防护：restart() 停机期打断在途 perceive，等待重启就绪后自动重试一次并成功', async () => {
    const svc = resetOmniSingleton()
    ;(svc as any).actualPort = 38200
    ;(svc as any).baseUrl = 'http://127.0.0.1:38200'
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).expectedIdentity = { pid: 51000, instanceId: 'boot-1', port: 38200 }
    ;(svc as any).lastVerifiedAtMs = Date.now()
    ;(svc as any).currentGeneration = 5

    let resolveStop!: () => void
    const stopGate = new Promise<void>(resolve => {
      resolveStop = resolve
    })
    let startFromRestartCalled = false

    vi.spyOn(svc as any, 'stop').mockImplementation(async () => {
      ;(svc as any).isIntentionalStopping = true
      ;(svc as any).currentGeneration = 6
      await stopGate
      ;(svc as any).isIntentionalStopping = false
    })
    vi.spyOn(svc as any, 'waitForPortReleased').mockResolvedValue(true)
    const origStart = svc.start.bind(svc)
    vi.spyOn(svc, 'start').mockImplementation(async (opts?: { fromRestart?: boolean }) => {
      if (opts?.fromRestart) {
        startFromRestartCalled = true
        ;(svc as any).cachedVersion = '1.8.0'
        ;(svc as any).expectedIdentity = { pid: 51001, instanceId: 'boot-2', port: 38200 }
        ;(svc as any).lastVerifiedAtMs = Date.now()
        ;(svc as any).currentGeneration = 7
        return true
      }
      return origStart(opts)
    })

    let fetchCalls = 0
    let restartTask!: Promise<boolean>
    let ensureRunningMidRestart!: Promise<boolean>

    globalThis.fetch = vi.fn(async () => {
      fetchCalls++
      if (fetchCalls === 1) {
        // 模拟在途 perceive 被后台可选插件激活触发的优雅重启打断
        restartTask = svc.restart()
        // 重启处于 stop() 阶段（isIntentionalStopping=true）时，并发 ensureRunning 必须等待重启而非直接返回 false
        ensureRunningMidRestart = svc.ensureRunning()
        // 放行 stop() 完成，但 perceive 的 catch 先于 restart 完成执行
        setTimeout(() => resolveStop(), 15)
        const err: any = new TypeError('fetch failed')
        err.cause = { code: 'ECONNRESET', message: 'socket hang up' }
        throw err
      }
      return new Response(
        JSON.stringify({
          file_path: '/tmp/sample.docx',
          markdown_content: 'recovered content after restart'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as any

    const result = await svc.perceive('/tmp/sample.docx')
    expect(await restartTask).toBe(true)
    expect(await ensureRunningMidRestart).toBe(true)
    expect(startFromRestartCalled).toBe(true)
    expect(fetchCalls).toBe(2)
    expect(result?.markdown_content).toBe('recovered content after restart')
  })

  it('优雅重启刚结束代际已切换：在途 perceive 迟到进入 catch 仍识别代际变更并重试一次', async () => {
    const svc = resetOmniSingleton()
    ;(svc as any).actualPort = 38200
    ;(svc as any).baseUrl = 'http://127.0.0.1:38200'
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).process = {
      pid: 51002,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: vi.fn()
    } as any
    ;(svc as any).currentGeneration = 10

    vi.spyOn(svc, 'checkHealth').mockResolvedValue(true)

    let fetchCalls = 0
    globalThis.fetch = vi.fn(async () => {
      fetchCalls++
      if (fetchCalls === 1) {
        // 模拟重启已经完成且新进程已存活（restartPromise 已清空、但 generation 从 10 升至 12）
        ;(svc as any).currentGeneration = 12
        const err: any = new TypeError('fetch failed')
        err.cause = { code: 'ECONNRESET', message: 'read ECONNRESET' }
        throw err
      }
      return new Response(
        JSON.stringify({
          file_path: '/tmp/late-catch.docx',
          markdown_content: 'recovered after gen bump'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as any

    const result = await svc.perceive('/tmp/late-catch.docx')
    expect(fetchCalls).toBe(2)
    expect(result?.markdown_content).toBe('recovered after gen bump')
  })
})

describe('V4.1.3 Ticket 01: Omni 双配置 80ms 防抖与阶段感知单飞重启折叠 (AC-1 ~ AC-4)', () => {
  let tmpDir: string
  const originalFetch = globalThis.fetch

  function emitConfigChange(key: string, newVal: any, oldVal: any): void {
    const list = mockConfigListeners.get(key) ?? []
    for (const cb of list) {
      cb(newVal, oldVal)
    }
  }

  async function flushMicrotasks(rounds = 6): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve()
    }
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-restart-t01-'))
    mockAppState.userDataDir = tmpDir
    mockDbState.dbPath = path.join(tmpDir, 'firefly-ai-folder.db')
    mockSpawn.mockReset()
    mockBroadcastOmniStatus.mockReset()
    mockKillProcessTree.mockReset()
    mockAlivePids.clear()
    mockAlivePids.add(51000)
    mockConfigListeners.clear()
    // 隔离防污染护栏：禁止单测默认穿透真实 fetch 访问本机运行中的开发态 firefly-omni (127.0.0.1:38200)
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      ) as any
  })

  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    const inst = (OmniService as any).instance as OmniService | undefined
    if (inst) {
      try {
        inst.stopImmediatelySync()
      } catch {}
      ;(OmniService as any).instance = undefined
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('AC-1：运行态 10ms 内连写 AI_EMBEDDING_PROFILE 与 EMBEDDING_MRL_DIMENSION，80ms 防抖后 stop/start 各仅触发 1 次', async () => {
    vi.useFakeTimers()
    const svc = resetOmniSingleton()
    await flushMicrotasks()
    ;(svc as any).managedLifecycleActive = true
    ;(svc as any).process = createFakeChild(51000)
    const stopSpy = vi.spyOn(svc, 'stop').mockResolvedValue(undefined)
    vi.spyOn(svc, 'waitForPortReleased').mockResolvedValue(true)
    const startSpy = vi.spyOn(svc, 'start').mockResolvedValue(true)

    emitConfigChange('AI_EMBEDDING_PROFILE', 'gemma_unified', 'classic_light')
    vi.advanceTimersByTime(10)
    emitConfigChange('EMBEDDING_MRL_DIMENSION', 512, 256)

    // 第 2 次写入重排 80ms 防抖（总计 90ms 到期），89ms 时仍未触发
    vi.advanceTimersByTime(79)
    await flushMicrotasks()
    expect(stopSpy).toHaveBeenCalledTimes(0)
    expect(startSpy).toHaveBeenCalledTimes(0)

    vi.advanceTimersByTime(1)
    await flushMicrotasks(12)
    expect(stopSpy).toHaveBeenCalledTimes(1)
    expect(stopSpy).toHaveBeenCalledWith({ internal: true })
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledWith({ fromRestart: true })
  })

  it('AC-2：未启动态变更两键不触发重启；外部复用态正常触发 1 次重启', async () => {
    vi.useFakeTimers()
    const svc = resetOmniSingleton()
    await flushMicrotasks()
    ;(svc as any).managedLifecycleActive = true
    ;(svc as any).process = null
    ;(svc as any).startPromise = null
    ;(svc as any).restartPromise = null
    const restartSpy = vi.spyOn(svc, 'restart').mockResolvedValue(true)

    // 1. 未启动态短路
    emitConfigChange('AI_EMBEDDING_PROFILE', 'gemma_unified', 'classic_light')
    emitConfigChange('EMBEDDING_MRL_DIMENSION', 512, 256)
    vi.advanceTimersByTime(200)
    await flushMicrotasks()
    expect(restartSpy).toHaveBeenCalledTimes(0)

    // 2. 外部复用态（process === null && isReady() === true && managedLifecycleActive === true）正常触发 1 次
    ;(svc as any).cachedVersion = '1.8.0'
    ;(svc as any).expectedIdentity = { pid: 51000, instanceId: 'reuse-1', port: 38200 }
    ;(svc as any).lastVerifiedAtMs = Date.now()
    expect(svc.isReady()).toBe(true)

    emitConfigChange('AI_EMBEDDING_PROFILE', 'classic_light', 'gemma_unified')
    vi.advanceTimersByTime(10)
    emitConfigChange('EMBEDDING_MRL_DIMENSION', 256, 512)
    vi.advanceTimersByTime(80)
    await flushMicrotasks()
    expect(restartSpy).toHaveBeenCalledTimes(1)
  })

  it('AC-3a：stopping 期并发 3 次 restart 仅拉起 1 次，且进入 starting 前即时清理 stopping 期遗留防抖定时器', async () => {
    vi.useFakeTimers()
    const svc = resetOmniSingleton()
    await flushMicrotasks()
    ;(svc as any).managedLifecycleActive = true
    ;(svc as any).process = createFakeChild(51000)

    let releaseStop!: () => void
    const stopGate = new Promise<void>(resolve => {
      releaseStop = resolve
    })
    let releaseStart!: () => void
    const startGate = new Promise<boolean>(resolve => {
      releaseStart = () => resolve(true)
    })

    vi.spyOn(svc, 'stop').mockImplementation(async () => {
      await stopGate
    })
    vi.spyOn(svc, 'waitForPortReleased').mockResolvedValue(true)
    const startSpy = vi.spyOn(svc, 'start').mockImplementation(async () => startGate)

    const p1 = svc.restart()
    await flushMicrotasks()
    expect((svc as any).restartPhase).toBe('stopping')

    // stopping 期并发再发起 2 次 restart，并在末段安排一个 20ms 防抖定时器
    const p2 = svc.restart()
    const p3 = svc.restart()
    ;(svc as any).scheduleConfigRestart('stopping-late-config', 20)
    expect((svc as any).configRestartTimer).not.toBeNull()

    // 放行 stop -> 进入 starting（应立即清理旧防抖定时器）
    releaseStop()
    await flushMicrotasks(8)
    expect((svc as any).restartPhase).toBe('starting')
    expect((svc as any).configRestartTimer).toBeNull()

    // 推进 50ms 超过原 20ms 防抖期，不应触发尾沿入队
    vi.advanceTimersByTime(50)
    await flushMicrotasks()
    expect((svc as any).queuedFollowupRestart).toBe(false)

    releaseStart()
    expect(await Promise.all([p1, p2, p3])).toEqual([true, true, true])
    expect(startSpy).toHaveBeenCalledTimes(1)
  })

  it('AC-3b：starting 期并发 3 次 restart 折叠为 2 次；底层 start 抛错零 unhandledRejection 且 finally 全复位', async () => {
    const svc = resetOmniSingleton()
    ;(svc as any).managedLifecycleActive = true

    vi.spyOn(svc, 'stop').mockResolvedValue(undefined)
    vi.spyOn(svc, 'waitForPortReleased').mockResolvedValue(true)

    let startCall = 0
    let releaseFirstStart!: () => void
    const firstStartGate = new Promise<boolean>(resolve => {
      releaseFirstStart = () => resolve(true)
    })
    const startSpy = vi.spyOn(svc, 'start').mockImplementation(async () => {
      startCall++
      if (startCall === 1) {
        return firstStartGate
      }
      return true
    })

    const p1 = svc.restart()
    await flushMicrotasks(8)
    expect((svc as any).restartPhase).toBe('starting')

    // starting 期间并发 3 次 restart 折叠为 1 次尾沿
    const p2 = svc.restart()
    const p3 = svc.restart()
    const p4 = svc.restart()
    expect((svc as any).queuedFollowupRestart).toBe(true)

    releaseFirstStart()
    expect(await Promise.all([p1, p2, p3, p4])).toEqual([true, true, true, true])
    expect(startSpy).toHaveBeenCalledTimes(2)

    // 底层 start 抛错且无人订阅兼容 restartPromise -> 原样 reject、零 unhandledRejection、finally 全复位
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      startSpy.mockRejectedValueOnce(new Error('spawn-boom'))
      await expect(omniRestartDetailed(svc)).rejects.toThrow('spawn-boom')
      await new Promise(r => setTimeout(r, 20))
      expect(unhandled).toEqual([])
      expect((svc as any).restartPhase).toBe('idle')
      expect((svc as any).restartPromise).toBeNull()
      expect((svc as any).restartDetailedPromise).toBeNull()
      expect((svc as any).queuedFollowupRestart).toBe(false)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('AC-3c：单 task 超过 3 轮尾沿诚实返回 failed 且保留定时器；不吞 configChangeGen > genAtSpawn 后发配置变更', async () => {
    vi.useFakeTimers()
    const svc = resetOmniSingleton()
    ;(svc as any).managedLifecycleActive = true
    ;(svc as any).process = createFakeChild(51000)

    vi.spyOn(svc, 'stop').mockResolvedValue(undefined)
    vi.spyOn(svc, 'waitForPortReleased').mockResolvedValue(true)

    // 1. 连续触发尾沿超出 MAX_FOLLOWUP_ROUNDS (3 轮)
    let startCalls = 0
    const startSpy = vi.spyOn(svc, 'start').mockImplementation(async () => {
      startCalls++
      // 每轮 starting 期间均再入队尾沿请求
      void svc.restart()
      if (startCalls === 4) {
        ;(svc as any).scheduleConfigRestart('post-cap-config', 80)
      }
      return true
    })

    const cappedRes = await omniRestartDetailed(svc)
    expect(cappedRes).toEqual({ ok: false, outcome: 'failed' })
    expect(startCalls).toBe(4) // 初始 1 轮 + 3 轮尾沿
    expect((svc as any).configRestartTimer).not.toBeNull()
    clearTimeout((svc as any).configRestartTimer)
    ;(svc as any).configRestartTimer = null

    // 2. 最后一次 start() 拉起之后新触发的配置变更 (configChangeGen > genAtSpawn) 不被收敛清理吞掉
    startSpy.mockImplementationOnce(async () => {
      ;(svc as any).scheduleConfigRestart('after-spawn-config', 80)
      return true
    })
    const okRes = await omniRestartDetailed(svc)
    expect(okRes).toEqual({ ok: true, outcome: 'ok' })
    expect((svc as any).configRestartTimer).not.toBeNull()
    clearTimeout((svc as any).configRestartTimer)
    ;(svc as any).configRestartTimer = null
  })

  it('AC-4a：全窗口外部停机取消（同 tick、防抖挂起、stopping 复用 stopPromise、starting+尾沿）且拓扑变更取消不误回滚', async () => {
    // 1. 同 tick restart(); stop()
    const svc1 = resetOmniSingleton()
    vi.spyOn(svc1, 'waitForPortReleased').mockResolvedValue(true)
    const startSpy1 = vi.spyOn(svc1, 'start').mockResolvedValue(true)
    const r1 = omniRestartDetailed(svc1)
    const s1 = svc1.stop()
    const [res1] = await Promise.all([r1, s1])
    expect(res1).toEqual({ ok: false, outcome: 'cancelled' })
    expect(startSpy1).toHaveBeenCalledTimes(0)
    expect((svc1 as any).externalStopCount).toBe(0)

    // 2. 防抖挂起期间发生外部 stop()
    vi.useFakeTimers()
    const svc2 = resetOmniSingleton()
    ;(svc2 as any).managedLifecycleActive = true
    const child2 = createFakeChild(51000)
    child2.kill = vi.fn(() => {
      child2.killed = true
      child2.exitCode = 0
      child2.emit('exit', 0)
      return true
    })
    ;(svc2 as any).process = child2
    vi.spyOn(svc2, 'waitForPortReleased').mockResolvedValue(true)
    const restartSpy2 = vi.spyOn(svc2, 'restart').mockResolvedValue(true)
    ;(svc2 as any).scheduleConfigRestart('profile-change', 80)
    expect((svc2 as any).configRestartTimer).not.toBeNull()
    const stopP2 = svc2.stop()
    await vi.advanceTimersByTimeAsync(200)
    await stopP2
    expect(restartSpy2).toHaveBeenCalledTimes(0)
    vi.useRealTimers()

    // 3. stopping 期间复用在途 stopPromise 的外部 stop()
    const svc3 = resetOmniSingleton()
    let releasePort3!: () => void
    const portGate3 = new Promise<boolean>(resolve => {
      releasePort3 = () => resolve(true)
    })
    vi.spyOn(svc3, 'waitForPortReleased').mockImplementation(() => portGate3)
    const startSpy3 = vi.spyOn(svc3, 'start').mockResolvedValue(true)
    const r3 = omniRestartDetailed(svc3)
    await flushMicrotasks(6)
    expect((svc3 as any).restartPhase).toBe('stopping')
    expect((svc3 as any).stopPromise).not.toBeNull()

    // 外部 stop() 复用在途 stopPromise
    const extStop3 = svc3.stop()
    expect((svc3 as any).externalStopCount).toBe(1)
    releasePort3()
    const [res3] = await Promise.all([r3, extStop3])
    expect(res3).toEqual({ ok: false, outcome: 'cancelled' })
    expect(startSpy3).toHaveBeenCalledTimes(0)
    expect((svc3 as any).externalStopCount).toBe(0)

    // 4. starting + queuedFollowupRestart=true 期间发生外部 stop()
    const svc4 = resetOmniSingleton()
    vi.spyOn(svc4, 'waitForPortReleased').mockResolvedValue(true)
    let releaseStart4!: () => void
    const startGate4 = new Promise<boolean>(resolve => {
      releaseStart4 = () => resolve(true)
    })
    const startSpy4 = vi.spyOn(svc4, 'start').mockImplementation(() => startGate4)
    const r4 = omniRestartDetailed(svc4)
    await flushMicrotasks(8)
    expect((svc4 as any).restartPhase).toBe('starting')
    const followup4 = svc4.restart()
    expect((svc4 as any).queuedFollowupRestart).toBe(true)
    const extStop4 = svc4.stop()
    releaseStart4()
    const [res4, followupRes4] = await Promise.all([r4, followup4, extStop4])
    expect(res4).toEqual({ ok: false, outcome: 'cancelled' })
    expect(followupRes4).toBe(false)
    expect(startSpy4).toHaveBeenCalledTimes(1)

    // 5. handleTopologyChanged 遇到外部停机取消不抛异常（不误回滚），遇到失败则抛异常
    const svc5 = resetOmniSingleton()
    ;(svc5 as any).managedLifecycleActive = true
    vi.spyOn(svc5, 'waitForPortReleased').mockResolvedValue(true)
    vi.spyOn(svc5, 'start').mockResolvedValue(false)
    await expect(
      svc5.handleTopologyChanged({ reason: 'test', restartPolicy: 'restart' })
    ).rejects.toThrow()

    svc5.stopImmediatelySync()
    await expect(
      svc5.handleTopologyChanged({ reason: 'test', restartPolicy: 'restart' })
    ).resolves.toBeUndefined()

    // 6. ensure-running 策略在 start() 挂起期间遭遇外部 stop()（即使 stop 先 settle）不误回滚
    const svc6 = resetOmniSingleton()
    ;(svc6 as any).managedLifecycleActive = true
    ;(svc6 as any).process = null
    vi.spyOn(svc6, 'checkHealth').mockResolvedValue(false)
    vi.spyOn(svc6, 'waitForPortReleased').mockResolvedValue(true)
    let releaseStart6!: () => void
    vi.spyOn(svc6, 'start').mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          releaseStart6 = () => resolve(false)
        })
    )
    const topoP6 = svc6.handleTopologyChanged({
      reason: 'test-ensure-running',
      restartPolicy: 'ensure-running'
    })
    await flushMicrotasks(6)
    await svc6.stop()
    expect((svc6 as any).externalStopCount).toBe(0)
    releaseStart6()
    await expect(topoP6).resolves.toBeUndefined()
  })

  it('AC-4b：externalStopCount>0 与 shutdownLatched 阻断新拉起；stop settle 后交接新任务；内部停机不误判 cancelled', async () => {
    // 1. externalStopCount > 0 期间新 restart / start / ensureRunning 均不拉起
    const svc1 = resetOmniSingleton()
    let releasePort1!: () => void
    const portGate1 = new Promise<boolean>(resolve => {
      releasePort1 = () => resolve(true)
    })
    vi.spyOn(svc1, 'waitForPortReleased').mockImplementation(() => portGate1)
    const extStop1 = svc1.stop()
    expect((svc1 as any).externalStopCount).toBe(1)

    expect(await omniRestartDetailed(svc1)).toEqual({ ok: false, outcome: 'cancelled' })
    expect(await svc1.start()).toBe(false)
    expect(await svc1.ensureRunning()).toBe(false)
    expect(mockSpawn).not.toHaveBeenCalled()

    releasePort1()
    await extStop1
    expect((svc1 as any).externalStopCount).toBe(0)

    // 2. stopImmediatelySync() 置不可逆 shutdownLatched=true，后续新请求一律阻断
    const svc2 = resetOmniSingleton()
    svc2.stopImmediatelySync()
    expect((svc2 as any).shutdownLatched).toBe(true)
    expect(await omniRestartDetailed(svc2)).toEqual({ ok: false, outcome: 'cancelled' })
    expect(await svc2.start()).toBe(false)
    expect(await svc2.ensureRunning()).toBe(false)
    expect(mockSpawn).not.toHaveBeenCalled()

    // 2b. #267：ensureRunning() 入口前置早退（shutdownLatched / externalStopCount > 0）
    // 即便 isIntentionalStopping 为 false 且存在在途 restartPromise / isReady=true，也必须在入口立即返回 false，不触达后续流程
    const svc2b = resetOmniSingleton()
    const isReadySpy2b = vi.spyOn(svc2b, 'isReady').mockReturnValue(true)
    const startSpy2b = vi.spyOn(svc2b, 'start').mockResolvedValue(true)
    ;(svc2b as any).isIntentionalStopping = false
    ;(svc2b as any).restartPromise = Promise.resolve(true)
    ;(svc2b as any).shutdownLatched = true
    expect(await svc2b.ensureRunning()).toBe(false)
    expect(isReadySpy2b).not.toHaveBeenCalled()
    expect(startSpy2b).not.toHaveBeenCalled()
    ;(svc2b as any).shutdownLatched = false
    ;(svc2b as any).externalStopCount = 1
    expect(await svc2b.ensureRunning()).toBe(false)
    expect(isReadySpy2b).not.toHaveBeenCalled()
    expect(startSpy2b).not.toHaveBeenCalled()

    // 3. 外部 stop() 已 settle，但旧注定取消 task 尚未退出时到达的新 restart() 等待旧 task 退出后独立执行
    const svc3 = resetOmniSingleton()
    vi.spyOn(svc3, 'waitForPortReleased').mockResolvedValue(true)
    let releaseOldStart!: () => void
    const oldStartGate = new Promise<boolean>(resolve => {
      releaseOldStart = () => resolve(true)
    })
    let startCount3 = 0
    vi.spyOn(svc3, 'start').mockImplementation(async () => {
      startCount3++
      if (startCount3 === 1) return oldStartGate
      return true
    })

    const oldRestart = omniRestartDetailed(svc3)
    await flushMicrotasks(8)
    expect((svc3 as any).restartPhase).toBe('starting')

    // 外部 stop() 完整 settle（externalStopCount 归 0），但 oldRestart 仍卡在 oldStartGate 未退出
    await svc3.stop()
    expect((svc3 as any).externalStopCount).toBe(0)
    expect((svc3 as any).restartDetailedPromise).not.toBeNull()

    // 此时新 restart() 到达 -> 等待 oldRestart 退出后作为全新任务独立执行成功
    const freshRestart = omniRestartDetailed(svc3)
    releaseOldStart()
    const [oldRes, freshRes] = await Promise.all([oldRestart, freshRestart])
    expect(oldRes).toEqual({ ok: false, outcome: 'cancelled' })
    expect(freshRes).toEqual({ ok: true, outcome: 'ok' })
    expect(startCount3).toBe(2)

    // 4. 内部停机 stop({ internal: true }) 不递增 stopIntentSeq/externalStopCount，不误判 cancelled
    const svc4 = resetOmniSingleton()
    let releaseInternalPort!: () => void
    const internalPortGate = new Promise<boolean>(resolve => {
      releaseInternalPort = () => resolve(true)
    })
    let portCalls4 = 0
    vi.spyOn(svc4, 'waitForPortReleased').mockImplementation(async () => {
      portCalls4++
      if (portCalls4 === 1) return internalPortGate
      return true
    })
    vi.spyOn(svc4, 'start').mockResolvedValue(true)

    const seqBefore = (svc4 as any).stopIntentSeq
    const internalStopP = svc4.stop({ internal: true })
    expect((svc4 as any).stopIntentSeq).toBe(seqBefore)
    expect((svc4 as any).externalStopCount).toBe(0)

    const restartDuringInternalStop = omniRestartDetailed(svc4)
    releaseInternalPort()
    await internalStopP
    expect(await restartDuringInternalStop).toEqual({ ok: true, outcome: 'ok' })

    // 5. externalStopCount > 0 期间配置变更防抖必须短路，避免 stop settle 后误复活引擎
    vi.useFakeTimers()
    const svc5 = resetOmniSingleton()
    ;(svc5 as any).managedLifecycleActive = true
    const child5 = createFakeChild(51000)
    child5.kill = vi.fn(() => {
      child5.killed = true
      child5.exitCode = 0
      child5.emit('exit', 0)
      return true
    })
    ;(svc5 as any).process = child5
    let releasePort5!: () => void
    const portGate5 = new Promise<boolean>(resolve => {
      releasePort5 = () => resolve(true)
    })
    vi.spyOn(svc5, 'waitForPortReleased').mockImplementation(() => portGate5)
    const restartSpy5 = vi.spyOn(svc5, 'restart').mockResolvedValue(true)
    const extStop5 = svc5.stop()
    expect((svc5 as any).externalStopCount).toBe(1)
    ;(svc5 as any).scheduleConfigRestart('mid-external-stop-change', 80)
    expect((svc5 as any).configRestartTimer).toBeNull()
    releasePort5()
    await extStop5
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()
    expect(restartSpy5).toHaveBeenCalledTimes(0)
  })

  it('就绪前受控停机/重启终止子进程时，exit 与就绪等待循环降级为 debug 且不污染 lastMountValidationError', async () => {
    const { logger } = await import('@firefly/shared')
    const svc = resetOmniSingleton()
    const fakeExe = path.join(mockAppState.userDataDir, 'firefly-omni.exe')
    fs.writeFileSync(fakeExe, 'fake-binary')

    vi.spyOn(svc as any, 'resolveContractCompatibleExecutable').mockResolvedValue({
      exePath: fakeExe,
      contractMismatch: null
    })
    vi.spyOn(svc as any, 'verifyOmniInstance').mockResolvedValue({
      ok: false,
      portRefused: true,
      explicitNonTimeoutFailure: true
    })
    vi.spyOn(svc, 'checkHealth').mockResolvedValue(false)
    vi.spyOn(svc, 'waitForPortReleased').mockResolvedValue(true)
    vi.spyOn(svc as any, 'pushStatus').mockResolvedValue(undefined)

    const child = createFakeChild(51001)
    child.kill = vi.fn((signal?: any) => {
      child.killed = true
      child.signalCode = signal ?? 'SIGTERM'
      child.emit('exit', null, child.signalCode)
      child.emit('close', null, child.signalCode)
      return true
    })
    mockSpawn.mockReturnValueOnce(child)

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const startP = svc.start()
      // 等 spawn 挂上 host.process 并进入就绪等待循环
      for (let i = 0; i < 20 && (svc as any).process !== child; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      expect((svc as any).process).toBe(child)

      // 模拟启动期受控重启：内部停机结束并复位 isIntentionalStopping=false 后，旧 start() 循环再唤醒
      await svc.stop({ internal: true })
      expect((svc as any).isIntentionalStopping).toBe(false)

      const started = await startP
      expect(started).toBe(false)
      expect((svc as any).lastMountValidationError).toBeNull()

      const warnMessages = warnSpy.mock.calls.map(args => String(args[1] ?? ''))
      expect(
        warnMessages.some(m => m.includes('子进程退出') || m.includes('子进程在就绪前退出或中止'))
      ).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })

  describe('setOmniConfigValueProvider 模块级依赖注入', () => {
    afterEach(async () => {
      const { setOmniConfigValueProvider } = await import('../omni-service')
      setOmniConfigValueProvider(null)
    })

    it('调用 setOmniConfigValueProvider 不提前触发 OmniService.getInstance() 实例化', async () => {
      const { OmniService, setOmniConfigValueProvider } = await import('../omni-service')
      const prevInstance = (OmniService as any).instance
      ;(OmniService as any).instance = undefined
      try {
        setOmniConfigValueProvider(<T>(key: string) =>
          key === 'TEST_KEY' ? ('ok' as T) : undefined
        )
        expect((OmniService as any).instance).toBeUndefined()
      } finally {
        ;(OmniService as any).instance = prevInstance
      }
    })

    it('未注入返回 undefined，注入后正常返回配置值，provider 抛错记录告警并安全返回 undefined', async () => {
      const { OmniService, setOmniConfigValueProvider } = await import('../omni-service')
      const svc = OmniService.getInstance() as any

      setOmniConfigValueProvider(null)
      expect(svc.getConfigValue('OMNI_PORT')).toBeUndefined()

      setOmniConfigValueProvider(<T>(key: string) =>
        key === 'OMNI_PORT' ? (18080 as unknown as T) : undefined
      )
      expect(svc.getConfigValue('OMNI_PORT')).toBe(18080)

      const { logger } = await import('@firefly/shared')
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      try {
        setOmniConfigValueProvider(() => {
          throw new Error('config store unavailable')
        })
        expect(svc.getConfigValue('OMNI_PORT')).toBeUndefined()
        expect(warnSpy).toHaveBeenCalled()
      } finally {
        warnSpy.mockRestore()
      }
    })
  })
})
