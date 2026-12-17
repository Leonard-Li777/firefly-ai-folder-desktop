import { afterEach, describe, expect, it, vi } from 'vitest'

// Mock electron / electron-conf before importing ConfigOrchestrator & misc
const mockState = vi.hoisted(() => ({
  storeState: new Map<string, Map<string, unknown>>(),
  unifiedSetThrow: null as Error | null
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private data: Record<string, unknown> = {}
    private name: string
    constructor(opts?: { name?: string }) {
      this.name = opts?.name ?? 'default'
      mockState.storeState.set(this.name, new Map())
    }
    get store(): Record<string, unknown> {
      return this.data
    }
    get(keyPath: string): unknown {
      return mockState.storeState.get(this.name)?.get(keyPath)
    }
    set(keyPath: string, value: unknown): void {
      if (this.name === 'unified-config' && mockState.unifiedSetThrow) {
        throw mockState.unifiedSetThrow
      }
      mockState.storeState.get(this.name)?.set(keyPath, value)
      const segs = keyPath.split('.')
      let cur: Record<string, unknown> = this.data
      for (let i = 0; i < segs.length - 1; i += 1) {
        if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') {
          cur[segs[i]] = {}
        }
        cur = cur[segs[i]] as Record<string, unknown>
      }
      cur[segs[segs.length - 1]] = value
    }
    delete(keyPath: string): void {
      mockState.storeState.get(this.name)?.delete(keyPath)
    }
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => '.',
    isPackaged: false,
    getLocale: () => 'zh-CN',
    getFileIcon: vi.fn(),
    getVersion: () => '4.1.3',
    getName: () => 'firefly'
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  shell: { readShortcutLink: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  nativeImage: {},
  clipboard: { readText: vi.fn(), writeText: vi.fn() },
  dialog: {},
  screen: {},
  powerMonitor: { on: vi.fn(), off: vi.fn() }
}))

vi.mock('@app/languages', () => ({ t: (k: string) => k }))
vi.mock('@firefly/server', () => ({ cloudAnalysisService: {} }))
vi.mock('@firefly/core-engine', () => ({ fileAnalysisService: {} }))

import { CONFIG_METADATA } from '@firefly/shared'
import { SILENT_INTERNAL_CONFIG_KEYS as KEYS_FROM_LEAF } from '../silent-config-keys'
import { SILENT_INTERNAL_CONFIG_KEYS as KEYS_FROM_HUB } from '../../main/power-hub'
import { ConfigOrchestrator } from '../config-orchestrator'
import {
  MAX_ICON_EXTRACT_CONCURRENCY,
  createFileIconResolver,
  resolveFileIconCacheMeta
} from '../../main/ipc-handlers/misc'

