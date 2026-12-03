// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { DimensionTreeSidebar } from '../DimensionTreeSidebar'
import { DimensionGroup } from '@firefly/types'

// Mock ResizeObserver
global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

global.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

if (typeof window.PointerEvent === 'undefined') {
  ;(window as any).PointerEvent = class PointerEvent extends MouseEvent {}
}

;(window as any).electronAPI = {
  utils: {
    isPathEqual: (a: string, b: string) => a === b,
    normalizePath: (p: string) => p
  }
}

describe('DimensionTreeSidebar 树形引导线（showLine）与层级连线完整性测试', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('验证展开父标签时子级节点渲染祖先贯穿线（ancestor-v-line）与父级折角引导线，消除断裂', () => {
    // 构造类似用户场景的父子树形数据：
    // Group: 内容标签 (id: 28)
    //   - in (level 1, cluster parent, 3 children: executing, howto, interface)
    //   - ha (level 1, cluster parent, 3 children: character, flowchart, author)
    //   - mi (level 1, cluster parent, 1 child: xiaomi)
    const dimensionGroups: DimensionGroup[] = [
      {
        id: 28,
        name: '内容标签',
        code: 'builtin.content_tags',
        level: 0,
        tags: [
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'in',
            code: 'builtin.content_tags.cluster_in',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_in',
            level: 1,
            fileCount: 2,
            viaParentCode: 'builtin.content_tags',
            parentCodes: ['builtin.content_tags'],
            meta: { isClusterNode: true }
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'executing',
            code: 'tag_executing',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_in/tag_executing',
            level: 2,
            fileCount: 1,
            viaParentCode: 'builtin.content_tags.cluster_in',
            parentCodes: ['builtin.content_tags.cluster_in']
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'HOW-TO make Vin',
            code: 'tag_howto',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_in/tag_howto',
            level: 2,
            fileCount: 1,
            viaParentCode: 'builtin.content_tags.cluster_in',
            parentCodes: ['builtin.content_tags.cluster_in']
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'interface',
            code: 'tag_interface',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_in/tag_interface',
            level: 2,
            fileCount: 1,
            viaParentCode: 'builtin.content_tags.cluster_in',
            parentCodes: ['builtin.content_tags.cluster_in']
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'ha',
            code: 'builtin.content_tags.cluster_ha',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_ha',
            level: 1,
            fileCount: 3,
            viaParentCode: 'builtin.content_tags',
            parentCodes: ['builtin.content_tags'],
            meta: { isClusterNode: true }
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'character',
            code: 'tag_char',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_ha/tag_char',
            level: 2,
            fileCount: 1,
            viaParentCode: 'builtin.content_tags.cluster_ha',
            parentCodes: ['builtin.content_tags.cluster_ha']
          }
        ]
      }
    ]

    const { container } = render(
      <DimensionTreeSidebar dimensionGroups={dimensionGroups} storageKey="test_tree_lines" />
    )

    // 检查是否有节点渲染
    const nodes = screen.getAllByTestId('dimension-tree-node')
    expect(nodes.length).toBeGreaterThan(0)

    // 找到 in 节点
    const inNode = nodes.find(n => n.getAttribute('data-node-id')?.includes('cluster_in'))
    expect(inNode).toBeDefined()

    // in 节点应具备折角引导线（从展开图标引向子级轴心，且 bottom: 0 避免高分屏裂缝）
    const cornerLine = inNode!.querySelector('[data-testid="corner-guide-h-line"]') as HTMLElement
    expect(cornerLine).not.toBeNull()
    expect(cornerLine.style.bottom).toBe('0px')

    // 找到 executing 子节点（depth 1）
    const executingNode = nodes.find(n => n.getAttribute('data-node-id')?.includes('tag_executing'))
    expect(executingNode).toBeDefined()

    // executing 子节点应该有贯穿祖先线（left: 8px）连接至其父节点同层兄弟（ha）
    const ancestorLines = executingNode!.querySelectorAll('.border-l')
    expect(ancestorLines.length).toBeGreaterThanOrEqual(1)

    // 验证不存在非法的 CSS 字符串 hsl(var(--muted-foreground) / 0.38)
    const allDivs = container.querySelectorAll('div')
    for (const d of allDivs) {
      expect(d.style.backgroundImage).not.toContain('hsl(var(--muted-foreground)')
    }
  })

  it('AC-4：clusterRole=group 的共享 L1 容器右键不弹出微调菜单，末级 leaf L2 正常弹出且溢出折叠桶禁用复选框', () => {
    const l1Code = 'builtin.content_tags.cluster_visual'
    const l2Code = 'builtin.content_tags.cluster_visual_gear'
    const flatOrphans = Array.from({ length: 10 }, (_, i) => ({
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: `长尾孤儿_${i + 1}`,
      code: `_ext.tail_${i + 1}`,
      codePath: `/builtin.content_tags/_ext.tail_${i + 1}`,
      level: 1,
      fileCount: 1,
      viaParentCode: 'builtin.content_tags',
      parentCodes: ['builtin.content_tags']
    }))

    const dimensionGroups: DimensionGroup[] = [
      {
        id: 28,
        name: '内容标签',
        code: 'builtin.content_tags',
        level: 0,
        metadata: { flag: { isPanDimension: true } },
        tags: [
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '视觉创作',
            code: l1Code,
            codePath: `/builtin.content_tags/${l1Code}`,
            level: 1,
            fileCount: 5,
            viaParentCode: 'builtin.content_tags',
            parentCodes: ['builtin.content_tags'],
            meta: { isClusterNode: true, clusterRole: 'group', clusterDepth: 1 }
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '摄影器材',
            code: l2Code,
            codePath: `/builtin.content_tags/${l1Code}/${l2Code}`,
            level: 2,
            fileCount: 5,
            viaParentCode: l1Code,
            parentCodes: [l1Code],
            meta: { isClusterNode: true, clusterRole: 'leaf', clusterDepth: 2, clusterId: 'c_l2' }
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '单反相机',
            code: '_ext.dslr',
            codePath: `/builtin.content_tags/${l1Code}/${l2Code}/_ext.dslr`,
            level: 3,
            fileCount: 3,
            viaParentCode: l2Code,
            parentCodes: [l2Code]
          },
          ...flatOrphans
        ]
      }
    ]

    render(
      <DimensionTreeSidebar
        dimensionGroups={dimensionGroups}
        isExportMode={true}
        storageKey="test_cluster_role_gating"
      />
    )

    const nodes = screen.getAllByTestId('dimension-tree-node')
    const l1Node = nodes.find(n => n.getAttribute('data-concept-code') === l1Code)!
    const l2Node = nodes.find(n => n.getAttribute('data-concept-code') === l2Code)!
    const overflowNode = nodes.find(n =>
      n.getAttribute('data-concept-code')?.includes('.overflow_bucket')
    )!

    expect(l1Node).toBeDefined()
    expect(l2Node).toBeDefined()
    expect(overflowNode).toBeDefined()
    // 溢出桶不渲染复选框
    expect(overflowNode.querySelector('[data-testid="node-checkbox"]')).toBeNull()

    // 右键 L1 (clusterRole: 'group') 不弹出聚类微调菜单
    fireEvent.contextMenu(l1Node.querySelector('[data-testid="node-button"]')!)
    expect(screen.queryByTestId('pan-cluster-context-menu')).toBeNull()

    // 右键 L2 (clusterRole: 'leaf') 正常弹出聚类微调菜单
    fireEvent.contextMenu(l2Node.querySelector('[data-testid="node-button"]')!)
    expect(screen.queryByTestId('pan-cluster-context-menu')).not.toBeNull()
  })
})
