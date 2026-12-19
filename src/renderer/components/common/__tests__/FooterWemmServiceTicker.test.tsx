// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { ResolvedWeMMConfig, WorkspaceDirectory } from '@firefly/types'
import type { RuntimeSlotFooterPayload } from '../../../../electron/runtime-services/engine-bridge/engine-bridge-service/wemm-footer-projection'
import {
  STAGE2_MODULE_ID,
  STAGE3_MODULE_ID
} from '../../settings/workspace/av-enhance-panel-helpers'

const { mockPrefetchSettings, mockLoadModules, mockStoreState } = vi.hoisted(() => ({
  mockPrefetchSettings: vi.fn(),
  mockLoadModules: vi.fn().mockResolvedValue(undefined),
  mockStoreState: {
    modules: [] as Array<{ id: string; install_state: string }>,
    runtimePayload: null as RuntimeSlotFooterPayload | null,
    engineSnapshot: null as { raw?: any } | null,
    isWorkspaceSettingsOpen: false
  }
}))

vi.mock('@app/languages', () => ({
  default: {},
  t: (text: string) => text
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (text: string) => text,
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../lib/workspace-settings-prefetch', () => ({
  prefetchWorkspaceSettingsDialog: () => mockPrefetchSettings()
}))

vi.mock('../../../stores/plugin-center-store', () => ({
  usePluginCenterStore: (selector: (s: any) => any) =>
    selector({
      modules: mockStoreState.modules,
      loadModules: mockLoadModules
    })
}))

vi.mock('../../../stores/wemm-runtime-store', () => ({
  useWemmRuntimeStore: (selector: (s: any) => any) =>
    selector({
      payload: mockStoreState.runtimePayload
    })
}))

vi.mock('../../../stores/engine-store', () => ({
  useEngineStore: (selector: (s: any) => any) =>
    selector({
      snapshot: mockStoreState.engineSnapshot
    })
}))

vi.mock('../../../stores/settings-store', () => ({
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      isWorkspaceSettingsOpen: mockStoreState.isWorkspaceSettingsOpen
    })
}))

import { FooterWemmServiceTicker } from '../FooterWemmServiceTicker'

const FORBIDDEN_JARGON_PATTERNS = [
  /WeMM/i,
  /VRAM/i,
  /Stage\s*[23]/i,
  /wemm_embed/i,
  /wemm_video/i,
  /\bav_embed\b/i,
  /\bav_video\b/i,
  /\bIPC\b/,
  /\bONNX\b/i
]

function assertZeroForbiddenJargon(text: string): void {
  for (const pattern of FORBIDDEN_JARGON_PATTERNS) {
    expect(text).not.toMatch(pattern)
  }
}

function makeWorkspace(overrides: Partial<WorkspaceDirectory> = {}): WorkspaceDirectory {
  return {
    id: 7,
    name: '影视库',
    path: 'D:\\Videos',
    ...overrides
  } as WorkspaceDirectory
}

function makeResolvedConfig(overrides: Partial<ResolvedWeMMConfig> = {}): ResolvedWeMMConfig {
  return {
    hardwareTier: 'FULL',
    executionMode: 'full',
    physicalVramMb: 12288,
    netVramMb: 10240,
    pluginRequirements: {
      canInstall: true,
      canStart: true
    },
    ...overrides
  } as ResolvedWeMMConfig
}

