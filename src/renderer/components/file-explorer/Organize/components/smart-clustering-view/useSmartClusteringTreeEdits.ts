import React, { useCallback } from 'react'
import { VirtualDirectoryNode } from '@firefly/types'
import { t } from '@app/languages'
import { toast } from '../../../../common/Toast'
import { isUnclassifiedNodeName } from '../../utils/helpers'
import {
  UserAddedDirectoryItem,
  UserMovedFileItem,
  getNodeKey,
  getFileUniqueId
} from '../../utils/reconcile-clustering'

export interface UseSmartClusteringTreeEditsParams {
  tree: VirtualDirectoryNode[]
  setTree: React.Dispatch<React.SetStateAction<VirtualDirectoryNode[]>>
  setIsTreeDirty: React.Dispatch<React.SetStateAction<boolean>>
  maxDepthRef: React.MutableRefObject<number>
  maxRootDirectoriesRef: React.MutableRefObject<number>
  maxSubdirectoriesRef: React.MutableRefObject<number>
  lastCommittedParamsRef: React.MutableRefObject<{
    maxDepth: number
    maxRootDirectories: number
    maxSubdirectories: number
    [key: string]: any
  }>
  setMaxDepth: React.Dispatch<React.SetStateAction<number>>
  setMaxRootDirectories: React.Dispatch<React.SetStateAction<number>>
  setMaxSubdirectories: React.Dispatch<React.SetStateAction<number>>
}

/**
 * 智能聚类树手动微调账本与内联编辑 Hook：
 * 维护增/删/改/拖拽固定四类用户意图记忆，供滑块或提示词重算时无损融合。
 */
