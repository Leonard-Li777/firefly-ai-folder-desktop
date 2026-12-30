import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { VDirTree } from '../components/VDirTree'
import type { VirtualDirectoryNode } from '@firefly/types'

vi.mock('@app/languages', () => ({
  t: (s: string, params?: Record<string, any>) => {
    if (!params) return s
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), s)
  },
  default: { activeLanguage: 'zh-CN' }
}))

vi.mock('../../../../stores/virtual-directory-store', () => ({
  useVirtualDirectoryStore: (selector: any) =>
    selector({
      currentWorkspaceDirectory: { workspace_config: {} }
    })
}))

function buildLargeTree(fileCount: number): VirtualDirectoryNode[] {
  const leafFiles = Array.from({ length: fileCount }, (_, i) => ({
    id: i + 1,
    fileId: i + 1,
    name: `file_${i + 1}.txt`,
    smartName: `文档_${i + 1}.txt`,
    originalPath: `D:/ws/file_${i + 1}.txt`
  })) as any[]

  return [
    {
      name: '工作资料',
      files: [],
      fileCount,
      subdirectories: [
        {
          name: '合同归档',
          files: leafFiles,
          fileCount,
          subdirectories: []
        }
      ]
    } as any
  ]
}

describe('VDirTree 虚拟化与大树默认折叠策略 (Ticket 01)', () => {
  it('10,000 文件场景下 DOM 渲染行数恒定 < 100 且首屏默认折叠叶子目录', () => {
    const nodes = buildLargeTree(10000)
    const start = performance.now()
    const { container, getByText, queryByText } = render(<VDirTree nodes={nodes} />)
    const elapsed = performance.now() - start

    // 非叶子目录“工作资料”已展开（可见子目录“合同归档”），叶子目录“合同归档”默认收起（不展开万条文件）
    expect(getByText('工作资料')).toBeInTheDocument()
    expect(getByText('合同归档')).toBeInTheDocument()
    expect(queryByText('文档_1.txt')).toBeNull()

    // 手动展开叶子目录后，10,000 文件经虚拟化窗口裁剪，挂载 DOM 行数仍严格 < 100
    const leafItem = container.querySelector('[data-tree-key="工作资料/合同归档"]')
    expect(leafItem).toBeTruthy()
    fireEvent.doubleClick(leafItem!)

    const renderedRows = container.querySelectorAll('[role="treeitem"]')
    expect(renderedRows.length).toBeGreaterThan(5)
    expect(renderedRows.length).toBeLessThan(100)
    // 宽松保护 CI/Windows 环境波动，首屏挂载极快
    expect(elapsed).toBeLessThan(1500)
  })

  it('键盘 ArrowDown / ArrowUp 导航切换逻辑 activeKey 且不丢焦点', () => {
    const nodes: VirtualDirectoryNode[] = [
      {
        name: '目录A',
        files: [
          { id: 1, fileId: 1, name: 'a.txt', smartName: 'a.txt', originalPath: 'D:/a.txt' }
        ] as any,
        fileCount: 1,
        subdirectories: []
      } as any,
      {
        name: '目录B',
        files: [],
        fileCount: 0,
        subdirectories: []
      } as any
    ]

    const { container } = render(<VDirTree nodes={nodes} />)
    const treeEl = container.querySelector('[role="tree"]') as HTMLElement
    expect(treeEl).toBeTruthy()

    fireEvent.keyDown(treeEl, { key: 'ArrowDown' })
    expect(container.querySelector('[data-tree-key="目录A"]')?.getAttribute('aria-selected')).toBe(
      'true'
    )

    fireEvent.keyDown(treeEl, { key: 'ArrowDown' })
    const selectedAfterSecondDown = container.querySelectorAll(
      '[role="treeitem"][aria-selected="true"]'
    )
    expect(selectedAfterSecondDown.length).toBe(1)

    fireEvent.keyDown(treeEl, { key: 'ArrowUp' })
    expect(container.querySelector('[data-tree-key="目录A"]')?.getAttribute('aria-selected')).toBe(
      'true'
    )
  })

  it('目录节点应在目录名紧右侧渲染文件总计数与增量 +N 徽标', () => {
    const nodes: VirtualDirectoryNode[] = [
      {
        name: '工作文档',
        files: [],
        fileCount: 12,
        subdirectories: []
      } as any,
      {
        name: '参考图片',
        files: [
          { id: 1, fileId: 1, name: 'new.jpg', smartName: 'new.jpg', originalPath: 'D:/new.jpg' }
        ],
        fileCount: 5,
        batchNewCount: 1,
        subdirectories: []
      } as any
    ]

    const { getByText } = render(<VDirTree nodes={nodes} />)

    const docLabel = getByText('工作文档').parentElement
    expect(docLabel?.textContent).toContain('12 个文件')

    const picLabel = getByText('参考图片').parentElement
    expect(picLabel?.textContent).toContain('5 个文件')
    expect(picLabel?.textContent).toContain('+1')
  })
})
