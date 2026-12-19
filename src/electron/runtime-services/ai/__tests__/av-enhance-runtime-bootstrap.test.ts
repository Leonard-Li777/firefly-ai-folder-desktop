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
      meta TEXT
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
})
