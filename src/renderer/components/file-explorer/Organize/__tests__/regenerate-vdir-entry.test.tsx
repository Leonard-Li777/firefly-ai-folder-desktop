/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { renderHook, act, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { useOrganizeState } from '../hooks/useOrganizeState'
import { useOrganizeStore } from '../../../../stores/organize-store'
import { useAnalyzedDirectoryStore } from '../../../../stores/analyzed-directory-store'
import { useSettingsStore } from '../../../../stores/settings-store'

const { mockT } = vi.hoisted(() => {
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
  return { mockT: tFn }
})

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
    error: vi.fn()
  }
}))

describe('虚拟目录重新生成入口 (action=regenerate)', () => {
  const targetVDir = {
    id: 42,
    name: '项目资料',
    strategy: '按项目分类',
    source: 'ai-reorganized'
  }

  const allWorkspaceFiles = [
    { id: 101, path: '/workspace/a.pdf', name: 'a.pdf', extension: 'pdf', isAnalyzed: true },
    { id: 102, path: '/workspace/b.docx', name: 'b.docx', extension: 'docx', isAnalyzed: true },
    { id: 103, path: '/workspace/c.png', name: 'c.png', extension: 'png', isAnalyzed: true }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    // 模拟 Keep-Alive 残留了上一次增量整理的脏状态
    useOrganizeStore.setState({
      stage: 'done',
      organizeMode: 'incremental-organize' as any,
      organizeFileLimitOverride: null,
      bypassCapacityLimit: false,
      finalTree: [
        { name: '旧目录', parent: null, subdirectories: [], files: [], fileCount: 0, totalSize: 0 }
      ],
      draftTree: [
        { name: '旧目录', parent: null, subdirectories: [], files: [], fileCount: 0, totalSize: 0 }
      ]
    })
    useSettingsStore.setState({
      config: {
        organizeCapacityLimit: 3000
      } as any
    })
    useAnalyzedDirectoryStore.getState().setCurrentWorkspaceDirectory({
      id: 1,
      path: '/workspace',
      name: 'workspace'
    } as any)
    ;(window as any).electronAPI = {
      getCurrentWorkspaceDirectory: vi.fn().mockResolvedValue({ id: 1, path: '/workspace' }),
      organizeRealDirectory: {
        getAnalyzedFiles: vi.fn().mockResolvedValue(allWorkspaceFiles),
        getLightweightFiles: vi.fn().mockResolvedValue(allWorkspaceFiles),
        getAnalyzedCount: vi.fn().mockResolvedValue(allWorkspaceFiles.length),
        calculateFilePathsCosine: vi.fn().mockResolvedValue({ success: true, matches: {} })
      },
      virtualDirectory: {
        get: vi.fn().mockResolvedValue(targetVDir),
        list: vi.fn().mockResolvedValue([targetVDir]),
        listFiles: vi.fn().mockResolvedValue([
          { fileId: 101, smartName: 'a.pdf', originalPath: '/workspace/a.pdf' },
          // 模拟多维映射中同一文件出现两次，应去重
          { fileId: 101, smartName: 'a.pdf', originalPath: '/workspace/a.pdf' },
          { fileId: 103, smartName: 'c.png', originalPath: '/workspace/c.png' }
        ]),
        getAnalyzedCount: vi.fn().mockResolvedValue(allWorkspaceFiles.length),
        generateNameAndStrategyCandidates: vi.fn().mockResolvedValue({ candidates: [] }),
        getDirectoryTree: vi.fn().mockResolvedValue({ tree: null }),
        getWorkspaceDirectoryById: vi.fn().mockResolvedValue({ id: 1, path: '/workspace' }),
        onReorganizeProgress: vi.fn().mockReturnValue(() => {})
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

  it('进入 /organize?vdId=42&action=regenerate 应带入该虚拟目录的所有文件并跳转到 mode-select 阶段', async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/organize?vdId=42&action=regenerate'] },
        children
      )

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await waitFor(() => {
      expect(result.current.toOrganizeFiles.map(f => f.id)).toEqual([101, 103])
    })

    // 应跳转到选择整理模式阶段 (mode-select)，而非 custom-tree
    expect(useOrganizeStore.getState().stage).toBe('mode-select')
    // Keep-Alive 残留的增量模式应被清除
    expect(useOrganizeStore.getState().organizeMode).toBeUndefined()
    // currentVDir 应指向待重新生成的虚拟目录
    expect(result.current.currentVDir?.id).toBe(42)
  })

  it('在重新生成流程下选择整理模式后，应保留原 currentVDir 以便后续覆盖保存', async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/organize?vdId=42&action=regenerate'] },
        children
      )

    const { result } = renderHook(() => useOrganizeState(), { wrapper })

    await waitFor(() => {
      expect(result.current.currentVDir?.id).toBe(42)
      expect(result.current.toOrganizeFiles).toHaveLength(2)
    })

    act(() => {
      result.current.handleModeSelect('custom-tree')
    })

    expect(useOrganizeStore.getState().stage).toBe('custom-tree')
    expect(result.current.currentVDir?.id).toBe(42)
    expect(result.current.toOrganizeFiles.map(f => f.id)).toEqual([101, 103])
  })
})