export function useSmartClusteringTreeEdits({
  tree,
  setTree,
  setIsTreeDirty,
  maxDepthRef,
  maxRootDirectoriesRef,
  maxSubdirectoriesRef,
  lastCommittedParamsRef,
  setMaxDepth,
  setMaxRootDirectories,
  setMaxSubdirectories
}: UseSmartClusteringTreeEditsParams) {
  const userAddedDirsRef = React.useRef<UserAddedDirectoryItem[]>([])
  const userDeletedDirsRef = React.useRef<Set<string>>(new Set())
  const userRenamedDirsRef = React.useRef<Map<string, string>>(new Map())
  const userMovedFilesRef = React.useRef<Map<string, UserMovedFileItem>>(new Map())
  const userMovedSourceRef = React.useRef<Map<string, string>>(new Map())

  const hasEditCustomizations = useCallback(() => {
    return (
      userAddedDirsRef.current.length > 0 ||
      userDeletedDirsRef.current.size > 0 ||
      userRenamedDirsRef.current.size > 0 ||
      userMovedFilesRef.current.size > 0
    )
  }, [])

  const clearEditLedger = useCallback(() => {
    userAddedDirsRef.current = []
    userDeletedDirsRef.current.clear()
    userRenamedDirsRef.current.clear()
    userMovedFilesRef.current.clear()
    userMovedSourceRef.current.clear()
    setIsTreeDirty(false)
  }, [setIsTreeDirty])

  // 目录树内联节点重命名（变更即置 isTreeDirty = true）
  const handleRenameNode = useCallback(
    (nodeKey: string, newName: string) => {
      const trimmed = newName.trim()
      if (!trimmed) return

      if (trimmed.includes('/') || trimmed.includes('\\')) {
        toast.warning(t('目录名称不能包含斜杠字符'))
        return
      }

      // 1. 如果该节点是用户自定义新建的目录
      const addedItemIndex = userAddedDirsRef.current.findIndex(item => {
        const itemKey = item.parentKey ? `${item.parentKey}/${item.name}` : item.name
        return itemKey === nodeKey
      })

      if (addedItemIndex !== -1) {
        const addedItem = userAddedDirsRef.current[addedItemIndex]
        const oldItemKey = addedItem.parentKey
          ? `${addedItem.parentKey}/${addedItem.name}`
          : addedItem.name
        const newItemKey = addedItem.parentKey ? `${addedItem.parentKey}/${trimmed}` : trimmed

        addedItem.name = trimmed
        addedItem.node.name = trimmed

        for (const item of userAddedDirsRef.current) {
          if (item.parentKey === oldItemKey) {
            item.parentKey = newItemKey
          } else if (item.parentKey.startsWith(`${oldItemKey}/`)) {
            item.parentKey = item.parentKey.replace(oldItemKey, newItemKey)
          }
        }

        for (const [fId, pItem] of userMovedFilesRef.current.entries()) {
          if (pItem.targetNodeKey === oldItemKey) {
            userMovedFilesRef.current.set(fId, { ...pItem, targetNodeKey: newItemKey })
          } else if (pItem.targetNodeKey.startsWith(`${oldItemKey}/`)) {
            userMovedFilesRef.current.set(fId, {
              ...pItem,
              targetNodeKey: pItem.targetNodeKey.replace(oldItemKey, newItemKey)
            })
          }
        }
      } else {
        // 2. 如果是 AI 聚类生成的目录，做反向溯源与键名归一化（支持连续重命名）
        let rawKey = nodeKey
        for (const [orig, mapped] of userRenamedDirsRef.current.entries()) {
          if (mapped === nodeKey || orig === nodeKey) {
            rawKey = orig
            break
          }
        }

        userRenamedDirsRef.current.set(rawKey, trimmed)

        for (const [fId, pItem] of userMovedFilesRef.current.entries()) {
          if (pItem.targetNodeKey === nodeKey) {
            userMovedFilesRef.current.set(fId, { ...pItem, targetNodeKey: trimmed })
          } else if (pItem.targetNodeKey.startsWith(`${nodeKey}/`)) {
            userMovedFilesRef.current.set(fId, {
              ...pItem,
              targetNodeKey: pItem.targetNodeKey.replace(nodeKey, trimmed)
            })
          }
        }

        for (const item of userAddedDirsRef.current) {
          if (item.parentKey === nodeKey) {
            item.parentKey = trimmed
          } else if (item.parentKey.startsWith(`${nodeKey}/`)) {
            item.parentKey = item.parentKey.replace(nodeKey, trimmed)
          }
        }
      }

      const updateNodes = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
        return nodes.map(node => {
          const curKey = getNodeKey(node)
          if (curKey === nodeKey) {
            return { ...node, name: trimmed }
          }
          if (node.subdirectories && node.subdirectories.length > 0) {
            return { ...node, subdirectories: updateNodes(node.subdirectories) }
          }
          return node
        })
      }
      setTree(prev => updateNodes(prev))
      setIsTreeDirty(true)
    },
    [setTree, setIsTreeDirty]
  )

  const handleDeleteNode = useCallback(
    (nodeKey: string) => {
      // 1. 判断是否属于用户自定义新建的目录
      const isAddedNode = userAddedDirsRef.current.some(item => {
        const itemKey = item.parentKey ? `${item.parentKey}/${item.name}` : item.name
        return itemKey === nodeKey || itemKey.startsWith(`${nodeKey}/`)
      })

      if (isAddedNode) {
        // 自定义目录直接从 addedNodes 移除，不进入 deletedNodeKeys 黑名单（防误杀同名 AI 簇）
        userAddedDirsRef.current = userAddedDirsRef.current.filter(item => {
          const itemKey = item.parentKey ? `${item.parentKey}/${item.name}` : item.name
          return itemKey !== nodeKey && !itemKey.startsWith(`${nodeKey}/`)
        })
      } else {
        userDeletedDirsRef.current.add(nodeKey)
      }

      // 2. 清理重命名映射
      userRenamedDirsRef.current.delete(nodeKey)
      for (const [origKey, val] of userRenamedDirsRef.current.entries()) {
        if (val === nodeKey || origKey === nodeKey || origKey.startsWith(`${nodeKey}/`)) {
          userRenamedDirsRef.current.delete(origKey)
        }
      }

      // 3. 级联清理指向该目录及其子树的所有 pinnedFiles 记录
      for (const [fId, item] of userMovedFilesRef.current.entries()) {
        if (item.targetNodeKey === nodeKey || item.targetNodeKey.startsWith(`${nodeKey}/`)) {
          userMovedFilesRef.current.delete(fId)
        }
      }

      const filterNodes = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
        return nodes
          .filter(node => getNodeKey(node) !== nodeKey)
          .map(node => {
            if (node.subdirectories && node.subdirectories.length > 0) {
              return { ...node, subdirectories: filterNodes(node.subdirectories) }
            }
            return node
          })
      }
      setTree(prev => filterNodes(prev))
      setIsTreeDirty(true)
    },
    [setTree, setIsTreeDirty]
  )

  const handleAddSubdir = useCallback(
    (parentKey: string, subdirName: string) => {
      const trimmed = subdirName.trim()
      if (!trimmed) return

      if (trimmed.includes('/') || trimmed.includes('\\')) {
        toast.warning(t('目录名称不能包含斜杠字符'))
        return
      }

      let adjustedSlider = false

      const isSentinel = (node: VirtualDirectoryNode) =>
        !!(node as any).isUnclassified || isUnclassifiedNodeName(node.name)

      if (!parentKey) {
        const currentBusinessRoots = tree.filter(n => !isSentinel(n)).length
        if (currentBusinessRoots >= 100) {
          toast.warning(t('已达到最大目录数量上限'))
          return
        }

        const newRootsCount = currentBusinessRoots + 1
        if (newRootsCount > maxRootDirectoriesRef.current) {
          const nextVal = Math.min(100, newRootsCount)
          setMaxRootDirectories(nextVal)
          maxRootDirectoriesRef.current = nextVal
          lastCommittedParamsRef.current.maxRootDirectories = nextVal
          adjustedSlider = true
        }

        const newRoot: VirtualDirectoryNode = {
          name: trimmed,
          parent: null,
          fileCount: 0,
          totalSize: 0,
          files: [],
          subdirectories: []
        }

        userAddedDirsRef.current.push({
          parentKey: '',
          name: trimmed,
          node: newRoot
        })

        setTree(prev => [...prev, newRoot])
        setIsTreeDirty(true)

        if (adjustedSlider) {
          toast.info(t('已自动调整滑块目录数量以适应新增加的目录'))
        }
        return
      }

      let currentSubCount = 0
      const findParentSubCount = (nodes: VirtualDirectoryNode[]) => {
        for (const node of nodes) {
          const curKey = getNodeKey(node)
          if (curKey === parentKey) {
            currentSubCount = (node.subdirectories || []).filter(s => !isSentinel(s)).length
            return
          }
          if (node.subdirectories && node.subdirectories.length > 0) {
            findParentSubCount(node.subdirectories)
          }
        }
      }
      findParentSubCount(tree)

      const targetDepth = parentKey.split('/').length + 1
      if (targetDepth > 10) {
        toast.warning(t('已达到最大目录层级上限'))
        return
      }
      if (currentSubCount >= 100) {
        toast.warning(t('已达到最大目录数量上限'))
        return
      }

      const newSubCount = currentSubCount + 1
      if (newSubCount > maxSubdirectoriesRef.current) {
        const nextVal = Math.min(100, newSubCount)
        setMaxSubdirectories(nextVal)
        maxSubdirectoriesRef.current = nextVal
        lastCommittedParamsRef.current.maxSubdirectories = nextVal
        adjustedSlider = true
      }

      if (targetDepth > maxDepthRef.current) {
        const nextDepth = Math.min(10, targetDepth)
        setMaxDepth(nextDepth)
        maxDepthRef.current = nextDepth
        lastCommittedParamsRef.current.maxDepth = nextDepth
      }

      const newSub: VirtualDirectoryNode = {
        name: trimmed,
        parent: parentKey,
        fileCount: 0,
        totalSize: 0,
        files: [],
        subdirectories: []
      }

      userAddedDirsRef.current.push({
        parentKey,
        name: trimmed,
        node: newSub
      })

      const insertSubdir = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
        return nodes.map(node => {
          const curKey = getNodeKey(node)
          if (curKey === parentKey) {
            return {
              ...node,
              subdirectories: [...(node.subdirectories || []), newSub]
            }
          }
          if (node.subdirectories && node.subdirectories.length > 0) {
            return { ...node, subdirectories: insertSubdir(node.subdirectories) }
          }
          return node
        })
      }

      setTree(prev => insertSubdir(prev))
      setIsTreeDirty(true)

      if (adjustedSlider) {
        toast.info(t('已自动调整滑块目录数量以适应新增加的目录'))
      }
    },
    [
      tree,
      maxDepthRef,
      maxRootDirectoriesRef,
      maxSubdirectoriesRef,
      lastCommittedParamsRef,
      setMaxDepth,
      setMaxRootDirectories,
      setMaxSubdirectories,
      setTree,
      setIsTreeDirty
    ]
  )

  const handleMoveNodeOrFile = useCallback(
    (source: any, targetNodeKey: string) => {
      if (source?.type !== 'file' || !source.file) return
      const movedFileId = getFileUniqueId(source.file)

      setTree(prev => {
        let targetFile: any = null
        let inserted = false
        let foundSrcKey: string | null = null

        const isSameMovedFile = (f: any): boolean => {
          if (movedFileId) {
            return getFileUniqueId(f) === movedFileId
          }
          return f === source.file
        }

        const removeFromAll = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
          return nodes.map(node => {
            let files = node.files || []
            const found = files.find(isSameMovedFile)
            if (found) {
              targetFile = found
              const srcKey = getNodeKey(node)
              if (srcKey && !foundSrcKey) {
                foundSrcKey = srcKey
              }
              files = files.filter(f => !isSameMovedFile(f))
            }
            const subdirs = node.subdirectories ? removeFromAll(node.subdirectories) : []
            return { ...node, files, subdirectories: subdirs }
          })
        }

        const addFileToTarget = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
          return nodes.map(node => {
            const curKey = getNodeKey(node)
            if (curKey === targetNodeKey && targetFile) {
              inserted = true
              return {
                ...node,
                files: [...(node.files || []), targetFile]
              }
            }
            if (node.subdirectories && node.subdirectories.length > 0) {
              return { ...node, subdirectories: addFileToTarget(node.subdirectories) }
            }
            return node
          })
        }

        const pruneEmptyUnclassified = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
          return nodes
            .map(node => ({
              ...node,
              subdirectories: pruneEmptyUnclassified(node.subdirectories || [])
            }))
            .filter(node => {
              const isUnclass =
                Boolean((node as any).isUnclassified) || isUnclassifiedNodeName(node.name)
              if (
                isUnclass &&
                (!node.files || node.files.length === 0) &&
                (!node.subdirectories || node.subdirectories.length === 0)
              ) {
                return false
              }
              return true
            })
        }

        const recomputeFileCounts = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
          return nodes.map(node => {
            const subdirs = recomputeFileCounts(node.subdirectories || [])
            const files = node.files || []
            const fileCount =
              files.length + subdirs.reduce((sum, sub) => sum + (sub.fileCount || 0), 0)
            return { ...node, files, subdirectories: subdirs, fileCount }
          })
        }

        const afterRemove = removeFromAll(prev)
        if (!targetFile) return prev
        const afterAdd = addFileToTarget(afterRemove)
        if (!inserted) return prev

        const effectiveKey = movedFileId || getFileUniqueId(targetFile)
        if (effectiveKey) {
          userMovedFilesRef.current.set(effectiveKey, {
            file: targetFile,
            targetNodeKey
          })
          if (
            foundSrcKey &&
            foundSrcKey !== targetNodeKey &&
            !userMovedSourceRef.current.has(effectiveKey)
          ) {
            userMovedSourceRef.current.set(effectiveKey, foundSrcKey)
          }
        }
        queueMicrotask(() => setIsTreeDirty(true))

        return recomputeFileCounts(pruneEmptyUnclassified(afterAdd))
      })
    },
    [setTree, setIsTreeDirty]
  )

  const handleUnpinFile = useCallback(
    (file: any) => {
      const fId = getFileUniqueId(file)
      userMovedFilesRef.current.delete(fId)

      const updatePinnedInTree = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
        return nodes.map(node => ({
          ...node,
          files: (node.files || []).map(f =>
            getFileUniqueId(f) === fId ? { ...f, isPinned: false } : f
          ),
          subdirectories: node.subdirectories ? updatePinnedInTree(node.subdirectories) : []
        }))
      }
      setTree(prev => updatePinnedInTree(prev))
      setIsTreeDirty(hasEditCustomizations())
      toast.success(t('已解锁文件，下次重新聚类时将交还 AI 自动整理'))
    },
    [setTree, setIsTreeDirty, hasEditCustomizations]
  )

  return {
    userAddedDirsRef,
    userDeletedDirsRef,
    userRenamedDirsRef,
    userMovedFilesRef,
    userMovedSourceRef,
    hasEditCustomizations,
    clearEditLedger,
    handleRenameNode,
    handleDeleteNode,
    handleAddSubdir,
    handleMoveNodeOrFile,
    handleUnpinFile
  }
}
