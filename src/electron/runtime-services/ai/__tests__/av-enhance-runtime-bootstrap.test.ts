import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '.tmp-wemm-test'),
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn()
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('../../../main/ipc-handlers/safe-ipc-handler', () => ({
  registerSafeIpcHandler: (
    channel: string,
    listener: (...args: any[]) => any,
    target?: { handle: (ch: string, fn: (...args: any[]) => any) => void }
  ) => {
    target?.handle(channel, listener)
  }
}))

import {
  AV_ENHANCE_CHANNELS,
  getAvEnhanceIpcRuntime,
  registerAvEnhanceIPCHandlers,
  setAvEnhanceIpcRuntime
} from '../../../main/ipc-handlers/av-enhance-ipc'
import {
  planStage3Windows,
  WEMM_STAGE3_WINDOW_SEC
} from '@firefly/core-engine/av-enhance/wemm-config-resolver'
import {
  createAvEnhanceIpcRuntime,
  initializeAvEnhanceRuntime,
  resetAvEnhanceRuntimeForTest
} from '../av-enhance-runtime-bootstrap'

function createInMemoryAvDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspaces (
      workspace_id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL
    );
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      smart_name TEXT,
      file_group TEXT,
      language TEXT
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      exif BLOB,
      meta TEXT,
      analysis_stats TEXT
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT
    );
    CREATE TABLE entitlement_snapshot (
      account_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE workspace_av_control (
      workspace_id TEXT PRIMARY KEY,
      user_paused INTEGER NOT NULL DEFAULT 0,
      sticky_stage3_preset TEXT,
      sticky_oom_count_24h INTEGER NOT NULL DEFAULT 0,
      sticky_expires_at INTEGER,
      profile_ver TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE video_av_enhancements (
      workspace_id TEXT NOT NULL,
      file_fingerprint TEXT NOT NULL,
      seg_index INTEGER NOT NULL,
      video_duration_sec REAL NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      has_audio_stream INTEGER NOT NULL DEFAULT 1,
      has_effective_audio INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 0,
      stage2_status TEXT NOT NULL DEFAULT 'pending',
      stage2_chunk_count INTEGER NOT NULL DEFAULT 0,
      stage2_committed_chunk_count INTEGER NOT NULL DEFAULT 0,
      stage2_model_ver TEXT,
      stage2_error_code TEXT,
      stage2_retry_count INTEGER NOT NULL DEFAULT 0,
      stage3_status TEXT NOT NULL DEFAULT 'pending',
      stage3_summary_schema_ver INTEGER NOT NULL DEFAULT 1,
      stage3_summary_json TEXT,
      stage3_model_ver TEXT,
      stage3_error_code TEXT,
      stage3_retry_count INTEGER NOT NULL DEFAULT 0,
      pending_reason TEXT,
      active_job_id TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, file_fingerprint, seg_index)
    );
  `)
  return db
}

describe('av-enhance-runtime-bootstrap', () => {
  let db: Database.Database

  beforeEach(() => {
    resetAvEnhanceRuntimeForTest()
    db = createInMemoryAvDb()
  })

  afterEach(() => {
    resetAvEnhanceRuntimeForTest()
    db.close()
  })

  it('T-01: initializeAvEnhanceRuntime 幂等注入活跃运行时，重建 DB 时切换至新实例', () => {
    expect(getAvEnhanceIpcRuntime()).toBeNull()

    const rt1 = initializeAvEnhanceRuntime(db)
    expect(rt1).not.toBeNull()
    expect(getAvEnhanceIpcRuntime()).toBe(rt1)

    // 同一 DB 实例再次调用保持幂等
    const rt1Again = initializeAvEnhanceRuntime(db)
    expect(rt1Again).toBe(rt1)

    // 切语种重建 DB 时切换新运行时
    const db2 = createInMemoryAvDb()
    try {
      const rt2 = initializeAvEnhanceRuntime(db2)
      expect(rt2).not.toBeNull()
      expect(rt2).not.toBe(rt1)
      expect(getAvEnhanceIpcRuntime()).toBe(rt2)
    } finally {
      db2.close()
    }
  })

  it('T-02: 注册运行时后 av-enhance:list-pending-videos 与 av-enhance:start 不再返回 ERR_NOT_INITIALIZED', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel)
      }
    }

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 12000,
              currentUsageMb: 1200,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'nvml',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/acquire')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease_test_1',
            lease_seq: { bootId: 'boot_test', seq: 1 },
            wave_idx: 0,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/heartbeat')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/focus/release')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: mockFetch,
      mainQueue: {
        setEnginePaused: vi.fn(),
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: vi.fn(),
        deleteVectors: vi.fn(async () => ({ deletedCount: 0 }))
      }
    })
    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const listHandler = handlers.get(AV_ENHANCE_CHANNELS.LIST_PENDING_VIDEOS)!
    const listRes = await listHandler({}, '1')
    expect(listRes).toEqual({ ok: true, items: [] })

    const startHandler = handlers.get(AV_ENHANCE_CHANNELS.START)!
    const startRes = await startHandler({}, '1')
    expect(startRes.ok).toBe(true)
    expect(startRes.pendingCount).toBe(0)
  })

  it('T-03: filterItemsByDirectoryPrefix 精确按目录前缀过滤待增强视频', async () => {
    db.prepare('INSERT INTO workspaces (workspace_id, path, name) VALUES (1, ?, ?)').run(
      'D:\\videos',
      'videos'
    )
    db.prepare(
      'INSERT INTO workspace_files (file_fingerprint, workspace_id, path) VALUES (?, 1, ?)'
    ).run('fp-a', 'D:\\videos\\sub1\\a.mp4')
    db.prepare(
      'INSERT INTO workspace_files (file_fingerprint, workspace_id, path) VALUES (?, 1, ?)'
    ).run('fp-b', 'D:\\videos\\sub2\\b.mp4')

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })

    const fakeItems = [{ fileFingerprint: 'fp-a' } as any, { fileFingerprint: 'fp-b' } as any]
    const filtered = await rt.filterItemsByDirectoryPrefix!('1', fakeItems, 'D:\\videos\\sub1')
    expect(filtered.map(i => i.fileFingerprint)).toEqual(['fp-a'])
  })

  it('T-04: getProfile 正确归一化 Rust 引擎返回的 windows / budgetBytes / probeSupported 字段，不误判 unsupported', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const rustProfileFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            probeSupported: true,
            quarantined: false,
            snapshot: {
              platform: 'windows',
              isUnifiedMemory: false,
              budgetBytes: 12 * 1024 * 1024 * 1024,
              currentUsageBytes: 1 * 1024 * 1024 * 1024,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'nvml',
              confidence: 'high',
              sampledAtMs: Date.now(),
              pressure: 'normal'
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: rustProfileFetch
    })
    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const getConfigHandler = handlers.get(AV_ENHANCE_CHANNELS.GET_RESOLVED_CONFIG)!
    const res = await getConfigHandler({}, '1')
    expect(res.ok).toBe(true)
    expect(res.config.executionMode).not.toBe('unsupported')
    expect(res.config.pluginRequirements?.canInstall).toBe(true)
  })

  it('T-05: av-enhance:list-pending-videos 批量补齐 smartName / fileName / filePath（缺失 wf.name 时从 path 提取 basename）', async () => {
    db.prepare('INSERT INTO workspaces (workspace_id, path, name) VALUES (1, ?, ?)').run(
      'F:\\lilun\\Videos',
      'Videos'
    )
    db.prepare('INSERT INTO files (file_fingerprint, smart_name, file_group) VALUES (?, ?, ?)').run(
      'fp-smart',
      '萤核智能文件夹宣传短片.mp4',
      '{"group":"video"}'
    )
    db.prepare('INSERT INTO files (file_fingerprint, smart_name, file_group) VALUES (?, ?, ?)').run(
      'fp-raw-only',
      null,
      '{"group":"video"}'
    )
    db.prepare('INSERT INTO files (file_fingerprint, smart_name, file_group) VALUES (?, ?, ?)').run(
      'fp-files-only',
      '仅主表有智能名.mp4',
      '{"group":"video"}'
    )
    db.prepare(
      'INSERT INTO workspace_files (file_fingerprint, workspace_id, path, name) VALUES (?, 1, ?, ?)'
    ).run('fp-smart', 'F:\\lilun\\Videos\\subA\\promo_a.mp4', 'promo_a.mp4')
    db.prepare(
      'INSERT INTO workspace_files (file_fingerprint, workspace_id, path, name) VALUES (?, 1, ?, ?)'
    ).run('fp-smart', 'F:\\lilun\\Videos\\subB\\promo_b.mp4', 'promo_b.mp4')
    db.prepare(
      'INSERT INTO workspace_files (file_fingerprint, workspace_id, path, name) VALUES (?, 1, ?, ?)'
    ).run('fp-raw-only', 'F:\\lilun\\Videos\\202410310234.mp4', null)

    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    rt.dao.enqueueVideoForEnhancement('1', 'fp-smart', 141)
    rt.dao.enqueueVideoForEnhancement('1', 'fp-raw-only', 413)
    rt.dao.enqueueVideoForEnhancement('1', 'fp-files-only', 90)
    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const listHandler = handlers.get(AV_ENHANCE_CHANNELS.LIST_PENDING_VIDEOS)!
    const res = await listHandler({}, '1', { maxDurationSec: 600 })
    expect(res.ok).toBe(true)
    expect(res.items.length).toBeGreaterThanOrEqual(3)

    const smartItems = res.items.filter((i: any) => i.fileFingerprint === 'fp-smart')
    expect(smartItems.length).toBeGreaterThanOrEqual(1)
    for (const smartItem of smartItems) {
      expect(smartItem.smartName).toBe('萤核智能文件夹宣传短片.mp4')
      expect(smartItem.fileName).toBe('promo_a.mp4')
      expect(smartItem.filePath).toBe('F:\\lilun\\Videos\\subA\\promo_a.mp4')
    }

    const rawOnlyItems = res.items.filter((i: any) => i.fileFingerprint === 'fp-raw-only')
    expect(rawOnlyItems.length).toBeGreaterThanOrEqual(1)
    for (const rawOnlyItem of rawOnlyItems) {
      expect(rawOnlyItem.smartName).toBeNull()
      expect(rawOnlyItem.fileName).toBe('202410310234.mp4')
      expect(rawOnlyItem.filePath).toBe('F:\\lilun\\Videos\\202410310234.mp4')
    }

    const filesOnlyItems = res.items.filter((i: any) => i.fileFingerprint === 'fp-files-only')
    expect(filesOnlyItems.length).toBeGreaterThanOrEqual(1)
    for (const filesOnlyItem of filesOnlyItems) {
      expect(filesOnlyItem.smartName).toBe('仅主表有智能名.mp4')
      expect(filesOnlyItem.fileName).toBeNull()
    }

    // 带 directoryPrefix 筛选时，同指纹多副本优先绑定命中该前缀的副本路径
    const filteredRes = await listHandler({}, '1', {
      maxDurationSec: 600,
      directoryPrefix: 'F:\\lilun\\Videos\\subB'
    })
    expect(filteredRes.ok).toBe(true)
    const subBItem = filteredRes.items.find((i: any) => i.fileFingerprint === 'fp-smart')
    expect(subBItem?.fileName).toBe('promo_b.mp4')
    expect(subBItem?.filePath).toBe('F:\\lilun\\Videos\\subB\\promo_b.mp4')
  })

  it('get-resolved-config 遇到引擎未启动 fetch failed 时自动唤醒引擎并重试成功', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    let profileCalls = 0
    const mockConfig = { hardwareTier: 'FULL', executionMode: 'gpu_auto' } as any
    const wakeEngineForProfile = vi.fn().mockResolvedValue(true)
    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    rt.wakeEngineForProfile = wakeEngineForProfile
    vi.spyOn(rt.orchestrator, 'resolveConfigForWorkspace').mockImplementation(async () => {
      profileCalls += 1
      if (profileCalls === 1) {
        throw new TypeError('fetch failed')
      }
      return { config: mockConfig, snapshot: {} as any, profileVersion: 'v1' }
    })

    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const getConfigHandler = handlers.get(AV_ENHANCE_CHANNELS.GET_RESOLVED_CONFIG)!
    const res = await getConfigHandler({}, '1')
    expect(wakeEngineForProfile).toHaveBeenCalledTimes(1)
    expect(profileCalls).toBe(2)
    expect(res).toEqual({ ok: true, config: mockConfig })
  })

  it('av-enhance:start / retry / clear-degradation / embedQueryText 遇到引擎休眠断连(fetch failed)自动按需唤醒并重试成功', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const wakeEngineForProfile = vi.fn().mockResolvedValue(true)
    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    rt.wakeEngineForProfile = wakeEngineForProfile

    let startCalls = 0
    vi.spyOn(rt.orchestrator, 'startWorkspaceWave').mockImplementation(async () => {
      startCalls += 1
      if (startCalls === 1) throw new TypeError('fetch failed')
      return { ok: true, jobId: 'job-start-1', mode: 'wave_batched_swap', pendingCount: 3 }
    })

    let retryCalls = 0
    vi.spyOn(rt.orchestrator, 'retryWorkspaceWave').mockImplementation(async () => {
      retryCalls += 1
      if (retryCalls === 1) throw new TypeError('fetch failed')
      return { ok: true, jobId: 'job-retry-1', mode: 'wave_batched_swap', pendingCount: 2 }
    })

    let clearCalls = 0
    const mockConfig = { hardwareTier: 'FULL', executionMode: 'gpu_auto' } as any
    vi.spyOn(rt.orchestrator, 'resolveConfigForWorkspace').mockImplementation(async () => {
      clearCalls += 1
      if (clearCalls === 1) throw new TypeError('fetch failed')
      return { config: mockConfig, snapshot: {} as any, profileVersion: 'v1' }
    })

    let embedCalls = 0
    vi.spyOn(rt.engineClient!, 'embedQueryText').mockImplementation(async () => {
      embedCalls += 1
      if (embedCalls === 1) throw new TypeError('fetch failed')
      return { embedding: [0.1, 0.2, 0.3], dimension: 3, elapsedMs: 12 } as any
    })

    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const startRes = await handlers.get(AV_ENHANCE_CHANNELS.START)!({}, '1', {
      preferredQueue: 'stage3'
    })
    expect(startRes).toEqual({
      ok: true,
      jobId: 'job-start-1',
      mode: 'wave_batched_swap',
      pendingCount: 3
    })
    expect(startCalls).toBe(2)

    const retryRes = await handlers.get(AV_ENHANCE_CHANNELS.RETRY)!({}, '1')
    expect(retryRes).toEqual({ ok: true })
    expect(retryCalls).toBe(2)

    const clearRes = await handlers.get(AV_ENHANCE_CHANNELS.CLEAR_DEGRADATION)!({}, '1')
    expect(clearRes).toEqual({ ok: true })
    expect(clearCalls).toBe(2)

    const { getRegisteredAvEnhanceRuntime } = await import('../av-enhance-runtime-registry')
    const embedRes = await getRegisteredAvEnhanceRuntime()!.embedQueryText!({
      text: 'sunset beach',
      workspaceId: '1'
    })
    expect(embedRes.embedding).toEqual([0.1, 0.2, 0.3])
    expect(embedCalls).toBe(2)
    expect(wakeEngineForProfile).toHaveBeenCalledTimes(4)
  })

  it('acquireLease 客户端超时中止时补偿发送空体 /api/wemm/focus/release 清理孤儿租约，避免后续误报 ERR_ENGINE_BUSY', async () => {
    const fetchCalls: Array<{ url: string; method?: string; body?: any }> = []
    const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, method: init?.method, body: init?.body })
      if (url.endsWith('/api/wemm/focus/acquire')) {
        const err = new Error('The operation was aborted due to timeout')
        err.name = 'TimeoutError'
        throw err
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fakeFetch as any
    })
    const arbiter = (rt.orchestrator as any).vramArbiter
    const leaseRes = await arbiter.acquireLease('3', 'wemm-job-timeout-1', 60)
    expect(leaseRes.granted).toBe(false)
    expect(leaseRes.reason).toContain('timeout')

    // 补偿 release 已在 enqueueOp 内 await，无需 setTimeout 等待
    const releaseCall = fetchCalls.find(c => c.url.endsWith('/api/wemm/focus/release'))
    expect(releaseCall).toBeDefined()
    expect(releaseCall?.method).toBe('POST')
    expect(releaseCall?.body).toBeUndefined()
  })

  it('acquireLease 非超时错误不触发 /api/wemm/focus/release 补偿调用', async () => {
    const fetchCalls: Array<{ url: string; method?: string }> = []
    const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, method: init?.method })
      if (url.endsWith('/api/wemm/focus/acquire')) {
        throw new TypeError('network down: timeout word in non-timeout error')
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fakeFetch as any
    })
    const arbiter = (rt.orchestrator as any).vramArbiter
    const leaseRes = await arbiter.acquireLease('3', 'wemm-job-neterr-1', 60)
    expect(leaseRes.granted).toBe(false)
    expect(fetchCalls.some(c => c.url.endsWith('/api/wemm/focus/release'))).toBe(false)
  })

  it('acquireLease 返回 !res.ok 且带 error.holding_workspace_id 时正确解析 holdingWorkspaceId', async () => {
    const fakeFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'ERR_ENGINE_BUSY',
            holding_workspace_id: 'ws-holder-99'
          }
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fakeFetch as any
    })
    const arbiter = (rt.orchestrator as any).vramArbiter
    const leaseRes = await arbiter.acquireLease('3', 'wemm-job-busy-1', 60)
    expect(leaseRes.granted).toBe(false)
    expect(leaseRes.holdingWorkspaceId).toBe('ws-holder-99')
  })

  it('acquireLease 返回 ERR_ENGINE_BUSY 且 message 携带 holder 时在 reason 中透传 holder', async () => {
    const fakeFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'ERR_ENGINE_BUSY',
            message:
              'ERR_ENGINE_BUSY: active model broker lease (holder=subtitle_p0_realtime), refusing WeMM acquire'
          }
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fakeFetch as any
    })
    const arbiter = (rt.orchestrator as any).vramArbiter
    const leaseRes = await arbiter.acquireLease('1', 'wemm-job-subtitle-busy', 60)
    expect(leaseRes.granted).toBe(false)
    expect(leaseRes.reason).toBe('ERR_ENGINE_BUSY:subtitle_p0_realtime')
  })

  it('embedQueryText 在 wakeEngineForProfile 返回 false 时直接抛出原始错误且不重试', async () => {
    const wakeEngineForProfile = vi.fn().mockResolvedValue(false)
    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    rt.wakeEngineForProfile = wakeEngineForProfile

    const originalErr = new TypeError('fetch failed')
    const embedSpy = vi.spyOn(rt.engineClient!, 'embedQueryText').mockRejectedValue(originalErr)

    setAvEnhanceIpcRuntime(rt)
    const { getRegisteredAvEnhanceRuntime } = await import('../av-enhance-runtime-registry')
    await expect(
      getRegisteredAvEnhanceRuntime()!.embedQueryText!({
        text: 'mountain lake',
        workspaceId: '1'
      })
    ).rejects.toBe(originalErr)
    expect(wakeEngineForProfile).toHaveBeenCalledTimes(1)
    expect(embedSpy).toHaveBeenCalledTimes(1)
  })

  it('av-enhance:retry 委托给 retryWorkspaceWave 并触发权益同步', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    const syncSpy = vi.fn()
    rt.ensureEntitlementSynced = syncSpy
    const retrySpy = vi.spyOn(rt.orchestrator, 'retryWorkspaceWave').mockResolvedValue({
      ok: true,
      jobId: 'job-retry',
      mode: 'gpu_auto',
      pendingCount: 2
    })

    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const retryHandler = handlers.get(AV_ENHANCE_CHANNELS.RETRY)!
    const res = await retryHandler({}, '1')
    expect(syncSpy).toHaveBeenCalledWith('1')
    expect(retrySpy).toHaveBeenCalledWith('1')
    expect(res).toEqual({ ok: true })
  })

  it('T-06: initializeAvEnhanceRuntime 启动时自动回滚遗留 processing 任务并保留已提交分片进度', () => {
    const now = Date.now()
    db.prepare(
      `INSERT INTO video_av_enhancements (
         workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec,
         stage2_status, stage2_chunk_count, stage2_committed_chunk_count, stage2_error_code,
         stage3_status, stage3_error_code, active_job_id, priority, version, created_at, updated_at
       ) VALUES (?, ?, 0, 0, 125, 125, 'processing', 7, 3, 'none', 'pending', 'none', 'dead-job-1', 0, 1, ?, ?)`
    ).run('4', 'fp_zombie_1', now, now)

    const rt = initializeAvEnhanceRuntime(db)
    expect(rt).not.toBeNull()

    const row = db
      .prepare(
        `SELECT stage2_status, stage2_committed_chunk_count, active_job_id, version
         FROM video_av_enhancements
         WHERE workspace_id = '4' AND file_fingerprint = 'fp_zombie_1' AND seg_index = 0`
      )
      .get() as {
      stage2_status: string
      stage2_committed_chunk_count: number
      active_job_id: string | null
      version: number
    }

    expect(row.stage2_status).toBe('pending')
    expect(row.stage2_committed_chunk_count).toBe(3)
    expect(row.active_job_id).toBeNull()
    expect(row.version).toBe(2)
  })

  it('T-07: av-enhance:get-active-progress 返回当前增强文件名、分片进度与待增强数量', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    vi.spyOn(rt.orchestrator, 'getActiveJobInfo').mockReturnValue({
      jobId: 'job-active-1',
      workspaceId: '4'
    })

    const now = Date.now()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (4, 'fp_active_1', 'demo_clip.mp4', 'D:\\\\videos\\\\demo_clip.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name) VALUES ('fp_active_1', '[录影]演示片段.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO video_av_enhancements (
         workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec,
         stage2_status, stage2_chunk_count, stage2_committed_chunk_count, stage2_error_code,
         stage3_status, stage3_error_code, active_job_id, priority, version, created_at, updated_at
       ) VALUES ('4', 'fp_active_1', 0, 0, 120, 120, 'processing', 6, 2, 'none', 'pending', 'none', 'job-active-1', 0, 1, ?, ?)`
    ).run(now, now)
    db.prepare(
      `INSERT INTO video_av_enhancements (
         workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec,
         stage2_status, stage2_chunk_count, stage2_committed_chunk_count, stage2_error_code,
         stage3_status, stage3_error_code, active_job_id, priority, version, created_at, updated_at
       ) VALUES ('4', 'fp_pending_1', 0, 0, 60, 60, 'pending', 3, 0, 'none', 'pending', 'none', NULL, 0, 1, ?, ?)`
    ).run(now, now)

    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const getActiveProgress = handlers.get(AV_ENHANCE_CHANNELS.GET_ACTIVE_PROGRESS)!
    const res = await getActiveProgress({})
    expect(res).toEqual({
      ok: true,
      running: true,
      workspaceId: '4',
      pendingCount: 1,
      current: {
        workspaceId: '4',
        fileFingerprint: 'fp_active_1',
        fileName: '[录影]演示片段.mp4',
        stage: 'stage2',
        completedChunks: 2,
        totalChunks: 6,
        progressPct: 33
      }
    })
  })

  it('T-07b: Stage 3 实时窗口进度在 get-active-progress 与 list-pending-videos 均按 60s 切片窗口回报（不误用 stage2 0/N）', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    vi.spyOn(rt.orchestrator, 'getActiveJobInfo').mockReturnValue({
      jobId: 'job-s3-live',
      workspaceId: '4'
    })

    const now = Date.now()
    const checkpointJson = JSON.stringify({
      schemaVersion: 1,
      modelVer: 'wemm-video-2b-q4_k_m',
      qualityPreset: 'standard',
      hasEffectiveAudio: true,
      segments: [
        { startSec: 0, endSec: 60, anchorTimeSec: 0, summary: '第1段' },
        { startSec: 60, endSec: 120, anchorTimeSec: 60, summary: '第2段' }
      ]
    })
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (4, 'fp_s3_live', 'movie.mkv', 'D:\\\\videos\\\\movie.mkv')`
    ).run()
    db.prepare(
      `INSERT INTO video_av_enhancements (
         workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec,
         stage2_status, stage2_chunk_count, stage2_committed_chunk_count, stage2_error_code,
         stage3_status, stage3_error_code, stage3_summary_json, active_job_id, priority, version, created_at, updated_at
       ) VALUES ('4', 'fp_s3_live', 0, 0, 300, 300, 'pending', 15, 0, 'none', 'processing', 'none', ?, 'job-s3-live', 0, 1, ?, ?)`
    ).run(checkpointJson, now, now)

    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    const getActiveProgress = handlers.get(AV_ENHANCE_CHANNELS.GET_ACTIVE_PROGRESS)!
    const activeRes = await getActiveProgress({})
    expect(activeRes.ok).toBe(true)
    expect(activeRes.current).toEqual({
      workspaceId: '4',
      fileFingerprint: 'fp_s3_live',
      fileName: 'movie.mkv',
      stage: 'stage3',
      completedChunks: 2,
      totalChunks: 5,
      progressPct: 40
    })

    const listPending = handlers.get(AV_ENHANCE_CHANNELS.LIST_PENDING_VIDEOS)!
    const listRes = await listPending({}, '4', { maxDurationSec: 86400 })
    expect(listRes.ok).toBe(true)
    const row = listRes.items.find((it: any) => it.fileFingerprint === 'fp_s3_live')
    expect(row?.stage3CompletedWindows).toBe(2)
    expect(row?.stage3TotalWindows).toBe(5)
  })

  it('T-08: resolveWeMMBackfillConfig 按净可用显存自动路由 Stage 3 双模式（native_av vs visual_sensevoice vs STAGE2_ONLY）', async () => {
    const { resolveWeMMBackfillConfig } =
      await import('@firefly/core-engine/av-enhance/wemm-config-resolver')
    const baseSnapshot = {
      platform: 'win32' as const,
      platformProbeRegistered: true,
      isUnifiedMemory: false,
      budgetMb: 7800,
      currentUsageMb: 1800, // 空显存 6000 MB -> safety=1536 -> netVram=4464 MB
      physicalVramMb: 8192,
      physicalRamMb: 16384,
      freeRamMb: 10000,
      source: 'nvml' as const,
      confidence: 'high' as const,
      sampledAt: Date.now()
    }

    // 6 GB 空显存 -> netVram = 6000 - 1536 = 4464 MB -> visual_sensevoice
    const midRes = resolveWeMMBackfillConfig(baseSnapshot, 'pro')
    expect(midRes.hardwareTier).toBe('FULL_WAVE')
    expect(midRes.stage3.enabled).toBe(true)
    expect(midRes.stage3.audioMode).toBe('visual_sensevoice')
    expect(midRes.stage3.maxFrames).toBe(8)

    // 充裕显存（7680 MB 空显存 -> netVram = 7680 - 1536 = 6144 MB）-> native_av
    const highRes = resolveWeMMBackfillConfig(
      { ...baseSnapshot, budgetMb: 8000, currentUsageMb: 320 },
      'pro'
    )
    expect(highRes.hardwareTier).toBe('FULL_WAVE')
    expect(highRes.stage3.enabled).toBe(true)
    expect(highRes.stage3.audioMode).toBe('native_av')

    // 低显存（4800 MB 空显存 -> netVram = 4800 - 1536 = 3264 MB < 3584 MB）-> STAGE2_ONLY
    const lowRes = resolveWeMMBackfillConfig(
      { ...baseSnapshot, budgetMb: 6000, currentUsageMb: 1200 },
      'pro'
    )
    expect(lowRes.hardwareTier).toBe('STAGE2_ONLY')
    expect(lowRes.stage3.enabled).toBe(false)
    expect(lowRes.stage3.audioMode).toBe('disabled')
  })

  it('T-09: visual_sensevoice 模式下 swapWave 传递 visual_only=true 且并行合并 CPU SenseVoice 转写', async () => {
    const swapBodies: any[] = []
    const analyzeBodies: any[] = []
    const egressPayloads: any[] = []
    let engineStopCalls = 0

    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : null
      if (url.endsWith('/api/engine/stop')) {
        engineStopCalls += 1
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 7800,
              currentUsageMb: 1800,
              physicalVramMb: 8192,
              physicalRamMb: 16384,
              freeRamMb: 10000,
              source: 'nvml',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/acquire')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-1',
            lease_seq: { bootId: 'boot-1', seq: 1 },
            wave_idx: 0,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/swap')) {
        swapBodies.push(body)
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-2',
            lease_seq: { bootId: 'boot-1', seq: 2 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/release') || url.endsWith('/api/wemm/focus/heartbeat')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        analyzeBodies.push(body)
        const ndjson =
          JSON.stringify({
            type: 'result',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: false,
              segments: [
                {
                  startSec: 0,
                  endSec: 36,
                  summary: '画面展示产品演示界面',
                  cameraMovement: ['static'],
                  moodTags: ['calm'],
                  speechText: ''
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const resolveSpeechTranscript = vi
      .fn()
      .mockResolvedValue('大家好，这是 SenseVoice CPU 并行转写')

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fetchMock as any,
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      resolveSpeechTranscript,
      onStage3EgressCompleted: async payload => {
        egressPayloads.push(payload)
      }
    })

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_vs_1', 'demo.mp4', 'D:\\\\videos\\\\demo.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    rt.dao.enqueueVideoForEnhancement('1', 'fp_vs_1', 60)
    db.prepare(
      `UPDATE video_av_enhancements
       SET stage2_status = 'done', has_audio_stream = 1
       WHERE workspace_id = '1' AND file_fingerprint = 'fp_vs_1' AND seg_index = 0`
    ).run()

    const startRes = await rt.orchestrator.startWorkspaceWave('1', { trigger: 'manual' })
    expect(startRes.ok).toBe(true)

    // 等待后台波次异步排空
    for (let i = 0; i < 40 && egressPayloads.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(engineStopCalls).toBe(1)
    expect(swapBodies.length).toBeGreaterThanOrEqual(1)
    expect(swapBodies[0]?.to_wave_idx).toBe(1)
    expect(swapBodies[0]?.visual_only).toBe(true)

    expect(analyzeBodies.length).toBe(1)
    expect(analyzeBodies[0]?.visual_only).toBe(true)
    expect(resolveSpeechTranscript).toHaveBeenCalledTimes(1)

    expect(egressPayloads.length).toBe(1)
    const savedRow = db
      .prepare(
        `SELECT stage3_status, stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_vs_1' AND seg_index = 0`
      )
      .get() as { stage3_status: string; stage3_summary_json: string }
    expect(savedRow.stage3_status).toBe('done')
    const savedSummary = JSON.parse(savedRow.stage3_summary_json)
    expect(savedSummary.hasEffectiveAudio).toBe(true)
    expect(savedSummary.segments[0].speechText).toContain('SenseVoice CPU 并行转写')
  })

  it('T-10: planStage3Windows 默认 60s 切片并合并 <15s 尾巴，Stage 3 多窗逐片检查点落盘且支持断点续跑', async () => {
    expect(WEMM_STAGE3_WINDOW_SEC).toBe(60)
    expect(planStage3Windows(0, 130)).toEqual([
      { windowIndex: 0, startSec: 0, endSec: 60 },
      { windowIndex: 1, startSec: 60, endSec: 130 }
    ])
    expect(planStage3Windows(0, 150)).toEqual([
      { windowIndex: 0, startSec: 0, endSec: 60 },
      { windowIndex: 1, startSec: 60, endSec: 120 },
      { windowIndex: 2, startSec: 120, endSec: 150 }
    ])
    expect(planStage3Windows(0, 150, 0)).toEqual([{ windowIndex: 0, startSec: 0, endSec: 150 }])

    const db = createInMemoryAvDb()
    const analyzedWindows: Array<{ startSec: number; endSec: number }> = []
    const egressPayloads: any[] = []
    const checkpointSnapshots: Array<{ status: string; segCount: number }> = []

    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}

      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 12000,
              currentUsageMb: 1000,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/engine/stop')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/focus/acquire') || url.endsWith('/api/wemm/focus/swap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-win-1',
            lease_seq: { bootId: 'boot-1', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/release') || url.endsWith('/api/wemm/focus/heartbeat')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        const s = Number(body.start_sec ?? 0)
        const e = Number(body.end_sec ?? 60)
        analyzedWindows.push({ startSec: s, endSec: e })
        if (s >= 120) {
          const midRow = db
            .prepare(
              `SELECT stage3_status, stage3_summary_json FROM video_av_enhancements
               WHERE workspace_id = '1' AND file_fingerprint = 'fp_long_1' AND seg_index = 0`
            )
            .get() as { stage3_status: string; stage3_summary_json: string | null }
          const parsedMid = midRow.stage3_summary_json
            ? JSON.parse(midRow.stage3_summary_json)
            : null
          checkpointSnapshots.push({
            status: midRow.stage3_status,
            segCount: Array.isArray(parsedMid?.segments) ? parsedMid.segments.length : 0
          })
        }
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: true,
              segments: [
                {
                  startSec: s,
                  endSec: e,
                  summary: `窗口 ${s}-${e} 画面描述`,
                  cameraMovement: [],
                  moodTags: [],
                  bgmDescription: '',
                  speechText: `对白 ${s}-${e}`,
                  spokenKeywords: [],
                  anchorTimeSec: s
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fetchMock as any,
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      onStage3EgressCompleted: async payload => {
        egressPayloads.push(payload)
      }
    })

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_long_1', 'long.mp4', 'D:\\\\videos\\\\long.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_long_1', 150)

    // 预置第 1 窗 [0,60] 的历史检查点，验证断点续跑跳过第 1 窗，直接从 [60,120] 和 [120,150] 继续
    const preCheckpoint = JSON.stringify({
      schemaVersion: 1,
      modelVer: 'wemm-video-2b-v1',
      qualityPreset: 'standard',
      hasEffectiveAudio: true,
      segments: [
        {
          startSec: 0,
          endSec: 60,
          summary: '历史已落盘窗口 0-60',
          cameraMovement: [],
          moodTags: [],
          bgmDescription: '',
          speechText: '历史对白',
          spokenKeywords: [],
          anchorTimeSec: 0
        }
      ]
    })
    db.prepare(
      `UPDATE video_av_enhancements
       SET stage2_status = 'done', has_audio_stream = 1, stage3_summary_json = ?
       WHERE workspace_id = '1' AND file_fingerprint = 'fp_long_1' AND seg_index = 0`
    ).run(preCheckpoint)

    const startRes = await rt.orchestrator.startWorkspaceWave('1', { trigger: 'manual' })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 40 && egressPayloads.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(analyzedWindows).toEqual([
      { startSec: 60, endSec: 120 },
      { startSec: 120, endSec: 150 }
    ])
    expect(checkpointSnapshots).toEqual([{ status: 'processing', segCount: 2 }])

    const savedRow = db
      .prepare(
        `SELECT stage3_status, stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_long_1' AND seg_index = 0`
      )
      .get() as { stage3_status: string; stage3_summary_json: string }
    expect(savedRow.stage3_status).toBe('done')
    const finalSummary = JSON.parse(savedRow.stage3_summary_json)
    expect(finalSummary.segments.map((s: any) => [s.startSec, s.endSec])).toEqual([
      [0, 60],
      [60, 120],
      [120, 150]
    ])
    expect(finalSummary.segments[0].summary).toBe('历史已落盘窗口 0-60')
    expect(finalSummary.segments[1].summary).toBe('窗口 60-120 画面描述')
    expect(finalSummary.segments[2].summary).toBe('窗口 120-150 画面描述')
  })

  it('T-11: visual_sensevoice 多窗切片按 [startSec, endSec] 独立切片转写，不把整片对白重复贴入各窗口', async () => {
    const db = createInMemoryAvDb()
    const slicedWindows: Array<{ startSec: number; endSec: number }> = []
    const egressPayloads: any[] = []

    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}

      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              // 净显存 = 7800 - 1800 - 1536 = 4464 MB -> visual_sensevoice 模式
              budgetMb: 7800,
              currentUsageMb: 1800,
              physicalVramMb: 8192,
              physicalRamMb: 16384,
              freeRamMb: 10000,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/engine/stop')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/focus/acquire') || url.endsWith('/api/wemm/focus/swap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-vs-win',
            lease_seq: { bootId: 'boot-1', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/release') || url.endsWith('/api/wemm/focus/heartbeat')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        const s = Number(body.start_sec ?? 0)
        const e = Number(body.end_sec ?? 60)
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: false,
              segments: [
                {
                  startSec: s,
                  endSec: e,
                  summary: `纯视觉画面 ${s}-${e}`,
                  cameraMovement: [],
                  moodTags: [],
                  bgmDescription: '',
                  speechText: '',
                  spokenKeywords: [],
                  anchorTimeSec: s
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fetchMock as any,
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      sliceAudioWindow: async ({ startSec, endSec }) => {
        slicedWindows.push({ startSec, endSec })
        return `mock-wav-${startSec}-${endSec}.wav`
      },
      transcribeAudioFile: async audioPath => ({
        text: `SenseVoice分段对白(${audioPath})`
      }),
      onStage3EgressCompleted: async payload => {
        egressPayloads.push(payload)
      }
    })

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_vs_long', 'vs_long.mp4', 'D:\\\\videos\\\\vs_long.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_vs_long', 120)
    db.prepare(
      `UPDATE video_av_enhancements
       SET stage2_status = 'done', has_audio_stream = 1
       WHERE workspace_id = '1' AND file_fingerprint = 'fp_vs_long' AND seg_index = 0`
    ).run()

    const startRes = await rt.orchestrator.startWorkspaceWave('1', { trigger: 'manual' })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 40 && egressPayloads.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(slicedWindows).toEqual([
      { startSec: 0, endSec: 60 },
      { startSec: 60, endSec: 120 }
    ])

    const savedRow = db
      .prepare(
        `SELECT stage3_status, stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_vs_long' AND seg_index = 0`
      )
      .get() as { stage3_status: string; stage3_summary_json: string }
    expect(savedRow.stage3_status).toBe('done')
    const finalSummary = JSON.parse(savedRow.stage3_summary_json)
    expect(finalSummary.segments.map((s: any) => s.speechText)).toEqual([
      'SenseVoice分段对白(mock-wav-0-60.wav)',
      'SenseVoice分段对白(mock-wav-60-120.wav)'
    ])
  })

  it('T-12: preferredQueue=stage3 在全库视频 stage2_status=pending 时优先执行 Stage 3 而非回退到 Stage 2', async () => {
    const db = createInMemoryAvDb()
    const callOrder: string[] = []
    let stage3Done = false

    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}

      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 8000,
              currentUsageMb: 320,
              physicalVramMb: 8192,
              physicalRamMb: 16384,
              freeRamMb: 10000,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/engine/stop')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/focus/acquire')) {
        callOrder.push(`acquire:${body.target_model ?? ''}`)
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-s3-first',
            lease_seq: { bootId: 'boot-1', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/swap')) {
        callOrder.push(`swap:${body.target_model ?? ''}`)
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-s3-first',
            lease_seq: { bootId: 'boot-1', seq: 2 },
            wave_idx: 2,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/release') || url.endsWith('/api/wemm/focus/heartbeat')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        callOrder.push('video-analyze')
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: true,
              segments: [
                {
                  startSec: 0,
                  endSec: 45,
                  summary: '室内人物对话场景',
                  cameraMovement: [],
                  moodTags: [],
                  bgmDescription: '',
                  speechText: '',
                  spokenKeywords: [],
                  anchorTimeSec: 0
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      if (url.endsWith('/api/wemm/media-embed')) {
        callOrder.push('media-embed')
        const ndjson =
          JSON.stringify({
            type: 'chunk',
            chunk_idx: 0,
            start_sec: 0,
            end_sec: 45,
            vector: [0.1, 0.2, 0.3],
            has_effective_audio: true,
            model_ver: 'wemm-embed-2b-v1'
          }) +
          '\n' +
          JSON.stringify({
            type: 'done',
            total_chunks: 1,
            model_ver: 'wemm-embed-2b-v1'
          }) +
          '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      fetchImpl: fetchMock as any,
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      onStage3EgressCompleted: async () => {
        stage3Done = true
      }
    })

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_s3_first', 's3_first.mp4', 'D:\\\\videos\\\\s3_first.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    // 新入队视频：stage2_status = 'pending', stage3_status = 'pending'
    rt.dao.enqueueVideoForEnhancement('1', 'fp_s3_first', 45)

    const startRes = await rt.orchestrator.startWorkspaceWave('1', {
      trigger: 'manual',
      preferredQueue: 'stage3',
      preemptRunning: true
    })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 60 && !stage3Done; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(stage3Done).toBe(true)
    const videoAnalyzeIdx = callOrder.indexOf('video-analyze')
    const mediaEmbedIdx = callOrder.indexOf('media-embed')
    expect(videoAnalyzeIdx).toBeGreaterThanOrEqual(0)
    // 用户显式指定启动 Stage 3（阶段 2）时，仅运行 Stage 3，绝不回落或串联启动 Stage 2（阶段 1）
    expect(mediaEmbedIdx).toBe(-1)
    const savedRow = db
      .prepare(
        `SELECT stage2_status, stage3_status FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_s3_first' AND seg_index = 0`
      )
      .get() as { stage2_status: string; stage3_status: string }
    expect(savedRow.stage3_status).toBe('done')
    expect(savedRow.stage2_status).toBe('pending')
  })

  it('T-13: Stage 3 提示词语言始终跟随用户当前语言，而非视频文件原生 language 字段', async () => {
    const capturedPrompts: string[] = []
    let stage3Done = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 12000,
              currentUsageMb: 320,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/acquire')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-locale-test',
            lease_seq: { bootId: 'boot-locale', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/swap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-locale-test',
            lease_seq: { bootId: 'boot-locale', seq: 2 },
            wave_idx: 2,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (typeof body.user_prompt === 'string') {
          capturedPrompts.push(body.user_prompt)
        }
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: true,
              segments: [
                {
                  startSec: 0,
                  endSec: 30,
                  summary: '两名角色在室内对峙交谈',
                  cameraMovement: ['固定镜头'],
                  moodTags: ['紧张'],
                  bgmDescription: '低沉背景音乐',
                  speechText: '这里由我制定规则。',
                  spokenKeywords: ['对峙', '规则'],
                  anchorTimeSec: 0
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      getUserLocale: () => 'zh-CN',
      fetchImpl: fetchMock as any,
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      onStage3EgressCompleted: async () => {
        stage3Done = true
      }
    })

    // 模拟视频文件本身标记为英文（files.language = 'en-US'），但用户当前应用语言为 zh-CN
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, file_group, language) VALUES ('fp_en_video', 'clip.mp4', 'video', 'en-US')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_en_video', 'clip.mp4', 'D:\\\\videos\\\\clip.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_en_video', 30)

    const startRes = await rt.orchestrator.startWorkspaceWave('1', {
      trigger: 'manual',
      preferredQueue: 'stage3',
      preemptRunning: true
    })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 60 && !stage3Done; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(stage3Done).toBe(true)
    expect(capturedPrompts.length).toBeGreaterThan(0)
    expect(capturedPrompts[0]).toContain('必须全部使用简体中文输出')
    expect(capturedPrompts[0]).not.toContain('MUST be written in English')
  })

  it('T-15: native_av 模式下并行 CPU SenseVoice 逐句时间戳 cues 正确平移并落盘至 Stage 3 speechCues', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 12000,
              currentUsageMb: 320,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/acquire')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-cues',
            lease_seq: { bootId: 'boot-cues', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/swap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-cues',
            lease_seq: { bootId: 'boot-cues', seq: 2 },
            wave_idx: 2,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        const wStart = Number(body.start_sec ?? 0)
        const wEnd = Number(body.end_sec ?? 60)
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: true,
              segments: [
                {
                  startSec: wStart,
                  endSec: wEnd,
                  summary: `窗口 ${wStart}-${wEnd} 画面描述`,
                  cameraMovement: [],
                  moodTags: [],
                  bgmDescription: '',
                  speechText: '',
                  spokenKeywords: [],
                  anchorTimeSec: wStart
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    let stage3Done = false
    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      getUserLocale: () => 'zh-CN',
      fetchImpl: fetchMock as any,
      sliceAudioWindow: async ({ startSec, endSec }) => `C:\\tmp\\win_${startSec}_${endSec}.wav`,
      transcribeAudioFile: async audioPath => {
        if (audioPath.includes('win_0_60')) {
          return {
            text: '开场问好 介绍主题',
            hasPreciseTimestamps: true,
            segments: [
              { startMs: 4200, endMs: 6800, text: '开场问好' },
              { startMs: 18500, endMs: 21300, text: '介绍主题' }
            ]
          }
        }
        return {
          text: '第二分钟对话',
          hasPreciseTimestamps: true,
          segments: [{ startMs: 5000, endMs: 7400, text: '第二分钟对话' }]
        }
      },
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      onStage3EgressCompleted: async () => {
        stage3Done = true
      }
    })

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_cues_video', 'cues.mp4', 'D:\\\\videos\\\\cues.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_cues_video', 95)

    const startRes = await rt.orchestrator.startWorkspaceWave('1', {
      trigger: 'manual',
      preferredQueue: 'stage3',
      preemptRunning: true
    })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 60 && !stage3Done; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(stage3Done).toBe(true)
    const row = db
      .prepare(
        `SELECT stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_cues_video' AND seg_index = 0`
      )
      .get() as { stage3_summary_json: string }
    const summary = JSON.parse(row.stage3_summary_json)
    expect(summary.segments).toHaveLength(2)
    expect(summary.segments[0].speechCues).toEqual([
      { startSec: 4.2, endSec: 6.8, text: '开场问好' },
      { startSec: 18.5, endSec: 21.3, text: '介绍主题' }
    ])
    // 第二窗 [60, 95] 相对时间戳 5.0-7.4s 必须平移到视频绝对时间 65.0-67.4s
    expect(summary.segments[1].speechCues).toEqual([
      { startSec: 65, endSec: 67.4, text: '第二分钟对话' }
    ])
  })

  it('T-16: translates cross-language VAD speechCues via wemm-video while preserving originalText, and skips translation for same-language audio', async () => {
    const db = createInMemoryAvDb()
    const capturedPrompts: string[] = []
    const capturedMaxTokens: number[] = []

    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}

      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 12000,
              currentUsageMb: 1000,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/engine/stop')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/focus/acquire') || url.endsWith('/api/wemm/focus/swap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-bilingual-1',
            lease_seq: { bootId: 'boot-1', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/release') || url.endsWith('/api/wemm/focus/heartbeat')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        const prompt = String(body.user_prompt ?? '')
        capturedPrompts.push(prompt)
        capturedMaxTokens.push(Number(body.max_new_tokens ?? 0))
        const wStart = Number(body.start_sec ?? 0)
        const wEnd = Number(body.end_sec ?? 60)
        const isTranslatedReq = prompt.includes('[1] Hello everyone')
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: true,
              segments: [
                {
                  startSec: wStart,
                  endSec: wEnd,
                  summary: isTranslatedReq ? '讲者在舞台上做英文开场' : '室内中文访谈画面',
                  cameraMovement: [],
                  moodTags: [],
                  bgmDescription: '',
                  speechText: isTranslatedReq ? '[1] 大家好\n[2] 欢迎来到发布会' : '',
                  spokenKeywords: [],
                  anchorTimeSec: wStart
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const completedFingerprints: string[] = []
    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      getUserLocale: () => 'zh-CN',
      fetchImpl: fetchMock as any,
      sliceAudioWindow: async ({ mediaPath, startSec, endSec }) =>
        mediaPath.includes('en_talk')
          ? `C:\\tmp\\en_${startSec}_${endSec}.wav`
          : `C:\\tmp\\zh_${startSec}_${endSec}.wav`,
      transcribeAudioFile: async audioPath => {
        if (audioPath.includes('en_')) {
          return {
            text: 'Hello everyone Welcome to the keynote',
            language: 'en',
            hasPreciseTimestamps: true,
            segments: [
              { startMs: 3000, endMs: 5200, text: 'Hello everyone' },
              { startMs: 11000, endMs: 14500, text: 'Welcome to the keynote' }
            ]
          }
        }
        return {
          text: '今天我们聊聊新版本',
          language: 'zh',
          hasPreciseTimestamps: true,
          segments: [{ startMs: 2500, endMs: 5600, text: '今天我们聊聊新版本' }]
        }
      },
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      onStage3EgressCompleted: async payload => {
        completedFingerprints.push(payload.fileFingerprint)
      }
    })

    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_en_talk', 'en_talk.mp4', 'D:\\\\videos\\\\en_talk.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_zh_talk', 'zh_talk.mp4', 'D:\\\\videos\\\\zh_talk.mp4')`
    ).run()
    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_en_talk', 40)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_zh_talk', 40)

    const startRes = await rt.orchestrator.startWorkspaceWave('1', {
      trigger: 'manual',
      preferredQueue: 'stage3',
      preemptRunning: true
    })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 80 && completedFingerprints.length < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    expect(completedFingerprints).toHaveLength(2)

    // 1. 英文视频（跨语言）应注入编号逐句翻译指令，并保留译文 + originalText + sourceLanguage
    const enPrompt = capturedPrompts.find(p => p.includes('[1] Hello everyone'))
    expect(enPrompt).toBeDefined()
    expect(enPrompt).toContain('[2] Welcome to the keynote')
    // visual_only / av 模板中的 "speech_text":"" 不得残留，翻译指令应位于输出 JSON 模板之前
    expect(enPrompt).not.toContain('"speech_text":""')
    const transIdx = enPrompt!.indexOf('双语字幕翻译硬性要求')
    const jsonIdx = enPrompt!.indexOf('{"summary"')
    expect(transIdx).toBeGreaterThanOrEqual(0)
    expect(jsonIdx).toBeGreaterThan(transIdx)

    const enRow = db
      .prepare(
        `SELECT stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_en_talk' AND seg_index = 0`
      )
      .get() as { stage3_summary_json: string }
    const enSummary = JSON.parse(enRow.stage3_summary_json)
    expect(enSummary.segments).toHaveLength(1)
    expect(enSummary.segments[0].speechCues).toEqual([
      {
        startSec: 3,
        endSec: 5.2,
        text: '大家好',
        originalText: 'Hello everyone',
        sourceLanguage: 'en'
      },
      {
        startSec: 11,
        endSec: 14.5,
        text: '欢迎来到发布会',
        originalText: 'Welcome to the keynote',
        sourceLanguage: 'en'
      }
    ])
    // speechText 必须去掉 [1]/[2] 编号，供 FTS 与兼容视图使用
    expect(enSummary.segments[0].speechText).toBe('大家好 欢迎来到发布会')

    // 2. 中文视频（同语言）不注入翻译指令，不产生冗余 originalText
    const zhPrompt = capturedPrompts.find(p => !p.includes('[1] Hello everyone'))
    expect(zhPrompt).toBeDefined()
    expect(zhPrompt).not.toContain('今天我们聊聊新版本')

    const zhRow = db
      .prepare(
        `SELECT stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_zh_talk' AND seg_index = 0`
      )
      .get() as { stage3_summary_json: string }
    const zhSummary = JSON.parse(zhRow.stage3_summary_json)
    expect(zhSummary.segments).toHaveLength(1)
    expect(zhSummary.segments[0].speechCues).toEqual([
      {
        startSec: 2.5,
        endSec: 5.6,
        text: '今天我们聊聊新版本',
        sourceLanguage: 'zh'
      }
    ])
    expect(zhSummary.segments[0].speechCues[0].originalText).toBeUndefined()
  })

  it('T-19: resolveSpeechTranscript 区分 decodeFailed 与确认无对话（真静音清空幻觉 speechText，decodeFailed 保留原 speechText）', async () => {
    const db = createInMemoryAvDb()
    db.exec(`ALTER TABLE file_contents ADD COLUMN asr BLOB`)
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url.endsWith('/api/wemm/profile')) {
        return new Response(
          JSON.stringify({
            profileVersion: 'v1',
            snapshot: {
              platform: 'win32',
              platformProbeRegistered: true,
              isUnifiedMemory: false,
              budgetMb: 12000,
              currentUsageMb: 1000,
              physicalVramMb: 12288,
              physicalRamMb: 32768,
              freeRamMb: 16384,
              source: 'dxgi',
              confidence: 'high',
              sampledAt: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/focus/acquire') || url.endsWith('/api/wemm/focus/swap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            lease_id: 'lease-silence-1',
            lease_seq: { bootId: 'boot-1', seq: 1 },
            wave_idx: 1,
            workspace_id: '1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/wemm/video-analyze')) {
        const mediaPath = String(body.media_path ?? '')
        const isSilence = mediaPath.includes('bgm_silence')
        const ndjson =
          JSON.stringify({
            type: 'result',
            model_ver: 'wemm-video-2b-v1',
            summary: {
              schemaVersion: 1,
              modelVer: 'wemm-video-2b-v1',
              qualityPreset: 'standard',
              hasEffectiveAudio: true,
              segments: [
                {
                  startSec: 0,
                  endSec: 40,
                  summary: isSilence ? '纯配乐航拍镜头' : '音频解码异常但有对白镜头',
                  cameraMovement: [],
                  moodTags: [],
                  bgmDescription: '',
                  speechText: isSilence ? 'WeMM 幻觉字幕' : '保留的真实对白',
                  spokenKeywords: [],
                  anchorTimeSec: 0
                }
              ]
            }
          }) + '\n'
        return new Response(ndjson, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const completedFingerprints: string[] = []
    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token',
      getUserLocale: () => 'zh-CN',
      fetchImpl: fetchMock as any,
      sliceAudioWindow: async ({ mediaPath }) =>
        mediaPath.includes('bgm_silence') ? 'C:\\tmp\\silence.wav' : 'C:\\tmp\\decode_fail.wav',
      transcribeAudioFile: async audioPath => {
        if (audioPath.includes('silence')) {
          return { text: '', segments: [] }
        }
        return { text: '', segments: [], decodeFailed: true }
      },
      policyProvider: {
        resolveCurrentAccountId: () => 'acct-pro',
        resolveEffectiveWeMMTier: () => ({ status: 'PRO', tier: 'pro', authSessionEpoch: 1 }),
        getAuthSessionEpoch: () => 1,
        getQuotaPolicy: () => ({ freeCapRatio: 0.6, freeMaxCapSec: 300, shortVideoExemptSec: 3 }),
        getCanonicalPolicyHash: () => '0.6:300:3'
      },
      serviceLifecycle: {
        getStatus: () => 'ready',
        isAvailable: () => true,
        ensureRunning: async () => true
      },
      mainQueue: {
        setEnginePaused: async () => {},
        isEnginePaused: () => false
      },
      vectorStore: {
        upsertVector: async () => {},
        deleteVectors: async () => ({ deletedCount: 0 })
      },
      onStage3EgressCompleted: async payload => {
        completedFingerprints.push(payload.fileFingerprint)
      }
    })

    db.prepare(
      `INSERT INTO workspaces (workspace_id, name, path) VALUES (1, 'WS1', 'D:\\\\videos')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_silence', 'bgm_silence.mp4', 'D:\\\\videos\\\\bgm_silence.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path) VALUES (1, 'fp_decode_fail', 'decode_fail.mp4', 'D:\\\\videos\\\\decode_fail.mp4')`
    ).run()
    // 预置旧缓存 file_contents.asr，验证真静音不被旧缓存掩盖
    db.prepare(`INSERT INTO file_contents (file_fingerprint, asr) VALUES ('fp_silence', ?)`).run(
      '历史过期缓存对白'
    )

    rt.dao.upsertAccountEntitlement('acct-pro', 'pro', 1)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_silence', 40)
    rt.dao.enqueueVideoForEnhancement('1', 'fp_decode_fail', 40)
    db.prepare(
      `UPDATE video_av_enhancements SET stage2_status = 'done', has_audio_stream = 1 WHERE workspace_id = '1'`
    ).run()

    const startRes = await rt.orchestrator.startWorkspaceWave('1', {
      trigger: 'manual',
      preferredQueue: 'stage3',
      preemptRunning: true
    })
    expect(startRes.ok).toBe(true)

    for (let i = 0; i < 80 && completedFingerprints.length < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(completedFingerprints).toHaveLength(2)

    const silenceRow = db
      .prepare(
        `SELECT stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_silence' AND seg_index = 0`
      )
      .get() as { stage3_summary_json: string }
    const silenceSummary = JSON.parse(silenceRow.stage3_summary_json)
    expect(silenceSummary.segments[0].speechText).toBe('')
    expect(silenceSummary.segments[0].speechCues).toBeUndefined()

    const decodeFailRow = db
      .prepare(
        `SELECT stage3_summary_json FROM video_av_enhancements
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_decode_fail' AND seg_index = 0`
      )
      .get() as { stage3_summary_json: string }
    const decodeFailSummary = JSON.parse(decodeFailRow.stage3_summary_json)
    expect(decodeFailSummary.segments[0].speechText).toBe('保留的真实对白')
  })

  it('T-25 (AC-7/8/9/10/13): WeMM IPC 全局暂停不写 DB user_paused=1、开始/重试走全局恢复并清配额锁、冷启动归一化', async () => {
    const { idleBackfillCoordinator } = await import('../../system/idle-backfill-coordinator')
    const { analysisQueueService } = await import('../../analysis-queue-service')
    idleBackfillCoordinator.dispose()

    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc = {
      handle: (channel: string, listener: (...args: any[]) => Promise<any>) => {
        handlers.set(channel, listener)
      }
    }

    const rt = createAvEnhanceIpcRuntime(db, {
      getBaseUrl: () => 'http://127.0.0.1:28123',
      getAuthToken: () => 'test-token'
    })
    const cancelSpy = vi
      .spyOn(rt.orchestrator, 'cancelActiveJob')
      .mockResolvedValue({ cancelled: true })
    const startWaveSpy = vi
      .spyOn(rt.orchestrator, 'startWorkspaceWave')
      .mockResolvedValue({ ok: true } as any)
    const clearQuotaSpy = vi
      .spyOn(analysisQueueService, 'clearSystemQuotaPause')
      .mockImplementation(() => {})

    // 注册 WeMM 停机钩子到协调器（模拟 bootstrap 绑定）
    idleBackfillCoordinator.updateDeps({
      pauseWeMMActiveWave: async () => {
        await rt.orchestrator.cancelActiveJob('global_user_paused')
      }
    })

    // 预置旧版 user_paused=1 行，验证冷启动归一化 SQL 可一次性归零
    rt.dao.setUserPaused('4', true)
    expect(rt.dao.getWorkspaceControl('4')?.user_paused).toBe(1)
    db.prepare(`UPDATE workspace_av_control SET user_paused = 0 WHERE user_paused = 1`).run()
    expect(rt.dao.getWorkspaceControl('4')?.user_paused).toBe(0)

    setAvEnhanceIpcRuntime(rt)
    registerAvEnhanceIPCHandlers(fakeIpc as any)

    // 1) av-enhance:pause 触发全局暂停并调用 cancelActiveJob('global_user_paused')，严禁写 DB user_paused=1（AC-7）
    const pauseHandler = handlers.get(AV_ENHANCE_CHANNELS.PAUSE)!
    const pauseRes = await pauseHandler({}, '4')
    expect(pauseRes.ok).toBe(true)
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(true)
    expect(cancelSpy).toHaveBeenCalledWith('global_user_paused')
    expect(rt.dao.getWorkspaceControl('4')?.user_paused ?? 0).toBe(0)

    // 2) av-enhance:start 解除全局暂停、清理 systemQuotaPaused 并启动波次（AC-8/13）
    const startHandler = handlers.get(AV_ENHANCE_CHANNELS.START)!
    const startRes = await startHandler({}, '4')
    expect(startRes.ok).toBe(true)
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(false)
    expect(clearQuotaSpy).toHaveBeenCalledTimes(1)
    expect(startWaveSpy).toHaveBeenCalledTimes(1)

    // 3) 再次全局暂停后，av-enhance:retry 同样走全局恢复并清理 systemQuotaPaused（AC-13）
    await pauseHandler({}, '4')
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(true)
    const retryHandler = handlers.get(AV_ENHANCE_CHANNELS.RETRY)!
    const retryRes = await retryHandler({}, '4')
    expect(retryRes.ok).toBe(true)
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(false)
    expect(clearQuotaSpy).toHaveBeenCalledTimes(2)

    idleBackfillCoordinator.dispose()
  })
})
