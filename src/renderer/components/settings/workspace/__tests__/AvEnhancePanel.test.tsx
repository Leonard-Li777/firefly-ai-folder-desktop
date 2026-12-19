import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import type { AvEnhanceItem, ResolvedWeMMConfig, WeMMStageErrorCode } from '@firefly/types'
import {
  AvEnhancePanel,
  resolveAvEnhanceErrorMessage,
  resolveAvEnhanceStageErrorLabel,
  buildPlainLanguageDiagnosticSummary
} from '../AvEnhancePanel'

const mockLoadModules = vi.fn().mockResolvedValue([])
const mockLoadDirInfo = vi.fn().mockResolvedValue(null)
const mockInstallPlugin = vi.fn().mockResolvedValue(undefined)
const mockUninstallPlugin = vi.fn().mockResolvedValue(undefined)
const mockSubscribeProgress = vi.fn(() => () => undefined)
const mockOpenOverlay = vi.fn().mockResolvedValue(undefined)
const mockCloseWorkspaceSettings = vi.fn().mockResolvedValue(undefined)
const mockOpenUpgradeDialog = vi.fn()
const mockJumpToTimestamp = vi.fn()
const mockToastError = vi.fn()
const mockToastInfo = vi.fn()
const mockToastSuccess = vi.fn()

vi.mock('../../../common/Toast', () => ({
  toast: {
    error: (...args: any[]) => mockToastError(...args),
    info: (...args: any[]) => mockToastInfo(...args),
    success: (...args: any[]) => mockToastSuccess(...args)
  }
}))

let mockPluginState: {
  modules: any[]
  dirInfo: { freeBytes: number } | null
} = {
  modules: [],
  dirInfo: { freeBytes: 50 * 1024 ** 3 }
}

vi.mock('@app/languages', () => {
  const translate = (str: string, params?: Record<string, any>) => {
    if (!params) return str
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
  }
  return { default: {}, t: translate }
})

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
    }
  })
}))

vi.mock('../../../../stores/plugin-center-store', () => ({
  usePluginCenterStore: (selector: any) =>
    selector({
      modules: mockPluginState.modules,
      dirInfo: mockPluginState.dirInfo,
      loadModules: mockLoadModules,
      loadDirInfo: mockLoadDirInfo,
      installPlugin: mockInstallPlugin,
      uninstallPlugin: mockUninstallPlugin,
      subscribeProgress: mockSubscribeProgress,
      openOverlay: mockOpenOverlay
    })
}))

vi.mock('../../../../stores/settings-store', () => ({
  useSettingsStore: {
    getState: () => ({
      closeWorkspaceSettings: mockCloseWorkspaceSettings
    })
  }
}))

vi.mock('../../../../stores/engine-store', () => ({
  useEngineStore: (selector: any) =>
    selector({
      snapshot: {
        connected: true,
        raw: {
          hardware: { gpu_name: 'NVIDIA GeForce RTX 4060', total_vram_gb: 8, used_vram_gb: 2 },
          arbiter: { phase: 'idle', vram_budget_mb: 8192, vram_used_mb: 2048 }
        }
      }
    })
}))

vi.mock('../../../../stores/analysis-queue-store', () => ({
  useAnalysisQueueStore: (selector: any) => selector({ snapshot: { running: false, items: [] } })
}))

/** AC-2 严格禁止泄露给用户的工程黑话与原始错误码正则清单 */
const FORBIDDEN_UI_TERMS: RegExp[] = [
  /\bWeMM\b/i,
  /Omni-0\.9B/i,
  /Video-2B/i,
  /Q6_K/,
  /Q4_K_M/,
  /\bmmproj\b/i,
  /ctx=/i,
  /VramArbiter/,
  /focus_guard/,
  /FocusJob/,
  /wemm-server/i,
  /wemm_query_guard/i,
  /\bav_embed\b/,
  /\bav_video\b/,
  /stage2_chunk_count/,
  /codec_error/,
  /ERR_PRO_REQUIRED/,
  /\bT[0-4]\b/,
  /encoder_id/
]

function assertZeroForbiddenJargon(text: string, contextLabel: string): void {
  for (const pattern of FORBIDDEN_UI_TERMS) {
    expect(text, `[${contextLabel}] 严禁泄露工程黑话 ${pattern}`).not.toMatch(pattern)
  }
}

function makeConfig(overrides?: Partial<ResolvedWeMMConfig>): ResolvedWeMMConfig {
  return {
    hardwareTier: 'FULL_WAVE',
    executionMode: 'wave_batched_swap',
    isUnifiedMemory: false,
    netVramMb: 9200,
    physicalVramMb: 12288,
    freeRamMb: 16384,
    stage2: {
      enabled: true,
      slot: 'av_embed',
      moduleId: 'wemm-stage2-omni-0.9b',
      device: 'gpu',
      encoderId: 5,
      embeddingDim: 512,
      chunkWindowSec: 20
    },
    stage3: {
      enabled: true,
      slot: 'av_video',
      moduleId: 'wemm-stage3-video-2b',
      qualityPreset: 'standard',
      device: 'gpu',
      thinking: false,
      ctxSize: 4096,
      fps: 1,
      maxFrames: 16,
      totalPixels: 262144
    },
    quota: {
      tier: 'pro',
      capPolicy: 'full',
      maxCapSec: null,
      capRatio: 1,
      allowTailBackfill: true
    },
    scheduler: {
      pauseMainQueue: true,
      evictGeneralLlmOnStart: true,
      waveBatchSize: 20,
      idleResidencySec: 30,
      autoResumeDelaySec: 30,
      arbiterCooldownSec: 30,
      leaseTtlSec: 10,
      p0BudgetMs: 10000,
      streamHeartbeatTimeoutMs: 15000,
      stallTimeoutMs: 30000,
      swapBarrierMs: 10000,
      p0ReclaimBarrierMs: 3000,
      vramBusyRetryIntervalSec: 300
    },
    pluginRequirements: {
      requiredModuleIds: ['wemm-stage2-omni-0.9b', 'wemm-stage3-video-2b'],
      canInstall: true,
      canStart: true,
      estimatedDownloadMb: 7076
    },
    probeConfidence: 'high',
    degradationReason: 'none',
    ...overrides
  }
}

