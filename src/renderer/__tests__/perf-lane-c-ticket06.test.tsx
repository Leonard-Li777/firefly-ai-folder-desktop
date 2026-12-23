// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

const mockToastWarning = vi.fn()
const mockLoggerWarn = vi.fn()

vi.mock('../components/common/Toast', () => ({
  toast: {
    warning: (...args: unknown[]) => mockToastWarning(...args),
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mockLoggerWarn(...args)
    }
  }
})

import { BoundedLogQueue, DailyErrorQuotaTracker } from '../lib/renderer-log-queue'
import {
  isDeferredIpcSetupFailedError,
  extractDeferredIpcModule,
  handleDeferredIpcSetupError,
  resetDeferredIpcErrorNotifiedForTest
} from '../lib/deferred-ipc-error'
import { setupDomMutationMonitor } from '../lib/dom-mutation-monitor'
import '../stores/tts-audio-store'
import {
  useFileListKeyboardNav,
  __setPinyinLoaderForTest,
  type FileListKeyboardNavPropsRef
} from '../components/file-explorer/FileList/hooks/useFileListKeyboardNav'
import { usePluginCenterStore } from '../stores/plugin-center-store'
import { safeSynthesizeChunk } from '../stores/tts-audio/synthesize'

const RENDERER_DIR = resolve(__dirname, '..')

