import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  isSearchFree: false,
  appName: '',
  resolvedAssets: [] as string[],
  createdIconPaths: [] as string[],
  resizedSizes: [] as Array<{ width: number; height: number; quality?: string }>,
  lastToolTip: '',
  lastMenuTemplate: [] as any[],
  getWorkspaceDirectoriesWithStats: vi.fn()
}))

vi.mock('electron', () => {
  class MockTray {
    constructor(_icon: unknown) {}
    setToolTip(tip: string) {
      mockState.lastToolTip = tip
    }
    setContextMenu(_menu: unknown) {}
    on(_event: string, _cb: () => void) {}
    destroy() {}
  }

  return {
    app: {
      getName: () => mockState.appName,
      quit: vi.fn()
    },
    Menu: {
      buildFromTemplate: vi.fn((template: any[]) => {
        mockState.lastMenuTemplate = template
        return { template }
      })
    },
    nativeImage: {
      createFromPath: vi.fn((iconPath: string) => {
        mockState.createdIconPaths.push(iconPath)
        return {
          isEmpty: () => false,
          resize: (opts: { width: number; height: number; quality?: string }) => {
            mockState.resizedSizes.push(opts)
            return { resized: opts }
          }
        }
      })
    },
    Tray: MockTray,
    BrowserWindow: class {}
  }
})

vi.mock('@firefly/shared', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  },
  LogCategory: { SYSTEM: 'SYSTEM' },
  ResourceLocator: {
    resolveAsset: (name: string) => {
      mockState.resolvedAssets.push(name)
      return `/mock/assets/${name}`
    },
    getBaseResourceDir: () => '/mock'
  }
}))

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

vi.mock('../../database/database-service', () => ({
  databaseService: {
    getWorkspaceDirectoriesWithStats: mockState.getWorkspaceDirectoriesWithStats,
    setCurrentWorkspaceDirectory: vi.fn()
  }
}))

vi.mock('../../../main/region-lifecycle', () => ({
  isDatabaseGateReady: () => true,
  markUserInitiatedQuit: vi.fn()
}))

vi.mock('../../../../shared/edition', () => ({
  isSearchFreeEdition: () => mockState.isSearchFree,
  getEditionPolicy: () => ({
    isSearchFree: mockState.isSearchFree,
    edition: mockState.isSearchFree ? 'search_free' : 'full'
  })
}))

import { trayService } from '../tray-service'

describe('TrayService', () => {
  const fakeWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() }
  } as any

  beforeEach(() => {
    trayService.destroy()
    mockState.isSearchFree = false
    mockState.appName = ''
    mockState.resolvedAssets = []
    mockState.createdIconPaths = []
    mockState.resizedSizes = []
    mockState.lastToolTip = ''
    mockState.lastMenuTemplate = []
    mockState.getWorkspaceDirectoriesWithStats.mockReset()
  })

  afterEach(() => {
    trayService.destroy()
  })

  it('萤核千寻模式下使用带描边的 logo_alight_tray.png 托盘图标并隐藏工作目录切换区块', async () => {
    mockState.isSearchFree = true
    mockState.getWorkspaceDirectoriesWithStats.mockResolvedValue([
      {
        id: 1,
        name: '我的素材库',
        path: 'D:/assets',
        isActive: true,
        analyzedCount: 10,
        totalCount: 10
      }
    ])

    await trayService.init(fakeWindow)

    expect(mockState.resolvedAssets).toEqual(['logo_alight_tray.png'])
    expect(mockState.createdIconPaths).toEqual(['/mock/assets/logo_alight_tray.png'])
    expect(mockState.resizedSizes.length).toBe(1)
    expect(mockState.lastToolTip).toBe('Firefly Alight')
    expect(mockState.getWorkspaceDirectoriesWithStats).not.toHaveBeenCalled()

    expect(
      mockState.lastMenuTemplate.map(item => (item.type === 'separator' ? '---' : item.label))
    ).toEqual(['打开主窗口', '---', '设置', '---', '退出'])
  })

  it('完整版模式下沿用主程序图标并在托盘菜单展示工作目录切换区块', async () => {
    mockState.isSearchFree = false
    mockState.getWorkspaceDirectoriesWithStats.mockResolvedValue([
      {
        id: 1,
        name: '我的素材库',
        path: 'D:/assets',
        isActive: true,
        analyzedCount: 10,
        totalCount: 20
      }
    ])

    await trayService.init(fakeWindow)

    const expectedIcon = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
    expect(mockState.resolvedAssets).toEqual([expectedIcon])
    expect(mockState.resizedSizes.length).toBe(0)
    expect(mockState.lastToolTip).toBe('Firefly AI Folder')
    expect(mockState.getWorkspaceDirectoriesWithStats).toHaveBeenCalledTimes(1)

    expect(
      mockState.lastMenuTemplate.map(item => (item.type === 'separator' ? '---' : item.label))
    ).toEqual(['打开主窗口', '---', '⚡ 我的素材库 (10/20)', '---', '设置', '---', '退出'])
  })
})
