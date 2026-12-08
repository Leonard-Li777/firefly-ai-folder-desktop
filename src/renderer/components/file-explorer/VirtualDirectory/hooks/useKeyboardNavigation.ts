import React, { useMemo, useCallback } from 'react'
import { getFileNameFromPath } from '@firefly/shared'
import { VirtualDirectoryNode } from '@firefly/types'

/** 原生路径安全比较（禁止比较层做分隔符归一化） */
function isPathEqualSafe(p1: string, p2: string): boolean {
  const fn = window.electronAPI?.utils?.isPathEqual
  return fn ? fn(p1, p2) : p1 === p2
}

interface UseKeyboardNavigationProps {
  treeData: VirtualDirectoryNode[]
  rootNode?: VirtualDirectoryNode | null
  expandedKeys: Set<string>
  activeItem: any | null
  onSelectVirtualFile: (fileNode: any, parentNode?: VirtualDirectoryNode | null | 'ROOT') => void
  onSelectVirtualDirectory: (dirNode: VirtualDirectoryNode) => void
  fileListFiles: any[]
}

export const findParentDirectoryForFile = (
  nodes: VirtualDirectoryNode[],
  rootNode: VirtualDirectoryNode | null | undefined,
  fileNode: any
): VirtualDirectoryNode | null | 'ROOT' => {
  const filePath = fileNode.originalPath || fileNode.path
  const fileId = fileNode.fileId || fileNode.id

  if (rootNode?.rootFiles) {
    const isRootFile = rootNode.rootFiles.some((f: any) => {
      if (fileId && (f.fileId === fileId || f.id === fileId)) return true
      if (filePath && f.originalPath && isPathEqualSafe(f.originalPath, filePath)) return true
      return false
    })
    if (isRootFile) return 'ROOT'
  }

  const searchSubdirs = (dirList: VirtualDirectoryNode[]): VirtualDirectoryNode | null => {
    for (const node of dirList) {
      if (node.files) {
        const match = node.files.some((f: any) => {
          if (fileId && (f.fileId === fileId || f.id === fileId)) return true
          if (filePath && f.originalPath && isPathEqualSafe(f.originalPath, filePath)) return true
          return false
        })
        if (match) return node
      }
      if (node.subdirectories) {
        const found = searchSubdirs(node.subdirectories)
        if (found) return found
      }
    }
    return null
  }

  return searchSubdirs(nodes)
}

export const useKeyboardNavigation = ({
  treeData,
  rootNode,
  expandedKeys,
  activeItem,
  onSelectVirtualFile,
  onSelectVirtualDirectory,
  fileListFiles
}: UseKeyboardNavigationProps) => {
  // 将树节点扁平化为可见的有序列表（按展开状态），用于键盘导航
  const flatVisibleNodes = useMemo(() => {
    const result: any[] = []
    const traverse = (nodes: VirtualDirectoryNode[]) => {
      for (const node of nodes) {
        result.push(node)
        const key = `dir-${node.name}`
        if (expandedKeys.has(key) && node.subdirectories) {
          traverse(node.subdirectories)
        }
        // 展开状态下也加入文件（与 VirtualDirectorySidebar 保持一致，保留 _rawName / _rawSmartName）
        if (expandedKeys.has(key) && node.files) {
          for (const f of node.files) {
            result.push({
              ...f,
              isFile: true,
              _rawName: f.name,
              _rawSmartName: f.smartName,
              name: f.smartName || f.name || getFileNameFromPath(f.originalPath) || 'unknown',
              subdirectories: [],
              files: []
            })
          }
        }
      }
    }
    traverse(treeData)
    return result
  }, [treeData, expandedKeys])

  // 树目录键盘导航处理（纯选区派发，分栏预览交由 FileExplorerLayout 单一驱动源同步）
  const handleTreeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      if (flatVisibleNodes.length === 0) return

      e.preventDefault()

      // 找到当前 activeItem 在扁平列表中的索引
      let currentIndex = -1
      if (activeItem) {
        currentIndex = flatVisibleNodes.findIndex(node => {
          if ((node as any).isFile) {
            const p1 = (node as any).originalPath
            const p2 = (activeItem as any).originalPath
            return p1 && p2 ? isPathEqualSafe(p1, p2) : p1 === p2
          }
          return node === activeItem
        })
      }

      let nextIndex: number
      if (e.key === 'ArrowDown') {
        nextIndex = currentIndex < flatVisibleNodes.length - 1 ? currentIndex + 1 : 0
      } else {
        nextIndex = currentIndex > 0 ? currentIndex - 1 : flatVisibleNodes.length - 1
      }

      const nextNode = flatVisibleNodes[nextIndex]
      if (!nextNode) return

      if ((nextNode as any).isFile) {
        const parentRes = findParentDirectoryForFile(treeData, rootNode, nextNode)
        // 优先从 fileListFiles 中命中已归一化文件对象，未命中时交由 onSelectVirtualFile 统一归一化
        const origPath = (nextNode as any).originalPath
        const matchedFile = origPath
          ? fileListFiles.find(f => f.path && isPathEqualSafe(f.path, origPath))
          : undefined
        onSelectVirtualFile(matchedFile ?? nextNode, parentRes)
      } else {
        onSelectVirtualDirectory(nextNode)
      }
    },
    [
      activeItem,
      flatVisibleNodes,
      fileListFiles,
      treeData,
      rootNode,
      onSelectVirtualFile,
      onSelectVirtualDirectory
    ]
  )

  return {
    flatVisibleNodes,
    handleTreeKeyDown
  }
}