describe('Ticket 06: 渲染层启动包体瘦身、字体外置与运行期防泄漏闭环', () => {
  beforeEach(() => {
    mockToastWarning.mockReset()
    mockLoggerWarn.mockReset()
    resetDeferredIpcErrorNotifiedForTest()
    __setPinyinLoaderForTest()
    usePluginCenterStore.getState().resetForTest()
    ;(window as any).electronAPI = undefined
  })

  afterEach(() => {
    __setPinyinLoaderForTest()
    ;(window as any).__DOM_MONITOR__?.stop?.()
    delete (window as any).__DOM_MONITOR__
    vi.useRealTimers()
  })

  it('静态门禁：PluginCenterOverlay 已 LazyMount、GlobalSearchOverlay 保持静态、字体外置且无 base64、posthog-recorder 与 pinyin-pro 零顶层导入', () => {
    const appSrc = readFileSync(resolve(RENDERER_DIR, 'App.tsx'), 'utf-8')
    // PluginCenterOverlay 必须按需加载，不得顶层静态 import
    expect(appSrc).not.toMatch(/^\s*import\s+[^\n]*from\s+['"][^'"]*PluginCenterOverlay['"]/m)
    expect(appSrc).toContain('loadPluginCenterOverlay')
    expect(appSrc).toContain('load={loadPluginCenterOverlay}')
    // GlobalSearchOverlay 必须保持顶层静态导入（遵守 R-05 既定排除项）
    expect(appSrc).toMatch(
      /^\s*import\s+\{[^}]*GlobalSearchOverlay[^}]*\}\s+from\s+['"]\.\/components\/file-explorer\/GlobalSearchOverlay['"]/m
    )

    // material-icons.css 不含 base64 内联，保留本地外部 woff2 为第一源 + fonts.gstatic.com 作为 PostHog 回放兜底源
    const cssSrc = readFileSync(resolve(RENDERER_DIR, 'material-icons.css'), 'utf-8')
    expect(cssSrc).not.toContain('data:font/woff2;base64')
    expect(cssSrc).toContain("url('./assets/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2') format('woff2')")
    expect(cssSrc).toContain(
      "url('https://fonts.gstatic.com/s/materialicons/v145/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2') format('woff2')"
    )
    expect(cssSrc.indexOf("url('./assets/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2')")).toBeLessThan(
      cssSrc.indexOf("url('https://fonts.gstatic.com/s/materialicons/")
    )
    expect(cssSrc).toContain('font-display: block')
    expect(existsSync(resolve(RENDERER_DIR, 'assets/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2'))).toBe(
      true
    )

    // posthog.ts 无顶层 recorder import 且不使用内置全量录屏的 module.full.no-external
    const posthogSrc = readFileSync(resolve(RENDERER_DIR, 'lib/posthog.ts'), 'utf-8')
    expect(posthogSrc).not.toMatch(/^\s*import\s+['"]posthog-js\/dist\/posthog-recorder['"]/m)
    expect(posthogSrc).not.toContain('module.full.no-external')
    expect(posthogSrc).toContain("import('posthog-js/dist/posthog-recorder')")

    // useFileListKeyboardNav.ts 无顶层 pinyin-pro import
    const navSrc = readFileSync(
      resolve(RENDERER_DIR, 'components/file-explorer/FileList/hooks/useFileListKeyboardNav.ts'),
      'utf-8'
    )
    expect(navSrc).not.toMatch(/^\s*import\s+[^\n]*from\s+['"]pinyin-pro['"]/m)
    expect(navSrc).toContain("import('pinyin-pro')")
  })

  it('PluginCenterOverlay 顶层订阅提升：双订阅零重复注册，弹层未开时不丢事件', () => {
    let progressCb: ((evt: any) => void) | null = null
    let envCb: ((env: any) => void) | null = null
    const onProgressUnsub = vi.fn()
    const onEnvUnsub = vi.fn()
    const onProgress = vi.fn((cb: (evt: any) => void) => {
      progressCb = cb
      return onProgressUnsub
    })
    const onEnvironmentVisibilityChanged = vi.fn((cb: (env: any) => void) => {
      envCb = cb
      return onEnvUnsub
    })

    ;(window as any).electronAPI = {
      modularResource: {
        onProgress,
        onEnvironmentVisibilityChanged
      }
    }

    const store = usePluginCenterStore.getState()
    expect(store.isOverlayOpen).toBe(false)

    // 模拟 App 顶层与 Footer / StrictMode 双重订阅
    const u1 = store.subscribeProgress()
    const u2 = store.subscribeProgress()
    const e1 = store.subscribeEnvironmentVisibility()
    const e2 = store.subscribeEnvironmentVisibility()

    expect(onProgress).toHaveBeenCalledTimes(1)
    expect(onEnvironmentVisibilityChanged).toHaveBeenCalledTimes(1)

    // 弹层未挂载时下发事件，store 仍能收到（0 丢事件）
    expect(progressCb).toBeTruthy()
    expect(envCb).toBeTruthy()
    envCb!({
      epoch: 'test-epoch-1',
      revision: 1,
      visibility: {
        developerModeEnabled: true,
        visibleModuleIds: ['mod-a'],
        hiddenModuleIds: []
      }
    })
    expect(usePluginCenterStore.getState().isDeveloperMode).toBe(true)

    // 释放第一个订阅不解绑底层 listener；全部释放后解绑
    u1()
    e1()
    expect(onProgressUnsub).not.toHaveBeenCalled()
    expect(onEnvUnsub).not.toHaveBeenCalled()

    u2()
    e2()
    expect(onProgressUnsub).toHaveBeenCalledTimes(1)
    expect(onEnvUnsub).toHaveBeenCalledTimes(1)
  })

  it('useFileListKeyboardNav：ASCII 零阻塞、首次非 ASCII 动态加载并重放、导入失败清缓存可重试', async () => {
    const items: any[] = [
      { id: '1', name: 'apple.txt', path: 'D:\\apple.txt', isDirectory: false },
      { id: '2', name: '中国报告.pdf', path: 'D:\\中国报告.pdf', isDirectory: false },
      { id: '3', name: 'banana.md', path: 'D:\\banana.md', isDirectory: false }
    ]
    const emitSelection = vi.fn()
    const scrollToIndex = vi.fn()
    const propsRef: React.MutableRefObject<FileListKeyboardNavPropsRef> = {
      current: {
        items,
        viewMode: 'list',
        getLatestSelectedFiles: () => [],
        gridCardWidth: 160,
        gridShowFullFileName: false
      }
    }
    const lastSelectedIndexRef = { current: null as number | null }

    let loadCalls = 0
    let shouldFail = true
    __setPinyinLoaderForTest(async () => {
      loadCalls += 1
      if (shouldFail) {
        throw new Error('chunk load failed')
      }
      return {
        pinyin: (text: string) => (text.startsWith('中') ? 'z g b g . p d f' : text)
      }
    })

    const { result } = renderHook(() =>
      useFileListKeyboardNav({
        propsRef,
        activeItem: null,
        containerSize: { width: 800, height: 600 },
        lastSelectedIndexRef,
        isPathEqual: (a, b) => a === b,
        normalizeForCache: p => p.toLowerCase(),
        emitSelection,
        scrollToIndex
      })
    )

    const makeKeyEvent = (key: string) =>
      ({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: document.body,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn()
      }) as unknown as React.KeyboardEvent

    // 1. ASCII 按键 'b' 立即命中 banana.md，不触发 pinyin-pro 加载
    vi.useFakeTimers()
    act(() => {
      result.current.handleKeyDown(makeKeyEvent('b'))
    })
    expect(scrollToIndex).toHaveBeenLastCalledWith(2)
    expect(loadCalls).toBe(0)

    // 等待连打缓冲区重置，避免与后续按键拼接
    act(() => {
      vi.advanceTimersByTime(600)
    })

    // 2. 首次按非 ASCII / 拼音定位键 'z'，触发动态加载但失败 -> 清理缓存以便后续重试
    await act(async () => {
      result.current.handleKeyDown(makeKeyEvent('z'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(loadCalls).toBe(1)
    expect(mockLoggerWarn).toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(600)
    })

    // 3. 修复后再次按 'z' -> 重新触发加载，加载完成后自动重放按键定位到 '中国报告.pdf'
    shouldFail = false
    await act(async () => {
      result.current.handleKeyDown(makeKeyEvent('z'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(loadCalls).toBe(2)
    expect(scrollToIndex).toHaveBeenLastCalledWith(1)
  })

  it('BoundedLogQueue：1,000 条硬上限，优先淘汰 debug/info，全高优时淘汰最旧并统计 droppedHighPriorityCount', () => {
    const queue = new BoundedLogQueue<{ level: string; msg: string }>(1000)

    // 先写入 800 条 info + 200 条 error = 1000
    for (let i = 0; i < 800; i++) {
      queue.enqueue({ level: 'info', msg: `info-${i}` })
    }
    for (let i = 0; i < 200; i++) {
      queue.enqueue({ level: 'error', msg: `err-${i}` })
    }
    expect(queue.length).toBe(1000)
    expect(queue.droppedHighPriorityCount).toBe(0)

    // 再写入 100 条 warn -> 应优先淘汰最旧的 100 条 info，0 条高优被丢弃
    for (let i = 0; i < 100; i++) {
      queue.enqueue({ level: 'warn', msg: `warn-${i}` })
    }
    expect(queue.length).toBe(1000)
    expect(queue.droppedHighPriorityCount).toBe(0)

    // 再写入 900 条 error -> 先淘汰剩余 700 条 info，再淘汰 200 条最旧高优
    for (let i = 0; i < 900; i++) {
      queue.enqueue({ level: 'error', msg: `err-extra-${i}` })
    }
    expect(queue.length).toBe(1000)
    expect(queue.droppedHighPriorityCount).toBe(200)

    const items = queue.drain(1000)
    expect(items).toHaveLength(1000)
    expect(items.every(item => item.level === 'warn' || item.level === 'error')).toBe(true)
    expect(queue.length).toBe(0)
  })

  it('DailyErrorQuotaTracker：内存缓存读 + 异步合并写回 localStorage', () => {
    vi.useFakeTimers()
    const storageMap = new Map<string, string>()
    const setItemSpy = vi.fn((k: string, v: string) => storageMap.set(k, v))
    const getItemSpy = vi.fn((k: string) => storageMap.get(k) ?? null)

    const tracker = new DailyErrorQuotaTracker({
      limit: 10,
      getStorage: () => ({
        getItem: getItemSpy,
        setItem: setItemSpy
      })
    })

    // 连续记录 5 次错误，同步阶段不直接刷盘，避免阻塞渲染线程
    for (let i = 0; i < 5; i++) {
      expect(tracker.tryConsume()).toBe(true)
    }
    expect(getItemSpy).toHaveBeenCalledTimes(1)
    expect(setItemSpy).toHaveBeenCalledTimes(0)

    // 异步合并落盘 1 次
    vi.runAllTimers()
    expect(setItemSpy).toHaveBeenCalledTimes(1)
  })

  it('DomMutationMonitor：采用 WeakMap + WeakRef 且 stop() 彻底清理 interval', () => {
    vi.useFakeTimers()
    const monitorSrc = readFileSync(resolve(RENDERER_DIR, 'lib/dom-mutation-monitor.ts'), 'utf-8')
    expect(monitorSrc).toContain('WeakMap<Node, DomRecord>')
    expect(monitorSrc).toContain('WeakRef<Node>')

    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    setupDomMutationMonitor()
    expect((window as any).__DOM_MONITOR__).toBeDefined()
    ;(window as any).__DOM_MONITOR__.stop()
    expect(clearIntervalSpy).toHaveBeenCalled()
    clearIntervalSpy.mockRestore()
  })

  it('[IPC_SETUP_FAILED:*] 渲染层降级：兼容 Electron 包装错误，单次提示不刷屏，且 TTS 零重试空转', async () => {
    const wrappedErr = new Error(
      "Error invoking remote method 'tts:synthesize': Error: [IPC_SETUP_FAILED:tts] native binding failed"
    )
    expect(isDeferredIpcSetupFailedError(wrappedErr)).toBe(true)
    expect(extractDeferredIpcModule(wrappedErr)).toBe('tts')

    // 同一模块连续触发 3 次，仅提示 1 次
    expect(handleDeferredIpcSetupError(wrappedErr, 'tts')).toBe(true)
    expect(handleDeferredIpcSetupError(wrappedErr, 'tts')).toBe(true)
    expect(handleDeferredIpcSetupError(wrappedErr, 'tts')).toBe(true)
    expect(mockToastWarning).toHaveBeenCalledTimes(1)

    // safeSynthesizeChunk 遇到 [IPC_SETUP_FAILED:tts] 时立即中止，不重试
    resetDeferredIpcErrorNotifiedForTest()
    mockToastWarning.mockReset()
    const synthesizeChunkMock = vi.fn().mockRejectedValue(wrappedErr)
    ;(window as any).electronAPI = {
      tts: { synthesizeChunk: synthesizeChunkMock }
    }

    const result = await safeSynthesizeChunk('测试文本', 'voice-1', 1.0, 1, 63)
    expect(result).toBeNull()
    expect(synthesizeChunkMock).toHaveBeenCalledTimes(1)
    expect(mockToastWarning).toHaveBeenCalledTimes(1)
  })
})
