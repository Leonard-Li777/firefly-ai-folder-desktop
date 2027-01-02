import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { VirtualDirectoryNode } from '@firefly/types'
import { DoneView } from '../components/DoneView'
import { SmartClusteringView } from '../components/SmartClusteringView'
import { OrganizeLeftFilePane } from '../components/OrganizeLeftFilePane'
import {
  OrganizeInlinePreviewPane,
  isSameOrganizeFile,
  resolveOrganizeFilePath
} from '../components/OrganizeInlinePreviewPane'
import { ViewVisibilityContext } from '../../../../lib/view-visibility'

vi.mock('@app/languages', () => ({
  t: (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.split(`{${k}}`).join(String(params[k]))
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
          res = res.split(`{${k}}`).join(String(params[k]))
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
    getConfigValue: () => 'local'
  })
  mockStore.getState = () => ({
    getConfigValue: () => 'local',
    openSettings: vi.fn()
  })
  return {
    useSettingsStore: mockStore
  }
})

vi.mock('../../../common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn()
  }
}))

// 保留真实 direction/storageKey 属性以验证垂直可拖拽分栏
vi.mock('@/renderer/components/common/SplitPane', () => ({
  SplitPane: ({ direction, storageKey, sections }: any) => (
    <div
      data-testid={`split-pane-${storageKey}`}
      data-direction={direction}
      data-storage-key={storageKey}
    >
      {sections.map((s: any) => (
        <div key={s.id} data-section-id={s.id} data-collapsed={s.collapsed ? 'true' : 'false'}>
          {s.collapsed ? null : s.content}
        </div>
      ))}
    </div>
  )
}))

vi.mock('../../FileExplorerLayout', () => ({
  FileExplorerLayout: ({ files, onFileSelect }: any) => (
    <div data-testid="mock-left-file-explorer">
      {files.map((f: any) => (
        <button
          key={f.path || f.id}
          data-testid={`left-file-item-${f.id}`}
          onClick={() => onFileSelect?.(f)}
        >
          {f.smartName || f.name}
        </button>
      ))}
    </div>
  )
}))

vi.mock('../../PreviewToolbar', () => ({
  PreviewToolbar: ({ filePath, fileName, onClose }: any) => (
    <div data-testid="mock-preview-toolbar" data-filepath={filePath} data-filename={fileName}>
      <span>{fileName}</span>
      {onClose && (
        <button data-testid="mock-preview-close" onClick={onClose}>
          close
        </button>
      )}
    </div>
  )
}))

vi.mock('../../PreviewContentLazy', () => ({
  PreviewContent: ({ filePath, fileName, extension }: any) => (
    <div
      data-testid="mock-preview-content"
      data-filepath={filePath}
      data-filename={fileName}
      data-extension={extension}
    />
  )
}))

vi.mock('../../hooks/usePreviewContent', () => ({
  usePreviewContent: () => ({
    showRawText: false,
    setShowRawText: vi.fn(),
    rawTextContent: null,
    isTextLoading: false,
    isTextCapable: false,
    showSwitch: false
  })
}))

vi.mock('../../hooks/useFileMultimodalContent', () => ({
  useFileMultimodalContent: () => ({ multimodalContent: null })
}))

vi.mock('../../hooks/useIsPrivateFile', () => ({
  useIsPrivateFile: () => false
}))

