import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = {
  isSearchFree: false,
  region: 'cn' as 'cn' | 'intl',
  defaultLanguage: '' as string | undefined,
  systemLocale: 'en-US'
}

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  app: {
    isReady: () => true,
    getLocale: () => mockState.systemLocale,
    getPath: () => 'C:/tmp'
  },
  dialog: { showMessageBox: vi.fn() }
}))

vi.mock('../../../shared/edition', () => ({
  isSearchFreeEdition: () => mockState.isSearchFree,
  getEditionPolicy: () => ({
    isSearchFree: mockState.isSearchFree,
    edition: mockState.isSearchFree ? 'search_free' : 'full'
  })
}))

vi.mock('../worktree-env', () => ({
  resolveAppRegion: () => mockState.region,
  getWorktreeInfo: () => null
}))

vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) =>
        key === 'DEFAULT_LANGUAGE' ? mockState.defaultLanguage : undefined
    })
  }
}))

vi.mock('../region-lifecycle', () => ({
  markUserInitiatedQuit: vi.fn()
}))

vi.mock('../../runtime-services/system/tray-service', () => ({
  trayService: {}
}))

vi.mock('../../runtime-services/system/dir-migration-coordinator', () => ({
  dirMigrationCoordinator: {}
}))

vi.mock('../app-protocol-service', () => ({
  buildAppProtocolUrl: vi.fn()
}))

vi.mock('../ipc-handlers', () => ({
  getDeferredIpcReady: vi.fn()
}))

vi.mock('../perf-flags', () => ({
  getCachedPerfFlagsArguments: () => []
}))

import { resolveSplashBootImageName } from '../window'

describe('resolveSplashBootImageName', () => {
  beforeEach(() => {
    mockState.isSearchFree = false
    mockState.region = 'cn'
    mockState.defaultLanguage = ''
    mockState.systemLocale = 'en-US'
  })

  it('完整版保持按区域切换（cn -> boot.jpg，intl -> boot_en.jpg）', () => {
    mockState.isSearchFree = false
    mockState.region = 'cn'
    mockState.defaultLanguage = 'en-US'
    expect(resolveSplashBootImageName()).toBe('boot.jpg')

    mockState.region = 'intl'
    mockState.defaultLanguage = 'zh-CN'
    expect(resolveSplashBootImageName()).toBe('boot_en.jpg')
  })

  it('萤核千寻：中文语种（zh-CN / zh-TW / zh）均显示 boot_alight.jpg', () => {
    mockState.isSearchFree = true
    mockState.region = 'intl'

    for (const lang of ['zh-CN', 'zh-TW', 'zh-HK', 'zh_CN', 'zh']) {
      mockState.defaultLanguage = lang
      expect(resolveSplashBootImageName()).toBe('boot_alight.jpg')
    }
  })

  it('萤核千寻：除中文外的所有语言均显示 boot_alight_en.jpg', () => {
    mockState.isSearchFree = true
    mockState.region = 'cn'

    for (const lang of ['en-US', 'en-GB', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU']) {
      mockState.defaultLanguage = lang
      expect(resolveSplashBootImageName()).toBe('boot_alight_en.jpg')
    }
  })

  it('萤核千寻：未配置语言时按系统 locale 判断', () => {
    mockState.isSearchFree = true
    mockState.defaultLanguage = ''

    mockState.systemLocale = 'zh-CN'
    expect(resolveSplashBootImageName()).toBe('boot_alight.jpg')

    mockState.systemLocale = 'ja-JP'
    expect(resolveSplashBootImageName()).toBe('boot_alight_en.jpg')
  })
})