describe('FooterWemmServiceTicker', () => {
  const mockGetResolvedConfig = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()

    mockStoreState.modules = [
      { id: STAGE2_MODULE_ID, install_state: 'active' },
      { id: STAGE3_MODULE_ID, install_state: 'active' }
    ]
    mockStoreState.runtimePayload = null
    mockStoreState.engineSnapshot = null
    mockStoreState.isWorkspaceSettingsOpen = false

    mockGetResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeResolvedConfig()
    })
    ;(window as any).electronAPI = {
      avEnhance: {
        getResolvedConfig: mockGetResolvedConfig,
        onConfigChanged: vi.fn(() => () => {}),
        onVramRecovered: vi.fn(() => () => {})
      }
    }
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      configurable: true
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (window as any).electronAPI
  })

  it('每 4 秒切换展示两个插件服务状态，悬停暂停并展示完整 Tooltip，点击直达待补文件 Tab', async () => {
    const onOpenPendingBackfill = vi.fn()

    render(
      <FooterWemmServiceTicker
        currentWorkspace={makeWorkspace()}
        onOpenPendingBackfill={onOpenPendingBackfill}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    // 即使 Store 初始包含预置种子项，首次挂载也必须触发一次真实 loadModules()
    expect(mockLoadModules).toHaveBeenCalledTimes(1)

    const btn = screen.getByTestId('footer-wemm-service-ticker')
    expect(btn.getAttribute('data-active-service')).toBe('embed')
    expect(btn.textContent).toContain('音画检索')
    expect(btn.textContent).toContain('常驻待命')
    expect(btn.getAttribute('title')).toContain('音画联合检索插件：常驻待命')
    expect(btn.getAttribute('title')).toContain('长视频深度理解插件：按需唤醒')
    assertZeroForbiddenJargon(`${btn.textContent || ''} ${btn.getAttribute('title') || ''}`)

    // 4 秒后自动切换至视频深度理解插件
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(btn.getAttribute('data-active-service')).toBe('video')
    expect(btn.textContent).toContain('视频理解')
    expect(btn.textContent).toContain('按需唤醒')

    // 悬停后暂停轮播并预加载设置弹窗
    fireEvent.mouseEnter(btn)
    expect(mockPrefetchSettings).toHaveBeenCalledTimes(1)
    act(() => {
      vi.advanceTimersByTime(8000)
    })
    expect(btn.getAttribute('data-active-service')).toBe('video')

    // 点击直达待补文件 Tab
    fireEvent.click(btn)
    expect(onOpenPendingBackfill).toHaveBeenCalledTimes(1)
  })

  it('实时运行态推送时精准展示对应插件的运行中与准备中状态，并在 stale 断连宽限态降级为待命态', async () => {
    mockStoreState.runtimePayload = {
      engineBootId: 'boot-1',
      connectionState: 'live',
      slot: 'wemm_video',
      phase: 'serving',
      projectionRevision: 3,
      updatedAtMs: Date.now()
    }

    const { rerender } = render(
      <FooterWemmServiceTicker currentWorkspace={makeWorkspace()} onOpenPendingBackfill={vi.fn()} />
    )

    await act(async () => {
      await Promise.resolve()
    })

    const btn = screen.getByTestId('footer-wemm-service-ticker')
    expect(btn.getAttribute('title')).toContain('音画联合检索插件：常驻待命')
    expect(btn.getAttribute('title')).toContain('长视频深度理解插件：运行中')

    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(btn.getAttribute('data-active-service')).toBe('video')
    expect(btn.textContent).toContain('运行中')

    // starting 态展示准备中
    mockStoreState.runtimePayload = {
      engineBootId: 'boot-1',
      connectionState: 'live',
      slot: 'wemm_embed',
      phase: 'starting',
      projectionRevision: 4,
      updatedAtMs: Date.now()
    }
    rerender(
      <FooterWemmServiceTicker currentWorkspace={makeWorkspace()} onOpenPendingBackfill={vi.fn()} />
    )
    expect(btn.getAttribute('title')).toContain('音画联合检索插件：准备中')

    // stale 断连宽限态不得继续展示活跃运行态脉冲，降级回基态
    mockStoreState.runtimePayload = {
      engineBootId: 'boot-1',
      connectionState: 'stale',
      slot: 'wemm_video',
      phase: 'serving',
      projectionRevision: 5,
      updatedAtMs: Date.now()
    }
    rerender(
      <FooterWemmServiceTicker currentWorkspace={makeWorkspace()} onOpenPendingBackfill={vi.fn()} />
    )
    expect(btn.getAttribute('title')).toContain('长视频深度理解插件：按需唤醒')
    expect(btn.getAttribute('title')).not.toContain('长视频深度理解插件：运行中')
  })

  it('工作区置空时在途旧配置响应被序号守卫丢弃，不污染当前状态', async () => {
    let resolvePending!: (value: any) => void
    mockGetResolvedConfig.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePending = resolve
        })
    )

    const { rerender } = render(
      <FooterWemmServiceTicker
        currentWorkspace={makeWorkspace({ id: 9 })}
        onOpenPendingBackfill={vi.fn()}
      />
    )

    // 请求尚未返回时切换为无工作区
    rerender(<FooterWemmServiceTicker currentWorkspace={null} onOpenPendingBackfill={vi.fn()} />)

    await act(async () => {
      resolvePending({
        ok: true,
        config: makeResolvedConfig({ executionMode: 'unsupported', physicalVramMb: 2048 })
      })
      await Promise.resolve()
    })

    // 旧响应被丢弃，不应把无工作区状态污染为“暂不支持”
    const btn = screen.getByTestId('footer-wemm-service-ticker')
    expect(btn.getAttribute('title')).toContain('音画联合检索插件：常驻待命')
  })

  it('未安装、部分硬件支持与保护隔离异常态准确区分且零黑话泄露', async () => {
    mockStoreState.modules = [{ id: STAGE2_MODULE_ID, install_state: 'not_installed' }]
    mockGetResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeResolvedConfig({
        hardwareTier: 'STAGE2_ONLY',
        physicalVramMb: 6144
      })
    })

    const { rerender } = render(
      <FooterWemmServiceTicker currentWorkspace={makeWorkspace()} onOpenPendingBackfill={vi.fn()} />
    )

    await act(async () => {
      await Promise.resolve()
    })

    const btn = screen.getByTestId('footer-wemm-service-ticker')
    expect(btn.getAttribute('title')).toContain('音画联合检索插件：未安装')
    expect(btn.getAttribute('title')).toContain('长视频深度理解插件：暂不支持')
    assertZeroForbiddenJargon(`${btn.textContent || ''} ${btn.getAttribute('title') || ''}`)

    // 切换为已安装 + 引擎隔离异常态
    mockStoreState.modules = [
      { id: STAGE2_MODULE_ID, install_state: 'active' },
      { id: STAGE3_MODULE_ID, install_state: 'active' }
    ]
    mockStoreState.engineSnapshot = { raw: { quarantined: true } }
    mockGetResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeResolvedConfig({
        hardwareTier: 'FULL',
        physicalVramMb: 12288
      })
    })

    rerender(
      <FooterWemmServiceTicker
        currentWorkspace={makeWorkspace({ id: 8 })}
        onOpenPendingBackfill={vi.fn()}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(btn.getAttribute('title')).toContain('音画联合检索插件：异常')
    expect(btn.getAttribute('title')).toContain('长视频深度理解插件：异常')
    assertZeroForbiddenJargon(`${btn.textContent || ''} ${btn.getAttribute('title') || ''}`)
  })
})
