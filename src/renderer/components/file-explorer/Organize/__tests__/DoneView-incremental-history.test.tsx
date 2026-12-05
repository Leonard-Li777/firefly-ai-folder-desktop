// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, fireEvent, act, renderHook } from '@testing-library/react'
import { VirtualDirectoryNode } from '@firefly/types'

let capturedVDirTreeProps: any = null

vi.mock('@app/languages', () => ({
  t: (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
      }
      return res
    }
    return key
  },
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (s: string, params?: any) => {
      if (params && typeof params === 'object') {
        let res = s
        for (const k in params) {
          res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
        }
        return res
      }
      return s
    },
    activeLanguage: 'zh-CN',
    defaultLanguage: 'zh-CN'
  })
}))

vi.mock('@/renderer/stores/settings-store', () => {
  const mockStore = () => ({
    getConfigValue: () => 50
  })
  mockStore.getState = () => ({
    getConfigValue: () => 50
  })
  return {
    useSettingsStore: mockStore
  }
})

vi.mock('@/renderer/components/common/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }
}))

vi.mock('@/renderer/components/common/SplitPane', () => ({
  SplitPane: ({ sections }: any) => (
    <div data-testid="split-pane">
      {sections.map((s: any) => (
        <div key={s.id}>{s.content}</div>
      ))}
    </div>
  )
}))

vi.mock('@/renderer/components/file-explorer/Organize/components/PlanSidebar', () => ({
  PlanSidebar: () => <div data-testid="plan-sidebar" />
}))

vi.mock('@/renderer/components/file-explorer/Organize/components/VDirTree', () => ({
  VDirTree: (props: any) => {
    capturedVDirTreeProps = props
    return <div data-testid="vdir-tree" />
  }
}))

import { DoneView } from '../components/DoneView'
import { useOrganizeTree } from '../hooks/organize-state/use-organize-tree'
import { useOrganizeStore } from '../../../../stores/organize-store'

