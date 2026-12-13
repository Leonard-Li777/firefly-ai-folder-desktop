// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  gateReady: false,
  dbInitialized: true,
  protocolHandle: vi.fn(),
  getWorkspaces: vi.fn(),
  onWhitelistChanged: vi.fn(),
  adapterRefreshWhitelist: vi.fn(),
  adapterHandleRequest: vi.fn(),
  capturedGetWorkspacePaths: null as null | (() => Promise<string[]>)
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => '/mock/user/data'),
    getAppPath: vi.fn(() => '/mock/app')
  },
  net: {
    fetch: vi.fn()
  },
  nativeImage: {
    createThumbnailFromPath: vi.fn()
  },
  protocol: {
    handle: (...args: any[]) => mockState.protocolHandle(...args)
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    },
    ResourceLocator: {
      getBaseResourceDir: vi.fn(() => '/mock/resources')
    }
  }
})

vi.mock('@/electron/main/region-lifecycle', () => ({
  isDatabaseGateReady: () => mockState.gateReady
}))

vi.mock('@/electron/runtime-services/database/database-service', () => ({
  databaseService: {
    tryEnsureInitialized: () => mockState.dbInitialized,
    getWorkspaceDirectoriesWithStats: (...args: any[]) => mockState.getWorkspaces(...args),
    onWorkspaceWhitelistChanged: (...args: any[]) => mockState.onWhitelistChanged(...args)
  }
}))

vi.mock('@/electron/runtime-services/filesystem/thumbnail-service', () => ({
  thumbnailService: {
    getThumbnailDirPath: vi.fn(() => '/mock/thumbs'),
    renderImageThumbnailBuffer: vi.fn()
  }
}))

vi.mock('@pro/perf/thumb-protocol-adapter', () => ({
  FF_THUMB_SCHEME: 'ff-thumb',
  ThumbProtocolAdapter: vi.fn().mockImplementation((deps: any) => {
    mockState.capturedGetWorkspacePaths = deps?.getWorkspacePaths ?? null
    return {
      handleRequest: (...args: any[]) => mockState.adapterHandleRequest(...args),
      refreshWhitelist: (...args: any[]) => mockState.adapterRefreshWhitelist(...args)
    }
  })
}))

import { logger } from '@firefly/shared'
import { LocalMediaProtocolService } from '@/electron/runtime-services/preview/local-media-protocol-service'
import { thumbProtocolService } from '@/electron/runtime-services/preview/thumb-protocol-service'

describe('Ticket 05 · P2-2 启动期协议服务 DB 门控与单飞刷新 (AC-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockState.gateReady = false
    mockState.dbInitialized = true
    mockState.getWorkspaces.mockReset().mockResolvedValue([{ path: '/ws/a' }])
    mockState.onWhitelistChanged.mockReset().mockReturnValue(() => {})
    mockState.adapterRefreshWhitelist.mockReset().mockResolvedValue(undefined)
    mockState.adapterHandleRequest
      .mockReset()
      .mockResolvedValue(new Response('ok', { status: 200 }))
  })

  it('AC-6: LocalMediaProtocolService 在门控为 false 时跳过查库、不置 hasLoadedWorkspaces=true、0 warn，门控翻转后单飞刷新', async () => {
    const svc = new LocalMediaProtocolService()

    await svc.refreshWhitelist()
    await svc.refreshWhitelist()

    expect(mockState.getWorkspaces).not.toHaveBeenCalled()
    expect((svc as any).hasLoadedWorkspaces).toBe(false)
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledTimes(1)

    // 门控翻转为 true 后并发刷新共享同一 refreshPromise（单飞）
    mockState.gateReady = true
    let release!: () => void
    mockState.getWorkspaces.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve([{ path: '/ws/a' }])
        })
    )

    const p1 = svc.refreshWhitelist()
    const p2 = svc.refreshWhitelist()
    expect(p1).toBe(p2)
    release()
    await Promise.all([p1, p2])

    expect(mockState.getWorkspaces).toHaveBeenCalledTimes(1)
    expect((svc as any).hasLoadedWorkspaces).toBe(true)
  })

  it('AC-6: ThumbProtocolService 门控为 false 时仍注册 ff-thumb:// handler，但 adapter.refreshWhitelist 调用 = 0、warn = 0', async () => {
    mockState.gateReady = false

    thumbProtocolService.initProtocolHandler()
    await thumbProtocolService.refreshWhitelist()

    expect(mockState.protocolHandle).toHaveBeenCalledWith('ff-thumb', expect.any(Function))
    expect(mockState.adapterRefreshWhitelist).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()

    // 门控翻转为 true 后主动刷新命中 adapter.refreshWhitelist
    mockState.gateReady = true
    await thumbProtocolService.refreshWhitelist()
    expect(mockState.adapterRefreshWhitelist).toHaveBeenCalledTimes(1)
  })

  it('Ticket 03: gateReady=true 但 tryEnsureInitialized=false 时全入口零触库，缩略图返回 503 + no-store 防永久缓存失败', async () => {
    mockState.gateReady = true
    mockState.dbInitialized = false

    const mediaSvc = new LocalMediaProtocolService()
    await mediaSvc.refreshWhitelist()
    expect(mockState.getWorkspaces).not.toHaveBeenCalled()
    expect((mediaSvc as any).hasLoadedWorkspaces).toBe(false)

    await thumbProtocolService.refreshWhitelist()
    expect(mockState.adapterRefreshWhitelist).not.toHaveBeenCalled()

    // ThumbProtocolService 构造器注入给 Adapter 的 getWorkspacePaths 回调也必须零触库
    expect(mockState.capturedGetWorkspacePaths).not.toBeNull()
    const paths = await mockState.capturedGetWorkspacePaths!()
    expect(paths).toEqual([])
    expect(mockState.getWorkspaces).not.toHaveBeenCalled()

    // 未就绪态直接请求 ff-thumb:// 返回 503 + Cache-Control: no-store，不透传给 adapter
    ;(thumbProtocolService as any).isRegistered = false
    thumbProtocolService.initProtocolHandler()
    const thumbHandler = mockState.protocolHandle.mock.calls.find(c => c[0] === 'ff-thumb')?.[1] as
      | ((req: Request) => Promise<Response> | Response)
      | undefined
    expect(thumbHandler).toBeDefined()
    const res = await thumbHandler!(new Request('ff-thumb://local?path=C%3A%5Ctest.jpg&w=384'))
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(mockState.adapterHandleRequest).not.toHaveBeenCalled()
  })
})