describe('Ticket 03 Part 1 & 2: Silent Heartbeat Config & Icon Limiter', () => {
  afterEach(() => {
    mockState.unifiedSetThrow = null
    vi.restoreAllMocks()
  })

  it('shares SILENT_INTERNAL_CONFIG_KEYS reference between leaf module and power-hub', () => {
    expect(KEYS_FROM_HUB).toBe(KEYS_FROM_LEAF)
    expect(KEYS_FROM_LEAF.size).toBe(6)
    expect(KEYS_FROM_LEAF.has('LAST_RUN_TIME')).toBe(true)
    expect(KEYS_FROM_LEAF.has('LAST_RUN_TIME_HMAC')).toBe(true)
    expect(KEYS_FROM_LEAF.has('LAST_SERVER_CONNECT_TIME')).toBe(true)
    expect(KEYS_FROM_LEAF.has('LAST_SERVER_CONNECT_TIME_HMAC')).toBe(true)
    expect(KEYS_FROM_LEAF.has('CACHE_KEY_DATA')).toBe(true)
    expect(KEYS_FROM_LEAF.has('HAS_EVER_LOGGED_IN')).toBe(true)
  })

  it('ConfigOrchestrator silent fast path persists to disk, uses Copy-on-Write, skips flushAndEmitChanges, and rolls back on disk error', async () => {
    const orchestrator = ConfigOrchestrator.getInstance() as any
    const flushSpy = vi.spyOn(orchestrator, 'flushAndEmitChanges')
    const unifiedChangeSpy = vi.fn()
    orchestrator.on('unified-change', unifiedChangeSpy)

    try {
      const snapBefore = orchestrator.getConfigSnapshot()
      const prevSystemRef = snapBefore.system

      await orchestrator.updateValues({
        LAST_RUN_TIME: 1700000123,
        LAST_RUN_TIME_HMAC: 'hmac-abc-123'
      })

      // Skipped flushAndEmitChanges and unified-change
      expect(flushSpy).not.toHaveBeenCalled()
      expect(unifiedChangeSpy).not.toHaveBeenCalled()

      // Disk & memory updated identically
      expect(orchestrator.getValue('LAST_RUN_TIME')).toBe(1700000123)
      expect(orchestrator.getValue('LAST_RUN_TIME_HMAC')).toBe('hmac-abc-123')
      expect(orchestrator.getFlattenedConfig().LAST_RUN_TIME).toBe(1700000123)

      // Copy-on-Write: old snapshot was NOT mutated in place
      const snapAfter = orchestrator.getConfigSnapshot()
      expect(snapAfter).not.toBe(snapBefore)
      if (prevSystemRef && snapAfter.system) {
        expect(snapAfter.system).not.toBe(prevSystemRef)
      }

      // Disk write error: throws and preserves cachedConfig / cachedFlatValues
      const cachedBeforeErr = orchestrator.cachedConfig
      vi.spyOn(orchestrator.unifiedStore, 'set').mockImplementationOnce(() => {
        throw new Error('EACCES disk full')
      })
      await expect(orchestrator.updateValues({ LAST_RUN_TIME: 1700009999 })).rejects.toThrow(
        'EACCES disk full'
      )
      expect(orchestrator.cachedConfig).toBe(cachedBeforeErr)
      expect(orchestrator.getValue('LAST_RUN_TIME')).toBe(1700000123)

      // Fallback 1: mixed silent + normal key falls back to flushAndEmitChanges
      await orchestrator.updateValues({
        LAST_RUN_TIME: 1700000456,
        DOWNLOAD_MIRROR: 'global'
      })
      expect(flushSpy).toHaveBeenCalledTimes(1)
      expect(unifiedChangeSpy).toHaveBeenCalledTimes(1)

      // Fallback 2: listener registered on valueChangeHandlers falls back
      flushSpy.mockClear()
      const unsub = orchestrator.onValueChange('LAST_RUN_TIME', () => {})
      try {
        await orchestrator.updateValues({ LAST_RUN_TIME: 1700000789 })
        expect(flushSpy).toHaveBeenCalledTimes(1)
      } finally {
        unsub()
      }

      // Fallback 3: runtimeOverrides match on LAST_RUN_TIME path falls back
      flushSpy.mockClear()
      const prevOverrides = orchestrator.runtimeOverrides
      const [overrideRoot, overrideLeaf] = CONFIG_METADATA.LAST_RUN_TIME.path.split('.')
      orchestrator.runtimeOverrides = {
        ...prevOverrides,
        [overrideRoot]: { [overrideLeaf]: 999 }
      }
      try {
        await orchestrator.updateValues({ LAST_RUN_TIME: 1700000999 })
        expect(flushSpy).toHaveBeenCalledTimes(1)
      } finally {
        orchestrator.runtimeOverrides = prevOverrides
      }

      // Fallback 4: undefined deletion (when normalizeValue resolves to undefined) falls back
      flushSpy.mockClear()
      vi.spyOn(orchestrator, 'normalizeValue').mockReturnValueOnce(undefined)
      await orchestrator.updateValues({ LAST_RUN_TIME_HMAC: undefined })
      expect(flushSpy).toHaveBeenCalledTimes(1)

      // Fallback 5: uninitialized cachedConfig falls back
      flushSpy.mockClear()
      const savedConfig = orchestrator.cachedConfig
      orchestrator.cachedConfig = null
      try {
        await orchestrator.updateValues({ LAST_RUN_TIME: 1700001111 })
        expect(flushSpy).toHaveBeenCalledTimes(1)
      } finally {
        if (!orchestrator.cachedConfig) {
          orchestrator.cachedConfig = savedConfig
        }
      }
    } finally {
      orchestrator.off('unified-change', unifiedChangeSpy)
    }
  })

  it('createFileIconResolver shares static ext cache, isolates exe/lnk/ico/url/images, limits concurrency to 4, dedups .lnk, and cleans up on error', async () => {
    expect(MAX_ICON_EXTRACT_CONCURRENCY).toBe(4)

    // Cache key routing checks
    expect(resolveFileIconCacheMeta('C:\\a\\doc1.pdf', 'small')).toEqual({
      isExtShared: true,
      cacheKey: '.pdf\0small'
    })
    for (const special of [
      'a.exe',
      'b.lnk',
      'c.ico',
      'd.url',
      'e.app',
      'f.png',
      'g.jpg',
      'noext'
    ]) {
      expect(resolveFileIconCacheMeta(`C:\\dir\\${special}`, 'large').isExtShared).toBe(false)
    }

    let activeCount = 0
    let maxActive = 0
    let extractCalls = 0
    let shortcutCalls = 0

    const resolver = createFileIconResolver({
      resolveShortcutTarget: async (p: string) => {
        shortcutCalls += 1
        await new Promise(r => setTimeout(r, 15))
        return p.replace(/\.lnk$/i, '.exe')
      },
      extractNativeIcon: async (targetPath: string) => {
        activeCount += 1
        maxActive = Math.max(maxActive, activeCount)
        extractCalls += 1
        try {
          await new Promise(r => setTimeout(r, 20))
          if (targetPath.includes('boom')) {
            throw new Error('extract boom')
          }
          if (targetPath.includes('empty')) {
            return null
          }
          return `data:image/png;base64,${Buffer.from(targetPath).toString('base64')}`
        } finally {
          activeCount -= 1
        }
      },
      extractElectronIcon: async () => null
    })

    // 1. Static extension (.pdf) shared across different paths
    const pdf1 = await resolver.getFileIcon('C:\\folder1\\a.pdf', 'small')
    const pdf2 = await resolver.getFileIcon('C:\\folder2\\b.pdf', 'small')
    expect(pdf1).toBe(pdf2)
    expect(extractCalls).toBe(1)

    // 2. 20 concurrent distinct .exe paths -> concurrency never exceeds 4
    extractCalls = 0
    maxActive = 0
    const exeResults = await Promise.all(
      Array.from({ length: 20 }, (_, i) => resolver.getFileIcon(`C:\\apps\\app${i}.exe`, 'small'))
    )
    expect(exeResults.every(r => typeof r === 'string' && r.startsWith('data:image/png'))).toBe(
      true
    )
    expect(extractCalls).toBe(20)
    expect(maxActive).toBeLessThanOrEqual(4)
    expect(maxActive).toBeGreaterThanOrEqual(2)

    // 3. 10 concurrent identical .lnk requests -> 1 resolveShortcutTarget & 1 limiter slot
    extractCalls = 0
    shortcutCalls = 0
    const lnkResults = await Promise.all(
      Array.from({ length: 10 }, () => resolver.getFileIcon('C:\\Desktop\\MyApp.lnk', 'small'))
    )
    expect(new Set(lnkResults).size).toBe(1)
    expect(shortcutCalls).toBe(1)
    expect(extractCalls).toBe(1)

    // 4. Error & null do NOT pollute cache and clean up inFlightIconRequests
    const errRes = await resolver.getFileIcon('C:\\bad\\boom.exe', 'small')
    const nullRes = await resolver.getFileIcon('C:\\bad\\empty.exe', 'small')
    expect(errRes).toBeNull()
    expect(nullRes).toBeNull()
    expect(resolver.getStats().inFlightSize).toBe(0)

    // Retrying boom.exe invokes extractor again (was not cached)
    const callsBeforeRetry = extractCalls
    await resolver.getFileIcon('C:\\bad\\boom.exe', 'small')
    expect(extractCalls).toBe(callsBeforeRetry + 1)
  })

  it('rolls back previously written keys in multi-key silent updateValues on partial disk failure', async () => {
    const orchestrator = ConfigOrchestrator.getInstance() as any

    // Seed initial paired heartbeat values
    await orchestrator.updateValues({
      LAST_RUN_TIME: 1700000100,
      LAST_RUN_TIME_HMAC: 'hmac-initial'
    })

    const timePath = CONFIG_METADATA.LAST_RUN_TIME.path
    const hmacPath = CONFIG_METADATA.LAST_RUN_TIME_HMAC.path
    expect(orchestrator.unifiedStore.get(timePath)).toBe(1700000100)
    expect(orchestrator.unifiedStore.get(hmacPath)).toBe('hmac-initial')

    const originalSet = orchestrator.unifiedStore.set.bind(orchestrator.unifiedStore)
    let setCalls = 0
    vi.spyOn(orchestrator.unifiedStore, 'set').mockImplementation(
      (keyPath: string, val: unknown) => {
        setCalls += 1
        if (setCalls === 2) {
          throw new Error('ENOSPC disk full')
        }
        return originalSet(keyPath, val)
      }
    )

    const cachedBefore = orchestrator.cachedConfig
    await expect(
      orchestrator.updateValues({
        LAST_RUN_TIME: 1700000999,
        LAST_RUN_TIME_HMAC: 'hmac-new'
      })
    ).rejects.toThrow('ENOSPC disk full')

    // First key rolled back on disk; memory cache untouched
    expect(orchestrator.unifiedStore.get(timePath)).toBe(1700000100)
    expect(orchestrator.unifiedStore.get(hmacPath)).toBe('hmac-initial')
    expect(orchestrator.cachedConfig).toBe(cachedBefore)
    expect(orchestrator.getValue('LAST_RUN_TIME')).toBe(1700000100)
    expect(orchestrator.getValue('LAST_RUN_TIME_HMAC')).toBe('hmac-initial')

    // Also verify previously unset key is deleted on rollback
    const cacheKeyPath = CONFIG_METADATA.CACHE_KEY_DATA.path
    orchestrator.unifiedStore.delete(cacheKeyPath)
    orchestrator.cachedFlatValues.delete('CACHE_KEY_DATA')
    setCalls = 0
    await expect(
      orchestrator.updateValues({
        CACHE_KEY_DATA: 'temp-cache-key',
        LAST_RUN_TIME_HMAC: 'hmac-should-fail'
      })
    ).rejects.toThrow('ENOSPC disk full')
    expect(orchestrator.unifiedStore.get(cacheKeyPath)).toBeUndefined()
  })

  it('falls back to extractElectronIcon when extractNativeIcon throws, and releases concurrency permit on extractElectronIcon timeout', async () => {
    const errors: Array<{ filePath: string; error: unknown }> = []
    let electronCalls = 0

    const fallbackResolver = createFileIconResolver({
      resolveShortcutTarget: async p => p,
      extractNativeIcon: async () => {
        throw new Error('native extractor crashed')
      },
      extractElectronIcon: async targetPath => {
        electronCalls += 1
        return `data:image/png;base64,electron-${Buffer.from(targetPath).toString('base64')}`
      },
      onError: (filePath, error) => {
        errors.push({ filePath, error })
      }
    })

    const fallbackResult = await fallbackResolver.getFileIcon('C:\\apps\\tool.exe', 'small')
    expect(fallbackResult).toBe(
      `data:image/png;base64,electron-${Buffer.from('C:\\apps\\tool.exe').toString('base64')}`
    )
    expect(electronCalls).toBe(1)
    expect(errors.length).toBe(1)
    expect(errors[0].filePath).toBe('C:\\apps\\tool.exe')

    // Hung extractElectronIcon must time out and release the single concurrency permit
    const timeoutErrors: unknown[] = []
    const timeoutResolver = createFileIconResolver({
      maxConcurrency: 1,
      electronIconTimeoutMs: 40,
      resolveShortcutTarget: async p => p,
      extractNativeIcon: async () => null,
      extractElectronIcon: async targetPath => {
        if (targetPath.includes('hang')) {
          return new Promise<string | null>(() => {
            // intentionally never resolves
          })
        }
        return 'data:image/png;base64,ok-icon'
      },
      onError: (_filePath, error) => {
        timeoutErrors.push(error)
      }
    })

    const [hungRes, okRes] = await Promise.all([
      timeoutResolver.getFileIcon('C:\\apps\\hang.exe', 'small'),
      timeoutResolver.getFileIcon('C:\\apps\\ok.exe', 'small')
    ])

    expect(hungRes).toBeNull()
    expect(okRes).toBe('data:image/png;base64,ok-icon')
    expect(timeoutErrors.length).toBe(1)
    expect(timeoutResolver.getStats().inFlightSize).toBe(0)
  })
})
