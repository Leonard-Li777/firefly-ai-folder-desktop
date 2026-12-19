// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { AIErrorType, AIServiceStatus } from '@firefly/types'
import {
  _resetAppRegionStoreForTesting,
  type AppRegionStateSnapshot
} from '../../../lib/app-region'
;(globalThis as any).__APP_VERSION__ = '1.0.0'
;(globalThis as any).__BUILD_LABEL__ = ''

vi.mock('@app/languages', () => ({
  default: {},
  t: (str: string) => str
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return Object.entries(params).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
        str
      )
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('@/renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@/renderer/components/common/PersistentTooltip', () => ({
  PersistentTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('@/renderer/components/common/EnergyTransparencyBadge', () => ({
  EnergyTransparencyBadge: () => null
}))

vi.mock('@/renderer/components/common/FooterConfigTicker', () => ({
  FooterConfigTicker: () => <span data-testid="mock-footer-config-ticker" />
}))

vi.mock('@/renderer/components/common/FooterPendingBackfillTicker', () => ({
  FooterPendingBackfillTicker: () => <span data-testid="mock-footer-pending-backfill-ticker" />
}))

vi.mock('../EnvRecoveryBanner', () => ({
  EnvRecoveryBanner: () => null
}))

vi.mock('@/renderer/components/settings/about-dialog', () => ({
  AboutDialog: ({
    open,
    onOpenChange
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div role="dialog" data-testid="mock-about-dialog">
        <span>关于萤核智能文件夹</span>
        <button type="button" onClick={() => onOpenChange(false)}>
          关闭关于
        </button>
      </div>
    ) : null
}))

let mockLlmGatewaySnapshot: any = null

vi.mock('@/renderer/hooks/useLlmGatewaySnapshot', () => ({
  useLlmGatewaySnapshot: () => ({ snapshot: mockLlmGatewaySnapshot })
}))

vi.mock('@/renderer/lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

const mockGetOfficialSiteOrigin = vi.fn((region?: string) =>
  region === 'intl' ? 'https://www.aifolder.net' : 'https://aifolder.iocn.cn'
)

vi.mock('@/renderer/lib/marketing-link', () => ({
  getOfficialSiteOrigin: (region?: string) => mockGetOfficialSiteOrigin(region),
  buildOfficialUpdatesUrl: (version?: string | null, opts?: { region?: string }) =>
    `${mockGetOfficialSiteOrigin(opts?.region)}/zh-CN/updates${version ? `#v${version}` : ''}`
}))

import { Footer } from '@/renderer/components/common/Footer'
import { openExternalLink } from '@/renderer/lib/external-link'
import { useAIServiceStore } from '@/renderer/stores/ai-service-store'
import { useAnalysisQueueStore } from '@/renderer/stores/analysis-queue-store'
import { useModelStore } from '@/renderer/stores/model-store'
import { useEngineStore } from '@/renderer/stores/engine-store'
import { useHibernationStore } from '@/renderer/stores/hibernation-store'
import { useConfigStore } from '@/renderer/stores/config-store'
import { useVirtualDirectoryStore } from '@/renderer/stores/virtual-directory-store'
import { useWemmRuntimeStore } from '@/renderer/stores/wemm-runtime-store'
import { useSettingsStore } from '@/renderer/stores/settings-store'

describe('Footer 首次使用生成式引擎引导与单槽位互斥渲染', () => {
  const originalUpdateConfigValue = useConfigStore.getState().updateConfigValue
  const originalElectronAPI = (window as any).electronAPI

  beforeEach(() => {
    window.localStorage.clear()
    mockLlmGatewaySnapshot = null
    ;(window as any).electronAPI = originalElectronAPI
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'local', analysisMode: 'quick_name' } as any,
      error: null,
      updateConfigValue: originalUpdateConfigValue
    } as any)
    useAIServiceStore.setState({
      error: null,
      status: AIServiceStatus.STOPPED,
      isErrorDialogOpen: false
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'local',
      lastError: null,
      modelName: null
    })
    useEngineStore.setState({
      snapshot: null,
      loading: false,
      subscribe: () => () => {}
    } as any)
    useHibernationStore.setState({
      snapshot: null
    } as any)
    useAnalysisQueueStore.setState({
      snapshot: null
    } as any)
  })

  it('本地引擎未安装模型（needs_model + backend=cuda）且队列分析中时，Footer 显示检索式引擎分析中而非 [本地] cuda', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelName: null,
        modelCount: 0,
        hasInstalledEngines: true,
        setupState: 'needs_model',
        raw: { status: 'stopped' }
      }
    })
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        currentAnalyzingItem: {
          id: 1,
          name: 'demo.pdf',
          status: 'analyzing',
          progress: 50,
          workspaceId: 1
        },
        items: []
      }
    } as any)

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('AI 分析进行中...')
    expect(container.textContent).toContain('检索式引擎')
    expect(container.textContent).not.toContain('cuda')
  })

  it('生产首次态（offline + 含 GGUF 报错的 SERVER_START_FAILED）在 Footer 上方共用通栏展示引导，不暴露 GGUF 与红字报错', () => {
    const rawGgufError = '当前模型存储目录下未检测到任何 GGUF 模型文件，请先在模型管理中下载模型'

    useAIServiceStore.setState({
      status: AIServiceStatus.ERROR,
      error: {
        type: 'runtime',
        code: AIErrorType.SERVER_START_FAILED,
        message: rawGgufError,
        details: rawGgufError,
        suggestions: [],
        canRetry: true,
        canSwitchModel: true,
        autoRecovery: false
      }
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.ERROR,
      modelMode: 'local',
      lastError: rawGgufError
    })
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: true,
        modelCount: null,
        hasInstalledEngines: null,
        setupState: 'offline',
        lastError: rawGgufError,
        lastErrorCode: AIErrorType.MODEL_NOT_FOUND
      }
    })

    const { container } = render(<Footer />)

    const footerEl = container.querySelector('footer')
    const guideBanner = screen.getByTestId('engine-guide-bar')
    // 引导条以独立通栏渲染在 footer 外部上方，footer 内部不再保留任何次级行槽位
    expect(screen.queryByTestId('footer-secondary-banner-slot')).toBeNull()
    expect(footerEl?.contains(guideBanner)).toBe(false)
    expect(guideBanner.getAttribute('role')).toBe('status')
    expect(screen.getByTestId('footer-enable-engine-cta')).toBeTruthy()
    expect(screen.getByTestId('footer-dismiss-engine-guide')).toBeTruthy()
    expect(screen.getByTestId('footer-close-engine-guide')).toBeTruthy()
    expect(container.textContent).not.toMatch(/GGUF/i)
    expect(container.textContent).not.toContain('查看原因')

    // 点击「知道了」后立即收起当前子态通栏
    fireEvent.click(screen.getByTestId('footer-dismiss-engine-guide'))
    expect(screen.queryByTestId('footer-enable-engine-cta')).toBeNull()
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()

    // 切换到另一子态（needs_model）时仍正常弹出通栏，互不误伤
    act(() => {
      useEngineStore.setState({
        snapshot: {
          connected: true,
          available: true,
          modelCount: 0,
          hasInstalledEngines: true,
          setupState: 'needs_model',
          raw: { status: 'stopped' }
        }
      })
    })
    expect(screen.getByTestId('engine-initial-setup-bar')).toBeTruthy()
    expect(screen.getByTestId('engine-initial-setup-bar').textContent).toContain('生成式引擎待配置')

    // 引擎就绪后自动清零静默记录；随后若再次退回 offline，通栏可重新弹出
    act(() => {
      useEngineStore.setState({
        snapshot: {
          connected: true,
          available: true,
          modelCount: 1,
          hasInstalledEngines: true,
          setupState: 'ready',
          raw: { status: 'ready' }
        }
      })
    })
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toBeNull()

    act(() => {
      useEngineStore.setState({
        snapshot: {
          connected: false,
          available: true,
          modelCount: null,
          hasInstalledEngines: null,
          setupState: 'offline'
        }
      })
    })
    expect(screen.getByTestId('engine-guide-bar')).toBeTruthy()
  })

  it('未安装引擎二进制（needs_binary）在 Footer 上方展示「立即安装」共用通栏，且支持右侧 X 关闭', () => {
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: false,
        modelCount: null,
        hasInstalledEngines: null,
        setupState: 'needs_binary',
        lastError: null,
        lastErrorCode: null
      }
    })

    const { container } = render(<Footer />)

    const footerEl = container.querySelector('footer')
    const setupBanner = screen.getByTestId('engine-initial-setup-bar')
    expect(screen.queryByTestId('footer-secondary-banner-slot')).toBeNull()
    expect(footerEl?.contains(setupBanner)).toBe(false)
    expect(screen.getByTestId('footer-enable-engine-cta').textContent).toContain('立即安装')
    expect(container.textContent).not.toMatch(/GGUF/i)

    // 右侧 X 关闭按钮同样触发收起
    fireEvent.click(screen.getByTestId('footer-close-engine-guide'))
    expect(screen.queryByTestId('engine-initial-setup-bar')).toBeNull()
  })

  it('已配置态（ready）发生真实显存错误时在 Footer 上方展示红色错误通栏且支持关闭与新错误重现', () => {
    useAIServiceStore.setState({
      status: AIServiceStatus.ERROR,
      error: {
        type: 'memory',
        code: AIErrorType.INSUFFICIENT_VRAM,
        message: '显存不足，无法加载模型',
        suggestions: [],
        canRetry: true,
        canSwitchModel: true,
        autoRecovery: false
      }
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.ERROR,
      modelMode: 'local',
      lastError: '显存不足，无法加载模型'
    })
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'error' },
        lastErrorCode: AIErrorType.INSUFFICIENT_VRAM
      }
    })

    const { container } = render(<Footer />)

    const footerEl = container.querySelector('footer')
    const errorBanner = screen.getByTestId('footer-error-banner')
    expect(screen.queryByTestId('footer-secondary-banner-slot')).toBeNull()
    expect(footerEl?.contains(errorBanner)).toBe(false)
    expect(errorBanner.getAttribute('role')).toBe('alert')
    expect(screen.getByTestId('footer-error-detail-cta').textContent).toContain('查看原因')
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(screen.queryByTestId('engine-initial-setup-bar')).toBeNull()
    expect(screen.queryByTestId('footer-enable-engine-cta')).toBeNull()

    // 关闭当前错误通栏
    fireEvent.click(screen.getByTestId('footer-dismiss-error-banner'))
    expect(screen.queryByTestId('footer-error-banner')).toBeNull()

    // 发生不同错误 B 时通栏自动重新弹出，随后无间隔切回原错误 A 时同样重新弹出（防 A->B->A 静默吞错）
    act(() => {
      useAIServiceStore.setState({
        status: AIServiceStatus.ERROR,
        error: {
          type: 'runtime',
          code: AIErrorType.SERVER_CRASHED,
          message: '推理进程意外退出',
          suggestions: [],
          canRetry: true,
          canSwitchModel: false,
          autoRecovery: false
        }
      })
    })
    expect(screen.getByTestId('footer-error-banner')).toBeTruthy()

    act(() => {
      useAIServiceStore.setState({
        status: AIServiceStatus.ERROR,
        error: {
          type: 'memory',
          code: AIErrorType.INSUFFICIENT_VRAM,
          message: '显存不足，无法加载模型',
          suggestions: [],
          canRetry: true,
          canSwitchModel: true,
          autoRecovery: false
        }
      })
    })
    expect(screen.getByTestId('footer-error-banner')).toBeTruthy()
  })

  it('高性能显卡模型推荐在 Footer 上方共用通栏展示，按 24h 子态静默并在切换大模型后自动清零', async () => {
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      getHardwareInfo: vi.fn().mockResolvedValue({ vramGB: 8 })
    }
    useModelStore.setState({
      serviceStatus: AIServiceStatus.IDLE,
      modelMode: 'local',
      vramRequiredGB: 1.5,
      totalSizeBytes: 500 * 1024 * 1024,
      lastError: null
    })
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'ready' }
      }
    })

    const { container } = render(<Footer />)

    const recBanner = await screen.findByTestId('footer-recommendation-banner')
    const footerEl = container.querySelector('footer')
    expect(footerEl?.contains(recBanner)).toBe(false)
    expect(recBanner.textContent).toContain('检测到您有高性能显卡')
    expect(screen.getByTestId('footer-recommendation-cta').textContent).toContain('立即设置')

    // 点击「知道了」收起推荐并记录 gpu_recommendation 24h 静默
    fireEvent.click(screen.getByTestId('footer-dismiss-recommendation'))
    expect(screen.queryByTestId('footer-recommendation-banner')).toBeNull()
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toContain(
      'gpu_recommendation'
    )

    // 切换至 >= 1GB 大模型后，自动清零 gpu_recommendation 静默记录
    act(() => {
      useModelStore.setState({
        totalSizeBytes: 2 * 1024 * 1024 * 1024,
        vramRequiredGB: 4
      })
    })
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toBeNull()
  })

  it('官网下载链接随 useAppRegion() 实时刷新域名（CN -> INTL）', async () => {
    _resetAppRegionStoreForTesting()
    mockGetOfficialSiteOrigin.mockClear()
    ;(openExternalLink as any).mockClear()
    useConfigStore.setState({
      config: {
        AI_SERVICE_MODE: 'local',
        analysisMode: 'quick_name',
        NEXT_VERSION: { version: '9.9.9', changelog: ['新版本优化'] }
      } as any
    })
    let listener: ((state: AppRegionStateSnapshot) => void) | null = null
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      update: {
        getState: vi.fn().mockResolvedValue({
          status: 'idle',
          currentVersion: '1.0.0',
          latestVersion: null,
          minVersion: null,
          isMandatory: false,
          progress: null,
          error: null,
          currentTrack: 'r2',
          downloadedFilePath: null,
          releaseNotes: null,
          releaseDate: null,
          managedByStore: false,
          distributionChannel: 'standalone',
          autoUpdateEnabled: false
        }),
        onStatusChanged: vi.fn(() => () => {})
      },
      region: {
        getState: vi.fn().mockResolvedValue({
          ok: true,
          state: {
            activeRegion: 'cn',
            pendingAuthRegion: null,
            confirmed: true,
            source: 'user_preference',
            confirmedBy: 'login',
            accountLinked: true,
            canSwitchInAuth: false,
            mountedDbRegion: 'cn',
            startupPhase: 'ready',
            peerDataStatus: 'absent'
          }
        }),
        onStateChanged: vi.fn((cb: (state: AppRegionStateSnapshot) => void) => {
          listener = cb
          return () => {
            listener = null
          }
        })
      }
    }

    render(<Footer />)

    // 先等待初始 region.getState() 拉取完成，再模拟主进程推送切换至 INTL
    await act(async () => {
      await Promise.resolve()
    })

    // 切换为 INTL 后打开更新弹窗并点击「去官网下载新版」，校验实时刷新为国际版官网域名
    act(() => {
      listener?.({
        activeRegion: 'intl',
        pendingAuthRegion: null,
        confirmed: true,
        source: 'user_preference',
        confirmedBy: 'login',
        accountLinked: true,
        canSwitchInAuth: false,
        mountedDbRegion: 'intl',
        startupPhase: 'ready',
        peerDataStatus: 'absent'
      })
    })

    const updateBtn = screen.getByText(/发现新版本/)
    fireEvent.click(updateBtn)
    const downloadBtn = await screen.findByText('去官网下载新版')
    fireEvent.click(downloadBtn)

    expect(mockGetOfficialSiteOrigin).toHaveBeenCalledWith('intl')
    expect(openExternalLink).toHaveBeenCalledWith(
      'https://www.aifolder.net/download',
      expect.any(Object)
    )
    _resetAppRegionStoreForTesting()
  })

  it('非当前工作区后台分析时（items 已被过滤为空），Footer 仍正确展示后台正在分析的文件与全局等待数而非「空闲 · 等待」', () => {
    useVirtualDirectoryStore.setState({
      workspaceDirectories: [
        { id: 1, name: '当前工作区', path: 'D:/ws1' },
        { id: 2, name: '后台工作区', path: 'D:/ws2' }
      ],
      currentWorkspaceDirectory: { id: 1, name: '当前工作区', path: 'D:/ws1' }
    } as any)
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        running: false,
        activeRunningWorkspaceId: 2,
        runningWorkspaceStack: [2],
        globalPendingCount: 5,
        currentAnalyzingItem: {
          id: 9,
          name: 'bg-doc.pdf',
          status: 'analyzing',
          analysisStage: 3,
          progress: 60,
          workspaceId: 2
        },
        items: []
      }
    } as any)

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('【后台工作区】bg-doc.pdf')
    expect(container.textContent).toContain('等待: 5')
    expect(container.textContent).not.toContain('空闲')
  })

  it('主队列已暂停但待补分析长视频后台补全运行中时，Footer 正确显示当前正在待补分析的文件而非「队列暂停」或「空闲」', () => {
    useVirtualDirectoryStore.setState({
      workspaceDirectories: [
        { id: 1, name: '当前工作区', path: 'D:/ws1' },
        { id: 2, name: '视频素材库', path: 'D:/ws2' }
      ],
      currentWorkspaceDirectory: { id: 1, name: '当前工作区', path: 'D:/ws1' }
    } as any)
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'paused',
        running: false,
        globalPendingCount: 1,
        items: [],
        videoBackfill: {
          running: true,
          userPaused: false,
          pendingVideoCount: 3,
          pendingSliceCount: 8,
          current: {
            fileFingerprint: 'fp-video-1',
            workspaceId: 2,
            fileName: 'long-movie.mp4',
            filePath: 'D:/ws2/long-movie.mp4',
            completedSlices: 2,
            targetSlices: 6,
            totalSlices: 6,
            currentSliceIndex: 2,
            progressPct: 40
          }
        }
      }
    } as any)

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('视频补全 (2/6):')
    expect(container.textContent).toContain('【视频素材库】long-movie.mp4')
    expect(container.textContent).toContain('待补: 3')
    expect(container.textContent).not.toContain('队列暂停')
    expect(container.textContent).not.toContain('空闲')
  })

  it('本地引擎后端为 cuda134 时，Footer 展示层应格式化为 cuda13.4 而非原始 cuda134', () => {
    useAIServiceStore.setState({
      error: null,
      status: AIServiceStatus.PROCESSING,
      isErrorDialogOpen: false,
      capabilities: {
        supportsImage: true,
        supportsAudio: false,
        supportsVideo: false
      } as any
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.PROCESSING,
      modelMode: 'local',
      lastError: null,
      modelName: 'Ornith 1.5 9B（擅长英文）',
      backend: 'cuda134'
    })
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda134',
        modelName: 'Ornith 1.5 9B（擅长英文）',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'processing' }
      },
      loading: false,
      subscribe: () => () => {}
    } as any)

    const { container } = render(<Footer />)

    expect(container.textContent).toContain(
      '[本地] cuda13.4 Ornith 1.5 9B（擅长英文）[支持: 图片] AI 分析进行中...'
    )
    expect(container.textContent).not.toContain('cuda134')
  })

  it('生成式引擎处于节能休眠态时，不弹出「生成式引擎未启动」通栏，Footer 主行展示节能休眠态；初次未运行无释放记录时仍正常引导', () => {
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: true,
        modelCount: null,
        hasInstalledEngines: null,
        setupState: 'offline'
      }
    })
    useHibernationStore.setState({
      snapshot: {
        enabled: true,
        isEnergySaving: true,
        totalResidentRamBytes: 0,
        totalResidentVramBytes: 0,
        totalSavedRamBytes: 0,
        totalSavedVramBytes: 1800 * 1024 * 1024,
        availableMemoryBytes: 8 * 1024 * 1024 * 1024,
        hasUncertainVramModules: false,
        hasUncertainMemoryModules: false,
        uncertainKinds: [],
        modules: [
          {
            id: 'firefly-ai-engine',
            clusterId: 'analysis_suite',
            modelGeneration: 1,
            defaultMemoryKind: 'vram',
            effectiveMemoryKind: 'vram',
            i18nNameKey: '萤核AI引擎',
            state: 'hibernated',
            residentBytes: 0,
            lastReleasedBytes: 1800 * 1024 * 1024,
            lastActiveTimestamp: Date.now(),
            crashStreak: 0,
            unloadFailStreak: 0,
            blockedUnloadNoHandle: 0,
            blockedUnloadIdentity: null,
            activeTasks: 0
          }
        ]
      }
    } as any)

    const { container } = render(<Footer />)

    // 节能休眠态：严禁弹出「生成式引擎未启动」引导横幅
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(screen.queryByTestId('footer-enable-engine-cta')).toBeNull()
    expect(container.textContent).toContain('生成式引擎节能休眠中')
    expect(container.textContent).not.toContain('生成式引擎未启动')

    // 唤醒中（loading）：同样不弹出引导横幅，显示正在唤醒
    act(() => {
      useHibernationStore.setState({
        snapshot: {
          ...useHibernationStore.getState().snapshot!,
          modules: [
            {
              ...useHibernationStore.getState().snapshot!.modules[0],
              state: 'loading'
            }
          ]
        }
      } as any)
    })
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(container.textContent).toContain('正在唤醒生成式引擎...')

    // 首次安装从未启动（初始 hibernated 且无释放记录）：照常展示「生成式引擎未启动」引导
    act(() => {
      useHibernationStore.setState({
        snapshot: {
          ...useHibernationStore.getState().snapshot!,
          isEnergySaving: false,
          totalSavedVramBytes: 0,
          modules: [
            {
              ...useHibernationStore.getState().snapshot!.modules[0],
              state: 'hibernated',
              lastReleasedBytes: undefined,
              lastReleased: undefined
            }
          ]
        }
      } as any)
    })
    expect(screen.getByTestId('engine-guide-bar')).toBeTruthy()
    expect(screen.getByTestId('engine-guide-bar').textContent).toContain('生成式引擎未启动')

    // 休眠态但叠加真实驱动故障时：展示错误通栏且左下角不显示绿色休眠态
    act(() => {
      useHibernationStore.setState({
        snapshot: {
          ...useHibernationStore.getState().snapshot!,
          isEnergySaving: true,
          totalSavedVramBytes: 1800 * 1024 * 1024,
          modules: [
            {
              ...useHibernationStore.getState().snapshot!.modules[0],
              state: 'hibernated',
              lastReleasedBytes: 1800 * 1024 * 1024
            }
          ]
        }
      } as any)
      useAIServiceStore.setState({
        status: AIServiceStatus.ERROR,
        error: {
          type: 'runtime',
          code: AIErrorType.GPU_DRIVER_OUTDATED,
          message: '显卡驱动版本过低',
          details: '显卡驱动版本过低',
          suggestions: [],
          canRetry: false,
          canSwitchModel: false,
          autoRecovery: false
        }
      })
      useModelStore.setState({
        serviceStatus: AIServiceStatus.ERROR,
        modelMode: 'local',
        lastError: '显卡驱动版本过低'
      })
    })
    expect(screen.getByTestId('footer-error-banner')).toBeTruthy()
    expect(container.textContent).not.toContain('生成式引擎节能休眠中')
  })

  it('引擎宿主已连接（setupState=ready）但推理服务未启动（raw.status=stopped）时展示未启动通栏，点击知道了后不误清静默，直到真正就绪（raw.status=ready）才清零', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        setupState: 'ready',
        hasInstalledEngines: true,
        modelCount: 1,
        backend: 'cuda',
        modelName: 'Qwen3-4B',
        raw: { status: 'stopped' }
      } as any
    })

    render(<Footer />)

    const guideBar = screen.getByTestId('engine-guide-bar')
    expect(guideBar.textContent).toContain(
      '生成式引擎未启动：当前使用内置基础引擎，启用生成式引擎才能获得更自然且完整的智能文件名和文本、图片描述'
    )
    expect(screen.getByTestId('footer-enable-engine-cta').textContent).toContain('立即启用')
    expect(screen.getByTestId('footer-dismiss-engine-guide').textContent).toContain('知道了')

    // 点击「知道了」后应保持静默，不得被 connected && setupState==='ready' 误判为已就绪而立即清零
    fireEvent.click(screen.getByTestId('footer-dismiss-engine-guide'))
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toContain(
      'engine_offline'
    )

    // 引擎真正进入 ready（effectiveStatus === IDLE）后，才自动清零静默记录
    act(() => {
      useEngineStore.setState({
        snapshot: {
          ...useEngineStore.getState().snapshot!,
          raw: { status: 'ready' }
        } as any
      })
    })
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toBeNull()
  })

  it('AI_SERVICE_MODE=cpu 且轻量CPU引擎未推理时，队列分析文件应显示「[检索式引擎] AI 分析进行中...」而非「[轻量CPU引擎] 已停止」', () => {
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cpu', analysisMode: 'quick_name' } as any
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'cpu',
      lastError: null,
      modelName: null
    })
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        currentAnalyzingItem: {
          id: 1,
          name: 'report.pdf',
          status: 'analyzing',
          progress: 30,
          workspaceId: 1
        },
        items: [{ id: 1, name: 'report.pdf', status: 'analyzing', workspaceId: 1 }]
      } as any
    })

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('[检索式引擎] AI 分析进行中...')
    expect(container.textContent).not.toContain('[轻量CPU引擎] 已停止')
  })

  it('存量配置停留在 AI_SERVICE_MODE=cpu 且 llmSnapshot.installation.cpu=not_installed 时，Footer 直接按 local 展示未启动引导并串行自动纠偏配置', async () => {
    const callOrder: string[] = []
    const updateConfigValueSpy = vi.fn().mockImplementation(async () => {
      callOrder.push('updateConfigValue')
    })
    const setDesiredModeSpy = vi.fn().mockImplementation(async () => {
      callOrder.push('setDesiredMode')
      return true
    })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      llmGateway: { setDesiredMode: setDesiredModeSpy }
    }
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'not_installed', local: 'installed' },
      runtime: { cpu: 'stopped', local: 'stopped' }
    }
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cpu', analysisMode: 'quick_name' } as any,
      updateConfigValue: updateConfigValueSpy
    } as any)
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'cpu',
      lastError: null,
      modelName: null
    })
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: true,
        setupState: 'offline',
        raw: null
      } as any
    })

    const { container } = render(<Footer />)

    expect(screen.getByTestId('engine-guide-bar')).toBeTruthy()
    expect(screen.getByTestId('engine-guide-bar').textContent).toContain('生成式引擎未启动')
    expect(container.textContent).not.toContain('[轻量CPU引擎] 已停止')
    await waitFor(() => {
      expect(setDesiredModeSpy).toHaveBeenCalledWith('local')
      expect(updateConfigValueSpy).toHaveBeenCalledWith('AI_SERVICE_MODE', 'local')
    })
    expect(callOrder).toEqual(['setDesiredMode', 'updateConfigValue'])
  })

  it('P0-1: setupState=ready && raw.status=stopped 静默后，Omni 队列分析文件不得误清 engine_offline 24h 静默记录', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        setupState: 'ready',
        hasInstalledEngines: true,
        modelCount: 1,
        backend: 'cuda',
        modelName: 'Qwen3-4B',
        raw: { status: 'stopped' }
      } as any
    })

    render(<Footer />)

    // 点击「知道了」写入 engine_offline 24h 静默
    fireEvent.click(screen.getByTestId('footer-dismiss-engine-guide'))
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toContain(
      'engine_offline'
    )

    // 触发 Omni 队列分析（此时本地引擎仍为 stopped）
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          status: 'running',
          currentAnalyzingItem: {
            id: 2,
            name: 'slides.pptx',
            status: 'analyzing',
            progress: 40,
            workspaceId: 1
          },
          items: [{ id: 2, name: 'slides.pptx', status: 'analyzing', workspaceId: 1 }]
        } as any
      })
    })

    // 静默记录必须保留，分析结束后也不得重新弹出
    expect(window.localStorage.getItem('firefly.footer.engineGuideDismissedAt')).toContain(
      'engine_offline'
    )

    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          status: 'idle',
          currentAnalyzingItem: null,
          items: []
        } as any
      })
    })
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
  })

  it('P0-2: setupState=ready 且 raw.status=error 时，Footer 展示错误通栏且左下角展示归一化报错而非「生成式引擎未启动」或「未知错误」', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        setupState: 'ready',
        hasInstalledEngines: true,
        modelCount: 1,
        backend: 'cuda',
        modelName: 'Qwen3-4B',
        raw: { status: 'error', error: 'CUDA out of memory' }
      } as any
    })

    const { container } = render(<Footer />)

    const errorBanner = screen.getByTestId('footer-error-banner')
    expect(errorBanner).toBeTruthy()
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(container.textContent).not.toContain('生成式引擎未启动')
    expect(container.textContent).not.toContain('未知错误')
    expect(container.textContent).not.toContain('服务异常: AI服务异常')
    expect(container.textContent).toContain('服务异常:')
    // 左下角主行报错文案必须与顶部错误通栏归一化后的报错同源
    const normalizedBannerText = errorBanner.textContent?.replace(/×|关闭|重试|设置/g, '').trim()
    expect(normalizedBannerText).toBeTruthy()
    expect(container.textContent).toContain('显存')
  })

  it('P1-3: AI_SERVICE_MODE=cloud 但 modelMode 滞留为 cpu 且 cpu 未安装时，保持 cloud 模式，不被误判为 local', () => {
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'not_installed', local: 'not_installed' },
      runtime: { cpu: 'stopped', local: 'stopped' }
    }
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cloud', analysisMode: 'quick_name' } as any
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.IDLE,
      modelMode: 'cpu',
      lastError: null,
      modelName: 'gpt-4o-mini'
    })
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: false,
        setupState: 'needs_binary',
        raw: null
      } as any
    })

    render(<Footer />)

    // 云端模式下绝不弹出本地生成式引擎引导横幅
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
  })

  it('P1-5: 轻量CPU引擎启动中（cpuRuntime=loading）遇队列分析时，保留「[轻量CPU引擎] 启动中」而非被检索式引擎覆盖', () => {
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'installed', local: 'not_installed' },
      runtime: { cpu: 'loading', local: 'stopped' }
    }
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cpu', analysisMode: 'quick_name' } as any
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.LOADING,
      modelMode: 'cpu',
      lastError: null,
      modelName: null
    })
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        currentAnalyzingItem: {
          id: 3,
          name: 'note.md',
          status: 'analyzing',
          progress: 20,
          workspaceId: 1
        },
        items: [{ id: 3, name: 'note.md', status: 'analyzing', workspaceId: 1 }]
      } as any
    })

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('[轻量CPU引擎] 启动中')
    expect(container.textContent).not.toContain('[检索式引擎] AI 分析进行中...')
  })

  it('P1-6: setupState=ready 且 raw.status=stopped 即使带有 modelName，队列分析时也应显示「[检索式引擎] AI 分析进行中...」而非「[本地] ... AI 分析进行中...」', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        setupState: 'ready',
        hasInstalledEngines: true,
        modelCount: 1,
        backend: 'cuda',
        modelName: 'Qwen3-4B',
        raw: { status: 'stopped' }
      } as any
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'local',
      lastError: null,
      modelName: 'Qwen3-4B'
    })
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        currentAnalyzingItem: {
          id: 4,
          name: 'contract.pdf',
          status: 'analyzing',
          progress: 50,
          workspaceId: 1
        },
        items: [{ id: 4, name: 'contract.pdf', status: 'analyzing', workspaceId: 1 }]
      } as any
    })

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('[检索式引擎] AI 分析进行中...')
    expect(container.textContent).not.toContain('[本地]')
  })

  it('P2-7: AI_SERVICE_MODE=cpu 且 llmSnapshot 尚未首次水合（null）时显示「AI 服务未就绪」而非闪烁「[轻量CPU引擎] 已停止」', () => {
    mockLlmGatewaySnapshot = null
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cpu', analysisMode: 'quick_name' } as any
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'cpu',
      lastError: null,
      modelName: null
    })

    const { container } = render(<Footer />)

    expect(container.textContent).toContain('AI 服务未就绪')
    expect(container.textContent).not.toContain('[轻量CPU引擎] 已停止')
  })

  it('P2-8: 本地引擎未就绪（raw.status=stopped）时抑制显卡推荐横幅，且在硬件信息水合完成后仍不误清 gpu_recommendation 24h 静默记录', async () => {
    const dismissKey = 'firefly.footer.engineGuideDismissedAt'
    window.localStorage.setItem(dismissKey, JSON.stringify({ gpu_recommendation: Date.now() }))
    const getHardwareInfoSpy = vi.fn().mockResolvedValue({ vramGB: 8, hasGpu: true })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      getHardwareInfo: getHardwareInfoSpy
    }
    useModelStore.setState({
      serviceStatus: AIServiceStatus.IDLE,
      modelMode: 'local',
      vramRequiredGB: 1,
      totalSizeBytes: 500 * 1024 * 1024,
      lastError: null,
      modelName: 'Qwen3-0.6B'
    })
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        setupState: 'ready',
        hasInstalledEngines: true,
        modelCount: 1,
        backend: 'cuda',
        modelName: 'Qwen3-0.6B',
        raw: { status: 'stopped' }
      } as any
    })

    render(<Footer />)

    // 显式等待 getHardwareInfo() 完成并 flush setHardwareInfo 状态更新后再断言
    await waitFor(() => {
      expect(getHardwareInfoSpy).toHaveBeenCalledTimes(1)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByTestId('engine-guide-bar')).toBeTruthy()
    expect(screen.queryByTestId('footer-recommendation-banner')).toBeNull()
    // 硬件信息水合后 gpu_recommendation 静默记录仍必须保留，不被误清
    expect(window.localStorage.getItem(dismissKey)).toContain('gpu_recommendation')
  })

  it('P1-4 在途快照推送保护: setDesiredMode 挂起期间收到新的 llmSnapshot 推送时，不取消在途纠偏也不重复发起 IPC', async () => {
    let resolveDesiredMode!: (value: boolean) => void
    const setDesiredModeSpy = vi.fn().mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          resolveDesiredMode = resolve
        })
    )
    const updateConfigValueSpy = vi.fn().mockImplementation(async () => {
      useConfigStore.setState({
        error: null,
        config: { AI_SERVICE_MODE: 'local', analysisMode: 'quick_name' }
      } as any)
    })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      llmGateway: { setDesiredMode: setDesiredModeSpy }
    }
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'not_installed', local: 'installed' },
      runtime: { cpu: 'stopped', local: 'stopped' }
    }
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cpu', analysisMode: 'quick_name' } as any,
      error: null,
      updateConfigValue: updateConfigValueSpy
    } as any)
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'cpu',
      lastError: null,
      modelName: null
    })

    const { rerender } = render(<Footer />)

    await waitFor(() => {
      expect(setDesiredModeSpy).toHaveBeenCalledTimes(1)
    })

    // 模拟 setDesiredMode 内部提前推送新 llmSnapshot（desired_mode_changed）
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'not_installed', local: 'installed' },
      runtime: { cpu: 'stopped', local: 'stopped' }
    }
    rerender(<Footer />)

    // 在途锁必须拦截重复调用
    expect(setDesiredModeSpy).toHaveBeenCalledTimes(1)
    expect(updateConfigValueSpy).not.toHaveBeenCalled()

    // 放行首次 setDesiredMode，链路应继续执行 updateConfigValue 且不被取消
    await act(async () => {
      resolveDesiredMode(true)
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(updateConfigValueSpy).toHaveBeenCalledTimes(1)
    })
    expect(setDesiredModeSpy).toHaveBeenCalledTimes(1)
    expect((useConfigStore.getState().config as any)?.AI_SERVICE_MODE).toBe('local')
  })

  it('P1-4 竞态与重试: StrictMode 双挂载不丢写，且 updateConfigValue 内部写错后在后续快照刷新时允许重试', async () => {
    let attempt = 0
    const updateConfigValueSpy = vi.fn().mockImplementation(async () => {
      attempt += 1
      if (attempt === 1) {
        useConfigStore.setState({ error: 'IPC timeout' } as any)
      } else {
        useConfigStore.setState({
          error: null,
          config: { AI_SERVICE_MODE: 'local', analysisMode: 'quick_name' }
        } as any)
      }
    })
    const setDesiredModeSpy = vi.fn().mockResolvedValue(true)
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      llmGateway: { setDesiredMode: setDesiredModeSpy }
    }
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'not_installed', local: 'installed' },
      runtime: { cpu: 'stopped', local: 'stopped' }
    }
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'cpu', analysisMode: 'quick_name' } as any,
      error: null,
      updateConfigValue: updateConfigValueSpy
    } as any)
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'cpu',
      lastError: null,
      modelName: null
    })

    const { rerender } = render(
      <React.StrictMode>
        <Footer />
      </React.StrictMode>
    )

    // StrictMode 下二次挂载不能被首次 cleanup 锁死，首次真实提交遇到 error 后保留重试机会
    await waitFor(() => {
      expect(updateConfigValueSpy).toHaveBeenCalledTimes(1)
    })

    // 模拟下一次网关快照推送，触发自动重试并最终成功落盘
    mockLlmGatewaySnapshot = {
      installation: { cpu: 'not_installed', local: 'installed' },
      runtime: { cpu: 'stopped', local: 'stopped' }
    }
    rerender(
      <React.StrictMode>
        <Footer />
      </React.StrictMode>
    )

    await waitFor(() => {
      expect(updateConfigValueSpy).toHaveBeenCalledTimes(2)
    })
    expect((useConfigStore.getState().config as any)?.AI_SERVICE_MODE).toBe('local')
  })

  it('点击右侧版本号按钮可打开关于弹窗，关闭后卸载', () => {
    render(<Footer />)

    expect(screen.queryByTestId('mock-about-dialog')).toBeNull()

    const versionButton = screen.getByTestId('footer-version-button')
    expect(versionButton.textContent).toBe('v1.0.0')

    fireEvent.click(versionButton)
    expect(screen.getByTestId('mock-about-dialog')).toBeTruthy()
    expect(screen.getByText('关于萤核智能文件夹')).toBeTruthy()

    fireEvent.click(screen.getByText('关闭关于'))
    expect(screen.queryByTestId('mock-about-dialog')).toBeNull()
  })

  it('批量分析期间单个文件完成、切换下一个文件的间隙，不应闪出「生成式引擎待配置」通栏，队列全部空闲后才展示', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: false,
        setupState: 'needs_model',
        hasInstalledEngines: true,
        modelCount: 0,
        raw: { status: 'stopped' }
      } as any
    })
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        lifecyclePhase: 'analyzing',
        globalPendingCount: 2,
        currentAnalyzingItem: {
          id: 101,
          name: 'file-1.pdf',
          status: 'analyzing',
          progress: 80,
          workspaceId: 1
        },
        items: [{ id: 101, name: 'file-1.pdf', status: 'analyzing', workspaceId: 1 }]
      } as any
    })

    render(<Footer />)

    // 文件 1 分析中：隐藏引导通栏
    expect(screen.queryByTestId('engine-initial-setup-bar')).toBeNull()

    // 文件 1 刚结束、文件 2 尚未标记 analyzing 的交接间隙：status 仍为 running，不应闪出引导通栏
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          status: 'running',
          lifecyclePhase: 'analyzing',
          globalPendingCount: 2,
          currentAnalyzingItem: null,
          items: []
        } as any
      })
    })
    expect(screen.queryByTestId('engine-initial-setup-bar')).toBeNull()

    // 队列全部排空进入空闲后：正常恢复展示引导通栏
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          status: 'idle',
          lifecyclePhase: 'idle',
          globalPendingCount: 0,
          currentAnalyzingItem: null,
          items: []
        } as any
      })
    })
    expect(screen.getByTestId('engine-initial-setup-bar')).toBeTruthy()
  })

  it('队列运行中但暂无 currentAnalyzingItem（文件交接间隙）时，Footer 右侧队列按钮显示「分析中」而非「空闲」', () => {
    useAnalysisQueueStore.setState({
      snapshot: {
        status: 'running',
        lifecyclePhase: 'analyzing',
        globalPendingCount: 3,
        currentAnalyzingItem: null,
        items: []
      } as any
    })

    render(<Footer />)

    const queueBtn = document.querySelector('[data-queue-anchor="footer-queue-status"]')
    expect(queueBtn).toBeTruthy()
    expect(queueBtn?.textContent).toContain('分析中')
    expect(queueBtn?.textContent).toContain('等待: 3')
    expect(queueBtn?.textContent).not.toContain('空闲')
  })

  it('待补文件轮播区块渲染在分析进度区块之后、配置审计区块之前', () => {
    render(<Footer />)

    const queueEl = document.querySelector('[data-queue-anchor="footer-queue-status"]')
    const pendingEl = screen.getByTestId('mock-footer-pending-backfill-ticker')
    const configEl = screen.getByTestId('mock-footer-config-ticker')

    expect(queueEl).toBeTruthy()
    expect(
      Boolean(
        queueEl && queueEl.compareDocumentPosition(pendingEl) & Node.DOCUMENT_POSITION_FOLLOWING
      )
    ).toBe(true)
    expect(
      Boolean(pendingEl.compareDocumentPosition(configEl) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true)
  })

  it('Footer 处于影音深度增强运行中（音画联合检索引擎运行中）时，点击跳转工作区设置并定位到影音深度增强 Tab', () => {
    const openWorkspaceSettingsSpy = vi.fn().mockResolvedValue(undefined)
    const openSettingsSpy = vi.fn().mockResolvedValue(undefined)
    const origOpenWorkspace = useSettingsStore.getState().openWorkspaceSettings
    const origOpenSettings = useSettingsStore.getState().openSettings
    useSettingsStore.setState({
      openWorkspaceSettings: openWorkspaceSettingsSpy,
      openSettings: openSettingsSpy
    })
    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 42, name: '测试目录', path: '/tmp/ws' } as any
    })
    useWemmRuntimeStore.getState().resetForTest()
    useWemmRuntimeStore.getState().applyPayload({
      engineBootId: 'boot-1',
      connectionState: 'live',
      slot: 'wemm_embed',
      phase: 'serving',
      projectionRevision: 1,
      updatedAtMs: Date.now()
    })

    try {
      render(<Footer />)
      const statusBtn = screen.getByRole('button', { name: '音画联合检索引擎运行中' })
      fireEvent.click(statusBtn)

      expect(openWorkspaceSettingsSpy).toHaveBeenCalledWith({
        workspaceId: 42,
        targetTab: 'pending_backfill:av_enhance'
      })
      expect(openSettingsSpy).not.toHaveBeenCalled()
    } finally {
      useSettingsStore.setState({
        openWorkspaceSettings: origOpenWorkspace,
        openSettings: origOpenSettings
      })
      useWemmRuntimeStore.getState().resetForTest()
    }
  })
})