describe('DoneView 增量历史文件防蒸发回归测试 (#139)', () => {
  beforeEach(() => {
    capturedVDirTreeProps = null
    useOrganizeStore.setState({
      stage: 'done',
      rawMatches: {},
      filesMap: {},
      draftTree: [],
      finalTree: [],
      unmatchedCount: 0,
      thresholdScore: 0.5,
      maxCandidatesPerFile: 1,
      userPinnedFileMap: new Map(),
      rescuePinnedFileMap: new Map(),
      preservedExistingFilesByPath: {}
    })
  })

  it('增量历史文件拖入「未归类」后拖动滑块重塑，历史文件必须稳定留在「未归类」不蒸发且不在原目录复活', () => {
    const historyFile = {
      id: 901,
      fileId: 901,
      fileFingerprint: 'fp-hist-901',
      name: '历史合同.pdf',
      relativePath: '历史合同.pdf'
    }
    const newFile = {
      id: 902,
      fileId: 902,
      fileFingerprint: 'fp-new-902',
      name: '新增报价单.xlsx',
      relativePath: '新增报价单.xlsx'
    }

    const baseTree: VirtualDirectoryNode[] = [
      {
        name: '财务档案',
        parent: null,
        fileCount: 1,
        totalSize: 0,
        subdirectories: [],
        files: [historyFile]
      },
      {
        name: '未归类',
        parent: null,
        fileCount: 0,
        totalSize: 0,
        subdirectories: [],
        files: []
      }
    ]

    // 增量整理态：历史文件仅在 preservedExistingFilesByPath 中，初始不在 filesMap（filesMap 仅含本轮新增文件）
    useOrganizeStore.setState({
      stage: 'done',
      draftTree: baseTree,
      finalTree: baseTree,
      rawMatches: {
        902: [{ path: '财务档案', score: 0.75 }]
      },
      filesMap: { 902: newFile },
      preservedExistingFilesByPath: {
        财务档案: [historyFile]
      }
    })

    const { container } = render(
      <DoneView
        tree={baseTree}
        organizeMode="incremental-organize"
        options={{
          allowCreateNew: false,
          flattenToRoot: false,
          skipEmptyDirs: false,
          deduplicateFiles: false
        }}
        onReorganize={vi.fn()}
        onRescue={vi.fn()}
        hasRescueFailed={false}
        draft={null}
        candidate={null}
        setOptions={vi.fn()}
      />
    )

    expect(capturedVDirTreeProps?.onMoveNodeOrFile).toBeTypeOf('function')

    // 1. 将增量历史文件从「财务档案」拖入「未归类」
    act(() => {
      capturedVDirTreeProps.onMoveNodeOrFile({ file: historyFile }, '未归类')
    })

    const stateAfterDrag = useOrganizeStore.getState()
    expect(stateAfterDrag.preservedExistingFilesByPath['财务档案']).toBeUndefined()
    expect(stateAfterDrag.filesMap['901']).toEqual(historyFile)
    expect(stateAfterDrag.userPinnedFileMap.get('901')).toEqual(['未归类'])

    // 2. 拖动及格线滑块触发内存重塑（调高至 0.9）
    const sliders = container.querySelectorAll('input[type="range"]')
    expect(sliders.length).toBe(2)
    fireEvent.change(sliders[0], { target: { value: '0.9' } })

    // 3. 验证历史文件 901 稳定留在「未归类」（不蒸发），且不在「财务档案」复活
    const finalTree = useOrganizeStore.getState().finalTree
    const finNode = finalTree.find(n => n.name === '财务档案')
    const unclassifiedNode = finalTree.find(n => n.name === '未归类')
    expect(finNode?.files.some((f: any) => (f.fileId ?? f.id) === 901)).toBe(false)
    expect(unclassifiedNode?.files.some((f: any) => (f.fileId ?? f.id) === 901)).toBe(true)
    expect(unclassifiedNode?.files.some((f: any) => (f.fileId ?? f.id) === 902)).toBe(true)
  })

  it('删除含历史文件的目录后拖动滑块重塑，被删目录名下历史文件必须稳定留在「未归类」不蒸发', async () => {
    const historyFile = {
      id: 911,
      fileId: 911,
      fileFingerprint: 'fp-hist-911',
      name: '历史设计稿.psd',
      relativePath: '历史设计稿.psd'
    }
    const newFile = {
      id: 912,
      fileId: 912,
      fileFingerprint: 'fp-new-912',
      name: '新增文档.docx',
      relativePath: '新增文档.docx'
    }

    const baseTree: VirtualDirectoryNode[] = [
      {
        name: '设计素材',
        parent: null,
        fileCount: 1,
        totalSize: 0,
        subdirectories: [],
        files: [historyFile]
      },
      {
        name: '综合文档',
        parent: null,
        fileCount: 1,
        totalSize: 0,
        subdirectories: [],
        files: [newFile]
      },
      {
        name: '未归类',
        parent: null,
        fileCount: 0,
        totalSize: 0,
        subdirectories: [],
        files: []
      }
    ]

    useOrganizeStore.setState({
      stage: 'done',
      draftTree: baseTree,
      finalTree: baseTree,
      rawMatches: {
        912: [{ path: '综合文档', score: 0.8 }]
      },
      filesMap: { 912: newFile },
      preservedExistingFilesByPath: {
        设计素材: [historyFile]
      }
    })

    const { result } = renderHook(() =>
      useOrganizeTree({
        allWorkspaceFiles: [historyFile, newFile],
        incrementalVdId: null,
        setIncrementalVdId: vi.fn(),
        currentVDir: null,
        setCurrentVDir: vi.fn(),
        setIncrementalFiles: vi.fn()
      })
    )

    // 1. 删除含历史文件的「设计素材」目录
    await act(async () => {
      await result.current.executeDeleteTreeNode('设计素材', '设计素材')
    })

    const stateAfterDelete = useOrganizeStore.getState()
    expect(stateAfterDelete.preservedExistingFilesByPath['设计素材']).toBeUndefined()
    expect(stateAfterDelete.filesMap['911']).toEqual(historyFile)
    expect(stateAfterDelete.userPinnedFileMap.get('911')).toEqual(['未归类'])

    // 2. 渲染 DoneView 并拖动及格线滑块触发内存重塑
    const { container } = render(
      <DoneView
        tree={useOrganizeStore.getState().finalTree}
        organizeMode="incremental-organize"
        options={{
          allowCreateNew: false,
          flattenToRoot: false,
          skipEmptyDirs: false,
          deduplicateFiles: false
        }}
        onReorganize={vi.fn()}
        onRescue={vi.fn()}
        hasRescueFailed={false}
        draft={null}
        candidate={null}
        setOptions={vi.fn()}
      />
    )

    const sliders = container.querySelectorAll('input[type="range"]')
    expect(sliders.length).toBe(2)
    fireEvent.change(sliders[0], { target: { value: '0.6' } })

    // 3. 验证「设计素材」不复活，且其历史文件 911 稳定留在「未归类」不蒸发
    const finalTree = useOrganizeStore.getState().finalTree
    expect(finalTree.find(n => n.name === '设计素材')).toBeUndefined()
    const unclassifiedNode = finalTree.find(n => n.name === '未归类')
    expect(unclassifiedNode?.files.some((f: any) => (f.fileId ?? f.id) === 911)).toBe(true)
    const docNode = finalTree.find(n => n.name === '综合文档')
    expect(docNode?.files.some((f: any) => (f.fileId ?? f.id) === 912)).toBe(true)
  })
})
