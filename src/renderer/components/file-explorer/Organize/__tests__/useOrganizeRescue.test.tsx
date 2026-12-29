/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { renderHook, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { useOrganizeState } from '../hooks/useOrganizeState'
import { useOrganizeStore } from '../../../../stores/organize-store'
import { useAnalyzedDirectoryStore } from '../../../../stores/analyzed-directory-store'
import { useSettingsStore } from '../../../../stores/settings-store'
import { useEngineStore } from '../../../../stores/engine-store'
import { toast } from '../../../common/Toast'
import { SENTINEL_NAMES } from '@firefly/shared'
import { VirtualDirectoryNode } from '@firefly/types'

const { mockT, mockIpcRenderer } = vi.hoisted(() => {
  const tFn = (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), params[k])
      }
      return res
    }
    return key
  }
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const ipc = {
    invoke: vi.fn(),
    on: (channel: string, listener: (...args: any[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set())
      listeners.get(channel)!.add(listener)
      return ipc
    },
    removeListener: (channel: string, listener: (...args: any[]) => void) => {
      listeners.get(channel)?.delete(listener)
      return ipc
    },
    emit: (channel: string, ...args: any[]) => {
      for (const fn of [...(listeners.get(channel) || [])]) {
        fn(...args)
      }
    },
    removeAllListeners: () => listeners.clear(),
    listenerCount: (channel: string) => listeners.get(channel)?.size || 0
  }
  return { mockT: tFn, mockIpcRenderer: ipc }
})

vi.mock('electron', () => ({
  ipcRenderer: mockIpcRenderer
}))

import { organizeApi } from '../../../../../electron/preload/organize'

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate
  }
})

vi.mock('@app/languages', () => ({
  t: mockT,
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: mockT, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: mockT, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ activeLanguage: 'zh-CN', t: mockT })
}))

vi.mock('../../../common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn()
  }
}))

