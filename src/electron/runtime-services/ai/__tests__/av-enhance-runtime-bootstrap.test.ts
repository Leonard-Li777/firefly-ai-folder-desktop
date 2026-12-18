import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'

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
      language TEXT
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL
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
      stage3_status TEXT NOT NULL DEFAULT 'pending',
      stage3_summary_json TEXT,
      stage3_model_ver TEXT,
      stage3_error_code TEXT,
      pending_reason TEXT,
      active_job_id TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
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
})