describe('Organize 待整理文件下方统一内嵌文件预览区块', () => {
  const classifiedTreeFile = {
    id: 101,
    fileId: 101,
    fileFingerprint: 'fp-101',
    name: '季度预算.pdf',
    smartName: '2026_季度预算.pdf',
    originalPath: 'D:\\docs\\季度预算.pdf',
    relativePath: '财务/季度预算.pdf'
  }

  const unclassifiedFile = {
    id: 202,
    fileId: 202,
    fileFingerprint: 'fp-202',
    name: '未归类笔记.md',
    smartName: '未归类笔记.md',
    originalPath: 'D:\\docs\\未归类笔记.md',
    relativePath: '未归类/未归类笔记.md'
  }

  const leftPendingFile = {
    id: 303,
    name: '左侧待整理图片.png',
    smartName: '左侧待整理图片.png',
    path: 'D:\\images\\左侧待整理图片.png',
    extension: 'png'
  }

  const mockDoneTree: VirtualDirectoryNode[] = [
    {
      name: '财务',
      parent: null,
      fileCount: 1,
      totalSize: 1024,
      subdirectories: [],
      files: [classifiedTreeFile]
    },
    {
      name: '未归类',
      parent: null,
      fileCount: 1,
      totalSize: 512,
      subdirectories: [],
      files: [unclassifiedFile]
    }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('OrganizeLeftFilePane 应在待整理文件下方渲染垂直可拖拽 SplitPane，DoneView 目录树不再嵌套预览并支持三源联动预览与挂起', () => {
    const TestHost = ({ suspended = false }: { suspended?: boolean }) => {
      const [inspectedFile, setInspectedFile] = React.useState<any | null>(null)
      return (
        <div>
          <OrganizeLeftFilePane
            files={[leftPendingFile]}
            inspectedFile={inspectedFile}
            onInspectedFileChange={setInspectedFile}
            viewMode="list"
            onViewModeChange={vi.fn()}
            showFilteredBadge={false}
            isPreviewSuspended={suspended}
          />
          <DoneView
            tree={mockDoneTree}
            organizeMode="ai-organize"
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
            toOrganizeFiles={[leftPendingFile]}
            inspectedFile={inspectedFile}
            onInspectedFileChange={setInspectedFile}
          />
        </div>
      )
    }

    const { rerender } = render(<TestHost />)

    // DoneView 目录树下方不再存在垂直预览 SplitPane
    expect(screen.queryByTestId('split-pane-organize-done-tree-preview')).not.toBeInTheDocument()

    // 验证左侧待整理文件下方存在垂直 SplitPane，未选中文件时预览分区默认折叠隐藏
    const verticalSplit = screen.getByTestId('split-pane-organize-left-file-preview')
    expect(verticalSplit).toHaveAttribute('data-direction', 'vertical')
    const topSectionChild = verticalSplit.querySelector(
      '[data-section-id="pending-files-top"]'
    )?.firstElementChild
    const previewSection = verticalSplit.querySelector('[data-section-id="organize-file-preview"]')
    expect(topSectionChild).toHaveClass('w-full', 'flex-1', 'min-w-0')
    expect(previewSection).toHaveAttribute('data-collapsed', 'true')
    expect(screen.queryByTestId('organize-inline-preview-empty')).not.toBeInTheDocument()
    expect(screen.queryByTestId('organize-inline-preview-active')).not.toBeInTheDocument()

    // 1. 点击 DoneView 目录树中的文件 -> 左侧待整理文件下方预览分区展开并显示该文件
    fireEvent.click(screen.getByText('2026_季度预算.pdf'))
    expect(previewSection).toHaveAttribute('data-collapsed', 'false')
    expect(screen.getByTestId('organize-inline-preview-active').parentElement).toHaveClass(
      'w-full',
      'flex-1',
      'min-w-0'
    )
    expect(screen.getByTestId('mock-preview-content')).toHaveAttribute(
      'data-filepath',
      'D:\\docs\\季度预算.pdf'
    )

    // 2. 点击右侧未归类列表中的文件 -> 预览切换为未归类文件
    fireEvent.click(screen.getByText('未归类笔记.md'))
    expect(screen.getByTestId('mock-preview-content')).toHaveAttribute(
      'data-filepath',
      'D:\\docs\\未归类笔记.md'
    )

    // 3. 点击左侧待整理文件列表中的文件 -> 预览切换为待整理文件
    fireEvent.click(screen.getByTestId('left-file-item-303'))
    expect(screen.getByTestId('mock-preview-content')).toHaveAttribute(
      'data-filepath',
      'D:\\images\\左侧待整理图片.png'
    )

    // 4. 切至独立阶段（isPreviewSuspended=true）-> 预览立即卸载折叠，避免后台继续播放音视频
    rerender(<TestHost suspended={true} />)
    expect(previewSection).toHaveAttribute('data-collapsed', 'true')
    expect(screen.queryByTestId('organize-inline-preview-active')).not.toBeInTheDocument()

    // 恢复可见后点击关闭预览 -> 预览分区重新折叠隐藏
    rerender(<TestHost suspended={false} />)
    expect(previewSection).toHaveAttribute('data-collapsed', 'false')
    fireEvent.click(screen.getByTestId('mock-preview-close'))
    expect(previewSection).toHaveAttribute('data-collapsed', 'true')
    expect(screen.queryByTestId('organize-inline-preview-active')).not.toBeInTheDocument()
  })

  it('SmartClusteringView 聚类目录树下方不再嵌套预览 SplitPane，点击聚类树文件与待整理文件均在左侧待整理文件下方预览', async () => {
    const clusterNodes: VirtualDirectoryNode[] = [
      {
        name: '财务归档',
        parent: null,
        fileCount: 1,
        totalSize: 1024,
        subdirectories: [],
        files: [classifiedTreeFile]
      }
    ]

    ;(window as any).electronAPI = {
      organizeRealDirectory: {
        smartClusterHac: vi.fn().mockResolvedValue({
          success: true,
          directories: clusterNodes,
          durationMs: 88,
          summary: '共 1 个目录'
        })
      }
    }

    const TestClusterHost = () => {
      const [inspectedFile, setInspectedFile] = React.useState<any | null>(null)
      return (
        <div>
          <OrganizeLeftFilePane
            files={[leftPendingFile]}
            inspectedFile={inspectedFile}
            onInspectedFileChange={setInspectedFile}
            viewMode="list"
            onViewModeChange={vi.fn()}
            showFilteredBadge={false}
          />
          <SmartClusteringView
            workspaceId={1}
            workspaceDirectoryPath="D:\\workspace"
            onSaveVirtualDirectory={vi.fn()}
            inspectedFile={inspectedFile}
            onInspectedFileChange={setInspectedFile}
          />
        </div>
      )
    }

    const { container } = render(<TestClusterHost />)

    // 验证聚类面板不再渲染独立垂直预览 SplitPane，且不限制 max-w-4xl
    expect(
      screen.queryByTestId('split-pane-organize-smart-clustering-tree-preview')
    ).not.toBeInTheDocument()
    expect(container.querySelector('.max-w-4xl')).toBeNull()

    const verticalSplit = screen.getByTestId('split-pane-organize-left-file-preview')
    expect(verticalSplit).toHaveAttribute('data-direction', 'vertical')
    const previewSection = verticalSplit.querySelector('[data-section-id="organize-file-preview"]')
    expect(previewSection).toHaveAttribute('data-collapsed', 'true')
    expect(screen.queryByTestId('organize-inline-preview-active')).not.toBeInTheDocument()

    // 等待聚类目录树渲染后点击树中文件 -> 左侧待整理文件下方预览分区展开
    await waitFor(() => {
      expect(screen.getByText('2026_季度预算.pdf')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('2026_季度预算.pdf'))
    expect(previewSection).toHaveAttribute('data-collapsed', 'false')
    expect(screen.getByTestId('organize-inline-preview-active').parentElement).toHaveClass(
      'w-full',
      'flex-1',
      'min-w-0'
    )
    expect(screen.getByTestId('mock-preview-content')).toHaveAttribute(
      'data-filepath',
      'D:\\docs\\季度预算.pdf'
    )

    // 点击左侧待整理文件列表中的文件 -> 预览切换
    fireEvent.click(screen.getByTestId('left-file-item-303'))
    expect(screen.getByTestId('mock-preview-content')).toHaveAttribute(
      'data-filepath',
      'D:\\images\\左侧待整理图片.png'
    )
  })

  it('OrganizeInlinePreviewPane 在 KeepAlive 隐藏时应挂起预览、无本地路径时应展示降级提示并支持关闭', () => {
    const onClose = vi.fn()
    const { rerender } = render(
      <ViewVisibilityContext.Provider value={false}>
        <OrganizeInlinePreviewPane file={classifiedTreeFile} onClose={onClose} />
      </ViewVisibilityContext.Provider>
    )

    const suspendedEl = screen.getByTestId('organize-inline-preview-suspended')
    expect(suspendedEl).toBeInTheDocument()
    expect(suspendedEl).toHaveClass('w-full', 'flex-1', 'min-w-0')
    expect(screen.queryByTestId('mock-preview-content')).not.toBeInTheDocument()

    rerender(
      <ViewVisibilityContext.Provider value={true}>
        <OrganizeInlinePreviewPane
          file={{ id: 999, name: '孤儿文件.txt' }}
          fallbackFiles={[]}
          onClose={onClose}
        />
      </ViewVisibilityContext.Provider>
    )

    const noPathEl = screen.getByTestId('organize-inline-preview-no-path')
    expect(noPathEl).toBeInTheDocument()
    expect(noPathEl).toHaveClass('w-full', 'flex-1', 'min-w-0')
    fireEvent.click(screen.getByTestId('preview-close-button'))
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(
      <ViewVisibilityContext.Provider value={true}>
        <OrganizeInlinePreviewPane file={classifiedTreeFile} onClose={onClose} />
      </ViewVisibilityContext.Provider>
    )
    expect(screen.getByTestId('organize-inline-preview-active').parentElement).toHaveClass(
      'w-full',
      'flex-1',
      'min-w-0'
    )
  })

  it('isSameOrganizeFile 与 resolveOrganizeFilePath 应保持原生路径语义、兼容数字/字符串 ID 且忽略空串 ID', () => {
    expect(resolveOrganizeFilePath({ originalPath: 'D:\\a\\b.txt' })).toBe('D:\\a\\b.txt')
    expect(isSameOrganizeFile({ fileId: 101 }, { id: '101' })).toBe(true)
    expect(isSameOrganizeFile({ id: '' }, { id: '' })).toBe(false)
    expect(isSameOrganizeFile({ fileId: '   ' }, { id: '   ' })).toBe(false)
    expect(isSameOrganizeFile({ path: 'D:\\a\\b.txt' }, { originalPath: 'D:\\a\\b.txt' })).toBe(
      true
    )
    // 比较层严禁做 / 与 \ 分隔符归一化
    expect(isSameOrganizeFile({ path: 'D:\\a\\b.txt' }, { originalPath: 'D:/a/b.txt' })).toBe(false)
  })
})