describe('useOrganizeRescue 深度找补：保留既有文件与每批次动态增量渲染', () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(MemoryRouter, { initialEntries: ['/organize'] }, children)

  let mockReorganize: any
  let resolveReorganize: ((value: any) => void) | null

  const existingFile = {
    id: 1,
    fileId: 1,
    fileFingerprint: 'fp-1',
    name: '已归类文档.pdf',
    smartName: '已归类文档.pdf',
    path: '/workspace/已归类文档.pdf',
    originalPath: '/workspace/已归类文档.pdf',
    relativePath: '技术资料/已归类文档.pdf'
  }

  const rescueFile1 = {
    id: 2,
    fileId: 2,
    fileFingerprint: 'fp-2',
    name: '待找补1.pdf',
    smartName: '待找补1.pdf',
    path: '/workspace/待找补1.pdf',
    originalPath: '/workspace/待找补1.pdf',
    relativePath: '待找补1.pdf'
  }

  const rescueFile2 = {
    id: 3,
    fileId: 3,
    fileFingerprint: 'fp-3',
    name: '待找补2.pdf',
    smartName: '待找补2.pdf',
    path: '/workspace/待找补2.pdf',
    originalPath: '/workspace/待找补2.pdf',
    relativePath: '待找补2.pdf'
  }

  const outlineTree: VirtualDirectoryNode[] = [
    {
      name: '技术资料',
      parent: null,
      totalSize: 0,
      files: [],
      subdirectories: [],
      fileCount: 0
    }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    mockIpcRenderer.removeAllListeners()
    resolveReorganize = null

    useOrganizeStore.setState({
      stage: 'structure',
      organizeMode: 'identity-blueprint',
      draft: { name: '测试方案', strategy: '按主题分类', source: 'identity-blueprint' },
      finalTree: [],
      draftTree: JSON.parse(JSON.stringify(outlineTree)),
      hasRescueFailed: false,
      unmatchedCount: 0,
      thresholdScore: 0.4,
      maxCandidatesPerFile: 1,
      userPinnedFileMap: new Map(),
      options: {
        flattenToRoot: false,
        skipEmptyDirs: false,
        allowCreateNew: false
      } as any
    })
    useSettingsStore.setState({
      config: {
        QUEUE_BATCH_SIZE: 1
      } as any
    })
    useAnalyzedDirectoryStore.getState().setCurrentWorkspaceDirectory({
      id: 1,
      path: '/workspace',
      name: 'workspace'
    } as any)

    mockReorganize = vi.fn().mockImplementation(
      () =>
        new Promise(resolve => {
          resolveReorganize = resolve
        })
    )
    ;(window as any).electronAPI = {
      getCurrentWorkspaceDirectory: vi.fn().mockResolvedValue({ id: 1, path: '/workspace' }),
      organizeRealDirectory: {
        getAnalyzedFiles: vi.fn().mockResolvedValue([existingFile, rescueFile1, rescueFile2]),
        getLightweightFiles: vi.fn().mockResolvedValue([existingFile, rescueFile1, rescueFile2]),
        getAnalyzedCount: vi.fn().mockResolvedValue(3),
        calculateFilePathsCosine: vi.fn().mockResolvedValue({
          success: true,
          matches: {
            1: [{ path: '技术资料', score: 0.9 }],
            2: [{ path: '技术资料', score: 0.1 }],
            3: [{ path: '技术资料', score: 0.1 }]
          }
        })
      },
      virtualDirectory: {
        getAnalyzedCount: vi.fn().mockResolvedValue(3),
        generateNameAndStrategyCandidates: vi.fn().mockResolvedValue({ candidates: [] }),
        getDirectoryTree: vi.fn().mockResolvedValue({ tree: null }),
        getWorkspaceDirectoryById: vi.fn().mockResolvedValue({ id: 1, path: '/workspace' }),
        createFromStrategy: vi.fn().mockResolvedValue({ id: 99, name: '测试方案' }),
        updateMeta: vi.fn().mockResolvedValue({ success: true }),
        reorganize: mockReorganize,
        syncIncrementalDirectoryTree: vi.fn().mockResolvedValue({ success: true }),
        replaceFiles: vi.fn().mockResolvedValue({ success: true }),
        list: vi.fn().mockResolvedValue([]),
        // 使用真实的 preload onReorganizeProgress 实现！
        onReorganizeProgress: organizeApi.virtualDirectory.onReorganizeProgress
      },
      analyzedDirectory: {
        getDimensionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        getDirectoryTree: vi.fn().mockResolvedValue({ tree: null }),
        getHighFrequencyTags: vi.fn().mockResolvedValue({ tags: [] })
      },
      organizeBatch: {
        applyTags: vi.fn(),
        inspectControlledTags: vi.fn().mockResolvedValue({ success: true, results: [] }),
        deleteTagGlobally: vi.fn().mockResolvedValue(true)
      }
    }
  })

  it('先完成一轮常规整理，再点击深度找补：不得清空已有文件，且每批次找补后应动态增加文件到目录树中', async () => {
    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    // 等待初始文件加载
    await act(async () => {
      await result.current.loadFilesToOrganize()
    })

    // 1. 先执行一轮常规整理（cosine matching -> 进入 done 阶段）
    await act(async () => {
      await result.current.executeStartOrganize()
    })

    const getTechFiles = () =>
      (result.current.displayTree.find(n => n.name === '技术资料')?.files || []).map(f => f.name)
    const getUnclassifiedFiles = () =>
      (
        result.current.displayTree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)?.files || []
      ).map(f => f.name)

    expect(result.current.stage).toBe('done')
    expect(getTechFiles()).toEqual(['已归类文档.pdf'])
    expect(getUnclassifiedFiles()).toEqual(['待找补1.pdf', '待找补2.pdf'])

    // 2. 点击「生成式 AI 深度找补」
    let rescuePromise: Promise<any>
    act(() => {
      rescuePromise = result.current.handleRescue(true)
    })

    // 模拟后端第 1 批次完成，假设第 1 批次未成功归类任何文件（仅返回空目录骨架 + 未归类）
    act(() => {
      mockIpcRenderer.emit(
        'virtual-directory/reorganize-progress',
        {},
        {
          stage: 'ai-calling',
          currentStep: 1,
          totalSteps: 3,
          message: '正在处理批次 1/3...',
          currentTreePreview: [
            {
              name: '技术资料',
              files: [],
              subdirectories: [],
              fileCount: 0
            },
            {
              name: SENTINEL_NAMES.UNCLASSIFIED,
              files: [{ ...rescueFile1 }, { ...rescueFile2 }],
              subdirectories: [],
              fileCount: 2
            }
          ]
        }
      )
    })

    // 症状 1：已有归类文件「已归类文档.pdf」绝对不能被清空！
    expect(getTechFiles()).toEqual(['已归类文档.pdf'])

    // 模拟后端第 2 批次完成，找补成功了「待找补1.pdf」
    act(() => {
      mockIpcRenderer.emit(
        'virtual-directory/reorganize-progress',
        {},
        {
          stage: 'ai-calling',
          currentStep: 2,
          totalSteps: 3,
          message: '正在处理批次 2/3...',
          currentTreePreview: [
            {
              name: '技术资料',
              files: [{ ...rescueFile1 }],
              subdirectories: [],
              fileCount: 1
            },
            {
              name: SENTINEL_NAMES.UNCLASSIFIED,
              files: [{ ...rescueFile2 }],
              subdirectories: [],
              fileCount: 1
            }
          ]
        }
      )
    })

    // 症状 1 + 2：原有「已归类文档.pdf」保留，且「待找补1.pdf」必须动态增加到「技术资料」中！
    expect(getTechFiles()).toEqual(['已归类文档.pdf', '待找补1.pdf'])
    expect(getUnclassifiedFiles()).toEqual(['待找补2.pdf'])

    // 模拟找补全部结束
    await act(async () => {
      resolveReorganize!({
        success: true,
        tree: [
          {
            name: '技术资料',
            files: [{ ...rescueFile1 }, { ...rescueFile2 }],
            subdirectories: [],
            fileCount: 2
          }
        ]
      })
      await rescuePromise!
    })

    expect(getTechFiles()).toEqual(['已归类文档.pdf', '待找补1.pdf', '待找补2.pdf'])
    expect(getUnclassifiedFiles()).toEqual([])
    expect(mockIpcRenderer.listenerCount('virtual-directory/reorganize-progress')).toBe(0)
  })

  it('preload onReorganizeProgress 取消订阅必须精准移除 virtual-directory/reorganize-progress 监听器，杜绝僵尸监听器泄漏', () => {
    const cb = vi.fn()
    const unsub = organizeApi.virtualDirectory.onReorganizeProgress(cb)
    expect(mockIpcRenderer.listenerCount('virtual-directory/reorganize-progress')).toBe(1)

    mockIpcRenderer.emit('virtual-directory/reorganize-progress', {}, { currentStep: 1 })
    expect(cb).toHaveBeenCalledTimes(1)

    unsub()
    expect(mockIpcRenderer.listenerCount('virtual-directory/reorganize-progress')).toBe(0)

    mockIpcRenderer.emit('virtual-directory/reorganize-progress', {}, { currentStep: 2 })
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('深度找补开启 allowCreateNew 且批次进度返回新目录时，应保留既有归类文件并动态渲染新目录与新归类文件', async () => {
    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [{ ...existingFile }],
          subdirectories: [],
          fileCount: 1
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ ...rescueFile1 }, { ...rescueFile2 }],
          subdirectories: [],
          fileCount: 2
        }
      ],
      draftTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [{ ...existingFile }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      options: {
        flattenToRoot: false,
        skipEmptyDirs: false,
        allowCreateNew: true
      } as any
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    let rescuePromise: Promise<any>
    act(() => {
      rescuePromise = result.current.handleRescue(true)
    })

    // 第 1 批次 AI 新建了「财务合同」目录并归入了「待找补1.pdf」
    act(() => {
      mockIpcRenderer.emit(
        'virtual-directory/reorganize-progress',
        {},
        {
          stage: 'ai-calling',
          currentStep: 1,
          totalSteps: 2,
          isRescue: true,
          message: '正在处理批次 1/2...',
          currentTreePreview: [
            {
              name: '财务合同',
              files: [{ ...rescueFile1 }],
              subdirectories: [],
              fileCount: 1
            },
            {
              name: SENTINEL_NAMES.UNCLASSIFIED,
              files: [{ ...rescueFile2 }],
              subdirectories: [],
              fileCount: 1
            }
          ]
        }
      )
    })

    const techFiles = (
      result.current.displayTree.find(n => n.name === '技术资料')?.files || []
    ).map(f => f.name)
    const financeFiles = (
      result.current.displayTree.find(n => n.name === '财务合同')?.files || []
    ).map(f => f.name)
    const unclassifiedFiles = (
      result.current.displayTree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)?.files || []
    ).map(f => f.name)

    expect(techFiles).toEqual(['已归类文档.pdf'])
    expect(financeFiles).toEqual(['待找补1.pdf'])
    expect(unclassifiedFiles).toEqual(['待找补2.pdf'])
    expect(useOrganizeStore.getState().unmatchedCount).toBe(1)

    await act(async () => {
      resolveReorganize!({
        success: true,
        tree: [
          {
            name: '财务合同',
            files: [{ ...rescueFile1 }, { ...rescueFile2 }],
            subdirectories: [],
            fileCount: 2
          }
        ]
      })
      await rescuePromise!
    })

    expect(mockIpcRenderer.listenerCount('virtual-directory/reorganize-progress')).toBe(0)
  })

  it('点击「自动找补」时严禁并发重入：在当前找补未结束（及批次进度刷新 finalTree）期间，reorganize 只允许调用 1 次', async () => {
    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [{ ...existingFile }],
          subdirectories: [],
          fileCount: 1
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ ...rescueFile1 }, { ...rescueFile2 }],
          subdirectories: [],
          fileCount: 2
        }
      ],
      draftTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [{ ...existingFile }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      hasRescueFailed: false
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    // 点击「自动找补」
    let autoRescuePromise: Promise<void>
    act(() => {
      autoRescuePromise = result.current.handleAutoRescue()
    })

    // 关键断言 1：点击自动找补后，不得因为 useEffect 立即并发触发第 2 次 reorganize
    expect(mockReorganize).toHaveBeenCalledTimes(1)

    // 模拟第 1 批次进度回调更新 finalTree（此时仍在找补中）
    act(() => {
      mockIpcRenderer.emit(
        'virtual-directory/reorganize-progress',
        {},
        {
          stage: 'ai-calling',
          currentStep: 1,
          totalSteps: 2,
          isRescue: true,
          message: '正在处理批次 1/2...',
          currentTreePreview: [
            {
              name: '技术资料',
              files: [{ fileId: 2, smartName: '待找补1.pdf' }],
              subdirectories: [],
              fileCount: 1
            },
            {
              name: SENTINEL_NAMES.UNCLASSIFIED,
              files: [{ fileId: 3, smartName: '待找补2.pdf' }],
              subdirectories: [],
              fileCount: 1
            }
          ]
        }
      )
    })

    // 关键断言 2：批次进度刷新 finalTree 期间，仍不得并发触发新的 reorganize
    expect(mockReorganize).toHaveBeenCalledTimes(1)

    // 结束本轮找补（全部归类完成）
    await act(async () => {
      resolveReorganize!({
        success: true,
        tree: [
          {
            name: '技术资料',
            files: [
              { fileId: 2, smartName: '待找补1.pdf' },
              { fileId: 3, smartName: '待找补2.pdf' }
            ],
            subdirectories: [],
            fileCount: 2
          }
        ]
      })
      await autoRescuePromise!
    })

    expect(mockReorganize).toHaveBeenCalledTimes(1)
    expect(result.current.isAutoRescuing).toBe(false)
  })

  it('Delta-First 找补批次返回空 reason 时，应实时写入 rescuePinnedFileMap 以便 UI 展示「AI 找补」徽标', async () => {
    let resolveReorganize: ((v: any) => void) | null = null
    mockReorganize.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveReorganize = resolve
        })
    )

    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [{ ...existingFile }],
          subdirectories: [],
          fileCount: 1
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ ...rescueFile1 }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      draftTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [],
          subdirectories: [],
          fileCount: 0
        }
      ],
      rescuePinnedFileMap: new Map(),
      rescueReasonMap: {}
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    let rescuePromise: Promise<any>
    act(() => {
      rescuePromise = result.current.handleRescue(true)
    })

    // 模拟流式批次 delta 中小模型返回 reason: ""
    act(() => {
      mockIpcRenderer.emit(
        'virtual-directory/reorganize-progress',
        {},
        {
          stage: 'ai-calling',
          currentStep: 1,
          totalSteps: 1,
          isRescue: true,
          rescueDelta: [
            {
              fileId: '2',
              dirPath: '技术资料',
              isNew: false,
              reason: ''
            }
          ]
        }
      )
    })

    // 流式阶段即已写入 rescuePinnedFileMap，不依赖非空 reason
    expect(useOrganizeStore.getState().rescuePinnedFileMap.get('2')).toEqual(['技术资料'])

    await act(async () => {
      resolveReorganize!({
        success: true,
        rescueDelta: []
      })
      await rescuePromise!
    })

    expect(useOrganizeStore.getState().rescuePinnedFileMap.get('2')).toEqual(['技术资料'])
  })

  it('本地萤核AI引擎未启动（offline/stopped/needs_model）时点击自动找补，应自动发起拉起并 toast 提示「正在启动：萤核AI引擎」，仅在启动失败时才提示用户手动解决', async () => {
    const reorganizeSpy = vi.fn().mockResolvedValue({
      success: false,
      status: 'GENERATIVE_ENGINE_UNAVAILABLE',
      reasonCode: 'no_model_installed'
    })
    const openUISpy = vi.fn().mockResolvedValue({ ok: true })
    ;(window as any).electronAPI.virtualDirectory.reorganize = reorganizeSpy
    ;(window as any).electronAPI.engineBridge = { openUI: openUISpy }
    ;(toast.warning as any).mockClear()
    ;(toast.loading as any).mockClear()
    ;(toast.dismiss as any).mockClear()
    const openSettingsSpy = vi.fn()
    useSettingsStore.setState({
      getConfigValue: ((key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined)) as any,
      openSettings: openSettingsSpy
    } as any)
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: true,
        backend: null,
        modelCount: 0,
        hasInstalledEngines: null,
        setupState: 'offline',
        raw: null
      }
    })
    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ id: 10, fileId: 10, name: 'unclassified.pdf', path: '/a/unclassified.pdf' }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      draftTree: [],
      hasRescueFailed: false
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await act(async () => {
      await result.current.handleAutoRescue()
    })

    // 必须放行发起 IPC 由主进程自动拉起，严禁前端提前拦截
    expect(reorganizeSpy).toHaveBeenCalledTimes(1)
    expect(toast.loading).toHaveBeenCalledWith('正在启动：萤核AI引擎', 0, 'rescue-engine-starting')
    expect(toast.dismiss).toHaveBeenCalledWith('rescue-engine-starting')
    expect(useOrganizeStore.getState().hasRescueFailed).toBe(false)
    expect(toast.warning).toHaveBeenCalledWith(
      '萤核AI引擎暂未安装语言模型，请先下载模型，或在设置中切换为云端智能',
      8000,
      'rescue-engine-unavailable',
      expect.objectContaining({
        label: '打开萤核AI引擎',
        onClick: expect.any(Function),
        secondaryLabel: '前往设置',
        onSecondaryClick: expect.any(Function)
      })
    )
    const action = (toast.warning as any).mock.calls[0][3]
    action.onClick()
    expect(openUISpy).toHaveBeenCalledWith({ panel: 'models' })
    action.onSecondaryClick()
    expect(openSettingsSpy).toHaveBeenCalled()
    useEngineStore.setState({ snapshot: null })
  })

  it('本地萤核AI引擎离线时点击自动找补且主进程自动拉起成功，应先提示正在启动、收到进度后关闭提示并顺利完成找补', async () => {
    const reorganizeSpy = vi.fn(async () => {
      mockIpcRenderer.emit(
        'virtual-directory/reorganize-progress',
        {},
        {
          currentStep: 1,
          totalSteps: 1,
          message: '正在整理第 1 批',
          isRescue: true
        }
      )
      return {
        success: true,
        rescueDelta: [{ fileId: '10', dirPath: '技术资料', reason: '匹配成功' }]
      }
    })
    ;(window as any).electronAPI.virtualDirectory.reorganize = reorganizeSpy
    ;(toast.warning as any).mockClear()
    ;(toast.loading as any).mockClear()
    ;(toast.dismiss as any).mockClear()
    useSettingsStore.setState({
      getConfigValue: ((key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined)) as any
    } as any)
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'stopped' }
      }
    })
    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [],
          subdirectories: [],
          fileCount: 0
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ id: 10, fileId: 10, name: 'unclassified.pdf', path: '/a/unclassified.pdf' }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      draftTree: [],
      hasRescueFailed: false
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await act(async () => {
      await result.current.handleAutoRescue()
    })

    expect(reorganizeSpy).toHaveBeenCalledTimes(1)
    expect(toast.loading).toHaveBeenCalledWith('正在启动：萤核AI引擎', 0, 'rescue-engine-starting')
    expect(toast.dismiss).toHaveBeenCalledWith('rescue-engine-starting')
    expect(toast.warning).not.toHaveBeenCalled()
    expect(useOrganizeStore.getState().rescuePinnedFileMap.get('10')).toEqual(['技术资料'])
    useEngineStore.setState({ snapshot: null })
  })

  it('本地引擎当前处于 embedding 模型 ready 态且在启动期间点击停止找补，应先提示正在启动并在停止后关闭启动 toast', async () => {
    let resolvePending!: (val: any) => void
    const reorganizeSpy = vi.fn(
      () =>
        new Promise(resolve => {
          resolvePending = resolve
        })
    )
    ;(window as any).electronAPI.virtualDirectory.reorganize = reorganizeSpy
    ;(toast.loading as any).mockClear()
    ;(toast.dismiss as any).mockClear()
    useSettingsStore.setState({
      getConfigValue: ((key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined)) as any
    } as any)
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        model: 'WeMM-7B-Q4.gguf',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'ready', current_model: 'WeMM-7B-Q4.gguf' }
      }
    })
    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ id: 10, fileId: 10, name: 'unclassified.pdf', path: '/a/unclassified.pdf' }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      draftTree: [],
      hasRescueFailed: false
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    let autoPromise: Promise<void>
    await act(async () => {
      autoPromise = result.current.handleAutoRescue()
      await Promise.resolve()
    })

    expect(toast.loading).toHaveBeenCalledWith('正在启动：萤核AI引擎', 0, 'rescue-engine-starting')

    await act(async () => {
      await result.current.handleStopRescue()
      resolvePending({ success: false, status: 'ABORTED', message: '已停止找补' })
      await autoPromise!
    })

    expect(toast.dismiss).toHaveBeenCalledWith('rescue-engine-starting')
    useEngineStore.setState({ snapshot: null })
  })

  it('Plan B：自动找补对偶发漏单文件最多重试 3 轮（第 2/3 轮降维单文件且 batchSize<=2）满 3 轮排除；目录零变化且显式 NONE 提前收敛；高级单轮找补始终全量覆盖', async () => {
    mockReorganize.mockResolvedValue({
      success: true,
      rescueDelta: [],
      explicitlyDeclinedIds: []
    })

    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [{ ...existingFile }],
          subdirectories: [],
          fileCount: 1
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ ...rescueFile1 }, { ...rescueFile2 }],
          subdirectories: [],
          fileCount: 2
        }
      ],
      draftTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [],
          subdirectories: [],
          fileCount: 0
        }
      ]
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await act(async () => {
      await result.current.handleAutoRescue()
    })

    expect(mockReorganize).toHaveBeenCalledTimes(3)
    expect(mockReorganize.mock.calls[1][1].enableClusterRescue).toBe(false)
    expect(mockReorganize.mock.calls[1][1].batchSize).toBeLessThanOrEqual(2)
    expect(mockReorganize.mock.calls[2][1].enableClusterRescue).toBe(false)
    expect(mockReorganize.mock.calls[2][1].batchSize).toBeLessThanOrEqual(2)

    mockReorganize.mockClear()
    await act(async () => {
      await result.current.handleRescue(true)
    })
    expect(mockReorganize).toHaveBeenCalledTimes(1)
    expect(mockReorganize.mock.calls[0][1].files).toHaveLength(2)

    mockReorganize.mockClear()
    mockReorganize.mockResolvedValue({
      success: true,
      rescueDelta: [],
      explicitlyDeclinedIds: ['2', '3']
    })
    await act(async () => {
      await result.current.handleAutoRescue()
    })
    expect(mockReorganize).toHaveBeenCalledTimes(1)
  })

  it('Ticket 04: 2,500 未归类文件自动找补按 firstPassPool 分池调度，前 3 轮处理 1000 / 1000 / 500 且全程开启微簇', async () => {
    const unclassified2500 = Array.from({ length: 2500 }, (_, idx) => ({
      id: idx + 1,
      fileId: idx + 1,
      name: `file_${idx + 1}.txt`,
      path: `/a/file_${idx + 1}.txt`
    }))

    mockReorganize.mockImplementation(async (_vdirId: number, payload: any) => {
      const files = payload.files || []
      return {
        success: true,
        rescueDelta: files.map((f: any) => ({
          fileId: String(f.id),
          dirPath: '技术资料'
        }))
      }
    })

    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [],
          subdirectories: [],
          fileCount: 0
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: unclassified2500,
          subdirectories: [],
          fileCount: unclassified2500.length
        }
      ],
      draftTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [],
          subdirectories: [],
          fileCount: 0
        }
      ],
      hasRescueFailed: false
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await act(async () => {
      await result.current.handleAutoRescue()
    })

    expect(mockReorganize).toHaveBeenCalledTimes(3)
    expect(mockReorganize.mock.calls[0][1].files).toHaveLength(1000)
    expect(mockReorganize.mock.calls[0][1].enableClusterRescue).toBe(true)
    expect(mockReorganize.mock.calls[1][1].files).toHaveLength(1000)
    expect(mockReorganize.mock.calls[1][1].enableClusterRescue).toBe(true)
    expect(mockReorganize.mock.calls[2][1].files).toHaveLength(500)
    expect(mockReorganize.mock.calls[2][1].enableClusterRescue).toBe(true)
  })

  it('Ticket 04: 自动找补连续 3 轮请求错误触发熔断并弹出温和提示', async () => {
    ;(toast.info as any).mockClear()
    mockReorganize.mockResolvedValue({
      success: false,
      status: 'ERROR',
      message: 'mock failure'
    })

    useOrganizeStore.setState({
      stage: 'done',
      finalTree: [
        {
          name: '技术资料',
          parent: null,
          totalSize: 0,
          files: [],
          subdirectories: [],
          fileCount: 0
        },
        {
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: null,
          totalSize: 0,
          files: [{ ...rescueFile1 }],
          subdirectories: [],
          fileCount: 1
        }
      ],
      draftTree: [],
      hasRescueFailed: false
    })

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await act(async () => {
      await result.current.handleAutoRescue()
    })

    expect(mockReorganize).toHaveBeenCalledTimes(3)
    expect(toast.info).toHaveBeenCalledWith('部分文件未能自动归类，可手动调整')
  })
})