function makeItem(overrides?: Partial<AvEnhanceItem>): AvEnhanceItem {
  return {
    workspaceId: '7',
    fileFingerprint: 'fp_clip_01',
    segIndex: 0,
    videoDurationSec: 400,
    startSec: 0,
    endSec: 240,
    hasAudioStream: true,
    hasEffectiveAudio: true,
    priority: 0,
    stage2Status: 'pending',
    stage2ChunkCount: 12,
    stage2CommittedChunkCount: 4,
    stage2ErrorCode: 'none',
    stage3Status: 'pending',
    stage3ErrorCode: 'none',
    pendingReason: null,
    version: 3,
    updatedAt: Date.now(),
    ...overrides
  }
}

describe('AvEnhancePanel (Spec v1.10.0 §2.3 & AC-2 4 态引导与大白话脱敏验收)', () => {
  const workspace = { id: 7, name: '影视素材库', path: 'D:\\media' } as any
  let mockAvEnhanceBridge: any
  let mockAbortAll: ReturnType<typeof vi.fn>
  let mockEngineStart: ReturnType<typeof vi.fn>
  let prevElectronAPI: any

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage?.clear()
    prevElectronAPI = (window as any).electronAPI
    mockAbortAll = vi.fn().mockResolvedValue(true)
    mockEngineStart = vi.fn().mockResolvedValue(true)
    mockAvEnhanceBridge = {
      getResolvedConfig: vi.fn().mockResolvedValue({ ok: true, config: makeConfig() }),
      listPendingVideos: vi.fn().mockResolvedValue({ ok: true, items: [] }),
      getActiveProgress: vi.fn().mockResolvedValue({
        ok: true,
        running: false,
        pendingCount: 0,
        current: null
      }),
      start: vi.fn().mockResolvedValue({
        ok: true,
        jobId: 'job-1',
        mode: 'wave_batched_swap',
        pendingCount: 1
      }),
      pause: vi.fn().mockResolvedValue({ ok: true }),
      retry: vi.fn().mockResolvedValue({ ok: true }),
      clearDegradation: vi.fn().mockResolvedValue({ ok: true }),
      prioritize: vi.fn().mockResolvedValue({ ok: true, version: 4 }),
      onConfigChanged: vi.fn(() => () => undefined),
      onVramRecovered: vi.fn(() => () => undefined),
      getSetupState: vi.fn().mockResolvedValue({ ok: true, states: {} }),
      installModule: vi.fn().mockResolvedValue({ ok: true }),
      cancelSetup: vi.fn().mockResolvedValue({ ok: true }),
      uninstallModule: vi.fn().mockResolvedValue({ ok: true }),
      onSetupStateChanged: vi.fn(() => () => undefined)
    }
    ;(window as any).electronAPI = {
      platform: 'win32',
      avEnhance: mockAvEnhanceBridge,
      modularResource: { abortAll: mockAbortAll },
      engineBridge: { start: mockEngineStart }
    }
    mockPluginState = {
      modules: [
        { id: 'wemm-stage2-omni-0.9b', install_state: 'not_installed', total_bytes: 2_072_321_024 },
        { id: 'wemm-stage3-video-2b', install_state: 'not_installed', total_bytes: 5_347_233_792 }
      ],
      dirInfo: { freeBytes: 50 * 1024 ** 3 }
    }
  })

  afterEach(() => {
    ;(window as any).electronAPI = prevElectronAPI
  })

  it('T-01: HARDWARE_BLOCKED（非 Windows 与 unsupported）展示大白话提示并严格隐藏下载按钮', async () => {
    mockAvEnhanceBridge.getResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeConfig({
        hardwareTier: 'BLOCKED',
        executionMode: 'unsupported',
        pluginRequirements: {
          requiredModuleIds: [],
          canInstall: false,
          canStart: false,
          estimatedDownloadMb: 0
        }
      })
    })

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        platformOverride="darwin"
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-hardware-blocked')).toBeTruthy()
    })
    expect(screen.getByText('当前系统暂不支持影音深度增强')).toBeTruthy()
    expect(screen.queryByTestId('av-enhance-download-btn')).toBeNull()
    assertZeroForbiddenJargon(container.textContent || '', 'HARDWARE_BLOCKED')
  })

  it('T-02: NOT_INSTALLED 清晰展示两个增强组件的安装状态（STAGE2_ONLY 标注可选扩展），点击直达插件中心 av_enhance 分组', async () => {
    mockAvEnhanceBridge.getResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeConfig({
        hardwareTier: 'STAGE2_ONLY',
        executionMode: 'stage2_only_gpu',
        netVramMb: 4600,
        physicalVramMb: 8192,
        stage3: {
          enabled: false,
          slot: 'av_video',
          moduleId: 'keep_main_queue_summary',
          qualityPreset: 'disabled',
          device: 'disabled',
          thinking: false,
          ctxSize: 4096,
          fps: 1,
          maxFrames: 16,
          totalPixels: 262144
        },
        pluginRequirements: {
          requiredModuleIds: ['wemm-stage2-omni-0.9b'],
          canInstall: true,
          canStart: true,
          estimatedDownloadMb: 1976
        }
      })
    })

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-not-installed')).toBeTruthy()
    })
    expect(screen.getByTestId('av-enhance-module-item-stage2')).toBeTruthy()
    expect(screen.getByTestId('av-enhance-module-item-stage3')).toBeTruthy()
    expect(screen.getByText('长视频深度理解与分段摘要')).toBeTruthy()
    expect(screen.getByText('可选扩展')).toBeTruthy()

    fireEvent.click(screen.getByTestId('av-enhance-open-plugin-center-btn'))
    expect(mockCloseWorkspaceSettings).toHaveBeenCalledTimes(1)
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })
    assertZeroForbiddenJargon(container.textContent || '', 'NOT_INSTALLED')
  })

  it('T-03: DOWNLOADING 态进度初始为 0、不渲染 0 KB/s 且严禁乐观置 active，支持前往插件中心查看', async () => {
    mockPluginState.modules = [
      {
        id: 'wemm-stage2-omni-0.9b',
        install_state: 'downloading',
        total_bytes: 2_072_321_024,
        download_progress: { percentage: 0, speed_bytes_per_sec: 0, is_resumed: false }
      },
      { id: 'wemm-stage3-video-2b', install_state: 'not_installed', total_bytes: 5_347_233_792 }
    ]

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-downloading')).toBeTruthy()
    })
    expect(screen.getAllByText('0%').length).toBeGreaterThanOrEqual(1)
    expect(container.textContent || '').not.toContain('0 KB/s')
    expect(screen.queryByTestId('av-enhance-ready')).toBeNull()

    fireEvent.click(screen.getByTestId('av-enhance-open-plugin-center-btn'))
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })
    assertZeroForbiddenJargon(container.textContent || '', 'DOWNLOADING')
  })

  it('T-04: READY 态完整覆盖 Free/Pro 门禁、默认 600s 筛选、无音轨、搜索降级、Quarantined、时间轴跳转与组件管理抽屉', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_silent',
          segIndex: 0,
          startSec: 0,
          endSec: 120,
          hasAudioStream: false,
          hasEffectiveAudio: false,
          stage2ChunkCount: 6,
          stage2CommittedChunkCount: 3
        }),
        makeItem({
          fileFingerprint: 'fp_locked',
          segIndex: 1,
          startSec: 240,
          endSec: 400,
          stage2Status: 'locked_pro',
          stage2ChunkCount: 8,
          stage2CommittedChunkCount: 0
        })
      ]
    })

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={false}
        tierReady={true}
        searchDegraded={true}
        isQuarantinedOverride={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
        onJumpToTimestamp={mockJumpToTimestamp}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-ready')).toBeTruthy()
    })

    // 默认不限时长拉取（maxDurationSec = 86400），且已移除冗余的旧筛选栏
    expect(mockAvEnhanceBridge.listPendingVideos).toHaveBeenCalledWith('7', {
      maxDurationSec: 86400
    })
    expect(screen.queryByTestId('av-enhance-filter-bar')).toBeNull()
    expect(screen.queryByTestId('av-enhance-mood-filter')).toBeNull()

    // Quarantined 提醒与重启引擎入口
    expect(screen.getByTestId('av-enhance-quarantined-alert')).toBeTruthy()
    fireEvent.click(screen.getByTestId('av-enhance-restart-engine-btn'))
    await waitFor(() => expect(mockEngineStart).toHaveBeenCalledTimes(1))

    // 不再展示冗余的「深度检索将在本轮增强完成后恢复」提示条
    expect(screen.queryByTestId('av-enhance-search-degraded-notice')).toBeNull()
    expect(screen.queryByText('深度检索将在本轮增强完成后恢复')).toBeNull()

    // 无有效音轨提示
    expect(screen.getByText('未检测到有效音轨，已跳过音频分析')).toBeTruthy()

    // Free/Pro 门禁：seg_1 绝不渲染假置顶按钮，只渲染解锁按钮
    expect(screen.getByTestId('av-enhance-free-upgrade-banner')).toBeTruthy()
    expect(screen.queryByTestId('av-enhance-prioritize-fp_locked-1')).toBeNull()
    fireEvent.click(screen.getByTestId('av-enhance-unlock-fp_locked-1'))
    expect(mockOpenUpgradeDialog).toHaveBeenCalledTimes(1)

    // 时间轴精确锚点跳转：startSec=0, committed=3 -> 0 + (3 - 1) * 20 = 40s
    fireEvent.click(screen.getByTestId('av-enhance-jump-fp_silent-0'))
    expect(mockJumpToTimestamp).toHaveBeenCalledWith('fp_silent', 40)

    // 右上角组件管理抽屉：展示组件状态并提供前往插件中心管理入口
    fireEvent.click(screen.getByTestId('av-enhance-manage-modules-btn'))
    expect(screen.getByTestId('av-enhance-module-drawer')).toBeTruthy()
    fireEvent.click(screen.getByTestId('av-enhance-open-plugin-center-btn'))
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })

    assertZeroForbiddenJargon(container.textContent || '', 'READY')
  })

  it('T-05: 静态大白话脱敏全量扫描——全部 IPC 错误映射、阶段错误映射与用户可见诊断摘要 0 黑话泄露', () => {
    const ipcKeys = [
      'av_enhance.error.pro_required',
      'av_enhance.error.vram_busy',
      'av_enhance.error.hardware_unsupported',
      'av_enhance.error.module_missing',
      'av_enhance.error.engine_busy',
      'av_enhance.error.job_already_running',
      'av_enhance.error.stale_version',
      'av_enhance.error.not_found',
      'av_enhance.error.chunk_out_of_order',
      'av_enhance.error.not_initialized',
      'av_enhance.error.internal',
      'unknown_key'
    ]
    for (const key of ipcKeys) {
      const msg = resolveAvEnhanceErrorMessage(key)
      expect(msg.length).toBeGreaterThan(4)
      assertZeroForbiddenJargon(msg, `IPC:${key}`)
    }

    const stageCodes: WeMMStageErrorCode[] = [
      'codec_error',
      'io_error',
      'disk_full',
      'oom_error',
      'vram_overflow',
      'timeout_recoverable',
      'process_crash',
      'module_uninstalled',
      'entitlement_downgraded',
      'cancelled'
    ]
    for (const code of stageCodes) {
      const label = resolveAvEnhanceStageErrorLabel(code)
      expect(label.length).toBeGreaterThan(2)
      assertZeroForbiddenJargon(label, `STAGE:${code}`)
    }

    const diag = buildPlainLanguageDiagnosticSummary({
      guideState: 'READY',
      executionMode: 'wave_batched_swap',
      isQuarantined: true,
      degradedSingleRouteCount: 2,
      pendingVideoCount: 5
    })
    expect(diag).toContain('影音深度增强状态')
    assertZeroForbiddenJargon(diag, 'DIAGNOSTIC_SUMMARY')
  })

  it('T-06: DOWNLOADING 态实时展示两个组件的下载进度与速率', async () => {
    mockPluginState.modules = [
      {
        id: 'wemm-stage2-omni-0.9b',
        install_state: 'downloading',
        total_bytes: 2_072_321_024,
        download_progress: {
          percentage: 42,
          speed_bytes_per_sec: 12.5 * 1024 * 1024,
          is_resumed: false
        }
      },
      {
        id: 'wemm-stage3-video-2b',
        install_state: 'not_installed',
        total_bytes: 5_347_233_792
      }
    ]

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-downloading')).toBeTruthy()
    })
    expect(screen.getByText('42% · 12.5 MB/s')).toBeTruthy()
    expect(screen.getAllByText('长视频深度理解与分段摘要').length).toBeGreaterThanOrEqual(1)
    // 后台下载 WeMM 组件期间不应隐藏增强队列列表
    expect(screen.getByTestId('av-enhance-queue-toolbar')).toBeTruthy()
    expect(screen.getByTestId('av-enhance-queue-stage2')).toBeTruthy()
    expect(screen.getByTestId('av-enhance-queue-stage3')).toBeTruthy()
  })

  it('T-07: READY 态存在未安装组件时自动展开组件状态面板，并直达插件中心安装与管理', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'not_installed', total_bytes: 5_322_645_088 }
    ]
    mockAvEnhanceBridge.getResolvedConfig.mockResolvedValueOnce({
      ok: true,
      config: makeConfig({
        hardwareTier: 'STAGE2_ONLY',
        executionMode: 'stage2_only',
        stage3: {
          enabled: false,
          slot: 'av_video',
          moduleId: 'keep_main_queue_summary',
          qualityPreset: null,
          device: 'disabled',
          thinking: false,
          ctxSize: 0,
          fps: 0,
          maxFrames: 0,
          totalPixels: 0
        },
        pluginRequirements: {
          requiredModuleIds: ['wemm-stage2-omni-0.9b'],
          canInstall: true,
          canStart: true,
          estimatedDownloadMb: 1976
        }
      })
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-module-drawer')).toBeTruthy()
    })
    expect(screen.getByTestId('av-enhance-missing-component-hint')).toBeTruthy()
    expect(
      within(screen.getByTestId('av-enhance-module-drawer')).getByText('长视频深度理解与分段摘要')
    ).toBeTruthy()

    fireEvent.click(screen.getByTestId('av-enhance-open-plugin-center-btn'))
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })
  })

  it('T-08: 待增强视频列表优先展示智能文件名并在下方展示真实文件名，无智能名时展示真实文件名，均缺失时回退 hash', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_322_645_088 }
    ]
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        {
          ...makeItem({ fileFingerprint: 'fp_both_01', segIndex: 0 }),
          smartName: '海边日落旅行.mp4',
          fileName: 'IMG_20241031.mp4',
          filePath: 'F:\\lilun\\Videos\\IMG_20241031.mp4'
        },
        {
          ...makeItem({ fileFingerprint: 'fp_real_only_02', segIndex: 0 }),
          smartName: null,
          fileName: '202410310234.mp4',
          filePath: 'F:\\lilun\\Videos\\202410310234.mp4'
        },
        {
          ...makeItem({ fileFingerprint: 'fp_same_name_04', segIndex: 0 }),
          smartName: '同名视频.mp4',
          fileName: '同名视频.mp4',
          filePath: 'F:\\lilun\\Videos\\同名视频.mp4'
        },
        {
          ...makeItem({ fileFingerprint: 'fp_hash_fallback_03', segIndex: 0 })
        }
      ]
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-enhance-title-fp_both_01-0').textContent).toBe(
        '海边日落旅行.mp4'
      )
    })
    expect(screen.getByTestId('av-enhance-real-name-fp_both_01-0').textContent).toBe(
      'IMG_20241031.mp4'
    )
    expect(screen.getByTestId('av-enhance-title-fp_real_only_02-0').textContent).toBe(
      '202410310234.mp4'
    )
    expect(screen.queryByTestId('av-enhance-real-name-fp_real_only_02-0')).toBeNull()
    expect(screen.getByTestId('av-enhance-title-fp_same_name_04-0').textContent).toBe(
      '同名视频.mp4'
    )
    expect(screen.queryByTestId('av-enhance-real-name-fp_same_name_04-0')).toBeNull()
    expect(screen.getByTestId('av-enhance-title-fp_hash_fallback_03-0').textContent).toBe(
      'fp_hash_fallback_03'
    )
  })

  it('T-09: 检测到运行组件新版本时展示无禁词更新提示横幅，点击立即更新触发安装升级', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_322_645_088 }
    ]
    mockAvEnhanceBridge.getSetupState.mockResolvedValue({
      ok: true,
      states: {
        av_embed: {
          moduleId: 'av_embed',
          phase: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          estimatedTotalBytes: 1_625_513_024,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.0',
          latestRuntimeVersion: 'v1.1.0',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        }
      }
    })
    const installModule = vi.fn().mockResolvedValue({ ok: true, moduleId: 'av_embed' })
    ;(mockAvEnhanceBridge as any).installModule = installModule

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const banner = await screen.findByTestId('av-enhance-runtime-update-banner')
    expect(banner.textContent).toContain('v1.1.0')
    assertZeroForbiddenJargon(container.textContent || '', 'RUNTIME_UPDATE_BANNER')

    fireEvent.click(screen.getByTestId('av-enhance-runtime-update-btn'))
    await waitFor(() => {
      expect(installModule).toHaveBeenCalledWith('av_embed')
    })
  })

  it('T-10: 一键更新过程中用户取消（ERR_CANCELLED）立即中止后续模块更新且不误报成功', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_322_645_088 }
    ]
    mockAvEnhanceBridge.getSetupState.mockResolvedValue({
      ok: true,
      states: {
        av_embed: {
          moduleId: 'av_embed',
          phase: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          estimatedTotalBytes: 1_625_513_024,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.0',
          latestRuntimeVersion: 'v1.1.0',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        },
        av_video: {
          moduleId: 'av_video',
          phase: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          estimatedTotalBytes: 5_322_645_088,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.0',
          latestRuntimeVersion: 'v1.1.0',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        }
      }
    })
    const installModule = vi.fn().mockResolvedValue({
      ok: false,
      moduleId: 'av_embed',
      errorCode: 'ERR_CANCELLED'
    })
    ;(mockAvEnhanceBridge as any).installModule = installModule

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await screen.findByTestId('av-enhance-runtime-update-banner')
    fireEvent.click(screen.getByTestId('av-enhance-runtime-update-btn'))

    await waitFor(() => {
      expect(installModule).toHaveBeenCalledTimes(1)
    })
    expect(installModule).toHaveBeenCalledWith('av_embed')
    expect(installModule).not.toHaveBeenCalledWith('av_video')
  })

  it('T-11: 双队列（音画联合检索 / 长视频深度理解与分段摘要）按真实分析顺序排序并支持未完成/已完成/全部过滤', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_done_both',
          fileName: 'done-both.mp4',
          priority: 0,
          updatedAt: 100,
          stage2Status: 'done',
          stage3Status: 'done',
          stage2ChunkCount: 4,
          stage2CommittedChunkCount: 4
        }),
        makeItem({
          fileFingerprint: 'fp_s2_pending_low',
          fileName: 'pending-low.mp4',
          priority: 0,
          updatedAt: 200,
          stage2Status: 'pending',
          stage3Status: 'pending'
        }),
        makeItem({
          fileFingerprint: 'fp_s2_pending_high',
          fileName: 'pending-high.mp4',
          priority: 10,
          updatedAt: 500,
          stage2Status: 'pending',
          stage3Status: 'pending'
        }),
        makeItem({
          fileFingerprint: 'fp_s2_processing',
          fileName: 'processing-now.mp4',
          priority: 0,
          updatedAt: 900,
          stage2Status: 'processing',
          stage3Status: 'pending',
          stage2ChunkCount: 4,
          stage2CommittedChunkCount: 2
        }),
        makeItem({
          fileFingerprint: 'fp_s3_ready',
          fileName: 's3-ready.mp4',
          priority: 0,
          updatedAt: 300,
          stage2Status: 'done',
          stage3Status: 'pending',
          stage2ChunkCount: 4,
          stage2CommittedChunkCount: 4
        })
      ]
    })

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    await screen.findByTestId('av-enhance-queue-toolbar')

    // 1. 默认：音画联合检索 + 未完成 -> 仅展示 3 条未完成，且严格按 processing -> priority DESC -> updatedAt ASC 排序
    const getRowIds = () =>
      Array.from(container.querySelectorAll('[data-testid^="av-enhance-row-"]')).map(el =>
        el.getAttribute('data-testid')
      )

    expect(getRowIds()).toEqual([
      'av-enhance-row-fp_s2_processing-0',
      'av-enhance-row-fp_s2_pending_high-0',
      'av-enhance-row-fp_s2_pending_low-0'
    ])

    // 2. 切换「已完成」过滤 -> 展示 2 条 Stage 2 已完成项，按最近完成倒序
    fireEvent.click(screen.getByTestId('av-enhance-filter-completed'))
    expect(getRowIds()).toEqual(['av-enhance-row-fp_s3_ready-0', 'av-enhance-row-fp_done_both-0'])

    // 3. 切换到「长视频深度理解与分段摘要」队列 + 「未完成」过滤
    fireEvent.click(screen.getByTestId('av-enhance-queue-stage3'))
    fireEvent.click(screen.getByTestId('av-enhance-filter-incomplete'))
    // 顺序：已就绪待理解(fp_s3_ready) -> 正在做音画索引(fp_s2_processing) -> 优先待音画索引(fp_s2_pending_high) -> 普通待音画索引(fp_s2_pending_low)
    expect(getRowIds()).toEqual([
      'av-enhance-row-fp_s3_ready-0',
      'av-enhance-row-fp_s2_processing-0',
      'av-enhance-row-fp_s2_pending_high-0',
      'av-enhance-row-fp_s2_pending_low-0'
    ])

    // 4. Stage 3 切换「已完成」过滤 -> 仅 fp_done_both
    fireEvent.click(screen.getByTestId('av-enhance-filter-completed'))
    expect(getRowIds()).toEqual(['av-enhance-row-fp_done_both-0'])

    // 5. Stage 3 切换「全部」过滤 -> 全部 5 条
    fireEvent.click(screen.getByTestId('av-enhance-filter-all'))
    expect(getRowIds()).toHaveLength(5)
    assertZeroForbiddenJargon(container.textContent || '', 'DUAL_QUEUE_STAGE3')
  })

  it('T-12: 支持按当前队列软清理已完成项（不删库、不影响另一队列）并同步主进程活跃运行态', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.getActiveProgress.mockResolvedValue({
      ok: true,
      running: true,
      workspaceId: '7',
      pendingCount: 1,
      current: {
        workspaceId: '7',
        fileFingerprint: 'fp_pending',
        fileName: 'running.mp4',
        stage: 'stage2',
        completedChunks: 1,
        totalChunks: 4,
        progressPct: 25
      }
    })
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_done_1',
          fileName: 'done-1.mp4',
          updatedAt: 1000,
          stage2Status: 'done',
          stage3Status: 'done',
          stage2ChunkCount: 4,
          stage2CommittedChunkCount: 4
        }),
        makeItem({
          fileFingerprint: 'fp_pending',
          fileName: 'running.mp4',
          updatedAt: 2000,
          stage2Status: 'pending',
          stage3Status: 'pending'
        })
      ]
    })

    const { container } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    // 主进程活跃态驱动显示「暂停增强」按钮（即使列表行尚未变为 processing）
    await screen.findByTestId('av-enhance-pause-btn')

    // 切到 Stage 2「已完成」，应可见 fp_done_1 和「清理已完成」按钮
    fireEvent.click(screen.getByTestId('av-enhance-filter-completed'))
    expect(screen.getByTestId('av-enhance-row-fp_done_1-0')).toBeTruthy()
    fireEvent.click(screen.getByTestId('av-enhance-clear-completed-btn'))

    // 清理后 Stage 2「已完成」归零，按钮隐藏，未完成项不受影响
    expect(screen.queryByTestId('av-enhance-row-fp_done_1-0')).toBeNull()
    expect(screen.queryByTestId('av-enhance-clear-completed-btn')).toBeNull()
    expect(screen.getByTestId('av-enhance-filter-completed').textContent).toContain('(0)')
    expect(screen.getByTestId('av-enhance-filter-incomplete').textContent).toContain('(1)')

    // 切到 Stage 3「已完成」，其独立水位未清理，仍可看到 fp_done_1
    fireEvent.click(screen.getByTestId('av-enhance-queue-stage3'))
    expect(screen.getByTestId('av-enhance-row-fp_done_1-0')).toBeTruthy()
    assertZeroForbiddenJargon(container.textContent || '', 'CLEAR_COMPLETED')
  })

  it('T-13: 增强任务运行中时「立即更新」按钮仍可直接点击（以用户意图优先，先下载后停服切换）', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.getActiveProgress.mockResolvedValue({
      ok: true,
      running: true,
      pendingCount: 3,
      current: {
        workspaceId: '1',
        fileFingerprint: 'fp_running',
        fileName: 'running.mp4',
        stage: 'stage2',
        percent: 25
      }
    })
    ;(mockAvEnhanceBridge as any).getSetupState = vi.fn().mockResolvedValue({
      ok: true,
      states: {
        av_embed: {
          moduleId: 'av_embed',
          phase: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          estimatedTotalBytes: 1_625_513_024,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.1',
          latestRuntimeVersion: 'v1.0.2',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        }
      }
    })
    const installModule = vi.fn().mockResolvedValue({ ok: true, moduleId: 'av_embed' })
    ;(mockAvEnhanceBridge as any).installModule = installModule

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    // 确认面板处于运行中（显示暂停增强按钮），且立即更新按钮仍可点击
    await screen.findByTestId('av-enhance-pause-btn')
    const updateBtn = (await screen.findByTestId(
      'av-enhance-runtime-update-btn'
    )) as HTMLButtonElement
    expect(updateBtn.disabled).toBe(false)

    fireEvent.click(updateBtn)
    await waitFor(() => {
      expect(installModule).toHaveBeenCalledWith('av_embed')
    })
  })

  it('T-14: 两个队列各自提供独立「开始」按钮，点击指定队列优先启动并传入 preferredQueue + preemptRunning', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_s2_running',
          fileName: 'running-s2.mp4',
          stage2Status: 'processing',
          stage3Status: 'pending'
        }),
        makeItem({
          fileFingerprint: 'fp_s3_waiting',
          fileName: 'waiting-s3.mp4',
          stage2Status: 'done',
          stage3Status: 'pending'
        })
      ]
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const startStage2Btn = (await screen.findByTestId(
      'av-enhance-start-stage2-btn'
    )) as HTMLButtonElement
    const startStage3Btn = (await screen.findByTestId(
      'av-enhance-start-stage3-btn'
    )) as HTMLButtonElement

    // Stage 2 正在运行中 -> Stage 2 开始按钮禁用，Stage 3 开始按钮可用以便切换优先队列
    expect(startStage2Btn.disabled).toBe(true)
    expect(startStage3Btn.disabled).toBe(false)

    fireEvent.click(startStage3Btn)
    await waitFor(() => {
      expect(mockAvEnhanceBridge.start).toHaveBeenCalledWith('7', {
        maxDurationSec: 86400,
        preferredQueue: 'stage3',
        preemptRunning: true
      })
    })
  })

  it('T-15: 分析中即使自占显存导致 canStart=false/stage3.enabled=false 两个队列开始按钮也保持互斥；双队列停止时两个按钮均可点击', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.getResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeConfig({
        hardwareTier: 'BLOCKED',
        executionMode: 'paused_vram_busy',
        stage3: {
          enabled: false,
          slot: 'av_video',
          moduleId: 'keep_main_queue_summary',
          qualityPreset: 'disabled',
          device: 'disabled',
          thinking: false,
          ctxSize: 4096,
          fps: 1,
          maxFrames: 16,
          totalPixels: 262144
        },
        pluginRequirements: {
          requiredModuleIds: ['wemm-stage2-omni-0.9b'],
          canInstall: true,
          canStart: false,
          estimatedDownloadMb: 1976
        }
      })
    })
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_s2_busy',
          fileName: 'running-s2.mp4',
          stage2Status: 'processing',
          stage3Status: 'pending'
        })
      ]
    })

    const { unmount } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const runningStage2Btn = (await screen.findByTestId(
      'av-enhance-start-stage2-btn'
    )) as HTMLButtonElement
    const runningStage3Btn = (await screen.findByTestId(
      'av-enhance-start-stage3-btn'
    )) as HTMLButtonElement

    // Stage 2 运行中且自占显存触发 paused_vram_busy -> 仍严格互斥：Stage 2 禁用、Stage 3 可点
    expect(runningStage2Btn.disabled).toBe(true)
    expect(runningStage3Btn.disabled).toBe(false)

    unmount()

    // 双队列均停止 -> 两个队列的开始按钮都可点击
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_idle_1',
          fileName: 'idle.mp4',
          stage2Status: 'pending',
          stage3Status: 'pending'
        })
      ]
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const idleStage2Btn = (await screen.findByTestId(
      'av-enhance-start-stage2-btn'
    )) as HTMLButtonElement
    const idleStage3Btn = (await screen.findByTestId(
      'av-enhance-start-stage3-btn'
    )) as HTMLButtonElement
    expect(idleStage2Btn.disabled).toBe(false)
    expect(idleStage3Btn.disabled).toBe(false)
  })

  it('T-16: 后台下载校验横幅与运行组件新版本立即更新横幅互斥显示', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      {
        id: 'wemm-stage3-video-2b',
        install_state: 'downloading',
        total_bytes: 5_322_645_088,
        download_progress: {
          percentage: 42,
          speed_bytes_per_sec: 5_000_000,
          is_resumed: false
        }
      }
    ]
    ;(mockAvEnhanceBridge as any).getSetupState = vi.fn().mockResolvedValue({
      ok: true,
      states: {
        av_embed: {
          moduleId: 'av_embed',
          phase: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          estimatedTotalBytes: 1_625_513_024,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.1',
          latestRuntimeVersion: 'v1.0.2',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        }
      }
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    // 下载态展示后台下载横幅，同时互斥隐藏运行组件更新横幅
    expect(await screen.findByTestId('av-enhance-downloading')).toBeTruthy()
    expect(screen.queryByTestId('av-enhance-runtime-update-banner')).toBeNull()
  })

  it('T-17: 队列中没有待处理文件时，对应队列「开始」与顶部「开始深度增强」按钮自动禁用', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 2_072_321_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_347_233_792 }
    ]
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: []
    })

    const { unmount } = render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const emptyStartAllBtn = (await screen.findByTestId(
      'av-enhance-start-btn'
    )) as HTMLButtonElement
    const emptyStage2Btn = screen.getByTestId('av-enhance-start-stage2-btn') as HTMLButtonElement
    const emptyStage3Btn = screen.getByTestId('av-enhance-start-stage3-btn') as HTMLButtonElement

    expect(emptyStartAllBtn.disabled).toBe(true)
    expect(emptyStage2Btn.disabled).toBe(true)
    expect(emptyStage3Btn.disabled).toBe(true)

    unmount()

    // 仅 Stage 3 有未完成项（Stage 2 均已完成）：Stage 2 开始禁用，Stage 3 开始与顶部开始深度增强可用
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_s2_done_only',
          fileName: 'done-s2.mp4',
          stage2Status: 'done',
          stage3Status: 'pending'
        })
      ]
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const partialStartAllBtn = (await screen.findByTestId(
      'av-enhance-start-btn'
    )) as HTMLButtonElement
    const partialStage2Btn = screen.getByTestId('av-enhance-start-stage2-btn') as HTMLButtonElement
    const partialStage3Btn = screen.getByTestId('av-enhance-start-stage3-btn') as HTMLButtonElement

    expect(partialStartAllBtn.disabled).toBe(false)
    expect(partialStage2Btn.disabled).toBe(true)
    expect(partialStage3Btn.disabled).toBe(false)
  })

  it('T-18: 已安装组件后台热更新下载期间保持 active，显示实时下载进度横幅、互斥隐藏更新条且可直接点击启动增强', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_322_645_088 }
    ]
    ;(mockAvEnhanceBridge as any).getSetupState = vi.fn().mockResolvedValue({
      ok: true,
      states: {
        av_embed: {
          moduleId: 'av_embed',
          phase: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          estimatedTotalBytes: 1_625_513_024,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.1',
          latestRuntimeVersion: 'v1.0.2',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        },
        av_video: {
          moduleId: 'av_video',
          phase: 'downloading_runtime',
          progress: 54,
          downloadedBytes: 540_000,
          totalBytes: 1_000_000,
          estimatedTotalBytes: 1_000_000,
          speedBytesPerSec: 1_048_576,
          installState: 'active',
          installedRuntimeVersion: 'v1.0.1',
          latestRuntimeVersion: 'v1.0.2',
          runtimeUpdateAvailable: true,
          updatedAtMs: Date.now()
        }
      }
    })
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_hot_update_s3',
          fileName: 'hot-update.mp4',
          stage2Status: 'done',
          stage3Status: 'pending'
        })
      ]
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    // 热更新下载期间显示顶部进度横幅并展示 54%，同时互斥隐藏更新提示条
    const downloadingBanner = await screen.findByTestId('av-enhance-downloading')
    expect(downloadingBanner.textContent).toContain('54%')
    expect(screen.queryByTestId('av-enhance-runtime-update-banner')).toBeNull()

    // 因为本地已有 active 版本，用户仍可直接点击长视频队列「开始」启动增强
    const startStage3Btn = screen.getByTestId('av-enhance-start-stage3-btn') as HTMLButtonElement
    expect(startStage3Btn.disabled).toBe(false)
    fireEvent.click(startStage3Btn)
    await waitFor(() => {
      expect(mockAvEnhanceBridge.start).toHaveBeenCalledWith('7', {
        maxDurationSec: 86400,
        preferredQueue: 'stage3',
        preemptRunning: true
      })
    })
  })

  it('T-19: 音画联合检索已完成但长视频深度理解仍排队待理解时，顶部汇总仍正确计入待增强部数与时长', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_322_645_088 }
    ]
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_s3_only_1',
          fileName: 'video-1.mp4',
          startSec: 0,
          endSec: 212,
          stage2Status: 'done',
          stage3Status: 'pending',
          stage2ChunkCount: 4,
          stage2CommittedChunkCount: 4
        }),
        makeItem({
          fileFingerprint: 'fp_s3_only_2',
          fileName: 'video-2.mp4',
          startSec: 0,
          endSec: 93,
          stage2Status: 'done',
          stage3Status: 'pending',
          stage2ChunkCount: 2,
          stage2CommittedChunkCount: 2
        }),
        makeItem({
          fileFingerprint: 'fp_s3_only_3',
          fileName: 'video-3.mp4',
          startSec: 0,
          endSec: 93,
          stage2Status: 'done',
          stage3Status: 'pending',
          stage2ChunkCount: 2,
          stage2CommittedChunkCount: 2
        }),
        makeItem({
          fileFingerprint: 'fp_all_done',
          fileName: 'video-done.mp4',
          startSec: 0,
          endSec: 120,
          stage2Status: 'done',
          stage3Status: 'done',
          stage2ChunkCount: 2,
          stage2CommittedChunkCount: 2
        })
      ]
    })

    const onSummaryChange = vi.fn()
    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
        onSummaryChange={onSummaryChange}
      />
    )

    await waitFor(() => {
      expect(onSummaryChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          pendingVideoCount: 3,
          remainingSec: 398
        })
      )
    })
  })

  it('T-20: 降级模式下不暴露「重新检测完整模式」按钮；启动长视频深度理解因显存不足被拒时明确弹出错误提示而非假成功', async () => {
    mockPluginState.modules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'active', total_bytes: 1_625_513_024 },
      { id: 'wemm-stage3-video-2b', install_state: 'active', total_bytes: 5_322_645_088 }
    ]
    mockAvEnhanceBridge.getResolvedConfig.mockResolvedValue({
      ok: true,
      config: makeConfig({
        executionMode: 'stage2_only_gpu',
        degradationReason: 'vram_stage3_disabled',
        stage3: {
          enabled: false,
          moduleId: null,
          device: 'disabled',
          qualityPreset: 'disabled',
          ctxSize: 0,
          maxFrames: 0,
          totalPixels: 0
        }
      })
    })
    mockAvEnhanceBridge.listPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        makeItem({
          fileFingerprint: 'fp_vram_s3',
          fileName: 'need-vram.mp4',
          stage2Status: 'done',
          stage3Status: 'pending'
        })
      ]
    })
    mockAvEnhanceBridge.start.mockResolvedValue({
      ok: false,
      code: 'ERR_VRAM_BUSY',
      reason: 'vram_stage3_disabled',
      message: 'av_enhance.error.stage3_vram_insufficient'
    })

    render(
      <AvEnhancePanel
        workspace={workspace}
        isPro={true}
        tierReady={true}
        onOpenUpgradeDialog={mockOpenUpgradeDialog}
      />
    )

    const startStage3Btn = await screen.findByTestId('av-enhance-start-stage3-btn')
    expect(screen.queryByText('重新检测完整模式')).toBeNull()

    fireEvent.click(startStage3Btn)
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        '当前可用显存不足，暂无法启动长视频深度理解，请关闭占用显存的应用后重试。'
      )
    })
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })
})
